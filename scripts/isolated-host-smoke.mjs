// node scripts/isolated-host-smoke.mjs [absolute npm host installation directory]
// Install the release-shaped tarball offline; no external model request or real profile.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const file = fileURLToPath(import.meta.url);
const root = path.dirname(path.dirname(file));
const id = 'oh-my-dsh-slim';

const provider = 'smoke-local';
const routes = { parent: 'parent-model', quick: 'quick-model', deep: 'deep-model', review: 'review-model' };
const answer = 'SMOKE_CHILD_TERMINAL_FIXTURE';

// The authorizing event belongs to this fresh test Session. No real provider,
// per-user credentials, localhost listener, or external model is involved.
async function runRoutedTurn(ctx, registry, scopeOf, LlmAdapter) {
  const dispatch = [], admissions = [];
  const observe = ctx.on('system-prompt/assemble', async (_assembly, context, next) => {
    if (context.agent?.session.header.origin === 'subagent') admissions.push([...context.toolSet.view(context.scope).keys()].sort());
    return next();
  });
  class LocalAdapter extends LlmAdapter {
    async listModels() { return Object.values(routes).map(id => ({ provider, id, name: id })); }
    async *stream(request) {
      dispatch.push(request.model);
      const text = request.model === routes.review ? 'PASS' : answer + ':' + request.model;
      yield { type: 'block-start', index: 0, blockType: 'text' };
      yield { type: 'text-delta', index: 0, text };
      yield { type: 'block-end', index: 0, block: { type: 'text', text } };
      yield { type: 'usage', usage: { inputTokens: 12, outputTokens: 4, totalTokens: 16 } };
      yield { type: 'finish', reason: { kind: 'stop' } };
    }
  }
  const registration = ctx.get('llm').registerAdapter([provider], new LocalAdapter());
  const handle = await ctx.get('agents').create({ sessionId: 'offline-smoke-parent',
    agentOptions: { provider, model: routes.parent }, meta: { cwd: process.cwd(), agentPreset: id },
    setup: async agentCtx => { await registry.mount(agentCtx, id); } });
  let toolSet;
  try {
    const agent = handle.agent;
    agent.session.append('subagent/model-selection-policy', { allowedModels: [routes.quick, routes.deep, routes.review].map(model => ({ provider, model })) });
    const signal = AbortSignal.timeout(25000);
    const tools = agent.ctx.get('tools');
    toolSet = await tools.resolve({ agent, modelSelection: { provider, model: routes.parent }, signal });
    const tool = tools.executable('slim_run_plan', scopeOf(agent.ctx), toolSet);
    assert.ok(tool, 'routed plan tool missing from parent');
    const tasks = ['quick', 'deep'].map((category, i) => ({ id: category, role: 'fixer', category, risk: 'low',
      goal: 'Reply with the fixture marker; do not edit files', acceptance: 'Fixture marker returned',
      writeScope: ['fixture'], dependencies: i ? ['quick'] : [] }));
    const result = await tool.execute({ tasks }, { agent, signal, toolSet });
    const report = JSON.parse(result);
    for (const task of report.tasks) {
      assert.equal(task.status, 'completed', result);
      assert.equal(task.result, answer + ':' + routes[task.id]);
      assert.equal(task.verified, true);
    }
    // Read the durable evidence independently of the compact model-facing report.
    const ledger = agent.session.ownEvents().filter(e => e.type === 'plugin:oh-my-dsh-slim/task-ledger-v1' &&
      e.data.parentTaskId === report.planId && e.data.phase === 'worker' && e.data.status === 'completed');
    const latest = new Map(ledger.map(e => [e.data.attemptId, e.data]));
    const calls = [...latest.values()].flatMap(row => row.measurement.calls);
    assert.equal(calls.length, 4);
    assert.ok(calls.every(call => call.totalTokens === 16 && call.inputTokens === 12 && call.outputTokens === 4));
    assert.deepEqual(dispatch, [routes.quick, routes.review, routes.deep, routes.review]);
    const reader = ['glob', 'grep', 'read'], writer = ['bash', 'edit', ...reader, 'write'];
    assert.deepEqual(admissions, [writer, reader, writer, reader]);
    console.log('ISOLATED_ROUTED_TURN_PASS ' + JSON.stringify({ parent: routes.parent, dispatched: dispatch, verified: report.tasks.length, writerTools: writer, reviewerTools: reader, measuredTokens: calls.reduce((sum, call) => sum + call.totalTokens, 0) }));
  } finally { toolSet?.dispose(); await handle.dispose(); registration(); observe(); }
}

async function smoke(anchor, profile, routed, restore=false) {
  process.argv[1] = anchor; // The preset bridge resolves modules against the running CLI.
  const requireHost = createRequire(anchor);
  const fromHost = name => import(pathToFileURL(requireHost.resolve(name)).href);
  const { boot, readProfilePatches } = await fromHost('@deepseek-ai/dsh-app-boot');
  const { createScope, scopeOf } = await fromHost('@deepseek-ai/dsh-scope');
  const home = process.env.DSH_HOME;
  assert.ok(home && fs.realpathSync(home) === fs.realpathSync(os.homedir()) &&
    path.basename(path.dirname(home)).startsWith('omds-install-') &&
    fs.realpathSync(path.join(home, 'profiles', 'smoke')) === fs.realpathSync(profile), 'scratch profile required');
  if (routed) {
    process.env.OH_MY_DSH_SLIM_CONFIG = path.join(profile, 'routing.json');
    fs.writeFileSync(process.env.OH_MY_DSH_SLIM_CONFIG, JSON.stringify({ routing: {
      enabled: true, mode: 'Balanced',
      profiles: Object.fromEntries(['quick','deep','review'].map(key => [key, { provider, model: routes[key], tier: key === 'quick' ? 'Economy' : 'Frontier' }])),
      roles: { fixer: { defaultCategory: 'quick', allowedCategories: ['quick','deep'] }, oracle: { defaultCategory: 'review', allowedCategories: ['review'] } },
      categories: Object.fromEntries(['quick','deep','review'].map(key => [key, { Economy: key, Balanced: key, Frontier: key }])),
    } }));
  }
  const config = path.join(profile, 'smoke.yml');
  const profileContext = { name: 'smoke', home, dir: profile, installAnchor: anchor,
    patchPath: path.join(profile, 'cordis.patch.yml'), startedBundles: [], telemetryDisabledEnv: '1',
    bundles: ['@deepseek-ai/dsh-base', id], overlays: [] };
  fs.writeFileSync(config, '[]');
  if (!restore) fs.writeFileSync(profileContext.patchPath, [
    '- id: hmr', '  disabled: true', '- id: session-title-llm', '  disabled: true',
    '- id: session-query-sqlite', '  disabled: true', '- insert:',
    '    - id: agent-preset-registry', '      name: "@deepseek-ai/dsh-agent-preset-registry"', '      config:', '        default: ' + id,
  ].join('\n'));
  const patches = readProfilePatches('dsh', profileContext);
  const profileAnchor = pathToFileURL(path.join(profile, 'package.json')).href;
  const ctx = await boot('dsh', config, patches, c => c.provide('profileContext', profileContext), profileAnchor);
  try {
    const registry = ctx.get('agentPresets');
    const resolved = await registry.resolve(id);
    assert.equal(resolved.broken, undefined, resolved.broken);
    const scope = createScope(ctx, Symbol('isolated-smoke'));
    try {
      assert.equal((await registry.mount(scope.ctx, id)).id, id);
      assert.equal(registry.composedPreset(scope.ctx), id);
      const names = [...scope.ctx.get('tools').view(scopeOf(scope.ctx)).restrictableNames];
      assert.equal(names.includes('slim_run_plan'), routed, 'routed tool must be opt-in');
      assert.ok(names.includes('subagent_oracle'), 'mounted tool set lacks subagent_oracle');
      console.log('ISOLATED_HOST_SMOKE_PASS ' + JSON.stringify({ host: requireHost('@deepseek-ai/dsh/package.json').version,
        installed: createRequire(profileAnchor)(id + '/package.json').version, mounted: id, roleTool: 'subagent_oracle', routing: routed, toolCount: names.length }));
    } finally { await scope.dispose(); }
    const { LlmAdapter } = await fromHost('@deepseek-ai/dsh-llm');
    if (routed && !restore) await runRoutedTurn(ctx, registry, scopeOf, LlmAdapter);
    if (routed && process.env.OMDS_TOGGLE_SMOKE === '1') {
      const settings = ctx.get('settings');
      const row = () => settings.describe().find(r=>r.ns === id);
      const set = value => settings.mutate(id,[{op:'set',path:['usageCollection'],value}],row().revision);
      const dir = path.join(profile,'omds-usage','default');
      const busy = () => fs.existsSync(path.join(dir,'collector.lock')) && execFileSync('python3',['-c',
        `import fcntl,sys
f=open(sys.argv[1])
try: fcntl.flock(f,fcntl.LOCK_EX|fcntl.LOCK_NB);print(0)
except BlockingIOError: print(1)`,path.join(dir,'collector.lock')],{encoding:'utf8'}).trim()==='1';
      async function until(fn) { const until=Date.now()+8000; while(!fn()) {if(Date.now()>until) throw Error('managed collector did not reach expected state'); await new Promise(r=>setTimeout(r,75));} }
      if (restore) {
        assert.equal(row()?.value.usageCollection,true); await until(busy);
        await set(false); await until(()=>!busy());
        console.log('ISOLATED_USAGE_RESTORE_PASS: persisted switch restarted collector automatically'); return;
      }
      assert.notEqual(row()?.value.usageCollection,true); assert.equal(fs.existsSync(dir),false);
      await set(true); await until(()=>busy() && fs.existsSync(path.join(dir,'usage.sqlite3')));
      await set(false); await until(()=>!busy()); assert.ok(fs.existsSync(path.join(dir,'usage.sqlite3')));
      await set(true); await until(busy);
      console.log('ISOLATED_USAGE_TOGGLE_PASS: off by default, native enable/disable/re-enable controls real Python process');
    }
  } finally { await ctx.fiber.dispose(); }
}

if (process.argv[2] === '--worker') {
  await smoke(process.argv[3], process.cwd(), process.argv[4] !== 'default', process.argv[4] === 'restore');
  process.exit(0);
} else {
  const host = path.resolve(process.argv[2] ?? path.join(os.homedir(), '.local/dsh-superagent'));
  const hostModules = path.join(host, 'node_modules');
  const anchor = fs.realpathSync(path.join(hostModules, '@deepseek-ai/dsh/lib/bin.js'));
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'omds-install-')));
  try {
    const home = path.join(scratch, 'home');
    const profile = path.join(home, 'profiles', 'smoke');
    const stage = path.join(scratch, 'package');
    fs.mkdirSync(profile, { recursive: true });
    const env = { PATH: process.env.PATH, HOME: home, DSH_HOME: home, DSH_TELEMETRY_DISABLED: '1', npm_config_cache: path.join(scratch, 'cache'), npm_config_offline: 'true' };
    if (process.env.OMDS_TOGGLE_SMOKE === '1') env.OMDS_TOGGLE_SMOKE = '1';
    fs.cpSync(path.join(root, 'npm-package'), stage, { recursive: true, filter: src => path.basename(src) !== 'node_modules' });
    for (const doc of ['README.md', 'CHANGELOG.md']) fs.copyFileSync(path.join(root, doc), path.join(stage, doc));
    const npm = (args, cwd) => execFileSync('npm', args, { cwd, env, encoding: 'utf8', timeout: 60000 });
    const artifact = process.env.OMDS_SMOKE_TARBALL ? fs.realpathSync(process.env.OMDS_SMOKE_TARBALL)
      : path.join(scratch, JSON.parse(npm(['pack', '--ignore-scripts', '--json', '--pack-destination', scratch], stage))[0].filename);
    fs.writeFileSync(path.join(profile, 'package.json'), JSON.stringify({ name: 'omds-smoke', private: true, dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', id] } } }));
    npm(['install', '--ignore-scripts', '--legacy-peer-deps', '--no-audit', '--no-fund', artifact], profile);
    fs.symlinkSync(path.join(hostModules, '@deepseek-ai'), path.join(profile, 'node_modules/@deepseek-ai'), 'dir');
    for (const mode of ['default', 'routed', ...(env.OMDS_TOGGLE_SMOKE ? ['restore'] : [])]) execFileSync(process.execPath, ['--expose-internals', file, '--worker', anchor, mode], { env, cwd: profile, stdio: 'inherit', timeout: 90000 });
    // Opt-in integration test: collect only the synthetic fixture logs, never real HOME.
    if (process.env.OMDS_SIDECAR_SMOKE === '1') {
      const cli = (args) => JSON.parse(execFileSync('python3', [path.join(root,'dist/omds-sidecar.pyz'),
        '--state',path.join(scratch,'analytics'),...args], {env,cwd:scratch,encoding:'utf8',timeout:30000}));
      cli(['collect','--source',path.join(home,'sessions'),'--backfill']);
      const report = cli(['report']);
      assert.equal(report.routed.plans, 1);
      assert.equal(report.ordinary.tokens.total_tokens.total,64);
      assert.equal(report.routed.byCategoryModel.reduce((sum,r)=>sum+(r.tokens.total_tokens.knownSum??0),0),64);
      const key = report.recentPlans[0].planKey;
      cli(['feedback',key,'rework']);
      cli(['collect','--source',path.join(home,'sessions'),'--backfill']);
      const replay = cli(['report']);
      assert.equal(replay.routed.planHumanFeedback.rework,1);
      assert.equal(replay.routed.planVerifier.pass,1);
      assert.equal(replay.ordinary.calls,4);
      console.log('ISOLATED_SIDECAR_PASS: 4 calls / 64 tokens in overlapping views; replay idempotent; independent human label');
    }
  } finally { fs.rmSync(scratch, { recursive: true, force: true }); }
}
