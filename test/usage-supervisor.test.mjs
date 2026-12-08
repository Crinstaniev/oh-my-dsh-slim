import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { spawn } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { setImmediate as tick } from 'node:timers/promises';
import { createUsageSupervisor } from '../npm-package/lib/usage-supervisor.js';

const paths = { sourceDir: '/profile/session files;echo', stateDir: '/private/state', scriptPath: '/package/collector.pyz' };
const failure = { status: 'error', reason: 'collector-unavailable' };
function fixture(extra = {}) {
  const calls = [], children = [], warnings = [];
  const s = createUsageSupervisor({ ...paths, python: 'python3', onWarning: msg => warnings.push(msg), spawnChild(...args) {
    calls.push(args);
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), signals: [],
      kill(signal) { this.signals.push(signal); this.emit('signal', signal); return true; } });
    children.push(child);
    queueMicrotask(() => child.emit('spawn'));
    return child;
  }, ...extra });
  return { s, calls, children, warnings };
}

test('only literal opt-in spawns; every activation uses managed mode and explicit paths', async () => {
  const { s, calls, children } = fixture();
  for (const x of [undefined, null, 'true', 1, {}]) await s.setEnabled(x);
  assert.deepEqual(s.status(), { status: 'off' });
  assert.equal(calls.length, 0);
  await Promise.all([s.setEnabled(true), s.setEnabled(true)]);
  assert.deepEqual(s.status(), { status: 'starting' });
  const [python, argv, options] = calls[0];
  assert.equal(python, 'python3');
  assert.deepEqual(argv, ['-I', '-B', paths.scriptPath, '--state', paths.stateDir, 'watch', '--source', paths.sourceDir, '--managed']);
  assert.deepEqual(Object.keys(options.env), ['PATH']);
  assert.deepEqual(options.stdio, ['pipe', 'pipe', 'ignore']);
  assert.equal(options.shell, false);
  children[0].stdout.write('{"rea'); children[0].stdout.write('dy": true}\nprivate');
  assert.deepEqual(s.status(), { status: 'running' });
  const stop = s.setEnabled(false), restart = s.setEnabled(true);
  await tick();
  assert.equal(calls.length, 1);
  assert.deepEqual(children[0].signals, ['SIGTERM']);
  assert.equal(children[0].stdin.destroyed, true);
  assert.deepEqual(s.status(), { status: 'stopping' });
  children[0].emit('close'); await stop; await restart;
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1], calls[0]);
  children[1].emit('close'); await s.dispose();
});

test('dispose cancels queued starts, escalates to KILL and waits for close, not kill/error/exit', async () => {
  const { s, calls, children } = fixture({ graceMs: 5 });
  await s.setEnabled(true);
  const c = children[0];
  const done = s.dispose();
  let settled = false; done.then(() => settled = true);
  await once(c, 'signal');
  assert.deepEqual(c.signals, ['SIGTERM']);
  c.emit('error', Error('private'));
  await once(c, 'signal');
  c.emit('exit'); await tick();
  assert.equal(settled, false);
  assert.deepEqual(c.signals, ['SIGTERM', 'SIGKILL']);
  c.emit('close'); await Promise.all([done, s.dispose(), s.setEnabled(true)]);
  assert.deepEqual(s.status(), { status: 'off' }); assert.equal(calls.length, 1);
  const fresh = fixture(); await Promise.all([fresh.s.setEnabled(true), fresh.s.dispose()]);
  assert.equal(fresh.calls.length, 0);
});

test('real child pipe stays open until disable, which returns after the process exits', async t => {
  let child, firstOutput;
  const s = createUsageSupervisor({ ...paths, python: 'python3', spawnChild(_exe, _argv, options) {
    child = spawn(process.execPath, ['-e', `
      process.on('SIGTERM', () => {});
      process.stdin.resume();
      process.stdin.on('end', () => { process.exitCode = 42; });
      console.log('{"ready":true}');
    `], options);
    firstOutput = once(child.stdout, 'data');
    return child;
  } });
  t.after(() => s.dispose());
  await s.setEnabled(true);
  await firstOutput;
  assert.deepEqual(s.status(), { status: 'running' });
  await s.setEnabled(false);
  assert.deepEqual(s.status(), { status: 'off' });
  assert.equal(child.exitCode, 42); // fixture ignored TERM: stdin EOF performed shutdown
});

test('unexpected exit latches failure, never restarts until off/on', async () => {
  const { s, calls, children, warnings } = fixture(); await s.setEnabled(true);
  children[0].emit('close', 1); await s.setEnabled(true);
  assert.deepEqual(s.status(), failure); assert.equal(calls.length, 1);
  await s.setEnabled(false); await s.setEnabled(true);
  assert.equal(calls.length, 2); assert.equal(warnings.length, 1);
  children[1].emit('close'); await s.dispose();
});

test('missing inputs, synchronous spawn errors and real ENOENT are safe failures', async () => {
  for (const extra of [{ python: './untrusted' }, { sourceDir: undefined }, { stateDir: '' }, { scriptPath: null }, { spawnChild() { throw Error('secret'); } }]) {
    const { s, warnings, calls } = fixture(extra); await s.setEnabled(true); await s.setEnabled(true);
    assert.equal(calls.length, 0); assert.deepEqual(s.status(), failure);
    assert.equal(warnings.length, 1); assert.doesNotMatch(warnings[0], /secret|untrusted/); await s.dispose();
  }
  const s = createUsageSupervisor({ ...paths, python: '/nonexistent/omds-python' });
  await s.setEnabled(true); assert.deepEqual(s.status(), failure); await s.dispose();
});

test('invalid, oversized, and missing readiness line terminate and latch without leaking data', async () => {
  for (const data of ['secret-record\n', '{"ready":true,"other":"secret"}\n', 'X'.repeat(1024), null]) {
    const { s, children, warnings } = fixture({ readyMs: 20 }); await s.setEnabled(true);
    const c = children[0], signaled = once(c, 'signal'); if (data) c.stdout.write(data);
    await signaled; assert.deepEqual(s.status(), { status: 'stopping' });
    c.emit('close'); await tick(); assert.deepEqual(s.status(), failure);
    assert.equal(warnings.length, 1); assert.doesNotMatch(warnings[0], /secret|XXXX/); await s.dispose();
  }
});
