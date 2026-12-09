import { createServer, request } from 'node:http';
import { randomUUID, timingSafeEqual } from 'node:crypto';

const modes = new Set(['default', 'acceptEdits', 'plan', 'auto', 'dontAsk', 'bypassPermissions']);
const paths = new Set(['/v1/messages', '/v1/messages/count_tokens', '/v1/models']);
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

// The ACP public session id and the SDK session id can diverge after a fork.
export function trackPermissionModes(prototype) {
  let owner;
  const create = prototype.createSession;
  prototype.createSession = function (...args) {
    owner = this;
    return create.apply(this, args);
  };
  return (id) => {
    if (!uuid.test(id) || !owner) return undefined;
    const direct = owner.sessions[id];
    const session = direct && (!direct.claudeSessionId || direct.claudeSessionId === id)
      ? direct : Object.values(owner.sessions).find(item => item?.claudeSessionId === id);
    return !session?.queryClosed && session?.modes?.currentModeId;
  };
}

export async function startPermissionRelay(baseUrl, gatewayToken, modeFor) {
  const upstream = new URL(baseUrl);
  if (upstream.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(upstream.hostname))
    throw new Error('Expected a loopback Safe Code gateway');
  const token = randomUUID();
  const authorization = Buffer.from(`Bearer ${token}`);
  const server = createServer((incoming, outgoing) => {
    const fail = (status, message) => {
      outgoing.writeHead(status, { 'content-type': 'application/json' });
      outgoing.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message } }));
    };
    const presented = Buffer.from(incoming.headers.authorization ?? '');
    if (presented.length !== authorization.length || !timingSafeEqual(presented, authorization))
      return fail(401, 'Invalid ACP relay credential');
    if (!incoming.url.startsWith('/') || incoming.url.startsWith('//')) return fail(400, 'Invalid request target');
    const target = new URL(incoming.url, 'http://127.0.0.1');
    const path = target.pathname;
    if (!paths.has(path) || (path === '/v1/models' ? incoming.method !== 'GET' : incoming.method !== 'POST'))
      return fail(404, 'Unknown ACP relay endpoint');
    const destination = new URL(path, upstream);
    destination.search = target.search;
    if (destination.searchParams.has('safecode_acp_mode')) return fail(400, 'Reserved ACP parameter');
    const scope = incoming.headers['x-claude-code-session-id'];
    const control = ['safecode_acp=usage', 'safecode_acp=steer'].includes(target.search.slice(1));
    if (path === '/v1/messages' && !control && scope) {
      const mode = modeFor(scope);
      if (!modes.has(mode)) return fail(409, 'Cannot determine the permission mode of this ACP session');
      destination.searchParams.set('safecode_acp_mode', mode);
    }
    const headers = { ...incoming.headers, host: upstream.host, authorization: `Bearer ${gatewayToken}` };
    delete headers.connection;
    const forwarded = request(destination, { method: incoming.method, headers }, response => {
      outgoing.writeHead(response.statusCode, response.headers);
      response.on('error', () => outgoing.destroy());
      response.pipe(outgoing);
    });
    forwarded.on('error', () => {
      if (!outgoing.headersSent && !outgoing.destroyed) fail(502, 'Safe Code relay unavailable');
      else outgoing.destroy();
    });
    incoming.on('error', () => forwarded.destroy());
    outgoing.on('close', () => forwarded.destroy());
    incoming.pipe(forwarded);
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  server.unref();
  return { baseUrl: `http://127.0.0.1:${server.address().port}`, token, server };
}
