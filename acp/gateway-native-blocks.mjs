// CloudCLI runs these tools remotely. Retain their exact I/O in the ACP detail drawer.
const remoteId = /^srvtoolu_sc(?:cmp)?[a-f0-9]{32}$/;
const compactId = /^srvtoolu_sccmp[a-f0-9]{32}$/;
const nativeSessionId = /^[a-z0-9][a-z0-9_-]{0,127}$/i;

function readNativeSessionId(value) {
  return typeof value === 'string' && nativeSessionId.test(value) ? value : undefined;
}

function validBudget(budget) {
  return Number.isSafeInteger(budget?.used) && budget.used >= 0 &&
    Number.isSafeInteger(budget.total) && budget.total > 0;
}

export function installNativeBlocks(Renderer, Agent, compaction) {
  const prototype = Renderer.prototype;
  for (const method of ['toolCall', 'refinement']) {
    const original = prototype[method];
    prototype[method] = function (tool, ...args) {
      const update = original.call(this, tool, ...args);
      if (remoteId.test(tool.id)) update.rawInput = tool.input;
      if (compactId.test(tool.id)) {
        Object.assign(update, { title: 'Compact conversation', kind: 'other',
          _meta: { claudeCode: { toolName: 'compact' } } });
      }
      return update;
    };
  }
  const result = prototype.result;
  prototype.result = function (tool, value, ...args) {
    const updates = result.call(this, tool, value, ...args);
    if (!remoteId.test(tool.id)) return updates;
    const text = Array.isArray(value.content) ? value.content.map(b => b.text ?? '').join('\n') : value.content;
    const end = updates.at(-1);
    if (end) end.rawOutput = text;
    if (compactId.test(tool.id)) {
      const facts = JSON.parse(text);
      const finished = compaction.finished(tool.id, value.is_error ? 'failed' : 'completed', facts, false);
      finished.title = 'Compact conversation';
      finished.kind = 'other';
      const { summary, ...counts } = facts;
      finished.rawInput = counts;
      finished.content = [{ type: 'content', content: { type: 'text', text: facts.summary || '' } }];
      return [finished];
    }
    return updates;
  };

  // Match the completed SDK message to its receipt. Queued prompts and
  // background results must never borrow another turn's context figures.
  const receipts = new WeakMap();
  const windows = new WeakMap();
  const clients = new WeakSet();
  function windowFor(session) {
    let value = windows.get(session);
    const model = session.models?.currentModelId;
    if (!value || value.model !== model) {
      value = { model, size: 1_000_000 };
      windows.set(session, value);
    }
    return value;
  }
  function useGatewayWindow(agent) {
    if (clients.has(agent.client)) return;
    const notify = agent.client.sessionUpdate.bind(agent.client);
    agent.client.sessionUpdate = (params) => {
      const session = agent.sessions[params.sessionId];
      if (session && params.update?.sessionUpdate === 'usage_update') {
        const value = windowFor(session);
        return notify({ ...params, update: { ...params.update, size: value.size,
          used: value.used ?? params.update.used } });
      }
      return notify(params);
    };
    clients.add(agent.client);
  }
  function recordBudget(session, budget) {
    Object.assign(windowFor(session), { size: budget.total, used: budget.used });
    session.contextWindowSize = budget.total;
  }
  const consume = Agent.prototype.runConsumer;
  Agent.prototype.runConsumer = function (session, params) {
    useGatewayWindow(this);
    const next = session.query.next.bind(session.query);
    let messageId;
    let streamedId;
    let streamedBudget;
    let providerSessionId;
    let publishedBudget;
    session.query.next = async (...args) => {
      const item = await next(...args);
      const m = item.value;
      if (m?.type === 'stream_event' && !m.parent_tool_use_id) {
        const event = m.event;
        if (event?.type === 'message_start') {
          streamedId = event.message?.id;
          streamedBudget = undefined;
          providerSessionId = undefined;
          publishedBudget = undefined;
        } else if (event?.type === 'message_delta' && /^msg_[a-f0-9]{32}$/.test(streamedId)) {
          providerSessionId = readNativeSessionId(event.usage?.safecode_provider_session) ?? providerSessionId;
          const budget = event.usage?.safecode_context;
          if (validBudget(budget)) {
            recordBudget(session, budget);
            if (event.delta?.stop_reason === 'end_turn') {
              streamedBudget = budget;
            } else if (event.delta?.stop_reason == null &&
                session.activeTurn && !session.activeTurn.settled && !session.cancelled &&
                (publishedBudget?.used !== budget.used || publishedBudget?.total !== budget.total)) {
              try {
                await this.client.sessionUpdate({ sessionId: params.sessionId,
                  update: { sessionUpdate: 'usage_update', used: budget.used, size: budget.total } });
                publishedBudget = budget;
              } catch {
                // A notification failure should not interrupt the SDK stream.
              }
            }
          }
        }
      }
      if (m?.type === 'assistant' && !m.parent_tool_use_id) messageId = m.message?.id;
      if (m?.type === 'result' && !m.parent_tool_use_id) {
        if (m.subtype === 'success' && session.activeTurn && /^msg_[a-f0-9]{32}$/.test(messageId)) {
          receipts.set(session.activeTurn.events, {
            messageId, budget: streamedId === messageId ? streamedBudget : undefined,
            nativeSessionId: streamedId === messageId ? providerSessionId : undefined,
            scope: m.session_id ?? session.claudeSessionId ?? params.sessionId,
          });
        }
        messageId = undefined;
        streamedId = undefined;
        streamedBudget = undefined;
        providerSessionId = undefined;
        publishedBudget = undefined;
      }
      return item;
    };
    return consume.call(this, session, params);
  };
  const start = Agent.prototype.startTurn;
  Agent.prototype.startTurn = async function (params, events, ...args) {
    const session = this.sessions[params.sessionId];
    if (session) {
      useGatewayWindow(this);
      const value = windowFor(session);
      session.contextWindowSize = value.size;
      await this.client.sessionUpdate({ sessionId: params.sessionId, update: { sessionUpdate: 'usage_update',
        used: value.used ?? session.contextUsedTokens ?? 0, size: value.size } }).catch(() => {});
    }
    const wrapped = { ...events, ended: async (outcome) => {
      const receipt = receipts.get(wrapped);
      if (receipt && outcome.stopReason === 'end_turn') {
        try {
          let budget = receipt.budget;
          let providerSessionId = receipt.nativeSessionId;
          if (!providerSessionId || !validBudget(budget)) {
            const data = await fetch(`${process.env.ANTHROPIC_BASE_URL}/v1/messages?safecode_acp=usage`, {
              method: 'POST', redirect: 'error', signal: AbortSignal.timeout(2500),
              headers: { Authorization: `Bearer ${process.env.ANTHROPIC_AUTH_TOKEN}`, 'Content-Type': 'application/json',
                'x-claude-code-session-id': receipt.scope },
              body: JSON.stringify({ messageId: receipt.messageId }),
            }).then(response => response.ok ? response.json() : null).catch(() => null);
            // Older gateways called the CloudCLI routing ID "nativeSessionId".
            providerSessionId ??= readNativeSessionId(data?.providerSessionId);
            if (!validBudget(budget)) budget = data?.usage;
          }
          if (providerSessionId) {
            outcome = { ...outcome, _meta: { ...outcome._meta, 'safecode/nativeSessionId': providerSessionId } };
          }
          if (validBudget(budget)) {
            if (session) recordBudget(session, budget);
            await this.client.sessionUpdate({ sessionId: params.sessionId,
              update: { sessionUpdate: 'usage_update', used: budget.used, size: budget.total } });
            if (Number.isSafeInteger(budget.inputTokens) && Number.isSafeInteger(budget.outputTokens)) {
              const usage = { inputTokens: budget.inputTokens, outputTokens: budget.outputTokens,
                totalTokens: budget.inputTokens + budget.outputTokens, cachedReadTokens: budget.cacheReadTokens ?? 0,
                cachedWriteTokens: budget.cacheCreationTokens ?? 0 };
              const meta = { ...outcome._meta };
              if (meta.quota) {
                const { token_count, model_usage, ...other } = meta.quota;
                meta.quota = other;
              }
              outcome = { ...outcome, usage, _meta: meta };
            }
          }
        } catch {
          // The completed native outcome also carries usage if the receipt is unavailable.
        }
      }
      events.ended(outcome);
    } };
    return start.call(this, params, wrapped, ...args);
  };
}
