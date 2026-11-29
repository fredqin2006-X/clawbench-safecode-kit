import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

const sessionIdPattern = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
// Cover the adapter's 30-second forced-cancel window and the relay's polling.
const markerRetentionMs = 35_000;

function publishInterruption(project, sessionId, retentionMs) {
  const uuid = randomUUID();
  const marker = path.join(project, `${sessionId}.jsonl`);
  const temporary = path.join(project, `${uuid}.tmp`);
  const entry = JSON.stringify({
    uuid,
    type: 'user',
    sessionId,
    timestamp: new Date().toISOString(),
    message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] },
  }) + '\n';

  mkdirSync(project, { recursive: true });
  try {
    writeFileSync(temporary, entry, { flag: 'wx' });
    renameSync(temporary, marker);
  } finally {
    rmSync(temporary, { force: true });
  }

  setTimeout(() => {
    try {
      if (readFileSync(marker, 'utf8') === entry) rmSync(marker, { force: true });
    } catch {
      // Another adapter may already have removed or replaced the marker.
    }
  }, retentionMs).unref();
}

export function installGatewayCancellation(
  agentPrototype,
  projectsRoot = path.join(homedir(), '.claude', 'projects'),
  retentionMs = markerRetentionMs,
) {
  const cancel = agentPrototype.cancel;
  const project = path.join(projectsRoot, '.clawbench-safecode-stop');

  agentPrototype.cancel = function (params) {
    const session = this.sessions[params.sessionId];
    const sessionId = session?.claudeSessionId ?? params.sessionId;
    if (session && !session.queryClosed && !session.cancelled &&
        session.turnQueue?.some(turn => !turn.settled) && sessionIdPattern.test(sessionId)) {
      try {
        // Safe Code v0.4.26 looks under the default projects directory after
        // the stream closes. Publish only the explicit cancel event before the
        // SDK interrupts the stream. The actual ACP transcript stays isolated.
        publishInterruption(project, sessionId.toLowerCase(), retentionMs);
      } catch {
        console.error('[Claude Safe Code ACP] Could not prepare the Safe Code stop signal.');
      }
    }
    return cancel.call(this, params);
  };
}
