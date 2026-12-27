import assert from 'node:assert/strict'
import { rehearse } from '../lib/rehearsal.js'
import { compare } from '../lib/continuity.js'

// Only trusted, explicitly supplied local DSH launchers. No npm resolution at run time.
const bins = process.argv.slice(2)
if (!bins.length || bins.includes('--help')) {
  console.log('Usage: node scripts/verify-host.mjs /path/to/dsh/lib/bin.js [...] (trusted local launchers only)')
  process.exit(bins.includes('--help') ? 0 : 2)
}
const receipts = new Map()
for (const bin of bins) {
  const result = await rehearse(bin)
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.observedVersion, result.version)
  assert.deepEqual(result.failedBundles, [])
  assert.ok(result.header.keelwatch_report)
  assert.equal(result.header.keelwatch_report, result.declared.keelwatch_report)
  receipts.set(result.version, result)
  console.log(`${result.version}: active, header, mock provider, result and persistence passed (${result.durationMs} ms)`)
}
const before = receipts.get('0.3.0-rc.5')
const after = receipts.get('0.4.0-rc.1')
if (before && after) {
  const diff = compare(before.declared, after.declared).filter(c => c.state !== 'present')
  assert.ok(diff.some(c => c.name === 'workflow' && c.state === 'missing'))
  assert.ok(diff.some(c => c.name === 'subagent_fork' && c.state === 'changed'))
  console.log('Cross-version regression detection passed:', diff)
}
