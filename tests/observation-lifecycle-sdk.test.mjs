/** Actual Pi lifecycle/queues with scripted responses: no provider/network requests. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { extensionDir, findPiInstall, siblingExtensionDir } from './helpers.mjs';

const { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } =
  await import(pathToFileURL(findPiInstall().piCodingAgent).href);
const monitorPath = path.join(siblingExtensionDir('pi-cc-monitor'), 'index.ts');
const hasMonitor = fs.existsSync(monitorPath);
const callBlock = (name, id, args) => ({ type: 'toolCall', name, id, arguments: args });
const outcomeEntries = session => session.sessionManager.getBranch().filter(entry => entry.type === 'custom_message' && entry.customType === 'pi-cc-loop-outcome');
const queuedOutcomes = session => session.agent.peekQueuedMessages().filter(message => message.customType === 'pi-cc-loop-outcome');
function deferred() { let resolve; const promise = new Promise(value => { resolve = value; }); return { promise, resolve }; }
async function until(predicate, timeout = 6000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { if (await predicate()) return; await new Promise(resolve => setTimeout(resolve, 10)); }
  throw new Error('SDK lifecycle fixture did not reach its expected state');
}
function response(model, content, reason) {
  return { role: 'assistant', api: model.api, provider: model.provider, model: model.id, content,
    stopReason: reason ?? (content.some(block => block.type === 'toolCall') ? 'toolUse' : 'stop'), timestamp: Date.now(),
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
}
function stream(model, content, options, { blocked, during } = {}) {
  let message = response(model, content);
  return {
    async *[Symbol.asyncIterator]() {
      yield { type: 'start', partial: { ...message, content: [], stopReason: 'pending' } };
      await during?.();
      if (blocked) {
        assert.ok(options.signal); blocked.resolve();
        if (!options.signal.aborted) await new Promise(resolve => options.signal.addEventListener('abort', resolve, { once: true }));
        message = response(model, [], 'aborted'); message.errorMessage = 'fixture abort';
      }
      yield { type: 'done', reason: message.stopReason, message };
    }, async result() { return message; },
  };
}
async function setup(t, name, withMonitor = false, { monitorFirst = false, scanMs = 600000, beforeReload, lateResources } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'loop-observation-sdk-')), cwd = path.join(root, 'project'), agentDir = path.join(root, 'agent');
  fs.mkdirSync(cwd); fs.mkdirSync(agentDir);
  process.env.PI_CODING_AGENT_DIR = agentDir; process.env.PI_CC_CONFIG_FILE = path.join(agentDir, 'fixture-settings.json');
  process.env.PI_LOOP_SCAN_MS = String(scanMs); process.env.PI_LOOP_DURABLE_SYNC_MS = '0';
  const model = { id: 'scripted', name: 'scripted', api: 'openai-completions', provider: 'loop-regression-' + name,
    baseUrl: 'http://127.0.0.1:1', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 1024 };
  const settingsManager = SettingsManager.inMemory({ cacheWarming: 'off', compaction: { enabled: false }, retry: { enabled: false } });
  const modelRuntime = await ModelRuntime.create({ authPath: path.join(agentDir, 'auth.json'), modelsPath: null, refreshOnCreate: false });
  modelRuntime.registerProvider(model.provider, { api: model.api, baseUrl: model.baseUrl, apiKey: 'offline-fixture', models: [model],
    streamSimple() { throw new Error('Network/provider calls forbidden in SDK regression'); } });
  const bindings = [];
  const paths = [path.join(extensionDir, 'index.ts'), ...(withMonitor ? [monitorPath] : [])];
  if (monitorFirst) paths.reverse();
  const loader = new DefaultResourceLoader({ cwd, agentDir, settingsManager,
    extensionFactories: [
      pi => { pi.events.on('loop:bind-observation', request => bindings.push(request)); },
      ...(beforeReload ? [{ name: 'early-reload-fixture', factory(pi) {
        pi.on('session_shutdown', event => event.reason === 'reload' ? beforeReload() : undefined);
      } }] : []),
      ...(lateResources ? [pi => {
        pi.on('resources_discover', event => event.reason === 'reload' ? lateResources() : undefined);
      }] : []),
    ],
    extensionsOverride: beforeReload ? base => {
      const early = base.extensions.find(ext => ext.path === '<inline:early-reload-fixture>');
      assert.ok(early, 'the asynchronous shutdown fixture must run before either package');
      return { ...base, extensions: [early, ...base.extensions.filter(ext => ext !== early)] };
    } : undefined,
    additionalExtensionPaths: paths,
    noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true });
  await loader.reload(); assert.deepEqual(loader.getExtensions().errors, []);
  const { session } = await createAgentSession({ cwd, agentDir, model, modelRuntime, thinkingLevel: 'off', settingsManager,
    resourceLoader: loader, sessionManager: SessionManager.inMemory(cwd), noTools: true });
  const errors = [], events = [];
  await session.bindExtensions({ mode: 'print', onError: error => errors.push(error) });
  session.subscribe(event => events.push(event.type));
  t.after(async () => {
    try {
      session.clearQueue(); await session.abort();
      await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
    } finally { session.dispose(); modelRuntime.unregisterProvider(model.provider); fs.rmSync(root, { recursive: true, force: true }); }
  });
  return { session, cwd, model, errors, events, bindings, paths,
    async call(name, args, id = 'inspect') {
      return session.extensionRunner.getToolDefinition(name).execute(id, args, undefined, undefined, session.extensionRunner.createContext());
    } };
}

test('Esc before the first wakeup arm stops the initial observation without recreating the loop', { skip: !hasMonitor }, async t => {
  const f = await setup(t, 'initial-esc', true), task = 'observe the existing initial run', file = path.join(f.cwd, 'external.log');
  fs.writeFileSync(file, '');
  const blocked = deferred(), requests = [];
  f.session.agent.streamFunction = async (_model, context, options) => {
    const index = requests.length; requests.push(structuredClone(context.messages));
    assert.ok(index < 2, 'no provider request may be restarted by a cancelled initial observation');
    return index === 0
      ? stream(f.model, [callBlock('Monitor', 'attach', { source: { kind: 'file', stdout: file, from: 'now' }, description: 'initial observation', persistent: true, loopPrompt: task })], options)
      : stream(f.model, [{ type: 'text', text: 'before the first wakeup arm' }], options, { blocked });
  };
  await f.session.prompt('/loop ' + task); await blocked.promise;
  assert.deepEqual((await f.call('cron_list', {})).details.jobs, []);
  f.session.clearQueue(); await f.session.abort();
  await until(async () => (await f.call('monitor_list', {})).details.monitors.every(record => record.status === 'stopped'));
  const monitors = (await f.call('monitor_list', {})).details.monitors;
  assert.equal(monitors.length, 1); assert.equal(monitors[0].resourceActive, undefined);
  assert.ok(fs.existsSync(file), 'only the observation is stopped, not its external source');
  fs.appendFileSync(file, 'AFTER ESC\n'); await new Promise(resolve => setTimeout(resolve, 350));
  assert.equal(requests.length, 2); assert.deepEqual((await f.call('cron_list', {})).details.jobs, []);
  assert.equal(outcomeEntries(f.session).length, 0, 'Esc cancellation stays silent and does not restart a reply');
  assert.deepEqual(f.errors, []);
});

for (const clearQueue of [true, false]) test(`${clearQueue ? 'TUI clearQueue' : 'RPC abort'} preserves a stopped Loop outcome without restarting`, async t => {
  const f = await setup(t, clearQueue ? 'outcome-clear' : 'outcome-abort'), task = 'watch the outcome';
  const blocked = deferred(), requests = [];
  f.session.agent.streamFunction = async (_model, context, options) => {
    const index = requests.length; requests.push(structuredClone(context.messages));
    assert.ok(index < 3, 'no extra run after aborted settlement');
    if (index === 0) return stream(f.model, [callBlock('schedule_wakeup', 'arm', { delaySeconds: 1200, reason: 'fixture fallback', prompt: task })], options);
    if (index === 1) return stream(f.model, [{ type: 'text', text: 'unrelated analysis' }], options, { blocked });
    assert.ok(context.messages.some(message => message.customType === 'pi-cc-loop-outcome'));
    return stream(f.model, [{ type: 'text', text: 'normal conversation after the abort' }], options);
  };
  await f.session.prompt('Arm a self-paced fixture');
  const chain = (await f.call('cron_list', {})).details.jobs[0]; assert.ok(chain);
  const longRun = f.session.prompt('Unrelated work'); await blocked.promise;
  await f.call('cron_delete', { id: chain.id }, 'panel-stop');
  assert.deepEqual(queuedOutcomes(f.session), [], 'outcomes must wait outside Pi\'s clearable follow-up queue');
  assert.equal(outcomeEntries(f.session).length, 0, 'the active response must not be split');
  if (clearQueue) f.session.clearQueue();
  await f.session.abort(); await longRun;
  assert.equal(outcomeEntries(f.session).length, 1); assert.equal(requests.length, 2);
  assert.equal(outcomeEntries(f.session)[0].details.jobId, chain.id);
  assert.equal(f.session.isIdle, true); assert.deepEqual(queuedOutcomes(f.session), []);
  await f.session.prompt('Continue normal conversation');
  assert.equal(requests.length, 3); assert.equal(outcomeEntries(f.session).length, 1);
  assert.deepEqual((await f.call('cron_list', {})).details.jobs, []); assert.deepEqual(f.errors, []);
});

for (const count of [1, 2]) test(`${count} Loop outcomes at a streamed-text boundary request one continuation`, async t => {
  const f = await setup(t, 'boundary-' + count), requests = [], chains = [];
  f.session.agent.streamFunction = async (_model, context, options) => {
    const index = requests.length; requests.push(structuredClone(context.messages));
    assert.ok(index < count + 2, 'a boundary must not create duplicate continuation requests');
    if (index < count) return stream(f.model, [callBlock('schedule_wakeup', 'arm-' + index, { delaySeconds: 1200, reason: 'fixture fallback', prompt: 'task ' + index })], options);
    if (index === count) return stream(f.model, [{ type: 'text', text: 'the unrelated response finishes first' }], options, {
      async during() {
        for (const chain of chains) await f.call('cron_delete', { id: chain.id }, 'stop-' + chain.id);
        assert.equal(outcomeEntries(f.session).length, 0);
        assert.deepEqual(queuedOutcomes(f.session), []);
      },
    });
    assert.equal(outcomeEntries(f.session).length, count);
    assert.equal(context.messages.filter(message => message.customType === 'pi-cc-loop-outcome').length, count);
    return stream(f.model, [{ type: 'text', text: 'incorporated the stopped outcomes' }], options);
  };
  for (let index = 0; index < count; index++) await f.session.prompt('Arm task ' + index);
  chains.push(...(await f.call('cron_list', {})).details.jobs);
  await f.session.prompt('Continue independent work');
  assert.equal(requests.length, count + 2);
  assert.equal(f.events.filter(type => type === 'agent_start').length, count + 1, 'continuation stays in the original run');
  assert.equal(f.events.filter(type => type === 'agent_settled').length, count + 1);
  const branch = f.session.sessionManager.getBranch();
  const independent = branch.findIndex(entry => entry.type === 'message' && entry.message.role === 'assistant' && entry.message.content.some(block => block.type === 'text' && block.text === 'the unrelated response finishes first'));
  const firstOutcome = branch.findIndex(entry => entry.type === 'custom_message' && entry.customType === 'pi-cc-loop-outcome');
  assert.ok(independent >= 0 && firstOutcome > independent);
  assert.equal(f.session.isIdle, true); assert.deepEqual(f.errors, []);
});

test('SDK initial bindings and the first wakeup share one stable identity despite rewording', { skip: !hasMonitor }, async t => {
  const f = await setup(t, 'stable-initial', true), requests = [], task = 'original activity';
  const files = [path.join(f.cwd, 'first.log'), path.join(f.cwd, 'second.log')];
  for (const file of files) fs.writeFileSync(file, '');
  f.session.agent.streamFunction = async (_model, context, options) => {
    const index = requests.length; requests.push(structuredClone(context.messages));
    assert.ok(index < 3, 'the standalone wakeup ends the initial run');
    return stream(f.model, [index < 2
      ? callBlock('Monitor', 'attach-' + index, { source: { kind: 'file', stdout: files[index], from: 'now' },
          description: 'stable activity observation', persistent: true, notify: { output: 'none' }, loopPrompt: index ? 'reworded activity' : task })
      : callBlock('schedule_wakeup', 'arm', { delaySeconds: 1200, reason: 'fixture fallback', prompt: 'final activity wording' })], options);
  };
  await f.session.prompt('/loop ' + task); await f.session.waitForIdle();
  const jobs = (await f.call('cron_list', {})).details.jobs;
  assert.equal(jobs.length, 1); assert.equal(requests.length, 3);
  assert.equal(f.bindings.length, 2);
  assert.equal(f.bindings[0].observationGroup, jobs[0].id);
  assert.equal(f.bindings[1].observationGroup, jobs[0].id);
  const monitors = (await f.call('monitor_list', {})).details.monitors;
  assert.equal(monitors.length, 2);
  for (const record of [...jobs, ...monitors]) {
    assert.equal(Object.hasOwn(record, 'activityId'), false, 'activity metadata stays out of public tool snapshots');
    assert.equal(Object.hasOwn(record, 'loopObservationGroup'), false);
  }
  assert.deepEqual(f.errors, []);
});

test('SDK independent observations carry explicit no-affinity metadata and cannot stop another Loop', { skip: !hasMonitor }, async t => {
  const f = await setup(t, 'explicit-unbound', true), requests = [], task = 'other activity';
  const ownFile = path.join(f.cwd, 'owned.log'), independentFile = path.join(f.cwd, 'independent.log');
  fs.writeFileSync(ownFile, ''); fs.writeFileSync(independentFile, '');
  f.session.agent.streamFunction = async (_model, context, options) => {
    const index = requests.length; requests.push(structuredClone(context.messages));
    assert.ok(index < 4, 'an independent observation must not restart or retire an unrelated Loop');
    if (index === 0) return stream(f.model, [callBlock('Monitor', 'owned', { source: { kind: 'file', stdout: ownFile, from: 'now' }, description: 'owned', persistent: true, loopPrompt: task })], options);
    if (index === 1) return stream(f.model, [callBlock('schedule_wakeup', 'arm', { delaySeconds: 1200, reason: 'fixture fallback', prompt: task })], options);
    if (index === 2) return stream(f.model, [callBlock('schedule_wakeup', 'stop-unbound', { stop: true })], options);
    return stream(f.model, [{ type: 'text', text: 'independent fact acknowledged' }], options);
  };
  await f.session.prompt('/loop ' + task); await f.session.waitForIdle();
  const first = (await f.call('cron_list', {})).details.jobs[0];
  const independent = await f.call('Monitor', { source: { kind: 'file', stdout: independentFile, from: 'now' }, description: 'independent', persistent: true });
  fs.appendFileSync(independentFile, 'READY\n');
  await until(() => requests.length === 4); await f.session.waitForIdle();
  assert.deepEqual((await f.call('cron_list', {})).details.jobs.map(job => job.id), [first.id]);
  const event = f.session.sessionManager.getBranch().find(entry => entry.type === 'custom_message' && entry.customType === 'Monitor' && entry.details?.monitorId === independent.details.taskId);
  assert.equal(event?.details.loopObservationGroup, null, 'new unbound events cannot be mistaken for legacy text-only bindings');
  assert.deepEqual(f.errors, []);
});

test('SDK same-prompt activities remain separate and only the survivor reacts to output', { skip: !hasMonitor }, async t => {
  const f = await setup(t, 'stable-same-prompt', true), requests = [], task = 'same activity text';
  const files = [path.join(f.cwd, 'a.log'), path.join(f.cwd, 'b.log')];
  for (const file of files) fs.writeFileSync(file, '');
  f.session.agent.streamFunction = async (_model, context, options) => {
    const index = requests.length; requests.push(structuredClone(context.messages));
    assert.ok(index < 6, 'no duplicate or retired activity may restart');
    if (index === 4) return stream(f.model, [{ type: 'text', text: 'activity A stopped' }], options);
    if (index === 0 || index === 2) return stream(f.model, [callBlock('Monitor', 'attach-' + index, {
      source: { kind: 'file', stdout: files[index / 2], from: 'now' }, description: 'same-prompt observation',
      persistent: true, loopPrompt: task,
    })], options);
    return stream(f.model, [callBlock('schedule_wakeup', 'arm-' + index, {
      delaySeconds: 1200, reason: 'fixture fallback', prompt: task,
    })], options);
  };
  await f.session.prompt('/loop ' + task); await f.session.waitForIdle();
  const first = (await f.call('cron_list', {})).details.jobs[0];
  await f.session.prompt('/loop ' + task); await f.session.waitForIdle();
  const jobs = (await f.call('cron_list', {})).details.jobs, second = jobs.find(job => job.id !== first.id);
  assert.equal(jobs.length, 2); assert.ok(second);
  assert.equal(f.bindings[0].observationGroup, first.id);
  assert.equal(f.bindings[1].observationGroup, second.id);
  assert.equal(f.bindings[1].acceptedVersion, 1);
  assert.ok(JSON.stringify(requests[2]).includes('loopPrompt'), 'the actual Pi event bus resolved Monitor discovery');
  await assert.rejects(() => f.call('Monitor', {
    source: { kind: 'file', stdout: files[0] }, description: 'ambiguous legacy request', loopPrompt: task,
  }), /Ambiguous \/loop prompt/);
  assert.equal((await f.call('monitor_list', {})).details.monitors.length, 2, 'the refused binding allocates no resources');
  await f.call('cron_delete', { id: first.id }, 'stop-A'); await f.session.waitForIdle();
  await until(async () => (await f.call('monitor_list', {})).details.monitors.some(record => record.status === 'stopped'));
  const monitors = (await f.call('monitor_list', {})).details.monitors;
  assert.equal(monitors.find(record => record.source.stdout === files[0]).status, 'stopped');
  assert.equal(monitors.find(record => record.source.stdout === files[1]).status, 'running');
  fs.appendFileSync(files[0], 'OLD OUTPUT\n'); fs.appendFileSync(files[1], 'READY\n');
  await until(() => requests.length === 6); await f.session.waitForIdle();
  const remaining = (await f.call('cron_list', {})).details.jobs;
  assert.deepEqual(remaining.map(job => job.id), [second.id]);
  const delivered = f.session.sessionManager.getBranch().filter(entry => entry.type === 'custom_message' && entry.customType === 'Monitor' && entry.details?.loopObservationGroup === second.id);
  assert.ok(delivered.some(entry => String(entry.content).includes('READY')), 'the persisted event belongs to the surviving activity');
  assert.ok(JSON.stringify(requests[5]).includes('READY'), 'the model receives the external fact');
  assert.ok(!requests[5].some(message => message.details?.loopObservationGroup), 'internal custom-message details are not sent to the model');
  assert.deepEqual(f.errors, []);
});

for (const monitorFirst of [false, true]) test(`real SDK repeated reload keeps same-prompt bindings (${monitorFirst ? 'Monitor' : 'Loop'} loads first)`, { skip: !hasMonitor }, async t => {
  const f = await setup(t, 'reload-owners-' + monitorFirst, true, { monitorFirst });
  const prompt = 'same reload activity', plan = [], requests = [];
  const respond = async (_model, context, options) => {
    requests.push(context.messages);
    const block = plan.shift(); assert.ok(block, 'no duplicate tick, event or terminal wake');
    return stream(f.model, [block], options);
  };
  f.session.agent.streamFunction = respond;
  const files = ['one', 'two'].map(name => path.join(f.cwd, name + '.log'));
  for (const [index, file] of files.entries()) {
    fs.writeFileSync(file, 'initial\n');
    plan.push(callBlock('Monitor', `obs-${index}`, { source: { kind: 'file', stdout: file },
      description: `bound ${index}`, loopPrompt: prompt, persistent: true, notify: { output: 'none' } }),
      callBlock('schedule_wakeup', `arm-${index}`, { delaySeconds: 1200, reason: 'keep observing', prompt }));
    await f.session.prompt('/loop ' + prompt); await f.session.waitForIdle();
  }
  const [firstId, secondId] = f.bindings.map(binding => binding.observationGroup);
  const list = async () => (await f.call('monitor_list', {})).details.monitors;
  const before = await list(); assert.equal(before.length, 2);
  const listLoops = async () => (await f.call('cron_list', {})).details.jobs.map(({ id, scheduledFor }) => ({ id, scheduledFor }));
  const loops = await listLoops(); assert.equal(loops.length, 2);
  const sessionId = f.session.sessionManager.getSessionId();
  for (let i = 0; i < 2; i++) {
    await f.session.reload({ beforeSessionStart: () => fs.appendFileSync(files[1], `reload-${i}\n`) });
    assert.equal(f.session.sessionManager.getSessionId(), sessionId);
    assert.deepEqual(await listLoops(), loops);
    assert.deepEqual((await list()).map(({ id, outputPath, status }) => ({ id, outputPath, status })),
      before.map(({ id, outputPath, status }) => ({ id, outputPath, status })));
  }
  const second = before.find(record => record.source.stdout === files[1]);
  await until(() => fs.readFileSync(second.outputPath, 'utf8') === 'initial\nreload-0\nreload-1\n');
  assert.equal(f.bindings.length, 2, 'restoring does not bind by the ambiguous task text');

  f.session.agent.streamFunction = respond;
  plan.push({ type: 'text', text: 'only the first activity stopped' });
  await f.call('cron_delete', { id: firstId }); await f.session.waitForIdle();
  await until(async () => (await list()).some(record => record.status === 'stopped'));
  assert.equal((await list()).find(record => record.source.stdout === files[0]).status, 'stopped');
  assert.equal((await list()).find(record => record.id === second.id).status, 'running');
  assert.deepEqual((await listLoops()).map(job => job.id), [secondId]);
  assert.equal(requests.length, 5);
  assert.deepEqual(f.errors, []);
});

test('real SDK due Loop cannot wake the old runtime during slow Monitor shutdown', { skip: !hasMonitor }, async t => {
  const f = await setup(t, 'reload-due', true, { monitorFirst: true, scanMs: 10 });
  const prompt = 'continue the same due activity';
  const arm = (id, delaySeconds) => callBlock('schedule_wakeup', id, { delaySeconds, reason: 'fixture', prompt });
  const requests = [];
  const respond = async (_model, context, options) => {
    requests.push(context.messages);
    assert.ok(requests.length <= 2, 'the pending tick must be delivered only once');
    return stream(f.model, [requests.length === 1 ? arm('first-arm', 60) : arm('re-arm', 3600)], options);
  };
  f.session.agent.streamFunction = respond;
  await f.session.prompt('/loop ' + prompt); await f.session.waitForIdle();
  const [chain] = (await f.call('cron_list', {})).details.jobs;
  const now = Date.now, advance = chain.scheduledFor - now() + 100;
  const original = globalThis.WebSocket;
  let crossed = false;
  globalThis.WebSocket = class extends EventTarget {
    readyState = 1;
    close() {
      if (this.readyState !== 1) return;
      this.readyState = 2;
      if (!crossed) {
        crossed = true; Date.now = () => now() + advance;
      }
      // Give the old scheduler several real scan intervals before closure.
      setTimeout(() => { this.readyState = 3; this.dispatchEvent(new Event('close')); }, 75);
    }
  };
  try {
    await f.call('Monitor', { source: { kind: 'ws', url: 'ws://example.invalid/due' }, description: 'slow observer cleanup', persistent: true });
    await f.session.reload({ beforeSessionStart: () => {
      assert.ok(crossed);
      assert.equal(requests.length, 1, 'no old-runtime dispatch before the replacement starts');
      f.session.agent.streamFunction = respond;
    } });
    await until(() => requests.length === 2); await f.session.waitForIdle();
    const jobs = (await f.call('cron_list', {})).details.jobs;
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0].id, chain.id);
    assert.ok(jobs[0].scheduledFor > chain.scheduledFor);
    const ticks = f.session.sessionManager.getBranch().filter(entry => entry.type === 'custom_message' &&
      entry.customType === 'pi-cc-loop-tick' && entry.details?.jobId === chain.id);
    assert.equal(ticks.length, 1);
    assert.deepEqual(f.errors, []);
  } finally {
    Date.now = now;
    globalThis.WebSocket = original;
  }
});

test('real SDK blocks dispatch throughout earlier shutdown and later resource hooks', { skip: !hasMonitor }, async t => {
  const now = Date.now, requests = [], observed = [];
  let advance;
  const pause = () => new Promise(resolve => setTimeout(resolve, 75));
  const f = await setup(t, 'reload-host-boundary', true, { scanMs: 10,
    beforeReload: async () => {
      Date.now = () => now() + advance;
      await pause(); observed.push(['early shutdown', requests.length]);
    },
    lateResources: async () => {
      await pause(); observed.push(['late resources', requests.length]);
    },
  });
  const prompt = 'wait for the full host reload';
  const reply = async (_model, context, options) => {
    requests.push(context.messages);
    const first = requests.length === 1;
    return stream(f.model, [callBlock('schedule_wakeup', first ? 'first' : 'next', {
      delaySeconds: first ? 60 : 3600, reason: 'host boundary fixture', prompt,
    })], options);
  };
  f.session.agent.streamFunction = reply;
  try {
    await f.session.prompt('/loop ' + prompt); await f.session.waitForIdle();
    const [job] = (await f.call('cron_list', {})).details.jobs;
    advance = job.scheduledFor - now() + 100;
    await f.session.reload({ beforeSessionStart: () => { f.session.agent.streamFunction = reply; } });
    assert.deepEqual(observed, [['early shutdown', 1], ['late resources', 1]]);
    await until(() => requests.length === 2); await f.session.waitForIdle();
    assert.deepEqual((await f.call('cron_list', {})).details.jobs.map(item => item.id), [job.id]);
    assert.deepEqual(f.errors, []);
  } finally { Date.now = now; }
});

for (const removed of ['Monitor', 'Loop', 'both']) test(`real SDK does not revive observation state when ${removed} misses a reload`, { skip: !hasMonitor }, async t => {
  const f = await setup(t, 'reload-absent-' + removed, true);
  const prompt = 'original linked observation';
  const file = path.join(f.cwd, 'original.log'); fs.writeFileSync(file, 'before\n');
  const arm = callBlock('schedule_wakeup', 'arm', { delaySeconds: 1800, reason: 'fixture fallback', prompt });
  let requests = 0;
  f.session.agent.streamFunction = async (_model, _context, options) => stream(f.model, [++requests === 1 ? arm : { type: 'text', text: 'stop acknowledged' }], options);
  await f.session.prompt('/loop ' + prompt); await f.session.waitForIdle();
  const [chain] = (await f.call('cron_list', {})).details.jobs;
  const receipt = (await f.call('Monitor', { source: { kind: 'file', stdout: file }, description: 'bound monitor',
    loopPrompt: prompt, persistent: true, notify: { output: 'none' } })).details;
  await until(() => fs.readFileSync(receipt.outputPath, 'utf8') === 'before\n');
  const all = [...f.paths];
  f.paths.splice(0, f.paths.length, ...all.filter(file => removed === 'Monitor' ? file !== monitorPath : removed === 'Loop' ? file === monitorPath : false));
  await f.session.reload();
  if (removed === 'Monitor') {
    assert.equal(f.session.extensionRunner.getToolDefinition('monitor_list'), undefined);
    await f.call('cron_delete', { id: chain.id }); await f.session.waitForIdle();
  } else if (removed === 'Loop') {
    await until(async () => (await f.call('monitor_list', {})).details.monitors[0]?.status === 'stopped');
  }
  fs.appendFileSync(file, 'must not be observed\n');
  f.paths.splice(0, f.paths.length, ...all);
  await f.session.reload();
  const monitors = (await f.call('monitor_list', {})).details.monitors;
  assert.equal(monitors.some(record => record.status === 'running'), false);
  assert.deepEqual((await f.call('cron_list', {})).details.jobs, []);
  assert.equal(fs.readFileSync(receipt.outputPath, 'utf8'), 'before\n');
  assert.deepEqual(f.errors, []);
});

const jobFixturePath = path.join(path.dirname(monitorPath), 'tests', 'observation-fixtures.mjs');
test('real SDK carries a job report finishing during reload into exactly one model turn', { skip: !hasMonitor || !fs.existsSync(jobFixturePath) }, async t => {
  const f = await setup(t, 'reload-completion', true);
  const { createJob } = await import(pathToFileURL(jobFixturePath).href);
  const job = createJob(f.cwd, { stdout: 'START\n' });
  const receipt = (await f.call('Monitor', { source: job.source, description: 'reload completion', persistent: true })).details;
  await until(() => fs.readFileSync(receipt.outputPath, 'utf8') === 'START\n');
  const requests = [];
  const respond = async (_model, context, options) => {
    requests.push(context.messages);
    assert.equal(requests.length, 1);
    assert.ok(context.messages.some(message => message.customType === 'Monitor' && String(message.content).includes('FINISH')));
    return stream(f.model, [{ type: 'text', text: 'received the original external report' }], options);
  };
  f.session.agent.streamFunction = respond;
  await f.session.reload({ beforeSessionStart: () => {
    fs.appendFileSync(job.stdout, 'FINISH\n'); job.status('succeeded');
    f.session.agent.streamFunction = respond;
  } });
  await until(() => requests.length === 1); await f.session.waitForIdle();
  await f.session.reload();
  const [record] = (await f.call('monitor_list', {})).details.monitors;
  assert.equal(record.id, receipt.taskId);
  assert.equal(record.status, 'completed');
  assert.equal(record.job.runId, job.manifest.runId);
  const notices = f.session.sessionManager.getBranch().filter(entry => entry.type === 'custom_message' &&
    entry.customType === 'Monitor' && entry.details?.cause === 'job');
  assert.equal(notices.length, 1);
  assert.equal(requests.length, 1);
  assert.deepEqual(f.errors, []);
});
