#!/usr/bin/env node
import { execFile } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';

const runFile = promisify(execFile);
const REQUEST_TIMEOUT = 120_000;
const HELP = `Usage: node update-for-new-models.mjs [OPTIONS]

Rediscover models through the running T3 Code server for every enabled,
installed provider. Uses T3's own provider drivers; keeps model selections.

  --check              Inspect configured instances without changing anything
  --watch              Refresh now, then every 30 minutes until stopped
  --update-providers   Also update outdated runtimes using T3's supported updater
  --interval <seconds> Watch interval (300–86400; default 1800)
  --instance <id>      Refresh only this provider instance
  --home-dir <dir>     T3 data root (default: $T3CODE_HOME or ~/.t3)
  --dev                Use the dev channel instead of userdata
  --t3 <path>          T3 CLI executable (default: t3)
  -h, --help           Show help

Requires Node.js 22+ and a working T3 CLI. No additional packages.
New models must be available to the signed-in account and provider runtime.
`;

export function parseArgs(args, env = process.env) {
  const options = {
    home: env.T3CODE_HOME || path.join(homedir(), '.t3'),
    t3: 't3', interval: 1800, check: false, watch: false, dev: false,
  };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--help' || arg === '-h') options.help = true;
    else if (arg === '--check') options.check = true;
    else if (arg === '--watch') options.watch = true;
    else if (arg === '--update-providers') options.updateProviders = true;
    else if (arg === '--dev') options.dev = true;
    else if (['--home-dir', '--instance', '--interval', '--t3'].includes(arg)) {
      const value = args[++i];
      if (!value || value.startsWith('--')) throw new Error(`${arg} requires a value.`);
      const key = { '--home-dir': 'home', '--instance': 'instance', '--interval': 'interval', '--t3': 't3' }[arg];
      options[key] = value;
    } else throw new Error(`Unknown option: ${arg}`);
  }
  options.interval = Number(options.interval);
  if (!Number.isSafeInteger(options.interval) || options.interval < 300 || options.interval > 86400) {
    throw new Error('--interval must be a whole number of seconds between 300 and 86400.');
  }
  if (options.check && options.watch) throw new Error('--check and --watch cannot be combined.');
  options.home = path.resolve(options.home);
  options.stateDir = path.join(options.home, options.dev ? 'dev' : 'userdata');
  return options;
}

export async function readRuntime(options) {
  let state;
  try {
    state = JSON.parse(await readFile(path.join(options.stateDir, 'server-runtime.json'), 'utf8'));
  } catch {
    throw new Error('No readable T3 server runtime. Start T3 Code or check --home-dir / --dev.');
  }
  if (!Number.isSafeInteger(state.pid) || state.pid <= 0 ||
      !Number.isSafeInteger(state.port) || state.port < 1 || state.port > 65535) {
    throw new Error('Invalid T3 server runtime. Restart T3 Code.');
  }
  try { process.kill(state.pid, 0); }
  catch { throw new Error('The recorded T3 server is no longer running. Start T3 Code.'); }
  // Runtime origins can advertise a LAN or public address. Credentials stay on loopback.
  return `http://127.0.0.1:${state.port}`;
}

function authArgs(options) {
  return ['--base-dir', options.home, ...(options.dev ? ['--dev-url', 'http://localhost:5173'] : [])];
}

async function cli(options, args) {
  try {
    const { stdout } = await runFile(options.t3, args, {
      encoding: 'utf8', timeout: 20_000, maxBuffer: 1024 * 1024, windowsHide: true,
    });
    return stdout;
  } catch {
    // Child errors include stdout, which can contain an issued token. Never forward them.
    throw new Error('T3 CLI authentication failed. Check --t3, --home-dir, and T3 provider settings.');
  }
}

export async function withSession(options, action, { run = cli, warn = console.error } = {}) {
  let session;
  const ttl = options.updateProviders ? '30m' : '10m';
  try {
    const output = await run(options, ['auth', 'session', 'issue', ...authArgs(options),
      '--scope', 'orchestration:read', ...(options.updateProviders ? ['--scope', 'providers:manage'] : []),
      ...(options.usageDiagnostics ? ['--scope', 'diagnostics:read'] : []),
      '--ttl', ttl, '--label', 't3-bugfixes model refresh', '--json']);
    try { session = JSON.parse(output); }
    catch { throw new Error('T3 returned an unsupported authentication response. Update the T3 CLI.'); }
    if (typeof session.sessionId !== 'string' || typeof session.token !== 'string' || !session.token) {
      throw new Error('T3 returned an unsupported authentication response. Update the T3 CLI.');
    }
    return await action(session.token);
  } finally {
    if (typeof session?.sessionId === 'string') {
      try { await run(options, ['auth', 'session', 'revoke', ...authArgs(options), session.sessionId]); }
      catch { warn(`Could not revoke the temporary T3 session; it expires after ${options.updateProviders ? 30 : 10} minutes.`); }
    }
  }
}

export async function connect(origin, token, { fetchFn = fetch, Socket = WebSocket } = {}) {
  let response;
  try {
    response = await fetchFn(`${origin}/api/auth/websocket-ticket`, {
      method: 'POST', headers: { Authorization: `Bearer ${token}` },
      redirect: 'error', signal: AbortSignal.timeout(10_000),
    });
  } catch { throw new Error('Cannot reach the local T3 server. Check that it is running.'); }
  if (!response.ok) throw new Error(`T3 ticket request failed (HTTP ${response.status}). Check the T3 CLI version.`);
  let ticket;
  try { ({ ticket } = await response.json()); } catch { /* Handled below. */ }
  if (typeof ticket !== 'string' || !ticket) throw new Error('T3 returned an unsupported ticket response.');
  const url = new URL('/ws', origin);
  url.protocol = 'ws:';
  url.searchParams.set('orchestrationProtocol', '2');
  url.searchParams.set('wsTicket', ticket);
  const socket = new Socket(url.toString());
  return new Promise((resolve, reject) => {
    const pending = new Map();
    let nextId = 0;
    let opened = false;
    const rejectAll = (error) => {
      for (const entry of pending.values()) {
        clearTimeout(entry.timer);
        entry.reject(error);
      }
      pending.clear();
    };
    const openTimer = setTimeout(() => {
      reject(new Error('T3 WebSocket connection timed out.'));
      socket.close();
    }, 10_000);
    const connectionError = () => {
      clearTimeout(openTimer);
      const error = new Error('T3 WebSocket disconnected or rejected the protocol. Check the T3 CLI version.');
      rejectAll(error);
      if (!opened) reject(error);
    };
    socket.addEventListener('error', connectionError);
    socket.addEventListener('close', connectionError);
    socket.addEventListener('message', ({ data }) => {
      let frames;
      try { const parsed = JSON.parse(data); frames = Array.isArray(parsed) ? parsed : [parsed]; }
      catch {
        rejectAll(new Error('Invalid T3 RPC response.'));
        socket.close();
        return;
      }
      for (const frame of frames) {
        if (!frame || typeof frame !== 'object') {
          rejectAll(new Error('Invalid T3 RPC response.'));
          socket.close();
          return;
        }
        if (frame._tag === 'Ping') {
          socket.send(JSON.stringify({ _tag: 'Pong' }));
          continue;
        }
        if (frame._tag === 'Defect' || frame._tag === 'ClientProtocolError') {
          rejectAll(new Error('T3 rejected the model refresh protocol. Update T3 Code.'));
          continue;
        }
        const entry = pending.get(String(frame.requestId));
        if (!entry || frame._tag !== 'Exit') continue;
        clearTimeout(entry.timer);
        pending.delete(String(frame.requestId));
        if (frame.exit?._tag === 'Success') entry.resolve(frame.exit.value);
        else {
          const causes = Array.isArray(frame.exit?.cause) ? frame.exit.cause : [];
          const signInRequired = causes.some((cause) =>
            cause?.error?._tag === 'ProviderSetupError' &&
            typeof cause.error.detail === 'string' && cause.error.detail.startsWith('Sign in to '));
          const error = new Error(signInRequired
            ? 'T3 requires a fresh provider sign-in before discovering models. Open Settings → Providers.'
            : 'T3 could not refresh this provider. Check its sign-in and runtime in Settings → Providers.');
          error.rpcCause = frame.exit?.cause;
          entry.reject(error);
        }
      }
    });
    socket.addEventListener('open', () => {
      opened = true;
      clearTimeout(openTimer);
      resolve({
        call(tag, payload, timeout = REQUEST_TIMEOUT) {
          if (socket.readyState !== 1) return Promise.reject(new Error('T3 WebSocket is closed.'));
          const id = String(++nextId);
          return new Promise((resolveCall, rejectCall) => {
            const timer = setTimeout(() => {
              pending.delete(id);
              if (socket.readyState === 1) socket.send(JSON.stringify({ _tag: 'Interrupt', requestId: id }));
              rejectCall(new Error('Provider refresh timed out. Check T3 provider settings before retrying.'));
            }, timeout);
            pending.set(id, { resolve: resolveCall, reject: rejectCall, timer });
            try {
              socket.send(JSON.stringify({ _tag: 'Request', id, tag, payload, headers: [] }));
            } catch {
              clearTimeout(timer);
              pending.delete(id);
              rejectCall(new Error('T3 WebSocket could not send the request.'));
            }
          });
        },
        close() {
          rejectAll(new Error('T3 connection closed.'));
          socket.close();
        },
      });
    });
  });
}

export async function refreshProviders(client, options, log = console.log) {
  const config = await client.call('server.getConfig', {});
  if (!Array.isArray(config?.providers)) throw new Error('Unsupported T3 provider response. Update T3 Code.');
  const providers = config.providers.filter((p) => !options.instance || p.instanceId === options.instance);
  if (options.instance && !providers.length) throw new Error('Provider instance not found.');
  let failed = 0;
  let refreshed = 0;
  const snapshots = new Map(providers.map((p) => [p.instanceId, p]));
  for (const original of providers) {
    const provider = snapshots.get(original.instanceId);
    if (options.signal?.aborted) throw new Error('Model refresh stopped.');
    const label = `${provider.displayName || provider.driver} (${provider.instanceId})`;
    if (!provider.enabled || !provider.installed || provider.auth?.status === 'unauthenticated') {
      log(`SKIP ${label}: ${!provider.enabled ? 'disabled' : !provider.installed ? 'not installed' : 'sign-in required'}`);
      continue;
    }
    try {
      const updateRuntime = async (candidate) => {
        const advisory = candidate.versionAdvisory;
        if (advisory?.status !== 'behind_latest') return false;
        log(`UPDATE AVAILABLE ${label}: ${advisory.currentVersion || candidate.version || 'unknown'} → ${advisory.latestVersion || 'latest'}. New models may require the newer runtime.`);
        if (!options.updateProviders || !advisory.canUpdate) {
          log(advisory.canUpdate
            ? 'Re-run with --update-providers to update through T3, then rediscover models.'
            : 'Update this runtime in Settings → Providers; T3 does not offer an automatic update.');
          return false;
        }
        log(`UPDATING ${label} through T3. Existing conversations keep their selected model.`);
        const result = await client.call('server.updateProvider', {
          provider: candidate.driver, instanceId: candidate.instanceId,
        }, 600_000);
        const updated = result?.providers?.find((p) => p.instanceId === candidate.instanceId);
        if (!updated || !['succeeded', 'unchanged'].includes(updated.updateState?.status)) {
          throw new Error('T3 could not verify a successful runtime update. Check Settings → Providers.');
        }
        for (const snapshot of result.providers) snapshots.set(snapshot.instanceId, snapshot);
        return true;
      };
      const updateAttempted = provider.versionAdvisory?.status === 'behind_latest';
      await updateRuntime(provider);
      // Separate calls keep one broken provider from blocking every later provider.
      const rediscover = () => client.call('server.refreshProviders', {
        instanceId: provider.instanceId, fresh: true, refreshModels: true,
      });
      let result = await rediscover();
      let updated = result?.providers?.find((p) => p.instanceId === provider.instanceId);
      // A fresh health probe can discover an update absent from the initial snapshot.
      if (!updateAttempted && updated?.versionAdvisory?.status === 'behind_latest') {
        if (await updateRuntime(updated)) {
          result = await rediscover();
          updated = result?.providers?.find((p) => p.instanceId === provider.instanceId);
        }
      }
      if (!updated || updated.status !== 'ready' || updated.auth?.status === 'unauthenticated') {
        throw new Error('Provider is not ready after refresh. Check Settings → Providers.');
      }
      if (!Array.isArray(updated.models)) throw new Error('Provider returned an unsupported model list.');
      const before = new Set((original.models || []).map((m) => m.slug));
      const after = new Set(updated.models.map((m) => m.slug));
      const added = [...after].filter((id) => !before.has(id));
      const removed = [...before].filter((id) => !after.has(id));
      log(`OK ${label}: ${after.size} models (+${added.length}, -${removed.length})`);
      if (added.length) log(`Added models: ${added.join(', ')}`);
      refreshed++;
    } catch (error) {
      failed++;
      log(`FAIL ${label}: ${error.message}`);
    }
  }
  log(`Refreshed ${refreshed} provider(s); ${failed} failed.`);
  return { refreshed, failed };
}

export async function inspect(options, log = console.log) {
  log('Read-only check: configured instances are not proof of current account availability.');
  await readRuntime(options);
  let settings;
  try { settings = JSON.parse(await readFile(path.join(options.stateDir, 'settings.json'), 'utf8')); }
  catch { throw new Error('Cannot read T3 settings. Check --home-dir / --dev.'); }
  const instances = Object.entries(settings.providerInstances || {});
  if (options.instance && !instances.some(([id]) => id === options.instance)) {
    throw new Error('Provider instance not found.');
  }
  for (const [id, instance] of instances) {
    if (options.instance && id !== options.instance) continue;
    log(`${id}: ${instance.driver}${instance.enabled === false ? ' (disabled)' : ''}`);
  }
  log('Run without --check to rediscover models through T3. No settings or caches were changed.');
}

export async function refreshOnce(options) {
  const origin = await readRuntime(options);
  return withSession(options, async (token) => {
    const client = await connect(origin, token);
    const onStop = () => client.close();
    options.signal?.addEventListener('abort', onStop, { once: true });
    if (options.signal?.aborted) onStop();
    try { return await refreshProviders(client, options); }
    finally {
      options.signal?.removeEventListener('abort', onStop);
      client.close();
    }
  });
}

export async function main(args = process.argv.slice(2)) {
  const options = parseArgs(args);
  if (options.help) { console.log(HELP); return; }
  if (Number(process.versions.node.split('.')[0]) < 22 || typeof WebSocket === 'undefined') {
    throw new Error('Node.js 22+ with built-in WebSocket support is required.');
  }
  if (options.check) return inspect(options);
  const stop = new AbortController();
  const onStop = () => stop.abort();
  process.once('SIGINT', onStop);
  process.once('SIGTERM', onStop);
  try {
    do {
      try {
        const { failed } = await refreshOnce({ ...options, signal: stop.signal });
        if (!options.watch && failed) process.exitCode = 1;
      } catch (error) {
        if (!options.watch) throw error;
        console.error(error.message);
      }
      if (!options.watch || stop.signal.aborted) break;
      console.log(`Next model refresh in ${options.interval} seconds. Ctrl+C to stop.`);
      await delay(options.interval * 1000, undefined, { signal: stop.signal }).catch((error) => {
        if (error.name !== 'AbortError') throw error;
      });
    } while (!stop.signal.aborted);
  } finally {
    process.removeListener('SIGINT', onStop);
    process.removeListener('SIGTERM', onStop);
  }
}

if (process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])) {
  main().catch((error) => { console.error(`Error: ${error.message}`); process.exitCode = 1; });
}
