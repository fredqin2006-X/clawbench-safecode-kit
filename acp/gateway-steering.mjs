import { randomUUID } from 'node:crypto';

export function installGatewaySteering(agentPrototype, { baseUrl, token }) {
  const endpoint = `${baseUrl}/v1/messages?safecode_acp=steer`;

  agentPrototype.steer = async function ({ sessionId, prompt }) {
    const session = this.sessions[sessionId];
    if (!session || session.cancelled || session.queryClosed ||
        !session.turnQueue?.some(turn => !turn.settled)) {
      return { outcome: 'promptRequired', reason: 'noRunningTurn' };
    }

    if (prompt.some(block => block.type !== 'text' || typeof block.text !== 'string')) {
      return { outcome: 'promptRequired', reason: 'unsupportedContent' };
    }
    const content = prompt.map(block => block.text).join('\n');
    if (!content.trim()) {
      return { outcome: 'promptRequired', reason: 'emptyContent' };
    }

    try {
      // The Safe Code relay forwards the SDK's session header. The gateway
      // resolves it to the current CloudCLI run and leaves its stream open.
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          'x-claude-code-session-id': session.claudeSessionId ?? sessionId,
        },
        body: JSON.stringify({ messageId: randomUUID(), content }),
        redirect: 'error',
        signal: AbortSignal.timeout(9_000),
      });
      if (!response.ok) {
        await response.body?.cancel();
        return { outcome: 'promptRequired', reason: 'gatewayRejected' };
      }
      if ((await response.json()).injected === true) {
        return { outcome: 'injected' };
      }
    } catch {
      console.error('[Claude Safe Code ACP] Could not confirm that CloudCLI accepted the instruction.');
      return { outcome: 'promptRequired', reason: 'gatewayUnavailable' };
    }

    return { outcome: 'promptRequired', reason: 'noRunningTurn' };
  };
}
