import { spawn } from 'node:child_process';
import { isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';

const packaged = fileURLToPath(new URL('../usage/omds-sidecar.pyz', import.meta.url));
const absolute = path => typeof path === 'string' && !path.includes('\0') && isAbsolute(path);

// One supervisor per plugin mount. A failure latches until an explicit off/on.
// 'running' requires the managed protocol's positive, post-lock handshake.
export function createUsageSupervisor({ sourceDir, stateDir, scriptPath = packaged,
  python = process.env.OMDS_PYTHON_PATH ?? 'python3', onWarning,
  spawnChild = spawn, graceMs = 2000, readyMs = 15000 } = {}) {
  let state = 'off';
  let current;
  let disposed = false;
  let generation = 0;
  let queue = Promise.resolve();

  function fail() {
    state = 'error';
    // Neither argv nor the child's output/errors may enter host logs.
    try { onWarning?.('Managed usage collector unavailable; toggle off and on to retry.'); } catch {}
  }

  async function start() {
    if (state !== 'off') return;
    if (![sourceDir, stateDir, scriptPath].every(absolute) || !(python === 'python3' || absolute(python))) {
      fail(); return;
    }
    state = 'starting';
    let child;
    try {
      child = spawnChild(python, ['-I', '-B', scriptPath, '--state', stateDir, 'watch', '--source', sourceDir, '--managed'], {
        shell: false, detached: false, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
        env: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
      });
    } catch { fail(); return; }

    let ready, closed;
    const started = new Promise(resolve => { ready = resolve; });
    const slot = { child, closed: new Promise(resolve => { closed = resolve; }) };
    current = slot;
    child.once('spawn', ready);
    // Read at most one short control line. Drain (never collect or log) the rest.
    let prefix = '';
    function rejectHello() {
      child.stdout.off('data', hello);
      clearTimeout(deadline);
      void enqueue(async () => {
        if (current !== slot) return;
        await stop();
        if (!disposed) fail();
      });
    }
    function hello(chunk) {
      const end = chunk.indexOf(10);
      const len = end === -1 ? chunk.length : end;
      if (prefix.length + len > 64) return rejectHello();
      prefix += chunk.toString('latin1', 0, len);
      if (end === -1) return;
      try {
        const msg = JSON.parse(prefix);
        if (msg?.ready !== true || Object.keys(msg).length !== 1) return rejectHello();
      } catch { return rejectHello(); }
      clearTimeout(deadline);
      child.stdout.off('data', hello);
      if (state === 'starting') state = 'running';
    }
    const deadline = setTimeout(rejectHello, readyMs);
    child.stdout.on('data', hello);
    child.stdout.on('error', rejectHello);
    child.stdin.on('error', rejectHello);
    // 'error' may also mean a failed kill, NOT termination. Node emits close
    // even for ENOENT. Release ownership only on close, never on error/kill.
    child.on('error', () => {});
    child.once('close', () => {
      clearTimeout(deadline);
      child.stdout.off('data', hello);
      current = undefined;
      if (state !== 'stopping') fail();
      ready(); closed();
    });
    await started;
  }

  async function stop() {
    if (current) {
      const { child, closed } = current;
      state = 'stopping';
      // EOF also fires if the host dies without running disposal handlers.
      child.stdin?.destroy();
      child.kill('SIGTERM');
      const timer = setTimeout(() => child.kill('SIGKILL'), graceMs);
      try { await closed; } finally { clearTimeout(timer); }
    }
    state = 'off';
  }

  function enqueue(fn) {
    const next = queue.then(fn);
    queue = next.catch(() => {});
    return next;
  }

  return {
    status: () => state === 'error' ? { status: state, reason: 'collector-unavailable' } : { status: state },
    setEnabled(enabled) {
      if (disposed) return queue;
      // A later disable invalidates even starts still waiting on a prior stop.
      if (enabled !== true) { generation++; return enqueue(stop); }
      const epoch = generation;
      return enqueue(() => { if (!disposed && generation === epoch) return start(); });
    },
    dispose() {
      if (disposed) return queue;
      disposed = true;
      return enqueue(stop);
    },
  };
}
