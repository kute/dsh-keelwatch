import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import assert from 'node:assert/strict'
import { chromium } from 'playwright-core'

const root = fileURLToPath(new URL('../', import.meta.url))
const { name, version } = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
const bins = process.argv.slice(2)
if (!bins.length || bins.includes('--help')) {
  console.log('Usage: node scripts/verify-web.mjs /path/to/dsh/lib/bin.js [...] (trusted local launchers; requires Google Chrome)')
  process.exit(bins.includes('--help') ? 0 : 2)
}
for (const bin of bins.map(b => resolve(b))) {
  const home = await mkdtemp(join(tmpdir(), 'keelwatch-web-'))
  const options = { cwd: home, env: { PATH: process.env.PATH, HOME: home, USERPROFILE: home, DSH_HOME: home, DSH_TELEMETRY_DISABLED: '1' } }
  let child
  let browser
  try {
    await promisify(execFile)(process.execPath, [bin, 'web', '--help'], { ...options, timeout: 30000 })
    const profile = join(home, 'profiles', 'web')
    const packagePath = join(profile, 'package.json')
    const manifest = JSON.parse(await readFile(packagePath, 'utf8'))
    manifest.dsh.profile.bundles.push(name)
    manifest.dependencies[name] = version
    await writeFile(packagePath, JSON.stringify(manifest))
    const link = join(profile, 'node_modules', name)
    await mkdir(dirname(link), { recursive: true })
    await symlink(root, link, 'junction')
    const patch = join(profile, 'cordis.patch.yml')
    const initial = '- id: keelwatch\n  config: {"driftRadar":{"enabled":false},"dashboard":{"enabled":true}}\n'
    await writeFile(patch, initial)
    child = spawn(process.execPath, [bin, 'web', '--no-open', '--host', '127.0.0.1', '--port', '0'], options)
    const entry = await new Promise((ok, fail) => {
      const timer = setTimeout(() => fail(new Error('Web launch timed out')), 30000)
      child.on('exit', code => { clearTimeout(timer); fail(new Error(`DSH web exited ${code}`)) })
      child.on('error', fail)
      for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => {
        const url = String(chunk).match(/http:\/\/127\.0\.0\.1:\d+\/[^\s\x1b]*/)?.[0]
        if (url) { clearTimeout(timer); ok(new URL(url)) }
      })
    })
    browser = await chromium.launch({ channel: 'chrome' })
    const page = await browser.newPage()
    page.setDefaultTimeout(10000)
    // Use the launcher's normal browser handoff, including its initial redirect.
    await page.goto(entry.href, { waitUntil: 'domcontentloaded' }).catch(() => { throw new Error('GUI startup failed') })
    for (const route of ['config', 'history', 'status']) {
      const response = await page.request.get(`${entry.origin}/keelwatch/${route}`)
      assert.equal(response.status(), 200, route)
      const payload = await response.json()
      assert.equal(payload.ok, true)
      if (route === 'status') assert.equal(payload.status.runtime.profile, 'web')
    }
    const errors = []
    page.on('pageerror', e => errors.push(e.message))
    await page.goto(`${entry.origin}/keelwatch/dashboard`)
    await page.locator('#tabs button').first().waitFor()
    assert.match(await page.locator('#heading').innerText(), /web/)
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 900 })
      await page.click('#locale')
      const english = width === 1280
      assert.equal(await page.locator('html').getAttribute('lang'), english ? 'en' : 'zh')
      assert.match(await page.locator('#k-body').innerText(), english ? /No calls are blocked/ : /刹车未启用/)
      for (let i = 0; i < 8; i++) {
        await page.locator('#tabs button').nth(i).click()
        assert.ok(await page.locator('#content').innerText())
      }
      assert.equal(await page.evaluate(() => document.body.scrollWidth), width)
    }
    await page.goto(`${entry.origin}/keelwatch/dashboard?demo=1`)
    await page.locator('#tabs button').nth(4).click()
    await page.fill('#filter', 'UNKNOWN_TOOL')
    assert.match(await page.locator('#content').innerText(), /UNKNOWN_TOOL/)
    const download = page.waitForEvent('download')
    await page.click('#export')
    const file = await download
    assert.equal(file.suggestedFilename(), 'keelwatch-incidents.json')
    const summary = await readFile(await file.path(), 'utf8')
    assert.match(summary, /UNKNOWN_TOOL/)
    assert.doesNotMatch(summary, /"session"|"tool"|"target"|"preview"/)
    // Exercise the same write as the config form, in the temporary profile only.
    const saved = await page.request.post(`${entry.origin}/keelwatch/config`, {
      headers: { 'x-keelwatch-config': '1' },
      data: { driftRadar: { enabled: false }, dashboard: { enabled: true, refreshSeconds: 45 } },
    })
    assert.equal(saved.status(), 200)
    const result = await saved.json()
    assert.equal(result.changed, true)
    assert.equal(await readFile(result.backupPath, 'utf8'), initial)
    assert.match(await readFile(patch, 'utf8'), /"refreshSeconds":45/)
    assert.deepEqual(errors, [])
    console.log('Isolated web profile passed:', JSON.parse(await readFile(join(dirname(bin), '..', 'package.json'), 'utf8')).version)
  } finally {
    await browser?.close()
    if (child && child.exitCode === null && !child.signalCode) {
      const exit = once(child, 'exit')
      child.kill('SIGTERM')
      const timeout = setTimeout(() => child.kill('SIGKILL'), 5000)
      await exit
      clearTimeout(timeout)
    }
    await rm(home, { recursive: true, force: true, maxRetries: 3 })
  }
}
