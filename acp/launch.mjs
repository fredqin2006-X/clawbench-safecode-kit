import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { installGatewayCancellation } from './gateway-cancel.mjs';

const root = path.dirname(fileURLToPath(import.meta.url));
const desktopPolicy = String.raw`HKCU\Software\Policies\Claude`;

function readDesktopPolicy(name) {
  const reg = path.join(process.env.SystemRoot, 'System32', 'reg.exe');
  const output = execFileSync(reg, ['query', desktopPolicy, '/v', name], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    windowsHide: true,
  });
  const entry = output.split(/\r?\n/).find(line => line.trimStart().startsWith(name + ' '));
  const value = entry?.trim().split(/\s{2,}/, 3)[2];
  if (!value) throw new Error('Missing Claude Desktop gateway policy');
  return value;
}

try {
  const gateway = new URL(readDesktopPolicy('inferenceGatewayBaseUrl'));
  if (gateway.protocol !== 'http:' ||
      !['127.0.0.1', 'localhost', '[::1]'].includes(gateway.hostname) ||
      gateway.username || gateway.password || gateway.search || gateway.hash) {
    throw new Error('Expected a local Safe Code HTTP gateway');
  }
  if (readDesktopPolicy('inferenceGatewayAuthScheme') !== 'bearer') {
    throw new Error('Expected Safe Code bearer authentication');
  }
  const token = readDesktopPolicy('inferenceGatewayApiKey');
  const configDir = path.join(root, 'claude-data');
  mkdirSync(configDir, { recursive: true });

  // Use an independent Claude Code profile so its sessions persist and its
  // gateway settings do not depend on the default ~/.claude/settings.json.
  for (const name of [
    'ANTHROPIC_API_KEY', 'ANTHROPIC_CUSTOM_HEADERS', 'CLAUDE_CODE_OAUTH_TOKEN',
    'ANTHROPIC_CUSTOM_MODEL_OPTION', 'ANTHROPIC_CUSTOM_MODEL_OPTION_NAME',
    'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY',
    'CLAUDE_CODE_EXECUTABLE', 'CLAUDE_MODEL_CONFIG',
  ]) {
    delete process.env[name];
  }
  Object.assign(process.env, {
    ANTHROPIC_BASE_URL: gateway.href.replace(/\/$/, ''),
    ANTHROPIC_AUTH_TOKEN: token,
    ANTHROPIC_MODEL: 'opus',
    CLAUDE_CONFIG_DIR: configDir,
    CLAUDE_AGENT_ACP_PROTOCOL: 'v1',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    CLAUDE_CODE_DISABLE_TERMINAL_TITLE: '1',
    NO_PROXY: [process.env.NO_PROXY, '127.0.0.1', 'localhost', '::1'].filter(Boolean).join(','),
  });
} catch {
  console.error('[Claude Safe Code ACP] Could not read the local Safe Code gateway configuration from Claude Desktop.');
  process.exit(1);
}

// ClawBench supplies the local first-message title. The ACP adapter otherwise
// asks the SDK to generate a title even when the CLI's own auto-titler is off.
// Keep its stored-title fallback and explicit rename handling.
const { SessionTitles } = await import('./node_modules/@agentclientprotocol/claude-agent-acp/dist/session-titles.js');
SessionTitles.prototype.onPromptQueued = function () {};
SessionTitles.prototype.canRequest = function () { return false; };

// Safe Code's gateway can keep the CloudCLI turn running after the HTTP
// stream is aborted. Deliver the steer at the next SDK request boundary so
// that both replies stay on the open ACP prompt and reach ClawBench.
const priorityModule = new URL('./node_modules/@agentclientprotocol/claude-agent-acp/dist/steering-priority.js', import.meta.url);
const steeringHook = registerHooks({
  load(url, context, nextLoad) {
    if (url === priorityModule.href) {
      return {
        format: 'module',
        shortCircuit: true,
        source: 'export const steeringPriority = (hasOpenRequests) => hasOpenRequests ? "later" : "next";',
      };
    }
    return nextLoad(url, context);
  },
});
try {
  const { ClaudeAcpAgent } = await import('./node_modules/@agentclientprotocol/claude-agent-acp/dist/v1/acp-agent.js');
  installGatewayCancellation(ClaudeAcpAgent.prototype);
  await import('./node_modules/@agentclientprotocol/claude-agent-acp/dist/index.js');
} finally {
  steeringHook.deregister();
}
