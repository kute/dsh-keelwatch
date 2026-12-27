import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { DEFAULTS } from '../lib/config.js'
import { Recorder, catalog, compare, continuity, impact, incidents, inventory, readSnapshot, simulate } from '../lib/continuity.js'
import { FailureBrake, installFailureBrake } from '../lib/failure-brake.js'
import { installCostAttribution } from '../lib/cost-attribution.js'
import { profileDir, sessionKey } from '../lib/profile.js'
import { evaluate, scenario } from '../lib/doctor.js'
import { timers } from '../lib/host.js'
import { TokenAttribution } from '../lib/token-attribution.js'
import { collectStatus } from '../lib/dashboard.js'

const policy = { ...DEFAULTS.failureBrake, enabled: true, action: 'brake', maxConsecutiveErrors: 2, cooldownMinutes: 1 }
const failed = (code = 'ENOENT') => ({ isError: true, error: { info: { code }, message: 'private diagnostics' } })
const success = { isError: false }
const exec = (id, callId = 'c1', name = 'read') => ({ name, agent: { id, session: { id } }, callId })
const schema = (type = 'string') => ({ name: 'read', parameters: { type }, description: 'private description' })
const header = tools => ({ type: 'request/header', data: { header: { tools, config: { model: 'deepseek-flash' } } } })
function host() {
  const listeners = new Map()
  return {
    tools: { getAll: () => [schema()] },
    on(key, fn) { listeners.set(key, fn) },
    fire(key, ...args) { return listeners.get(key)(...args) },
  }
}

async function recorder(t) {
  const dir = await mkdtemp(join(tmpdir(), 'kw-test-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'runtime.json')
  const app = host()
  const create = () => new Recorder(app, 'headless', '0.3.0-rc.5', { ...DEFAULTS.costAttribution, toolToBundle: { read: 'fs' } }, path)
  return { recorder: create(), create, app, path }
}

test('timer service follows the host namespace, regardless of a legacy property', () => {
  for (const name of ['timer', 'std:timer']) {
    const expected = { interval() {} }
    assert.equal(timers({ reflect: { get: key => key === name ? expected : undefined }, get timer() { throw new Error() } }), expected)
  }
  assert.throws(() => profileDir('home', '../web'))
  assert.notEqual(profileDir('home', 'web'), profileDir('home', 'tui'))
})

test('final outcomes isolate agents and do not turn cancellation or denial into recovery', async () => {
  const h = host()
  const changes = []
  const b = installFailureBrake(h, policy, (...args) => changes.push(args))
  const call = id => h.fire('tools/pre-execute', exec(id), async () => ({ kind: 'allow' }))
  for (const code of ['ENOENT', 'ABORTED', 'ENOENT', 'TOOL_COOLED_DOWN']) h.fire('tools/result', exec('one'), failed(code))
  assert.equal((await call('one')).kind, 'deny')
  assert.equal((await call('two')).kind, 'allow')
  assert.equal(changes[0][1], 'opened')
  assert.doesNotMatch(JSON.stringify(b.snapshot()), /private|one/)
  assert.equal(b.snapshot()[`${sessionKey('one')}:read`].failures, 2)
})

test('cancelled probe is released and a concurrent denial cannot release the actual probe', () => {
  const b = new FailureBrake({ ...policy, maxBackoff: 4 })
  b.observe('read', true, 0)
  b.observe('read', true, 1)
  assert.equal(b.check('read', 60001, 'read', 'probe').deny, false)
  b.observe('read', true, 60002, { code: 'TOOL_COOLED_DOWN' }, 'read', 'other')
  assert.equal(b.check('read', 60003).deny, true)
  b.observe('read', true, 60004, { code: 'ABORTED' }, 'read', 'probe')
  assert.equal(b.check('read', 60005).deny, false)
  b.observe('read', true, 60006)
  assert.equal(b.check('read', 120006).deny, true)
  assert.equal(b.check('read', 180006).deny, false)
  const restored = new FailureBrake(policy)
  restored.restore(b.snapshot())
  assert.equal(restored.check('read', 180007).deny, false)
})

test('a late result from a parallel call cannot close the brake or finish a different probe', () => {
  const b = new FailureBrake(policy)
  b.observe('read', true, 0)
  b.observe('read', true, 1)
  b.observe('read', false, 2, undefined, 'read', 'stale')
  assert.equal(b.check('read', 3).deny, true)
  assert.equal(b.check('read', 60001, 'read', 'probe').deny, false)
  b.observe('read', false, 60002, undefined, 'read', 'stale')
  assert.equal(b.check('read', 60003).deny, true)
  b.observe('read', false, 60004, undefined, 'read', 'probe')
  assert.equal(b.check('read', 60005).deny, false)
})

test('window policy, tool thresholds and log mode stay distinct', () => {
  const b = new FailureBrake({ ...policy, maxConsecutiveErrors: 10, windowSize: 5, failurePercent: 60, thresholds: { edit: 2 } })
  for (const error of [true, false, true, false, true]) b.observe('read', error, 1)
  b.observe('edit', true, 1)
  b.observe('edit', true, 1)
  assert.deepEqual(b.openTools(2), ['read', 'edit'])
  const shadow = new FailureBrake({ ...policy, action: 'log' })
  shadow.observe('read', true, 1)
  shadow.observe('read', true, 1)
  assert.deepEqual(shadow.openTools(2), [])
  assert.equal(shadow.cooldowns(2)[0].mode, 'log')
  const events = ['ERROR', 'ERROR', undefined, 'ERROR'].map((code, at) => ({ event: 'result', tool: 'read', code, at }))
  assert.deepEqual(simulate(events, policy), { denied: 2, successes: 1 })
})

test('latency follows the final frozen result and configured ownership', async () => {
  const h = host()
  const ledger = installCostAttribution(h, { ...DEFAULTS.costAttribution, toolToBundle: { read: 'fs' } })
  const call = exec('one')
  assert.equal(await h.fire('tools/execute', call, async () => success), success)
  assert.equal(ledger.top(1).length, 0)
  h.fire('tools/result', call, Object.freeze(failed()))
  h.fire('tools/result', call, success)
  const [row] = ledger.top(1)
  assert.deepEqual([row.bundle, row.calls, row.errors], ['fs', 1, 1])
})

test('concurrent sessions can reuse a call id without losing timings', async () => {
  const h = host()
  const ledger = installCostAttribution(h, DEFAULTS.costAttribution)
  for (const id of ['a', 'b']) await h.fire('tools/execute', exec(id), async () => success)
  h.fire('tools/result', exec('b'), success)
  h.fire('tools/result', exec('a'), failed())
  const [row] = ledger.top(1)
  assert.deepEqual([row.calls, row.errors], [2, 1])
})

test('message previews disabled by default', () => {
  const meter = { measure: () => ({ nodes: [{ seq: 1, tokens: 30 }] }) }
  const attr = new TokenAttribution()
  attr.observe({ id: 'one' }, { seq: 1, data: { message: { source: { kind: 'user' }, content: [{ type: 'text', text: 'private' }] } } })
  assert.equal(attr.topMessages(meter)[0].preview, '')
})

test('request schemas distinguish changed, missing, unknown and visible', () => {
  const expected = catalog([schema()])
  assert.equal(compare(expected)[0].state, 'unknown')
  assert.equal(compare(expected, {})[0].state, 'missing')
  assert.equal(compare(expected, catalog([schema('number')]))[0].state, 'changed')
  assert.equal(compare(expected, catalog([{ ...schema(), description: '' }]))[0].state, 'present')
})

test('provider usage, compression and cache drop use separate metrics', async t => {
  const { recorder: r } = await recorder(t)
  const usage = (type, cacheReadTokens) => r.observe('one', { type, data: { usage: { inputTokens: 120, outputTokens: 2, cacheReadTokens } } })
  r.observe('one', header([schema()]))
  usage('assistant/message', 100)
  r.observe('one', header([]))
  usage('assistant/attempt', 10)
  r.observe('one', { type: 'compaction/summary', data: {} })
  const s = r.snapshot().sessions[0]
  assert.deepEqual([s.input, s.output, s.cacheRead, s.attempts, s.retryInput, s.compressions], [240, 4, 110, 1, 120, 1])
  assert.ok(s.carriedBytes > 2)
  assert.equal(incidents(r.snapshot().events)[0].key.endsWith('CACHE_DROP_AFTER_TOOL_CHANGE'), true)
})

test('observed scope, preset, parent and incident context survive flush without prompts', async t => {
  const { recorder: r, app, path, create } = await recorder(t)
  r.install(() => {})
  const id = 'secret-session-id'
  app.fire('agent/created', { agent: { id } })
  app.fire('subagent/start', { id, parentSessionId: 'private-parent' })
  app.fire('session/event', { id }, { type: 'agent-preset/selected', data: { agentPreset: 'standard' } })
  r.observe(id, header([schema()]))
  r.result(exec(id), success)
  assert.equal(continuity(r.snapshot())[0].verified, true)
  app.fire('tools/change')
  r.observe(id, header([]))
  for (let i = 0; i < 2; i++) r.result(exec(id), failed('UNKNOWN_TOOL'))
  r.result({ ...exec(id, 'nested', 'inner'), parent: {}, rootCallId: 'private-call' }, success)
  const snapshot = r.snapshot()
  assert.equal(snapshot.sessions[0].parent, sessionKey('private-parent'))
  assert.equal(snapshot.sessions[0].preset, 'standard')
  assert.deepEqual(continuity(snapshot)[0].changes, [{ name: 'read', state: 'missing', calls: 3 }])
  assert.equal(incidents(snapshot.events)[0].count, 2)
  assert.equal(impact(snapshot, 'fs').sessions[0], sessionKey(id))
  assert.equal(impact(snapshot, 'other').ownership, 'unknown')
  await r.flush()
  assert.doesNotMatch(await readFile(path, 'utf8'), /private|secret-session-id/)
  assert.equal(await readSnapshot(path, 'different'), null)
  const resumed = create()
  await resumed.flush()
  assert.equal(continuity(resumed.snapshot())[0].changes[0].state, 'unknown')
  resumed.observe(id, header([schema('number')]))
  assert.equal(continuity(resumed.snapshot())[0].changes[0].state, 'changed')
})

test('retention caps bound event and session storage, malformed files degrade safely', async t => {
  const { recorder: r, path } = await recorder(t)
  for (let i = 0; i < 1200; i++) r.result(exec(String(i)), success)
  assert.equal(r.snapshot().sessions.length, 64)
  assert.equal(r.snapshot().events.length, 512)
  await writeFile(path, '{"format":1,"events":[],"sessions":[null]}')
  assert.equal(await readSnapshot(path), null)
  await writeFile(path, JSON.stringify({ ...r.snapshot(), events: [null] }))
  assert.equal(await readSnapshot(path), null)
})

test('events during restoration keep the latest session, usage, and original schema', async t => {
  const { recorder: r, create } = await recorder(t)
  const usage = { type: 'assistant/message', data: { usage: { inputTokens: 17, outputTokens: 2 } } }
  r.observe('active', header([schema()]))
  r.observe('active', usage)
  r.result(exec('active'), success)
  r.result(exec('old'), success)
  await r.flush()
  const next = create()
  next.observe('active', header([schema('number')]))
  next.observe('active', usage)
  next.result(exec('active'), success)
  await next.flush()
  const s = next.snapshot().sessions.at(-1)
  assert.equal(s.id, sessionKey('active'))
  assert.deepEqual([s.input, s.output, s.used.read], [34, 4, 2])
  assert.equal(continuity(next.snapshot()).at(-1).changes[0].state, 'changed')
})

test('truncated headers cannot prove visibility through an agent fallback', async t => {
  const { recorder: r, app } = await recorder(t)
  r.install(() => {})
  app.fire('agent/created', { agent: exec('one').agent })
  r.result(exec('one'), success)
  r.observe('one', header(Array.from({ length: 257 }, () => schema())))
  const check = continuity(r.snapshot())[0]
  assert.equal(check.scope, 'unknown')
  assert.equal(check.changes[0].state, 'unknown')
  assert.equal(check.verified, false)
})

test('scenario generation skips cancellations and nested calls', async t => {
  const { recorder: r } = await recorder(t)
  r.result(exec('one'), failed('ABORTED'))
  r.result({ ...exec('one'), parent: {} }, failed())
  assert.throws(() => scenario(r.snapshot(), 'read'), /No evidence/)
  assert.throws(() => evaluate({ format: 1, tools: { read: null }, success: ['read'] }, { read: 'x' }, []), /Invalid scenario/)
})

test('a recorded failure becomes an assertion, a fresh success is required', async t => {
  const { recorder: r } = await recorder(t)
  const tools = catalog([schema()])
  r.result(exec('one'), failed('UNKNOWN_TOOL'))
  const contract = scenario(r.snapshot(), 'read')
  assert.equal(evaluate(contract, tools, []).ok, false)
  assert.equal(evaluate(contract, tools, r.snapshot().events).ok, false)
  r.result(exec('one'), success)
  assert.equal(evaluate(contract, tools, r.snapshot().events).ok, true)
  assert.equal(evaluate(contract, {}, r.snapshot().events).ok, false)
})

test('optional inventory reports pending, failed and preset dependencies without diagnostics', async () => {
  const manager = {
    listBundles: async () => [{ name: 'a', enabled: true, rows: [{ rowId: 'row' }] }],
    listPlugins: async () => [{ entryId: 'row', moduleName: 'a', enabled: true, fiberPhase: 'pending', diagnostic: 'private' }],
  }
  const agentPresets = { compositionInventory: async () => [{ id: 'chat', broken: 'private', rows: [{ moduleName: 'a', enabled: true }] }] }
  const graph = await inventory({ reflect: { get: name => ({ pluginManager: manager, agentPresets })[name] } }, {})
  assert.equal(graph.rows[0].phase, 'pending')
  assert.equal(graph.presets[0].broken, true)
  assert.doesNotMatch(JSON.stringify(graph), /private/)
  assert.deepEqual(impact({ ...graph, sessions: [] }, 'a').presets, ['chat'])
})

test('disabled radar never invokes a dashboard scan', async () => {
  let scans = 0
  await collectStatus({ host: host(), driftConfig: { ...DEFAULTS.driftRadar, enabled: false },
    scan: () => { scans++; throw new Error() }, brakeConfig: policy, costConfig: DEFAULTS.costAttribution, refreshSeconds: 30 })
  assert.equal(scans, 0)
})
