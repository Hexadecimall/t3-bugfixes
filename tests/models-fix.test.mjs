import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, mkdir, readFile, writeFile, rm, symlink } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { connect, inspect, parseArgs, readRuntime, refreshProviders, withSession } from '../update-for-new-models.mjs';

const provider = (instanceId, extra = {}) => ({
  instanceId, driver: instanceId, displayName: instanceId,
  enabled: true, installed: true, status: 'ready', auth: { status: 'authenticated' },
  models: [{ slug: 'existing-model' }], ...extra,
});

test('downloaded scripts run when invoked through a symlinked temporary directory', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 't3-models-entry-'));
  try {
    const real = path.join(root, 'real');
    const alias = path.join(root, 'alias');
    await mkdir(real);
    await symlink(real, alias, process.platform === 'win32' ? 'junction' : 'dir');
    const source = fileURLToPath(new URL('../update-for-new-models.mjs', import.meta.url));
    await writeFile(path.join(real, 'updater.mjs'), await readFile(source));
    const { stdout } = await promisify(execFile)(process.execPath, [path.join(alias, 'updater.mjs'), '--help']);
    assert.match(stdout, /^Usage: node update-for-new-models\.mjs/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('arguments keep watch opt-in, accept custom homes, and reject unsafe intervals', () => {
  const defaults = parseArgs([], {});
  assert.equal(defaults.watch, false);
  assert.equal(defaults.interval, 1800);
  assert.equal(parseArgs(['--home-dir', './sample', '--dev'], {}).stateDir, path.resolve('sample/dev'));
  assert.equal(parseArgs([], { T3CODE_HOME: './sample' }).home, path.resolve('sample'));
  for (const args of [['--interval', '0'], ['--interval', 'NaN'], ['--interval', '300.5'],
    ['--interval', '299'], ['--interval', '86401'], ['--check', '--watch'], ['--instance'], ['--t3', '--watch'], ['--unknown']]) {
    assert.throws(() => parseArgs(args, {}));
  }
});

test('all drivers including future/registry instances use T3 discovery without model guesses or settings writes', async () => {
  const providers = [provider('codex'), provider('antigravity'), provider('claude-work'), provider('registry-new')];
  const before = structuredClone(providers);
  const calls = [];
  const logs = [];
  const client = { async call(tag, payload) {
    calls.push({ tag, payload });
    if (tag === 'server.getConfig') return { providers };
    return { providers: [provider(payload.instanceId, { models: [{ slug: 'existing-model' }, { slug: 'new-account-model' }] })] };
  } };
  assert.deepEqual(await refreshProviders(client, {}, (line) => logs.push(line)), { refreshed: 4, failed: 0 });
  assert.deepEqual(calls.slice(1), providers.map((p) => ({ tag: 'server.refreshProviders', payload: {
    instanceId: p.instanceId, fresh: true, refreshModels: true,
  } })));
  assert.deepEqual(providers, before);
  assert.equal(logs.filter((line) => line.includes('(+1, -0)')).length, 4);
});

test('one broken provider does not block later providers, and removals are reported', async () => {
  const calls = [];
  const logs = [];
  const client = { async call(tag, payload) {
    if (tag === 'server.getConfig') return { providers: [provider('broken'), provider('healthy')] };
    calls.push(payload.instanceId);
    if (payload.instanceId === 'broken') throw new Error('sign-in required');
    return { providers: [provider('healthy', { models: [{ slug: 'replacement' }] })] };
  } };
  assert.deepEqual(await refreshProviders(client, {}, (line) => logs.push(line)), { refreshed: 1, failed: 1 });
  assert.deepEqual(calls, ['broken', 'healthy']);
  assert.ok(logs.some((line) => line.includes('(+1, -1)')));
});

test('disabled, uninstalled and signed-out instances are skipped without launching discovery', async () => {
  const client = { async call(tag) {
    assert.equal(tag, 'server.getConfig');
    return { providers: [provider('off', { enabled: false }), provider('absent', { installed: false }),
      provider('signed-out', { auth: { status: 'unauthenticated' } })] };
  } };
  assert.deepEqual(await refreshProviders(client, {}, () => {}), { refreshed: 0, failed: 0 });
});

test('instance targeting, invalid responses, empty lists and provider errors are handled honestly', async () => {
  const run = async (updated, options = { instance: 'one' }) => refreshProviders({ async call(tag, payload) {
    if (tag === 'server.getConfig') return { providers: [provider('one'), provider('two')] };
    assert.equal(payload.instanceId, 'one');
    return { providers: updated ? [updated] : [] };
  } }, options, () => {});
  assert.deepEqual(await run(provider('one', { models: [] })), { refreshed: 1, failed: 0 });
  for (const value of [null, provider('one', { status: 'error' }), provider('one', { status: 'connecting' }), provider('one', { models: null }),
    provider('one', { auth: { status: 'unauthenticated' } })]) {
    assert.deepEqual(await run(value), { refreshed: 0, failed: 1 });
  }
  await assert.rejects(run(null, { instance: 'missing' }), /not found/);
  await assert.rejects(refreshProviders({ call: async () => ({}) }, {}, () => {}), /Unsupported/);
});

test('an abort stops discovery before starting another provider', async () => {
  const stop = new AbortController();
  stop.abort();
  await assert.rejects(refreshProviders({ call: async () => ({ providers: [provider('one')] }) },
    { signal: stop.signal }, () => {}), /stopped/);
});

const outdated = {
  status: 'behind_latest', currentVersion: '1.0.0', latestVersion: '1.1.0', canUpdate: true,
};

test('outdated runtimes produce actionable warnings without silently installing updates', async () => {
  const logs = [];
  const client = { async call(tag) {
    assert.notEqual(tag, 'server.updateProvider');
    return { providers: [provider('one', { versionAdvisory: outdated })] };
  } };
  assert.deepEqual(await refreshProviders(client, {}, (line) => logs.push(line)), { refreshed: 1, failed: 0 });
  assert.ok(logs.some((line) => line.includes('1.0.0 → 1.1.0')));
  assert.ok(logs.some((line) => line.includes('--update-providers')));
});

test('opt-in runtime updates use T3 then rediscover newly supported models', async () => {
  const calls = [];
  const client = { async call(tag, payload) {
    calls.push({ tag, payload });
    if (tag === 'server.getConfig') return { providers: [provider('one', { versionAdvisory: outdated })] };
    if (tag === 'server.updateProvider') return { providers: [provider('one', {
      versionAdvisory: { status: 'current' }, updateState: { status: 'succeeded' },
    })] };
    return { providers: [provider('one', { models: [{ slug: 'existing-model' }, { slug: 'new-runtime-model' }] })] };
  } };
  assert.deepEqual(await refreshProviders(client, { updateProviders: true }, () => {}), { refreshed: 1, failed: 0 });
  assert.deepEqual(calls.map((c) => c.tag), ['server.getConfig', 'server.updateProvider', 'server.refreshProviders']);
  assert.deepEqual(calls[1].payload, { provider: 'one', instanceId: 'one' });
});

test('a newly detected update triggers another discovery after installation', async () => {
  const calls = [];
  let discovery = 0;
  const client = { async call(tag) {
    calls.push(tag);
    if (tag === 'server.getConfig') return { providers: [provider('one')] };
    if (tag === 'server.updateProvider') return { providers: [provider('one', { updateState: { status: 'unchanged' } })] };
    return { providers: [provider('one', { versionAdvisory: discovery++ ? { status: 'current' } : outdated })] };
  } };
  await refreshProviders(client, { updateProviders: true }, () => {});
  assert.deepEqual(calls, ['server.getConfig', 'server.refreshProviders', 'server.updateProvider', 'server.refreshProviders']);
});

test('failed updates cannot report success or block another provider', async () => {
  const client = { async call(tag, payload) {
    if (tag === 'server.getConfig') return { providers: [provider('broken', { versionAdvisory: outdated }), provider('healthy')] };
    if (tag === 'server.updateProvider') return { providers: [provider('broken', { updateState: { status: 'failed' } })] };
    assert.equal(payload.instanceId, 'healthy');
    return { providers: [provider('healthy')] };
  } };
  assert.deepEqual(await refreshProviders(client, { updateProviders: true }, () => {}), { refreshed: 1, failed: 1 });
});

test('provider management scope and longer TTL are requested only for opt-in updates', async () => {
  const calls = [];
  await withSession({ updateProviders: true }, async () => {}, { run: async (_options, args) => {
    calls.push(args);
    return JSON.stringify({ sessionId: 'temporary-session', token: 'fixture-secret' });
  } });
  assert.ok(calls[0].includes('providers:manage'));
  assert.equal(calls[0][calls[0].indexOf('--ttl') + 1], '30m');
  assert.ok(calls[1].includes('revoke'));
  assert.equal(parseArgs(['--update-providers']).updateProviders, true);
});

test('temporary authentication is least-scope and revoked after success and failure', async () => {
  for (const shouldFail of [false, true]) {
    const calls = [];
    const options = parseArgs(['--dev'], {});
    const run = async (_options, args) => {
      calls.push(args);
      return JSON.stringify({ sessionId: 'temporary-session', token: 'fixture-secret' });
    };
    const result = withSession(options, async (token) => {
      assert.equal(token, 'fixture-secret');
      if (shouldFail) throw new Error('probe failed');
      return 42;
    }, { run });
    if (shouldFail) await assert.rejects(result, /probe failed/);
    else assert.equal(await result, 42);
    assert.deepEqual(calls[0].slice(calls[0].indexOf('--scope')), [
      '--scope', 'orchestration:read', '--ttl', '10m', '--label', 't3-bugfixes model refresh', '--json',
    ]);
    assert.ok(calls[1].includes('revoke'));
    assert.equal(calls[1].at(-1), 'temporary-session');
    assert.ok(!JSON.stringify(calls).includes('fixture-secret'));
  }
});

test('auth responses and failed revocation never expose a bearer token', async () => {
  const warnings = [];
  await assert.rejects(withSession({}, async () => {}, { run: async () => 'fixture-secret' }), /unsupported/);
  let count = 0;
  await withSession({}, async () => {}, { run: async () => {
    if (count++) throw new Error('fixture-secret');
    return JSON.stringify({ sessionId: 'temporary-session', token: 'fixture-secret' });
  }, warn: (line) => warnings.push(line) });
  assert.equal(warnings.length, 1);
  assert.ok(!warnings[0].includes('fixture-secret'));
});

class FakeSocket extends EventEmitter {
  static current;
  constructor(url) {
    super();
    FakeSocket.current = this;
    this.url = url;
    this.sent = [];
    this.readyState = 0;
    queueMicrotask(() => { this.readyState = 1; this.emit('open'); });
  }
  addEventListener(name, handler) { this.on(name, handler); }
  send(data) { this.sent.push(JSON.parse(data)); }
  close() { this.readyState = 3; this.emit('close'); }
  reply(data) { this.emit('message', { data: JSON.stringify(data) }); }
}

const mockFetch = async (_url, input) => {
  assert.equal(input.headers.Authorization, 'Bearer fixture-secret');
  assert.equal(input.redirect, 'error');
  return { ok: true, json: async () => ({ ticket: 'one-use-ticket' }) };
};

test('native RPC envelopes, batched responses and heartbeat use the T3 protocol', async () => {
  const client = await connect('http://127.0.0.1:1234', 'fixture-secret', { fetchFn: mockFetch, Socket: FakeSocket });
  const socket = FakeSocket.current;
  const url = new URL(socket.url);
  assert.equal(url.searchParams.get('wsTicket'), 'one-use-ticket');
  assert.equal(url.searchParams.get('orchestrationProtocol'), '2');
  assert.ok(!socket.url.includes('fixture-secret'));
  const pending = client.call('server.getConfig', {});
  assert.deepEqual(socket.sent[0], { _tag: 'Request', id: '1', tag: 'server.getConfig', payload: {}, headers: [] });
  socket.reply([{ _tag: 'Ping' }, { _tag: 'Exit', requestId: '1', exit: { _tag: 'Success', value: { providers: [] } } }]);
  assert.deepEqual(await pending, { providers: [] });
  assert.deepEqual(socket.sent[1], { _tag: 'Pong' });
  client.close();
});

test('RPC failures redact server details; authentication failures get actionable guidance', async () => {
  const client = await connect('http://127.0.0.1:1234', 'fixture-secret', { fetchFn: mockFetch, Socket: FakeSocket });
  let pending = client.call('server.refreshProviders', {});
  FakeSocket.current.reply({ _tag: 'Exit', requestId: '1', exit: { _tag: 'Failure', cause: [
    { _tag: 'Fail', error: { _tag: 'ProviderSetupError', detail: 'Sign in to the provider first.' } },
  ] } });
  await assert.rejects(pending, /fresh provider sign-in/);
  pending = client.call('server.refreshProviders', {});
  FakeSocket.current.reply({ _tag: 'Exit', requestId: '2', exit: { _tag: 'Failure', cause: [
    { _tag: 'Fail', error: { detail: 'fixture-secret' } },
  ] } });
  await assert.rejects(pending, (error) => !error.message.includes('fixture-secret'));
  client.close();
});

test('timeouts interrupt only their request and disconnections reject pending requests', async () => {
  const client = await connect('http://127.0.0.1:1234', 'fixture-secret', { fetchFn: mockFetch, Socket: FakeSocket });
  await assert.rejects(client.call('server.refreshProviders', {}, 5), /timed out/);
  assert.deepEqual(FakeSocket.current.sent.at(-1), { _tag: 'Interrupt', requestId: '1' });
  const pending = client.call('server.getConfig', {});
  client.close();
  await assert.rejects(pending, /closed/);
});

test('ticket HTTP failures and invalid RPC JSON fail without leaking response bodies', async () => {
  await assert.rejects(connect('http://127.0.0.1:1234', 'fixture-secret', { Socket: FakeSocket,
    fetchFn: async () => ({ ok: false, status: 401 }) }), /HTTP 401/);
  const client = await connect('http://127.0.0.1:1234', 'fixture-secret', { fetchFn: mockFetch, Socket: FakeSocket });
  const pending = client.call('server.getConfig', {});
  FakeSocket.current.emit('message', { data: 'fixture-secret' });
  await assert.rejects(pending, /Invalid T3 RPC response/);
});

test('runtime discovery uses loopback and --check preserves settings and cached bytes', async () => {
  const home = await mkdtemp(path.join(tmpdir(), 't3-models-test-'));
  try {
    const options = parseArgs(['--home-dir', home], {});
    await mkdir(options.stateDir);
    const state = { pid: process.pid, port: 1234, origin: 'https://untrusted.invalid' };
    const runtimePath = path.join(options.stateDir, 'server-runtime.json');
    const settingsPath = path.join(options.stateDir, 'settings.json');
    await writeFile(runtimePath, JSON.stringify(state));
    const settings = '{"providerInstances":{"one":{"driver":"new-provider"}}}\n';
    await writeFile(settingsPath, settings);
    assert.equal(await readRuntime(options), 'http://127.0.0.1:1234');
    await inspect(options, () => {});
    assert.equal(await readFile(settingsPath, 'utf8'), settings);
    state.port = 0;
    await writeFile(runtimePath, JSON.stringify(state));
    await assert.rejects(readRuntime(options), /Invalid/);
  } finally { await rm(home, { recursive: true, force: true }); }
});
