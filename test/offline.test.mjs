import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { DEFAULTS } from '../lib/config.js'
import { driftCache, collectInstalledBundles, scanDrift } from '../lib/drift-radar.js'
import { checkpoint, changes, inspect } from '../lib/doctor.js'
import { isolate } from '../lib/rehearsal.js'
import { profileDir } from '../lib/profile.js'
import { readRowConfig, writeRowConfig } from '../lib/patch-writer.js'

const cli = fileURLToPath(new URL('../lib/cli.js', import.meta.url))
const target = '0.4.0-rc.1'
async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(), 'kw-doctor-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const base = join(home, 'profiles', 'web')
  const dir = join(base, 'node_modules', 'watch')
  await mkdir(dir, { recursive: true })
  const patch = join(base, 'cordis.patch.yml')
  await writeFile(patch, '- id: other\n  disabled: true\n- id: keelwatch\n  config: {"failureBrake":{"enabled":false}}\n')
  await writeFile(join(base, 'package.json'), JSON.stringify({ dsh: { profile: { bundles: ['watch'] } } }))
  const manifest = { name: 'watch', version: '0.5.0', main: './index.js', engines: { dsh: '>=0.3.0-rc.2 <0.4.0-0' },
    peerDependencies: { '@deepseek-ai/dsh-tools': '0.3.0-rc.5' }, dsh: { bundle: { patch: './patch.yml' } } }
  await writeFile(join(dir, 'package.json'), JSON.stringify(manifest))
  await writeFile(join(dir, 'patch.yml'), '- insert:\n  - id: watch\n    name: watch\n')
  await writeFile(join(dir, 'index.js'), "export const inject = ['timer', 'tools']; throw new Error('must not execute')")
  const snapshot = {
    format: 1, profile: 'web', dsh: '0.3.0-rc.5', at: Date.now(), owners: { workflow: 'watch' },
    rows: [{ id: 'watch', module: 'watch', phase: 'active' }], tools: { workflow: 'h' },
    sessions: [{ id: 'session', expected: { workflow: 'h' }, used: { workflow: 1 }, declared: { workflow: 'h' } }],
    events: [{ event: 'boot', at: 1 }, { event: 'result', tool: 'workflow', session: 'session', at: 2 }],
  }
  await mkdir(profileDir(home, 'web'), { recursive: true })
  await writeFile(join(profileDir(home, 'web'), 'runtime.json'), JSON.stringify(snapshot))
  const run = (...args) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', env: { ...process.env, DSH_HOME: home } })
  return { home, base, dir, patch, manifest, snapshot, run }
}

test('0.3 to 0.4 identifies old injection, incompatible range and affected session without importing code', async t => {
  const { home, snapshot } = await fixture(t)
  const report = await inspect(home, 'web', target, snapshot)
  assert.equal(report.verdict, 'blocked')
  assert.ok(report.edges.some(e => e.kind === 'static-inject' && e.to === 'timer'))
  assert.match(JSON.stringify(report.findings), /std:timer/)
  assert.match(JSON.stringify(report.findings), /workflow/)
  assert.deepEqual(report.impact[0].sessions, ['session'])
  assert.equal((await inspect(home, 'other', target)).verdict, 'unknown')
})

test('peer compatibility and unreadable manifest are reported independently', async t => {
  const { home, base } = await fixture(t)
  await mkdir(join(base, 'node_modules', 'bad'))
  const report = await scanDrift(DEFAULTS.driftRadar, { profile: 'web', dshHome: home, dshVersion: target })
  assert.equal(report.findings.filter(f => f.kind === 'peer-mismatch').length, 1)
  assert.equal(report.skipped[0].reason, 'manifest unreadable')
})

test('same name across profiles never collapses inventory or cached scan results', async t => {
  const { home, manifest } = await fixture(t)
  const other = join(home, 'profiles', 'tui', 'node_modules', 'watch')
  await mkdir(other, { recursive: true })
  await writeFile(join(other, 'package.json'), JSON.stringify({ ...manifest, version: '1.0.0', dependencies: { '@deepseek-ai/dsh-tools': '*' } }))
  assert.equal((await collectInstalledBundles(home)).length, 2)
  assert.equal((await collectInstalledBundles(home, 'tui'))[0].version, '1.0.0')
  let calls = 0
  const cache = driftCache(DEFAULTS.driftRadar, { dshHome: home, profile: 'tui', dshVersion: target,
    lookup: async () => { calls++; return { status: 'ok', latest: target } } })
  await Promise.all([cache.scan(), cache.scan(), cache.scan()])
  assert.equal(calls, 1)
  cache.invalidate()
  await cache.scan()
  assert.equal(calls, 2)
})

test('recovery requires a fresh preview, targets only the managed row and backs up changes', async t => {
  const { home, patch, snapshot } = await fixture(t)
  const saved = await checkpoint(home, 'web', snapshot)
  assert.equal(saved.canRestoreRow, true)
  const next = '- id: other\n  disabled: false\n- id: keelwatch\n  config: {"failureBrake":{"enabled":true}}\n'
  await writeFile(patch, next)
  const plan = await changes(home, 'web', null, true)
  assert.notEqual(plan.patch, saved.patch)
  assert.deepEqual(plan.configChanges, ['failureBrake.enabled'])
  assert.equal(await readFile(patch, 'utf8'), next)
  await assert.rejects(changes(home, 'web', snapshot, true, saved.patch), /changed/)
  const restored = await changes(home, 'web', snapshot, true, plan.patch)
  assert.equal(await readFile(restored.written.backupPath, 'utf8'), next)
  assert.equal((await readRowConfig(patch)).config.failureBrake.enabled, false)
  assert.match(await readFile(patch, 'utf8'), /other\n  disabled: false/)
})

test('checkpoints require a direct success since the last boot and an active row', async t => {
  const { home, snapshot } = await fixture(t)
  await checkpoint(home, 'web', snapshot)
  const file = join(profileDir(home, 'web'), 'checkpoint.json')
  const saved = await readFile(file, 'utf8')
  snapshot.events.push({ event: 'boot', at: 3 })
  await assert.rejects(checkpoint(home, 'web', snapshot), /successful call/)
  snapshot.events.push({ event: 'result', at: 4, tool: 'read', mode: 'PTC-inner' })
  await assert.rejects(checkpoint(home, 'web', snapshot), /successful call/)
  snapshot.events.push({ event: 'result', at: 5, tool: 'read', mode: 'direct' })
  snapshot.rows[0].phase = 'pending'
  await assert.rejects(checkpoint(home, 'web', snapshot), /loaded profile/)
  assert.equal(await readFile(file, 'utf8'), saved)
})

test('recovery preview respects a manual config and never exposes values', async t => {
  const { home, snapshot, patch } = await fixture(t)
  await checkpoint(home, 'web', snapshot)
  const text = '- id: keelwatch\n  config: {driftRadar: {registryUrl: "https://private.example"}}\n'
  await writeFile(patch, text)
  const plan = await changes(home, 'web', null, true)
  assert.equal(plan.canRestoreRow, false)
  assert.doesNotMatch(JSON.stringify(plan), /private\.example/)
  await assert.rejects(changes(home, 'web', null, true, plan.patch), /edit manually/)
  assert.equal(await readFile(patch, 'utf8'), text)
})

test('invalid, ambiguous and manual patches fail closed; failed writes cannot claim success', async t => {
  const { patch, home } = await fixture(t)
  for (const raw of ['[bad', '- id: keelwatch\n- id: keelwatch\n', '- id: keelwatch\n  config:\n    x: 3\n']) {
    await writeFile(patch, raw)
    await assert.rejects(writeRowConfig(patch, {}))
    assert.equal(await readFile(patch, 'utf8'), raw)
  }
  await assert.rejects(writeRowConfig(home, {}))
})

test('isolator finds a multi-bundle conflict and rejects irreproducible failures', async () => {
  const { candidates } = await isolate(['a', 'b', 'c', 'd'], {}, async set => set.includes('b') && set.includes('d'))
  assert.deepEqual(candidates, ['b', 'd'])
  const closure = await isolate(['a', 'b', 'c'], { b: ['a'] }, async set => set.includes('b'))
  assert.deepEqual(closure.candidates, ['a', 'b'])
  let toggle = false
  await assert.rejects(isolate(['a'], {}, async () => toggle = !toggle), /Unstable/)
  await assert.rejects(isolate(['a'], {}, async () => false), /baseline/)
})

test('offline CLI reports CI exit status, requires explicit execution and verifies scenarios locally', async t => {
  const { run, home } = await fixture(t)
  const result = run('preflight', '--target', target)
  assert.equal(result.status, 1, result.stderr)
  assert.equal(JSON.parse(result.stdout).verdict, 'blocked')
  const missing = run('preflight', '--target', target, '--profile', 'missing')
  assert.equal(missing.status, 2)
  assert.equal(run('rehearse', '--bin', 'bad').status, 2)
  assert.equal(run('simulate', '--threshold', 'invalid').status, 2)
  assert.equal(run('simulate', '--threshold', '3').status, 0)
  const invalid = join(home, 'invalid.json')
  await writeFile(invalid, '{"format":1,"tools":{"read":null},"success":["read"]}')
  assert.match(run('rehearse', '--allow-exec', '--bin', 'bad', '--scenario', invalid).stderr, /Invalid scenario/)
  const path = join(home, 'scenario.json')
  assert.equal(run('scenario', '--out', path).status, 0)
  assert.equal(run('scenario', '--out', path).status, 2)
  assert.equal(run('verify', '--scenario', path).status, 0)
  assert.equal(run('verify', '--scenario', path, '--session', 'other').status, 1)
  assert.equal(run('recover', '--dry-run').status, 2)
  assert.equal(run('checkpoint').status, 0)
  assert.equal(run('diff').status, 0)
})
