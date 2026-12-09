import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

// Keep one host-owned session/prompt open across the interruption. The gateway
// correlates CloudCLI's actual user echo with the UUID supplied to chat.steer.
export function installManagedSteering(agent, { baseUrl, token }) {
  const turns = new WeakMap();
  const softStop = Symbol('stop current prompt only');
  const initialize = agent.initialize;
  agent.initialize = async function (...args) {
    const result = await initialize.apply(this, args);
    result._meta = { ...result._meta, steering: { ...result._meta?.steering, pendingStop: true } };
    return result;
  };

  async function request(scope, body) {
    const response = await fetch(`${baseUrl}/v1/messages?safecode_acp=steer`, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(9000),
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json',
        'x-claude-code-session-id': scope },
      body: JSON.stringify(body),
    });
    if (!response.ok) {
      await response.body?.cancel();
      if ([400, 401, 403, 402, 413].includes(response.status)) return 'rejected';
      return 'unknown';
    }
    const result = await response.json();
    if (typeof result.delivery === 'string') return result.delivery;
    // Older gateway revisions only report acceptance and cannot disambiguate a replay.
    if (result.injected === true) return 'legacyAccepted';
    return result.injected === false ? 'unread' : 'unknown';
  }

  async function finalDelivery(item) {
    let status = await item.dispatch;
    const until = Date.now() + 30000;
    while ((status === 'pending' || status === 'unknown') && Date.now() < until) {
      status = await request(item.scope, { operation: 'receipt', messageId: item.id }).catch(() => 'unknown');
      if (status === 'pending' || status === 'unknown') await delay(150);
    }
    return status;
  }

  const prompt = agent.prompt;
  agent.prompt = async function (params, ...args) {
    const session = this.sessions[params.sessionId];
    if (!session || turns.has(session)) return prompt.call(this, params, ...args);
    const turn = { pending: [], sending: Promise.resolve(), abandoned: false, interrupt: null, settling: false };
    turns.set(session, turn);
    let next = params;
    try {
      while (true) {
        turn.settling = false;
        let outcome, failure;
        try { outcome = await prompt.call(this, next, ...args); } catch (error) { failure = error; }
        turn.settling = true;
        if (turn.interrupt) await turn.interrupt;
        const unread = [];
        while (!turn.abandoned && turn.pending.length) {
          const item = turn.pending[0];
          const status = await finalDelivery(item);
          if (status === 'unread') unread.push(...item.prompt);
          else if (status !== 'read' && status !== 'legacyAccepted') {
            throw new Error(status === 'rejected' ? '网关拒绝了插话。' : '无法确认插话是否已读，已保留聊天中的原文。');
          }
          turn.pending.shift();
        }
        if (turn.abandoned || !unread.length) {
          if (failure) throw failure;
          return outcome;
        }
        turn.interrupt = null;
        next = { ...params, prompt: unread };
      }
    } finally {
      turns.delete(session);
    }
  };

  const cancel = agent.cancel;
  agent.cancel = function (params) {
    const turn = turns.get(this.sessions[params.sessionId]);
    if (turn && !params[softStop]) turn.abandoned = true;
    return cancel.call(this, params);
  };

  const legacySteer = agent.steer;
  agent.steer = async function (params) {
    const { sessionId, prompt } = params;
    const session = this.sessions[sessionId];
    const turn = turns.get(session);
    if (params._meta?.steering?.stopIfPending === true) {
      if (!turn || turn.abandoned || !turn.pending.length) return { outcome: 'promptRequired' };
      if (!turn.interrupt && !turn.settling) {
        const latest = turn.pending.at(-1);
        void request(latest.scope, { operation: 'stop', messageId: latest.id }).catch(() => {});
        turn.interrupt = this.cancel({ sessionId, [softStop]: true });
        turn.interrupt.catch(() => {});
      }
      return { outcome: 'stopping' };
    }
    if (!turn) return legacySteer.call(this, params);
    if (turn.abandoned || turn.settling || session.queryClosed ||
        !prompt.every(block => block.type === 'text' && typeof block.text === 'string')) {
      return { outcome: 'promptRequired', reason: 'noRunningTurn' };
    }
    const content = prompt.map(block => block.text).join('\n');
    if (!content.trim()) return { outcome: 'promptRequired', reason: 'emptyContent' };
    const id = randomUUID();
    const scope = session.claudeSessionId ?? sessionId;
    const dispatch = turn.sending.then(() => {
      if (turn.abandoned || turn.interrupt || turn.settling) return 'unread';
      return request(scope, { operation: 'track', messageId: id, content });
    }).catch(() => 'unknown');
    turn.sending = dispatch;
    turn.pending.push({ id, scope, prompt, dispatch });
    return { outcome: 'injected' };
  };
}
