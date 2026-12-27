import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const script = fileURLToPath(new URL('../scripts/rollback.sh', import.meta.url))
const pkg = '@kutebai/dsh-keelwatch'

test('offline rollback targets the installed package and only its top-level row', { skip: process.platform === 'win32' }, async t => {
  const home = await mkdtemp(join(tmpdir(), 'kw-rollback-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const dir = join(home, 'profiles', 'web')
  const file = join(dir, 'cordis.patch.yml')
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'package.json'), JSON.stringify({ dependencies: { [pkg]: '2.0.0' }, dsh: { profile: { bundles: [pkg] } } }))
  const original = '- id: other\n  disabled: true\n- id: keelwatch\n  disabled: false\n  config: {"dashboard":{"enabled":true}}\n'
  await writeFile(file, original)
  const run = (action, profile = 'web') => spawnSync('bash', [script, action, profile], {
    encoding: 'utf8', env: { ...process.env, DSH_HOME: home },
  })
  const status = run('status')
  assert.equal(status.status, 0, status.stderr)
  assert.match(status.stdout, /2\.0\.0[\s\S]*in bundles\s*: True[\s\S]*no\/unknown/)
  for (let i = 0; i < 2; i++) {
    const result = run('disable')
    assert.equal(result.status, 0, result.stderr)
    assert.equal(await readFile(file, 'utf8'), original.replace('false', 'true'))
  }
  assert.match(run('status').stdout, /row disabled\s*: yes/)
  const backups = (await readdir(dir)).filter(f => f.includes('.bak-'))
  assert.equal(backups.length, 1)
  assert.equal(await readFile(join(dir, backups[0]), 'utf8'), original)
  for (const profile of ['web', '../profiles/web', 'keelwatch-verify/../web']) assert.notEqual(run('purge', profile).status, 0)
  assert.equal(await readFile(file, 'utf8'), original.replace('false', 'true'))
})
