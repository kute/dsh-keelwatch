import { Recorder } from '../lib/continuity.js'
import { DEFAULTS } from '../lib/config.js'
import { installCostAttribution } from '../lib/cost-attribution.js'
import { installFailureBrake } from '../lib/failure-brake.js'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'

const listeners = []
const host = { on(name, cb) { if (name === 'tools/result') listeners.push(cb) } }
const recorder = new Recorder(host, 'bench', null, DEFAULTS.costAttribution, join(tmpdir(), randomUUID()))
installCostAttribution(host, DEFAULTS.costAttribution, recorder.result.bind(recorder))
installFailureBrake(host, { ...DEFAULTS.failureBrake, enabled: true })
const times = []
const result = { isError: false }
for (let i = 0; i < 22_000; i++) {
  const exec = { agent: { id: 'session-' + (i % 10) }, callId: String(i), name: 'read' }
  const start = performance.now()
  for (const listener of listeners) listener(exec, result)
  if (i >= 2000) times.push(performance.now() - start)
}
times.sort((a, b) => a - b)
console.log(JSON.stringify({ path: 'tools/result observers', node: process.version, platform: process.platform, n: times.length,
  p50Ms: times[10000], p95Ms: times[19000], p99Ms: times[19800] }))
