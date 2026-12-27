import { sessionKey } from './profile.js'
import { service, type KeelwatchHost, type PostToolResultLike, type ToolExecutionLike } from './host.js'
import { resolvePluginManager, type BundleInfoLike } from './plugin-health.js'
import { readJsonFile, writeJsonAtomic } from './state-store.js'
import { FailureBrake, isCountableFailure } from './failure-brake.js'
import type { CostAttributionConfig, FailureBrakeConfig } from './config.js'

type Schema = { name: string; parameters?: unknown; deferLoading?: boolean }
export type Catalog = Record<string, string>
type Session = {
  id: string; at: number; parent?: string; model?: string; preset?: string
  visible?: Catalog; declared?: Catalog; expected: Catalog; used: Record<string, number>
  requests: number; measured: number; input: number; output: number; cacheRead?: number; cacheWrite?: number
  attempts: number; retryInput: number; compressions: number; schemaBytes: number; carriedBytes: number
  lastCache?: number; changed?: boolean; truncated?: boolean
}
export type Observation = {
  at: number; event: string; session?: string; tool?: string; root?: string; call?: string
  code?: string; target?: string; ms?: number; step?: number; turn?: number; mode?: string
}
export type Inventory = {
  bundles?: { name: string; version?: string; selected: boolean; error: boolean; rows: string[] }[]
  rows?: { id: string; module: string; phase: string }[]
  presets?: { id: string; broken: boolean; modules: string[] }[]
  tools?: Catalog
  owners: Record<string, string>
}
export type Snapshot = Inventory & {
  format: 1; profile: string; dsh: string | null; at: number; sessions: Session[]; events: Observation[]
}
const label = (value: unknown) => typeof value === 'string' && /^[\w@./:+-]{1,160}$/.test(value) ? value : undefined
const count = (n: unknown) => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 ? n : 0
const cap = 256

// Compare only input schemas. Never retain descriptions, arguments, outputs or prompts.
export function catalog(tools: readonly Schema[]): Catalog {
  return Object.fromEntries(tools.slice(0, cap).filter(t => label(t.name)).map(t =>
    [t.name, sessionKey(JSON.stringify([t.parameters ?? null, t.deferLoading === true]))]))
}

function visible(host: KeelwatchHost, agent?: unknown) {
  try {
    const list = (host.tools as { getAll(scope?: unknown): Schema[] }).getAll(agent)
    return Array.isArray(list) && list.length <= cap ? catalog(list) : undefined
  } catch { return undefined }
}

export async function inventory(host: KeelwatchHost, owners: Record<string, string>): Promise<Inventory> {
  const result: Inventory = { owners, tools: visible(host) }
  const manager = resolvePluginManager(host)
  try {
    const bundles = await manager?.listBundles()
    if (Array.isArray(bundles)) result.bundles = (bundles as BundleInfoLike[]).map(b => ({
      name: String(b.name), version: label(b.version), selected: b.enabled === true, error: Boolean(b.error),
      rows: (b.rows ?? []).map(row => row.entryId ?? row.rowId),
    }))
  } catch { /* Leave unknown, distinct from an empty inventory. */ }
  try {
    result.rows = (await manager?.listPlugins?.())?.map(r => ({
      id: r.entryId, module: r.moduleName, phase: r.enabled ? r.fiberPhase ?? 'unknown' : 'disabled',
    }))
  } catch { /* Older hosts may expose only bundles. */ }
  try {
    type Presets = { compositionInventory(): Promise<{ id: string; broken?: string; rows: { moduleName: string; enabled: boolean | string }[] }[]> }
    result.presets = (await service<Presets>(host, 'agentPresets')?.compositionInventory?.())?.map(p => ({
      id: p.id, broken: Boolean(p.broken), modules: p.rows.filter(r => r.enabled !== false).map(r => r.moduleName),
    }))
  } catch { /* Available only with the preset registry. */ }
  return result
}

export function compare(expected: Catalog, actual?: Catalog) {
  return Object.entries(expected).map(([name, schema]) => ({
    name, state: !actual ? 'unknown' : !Object.hasOwn(actual, name) ? 'missing'
      : schema && schema !== actual[name] ? 'changed' : 'present',
  }))
}

export function isCatalog(value: unknown): value is Catalog {
  return !!value && typeof value === 'object' && !Array.isArray(value) &&
    Object.values(value).every(v => typeof v === 'string')
}

export function continuity(snapshot: Snapshot, candidate?: Snapshot) {
  return snapshot.sessions.map(session => {
    const next = candidate ? candidate.sessions.find(s => s.id === session.id) : session
    const actual = next?.truncated ? undefined : next?.declared ?? next?.visible
    const checks = compare(session.expected, actual)
    return {
      id: session.id, preset: session.preset, parent: session.parent, model: session.model,
      scope: !actual ? 'unknown' : next?.declared ? 'header' : 'agent',
      changes: checks.filter(c => c.state !== 'present').map(c => ({ ...c, calls: session.used[c.name] ?? 0 })),
      verified: !!actual && !next?.truncated && checks.length > 0 && checks.every(c => c.state === 'present'),
    }
  })
}

export function incidents(events: Observation[]) {
  const groups = new Map<string, { key: string; count: number; first: number; last: number; context: Observation[] }>()
  events.forEach((e, index) => {
    if (!e.code || e.event === 'ignored') return
    const key = [e.session, e.tool ?? e.target, e.code].join(':')
    const group = groups.get(key) ?? { key, count: 0, first: e.at, last: e.at, context: [] }
    group.count++
    group.last = e.at
    group.context = events.slice(Math.max(0, index - 5), index + 4)
    groups.set(key, group)
  })
  return [...groups.values()].sort((a, b) => b.last - a.last)
}

export function simulate(events: Observation[], policy: FailureBrakeConfig) {
  const brake = new FailureBrake({ ...policy, enabled: true, action: 'brake' })
  let denied = 0, successes = 0
  for (const e of events) {
    if (e.event !== 'result' || !e.tool) continue
    const key = `${e.session}:${e.tool}`
    if (brake.check(e.tool, e.at, key).deny) {
      denied++
      if (!e.code) successes++
    } else brake.observe(e.tool, !!e.code, e.at, { code: e.code }, key)
  }
  return { denied, successes }
}

export function impact(snapshot: Snapshot, bundle: string) {
  const tools = Object.keys(snapshot.owners).filter(t => snapshot.owners[t] === bundle)
  const rows = snapshot.bundles?.find(b => b.name === bundle)?.rows
  const presets = snapshot.presets?.filter(p => p.modules.some(m => m === bundle || m.startsWith(bundle + '/'))).map(p => p.id)
  const sessions = snapshot.sessions.filter(s => (s.preset && presets?.includes(s.preset)) ||
    tools.some(t => Object.hasOwn(s.used, t) || Object.hasOwn(s.declared ?? {}, t)))
  return { bundle, rows, presets, tools, sessions: sessions.map(s => s.id), ownership: tools.length ? 'configured (partial)' : 'unknown' }
}

function validSession(s: Session) {
  return s && typeof s.id === 'string' && isCatalog(s.expected) &&
    (s.declared === undefined || isCatalog(s.declared)) && (s.visible === undefined || isCatalog(s.visible)) &&
    s.used && typeof s.used === 'object' && !Array.isArray(s.used) && Object.values(s.used).every(n => count(n) === n)
}

export async function readSnapshot(path: string, profile?: string) {
  const s = await readJsonFile<Snapshot>(path)
  if (s?.format !== 1 || typeof s.profile !== 'string' || (profile && s.profile !== profile) || !Number.isSafeInteger(s.at)) return null
  if (!isCatalog(s.owners) || (s.tools !== undefined && !isCatalog(s.tools))) return null
  if (!Array.isArray(s.sessions) || s.sessions.length > 64 || !s.sessions.every(validSession)) return null
  if (!Array.isArray(s.events) || s.events.length > 512 ||
    !s.events.every(e => e && typeof e.event === 'string' && Number.isSafeInteger(e.at))) return null
  if (s.rows !== undefined && (!Array.isArray(s.rows) || !s.rows.every(r => r && typeof r.id === 'string'))) return null
  if (s.bundles !== undefined && (!Array.isArray(s.bundles) || !s.bundles.every(b => b && Array.isArray(b.rows)))) return null
  if (s.presets !== undefined && (!Array.isArray(s.presets) ||
    !s.presets.every(p => p && Array.isArray(p.modules) && p.modules.every(m => typeof m === 'string')))) return null
  return s
}

// Events can arrive before the async disk read completes. Keep live visibility
// and ordering, add counters, and retain the oldest successful schema.
function mergeSession(saved: Session, live: Session): Session {
  const merged = { ...saved, ...live }
  for (const key of ['requests', 'measured', 'input', 'output', 'attempts', 'retryInput', 'compressions', 'carriedBytes', 'cacheRead', 'cacheWrite'] as const) {
    if (saved[key] !== undefined) merged[key] = count(saved[key]) + count(live[key])
  }
  const names = [...new Set([...Object.keys(live.used), ...Object.keys(saved.used)])].slice(0, cap)
  merged.used = Object.fromEntries(names.map(name => [name, count(live.used[name]) + count(saved.used[name])]))
  const expected = { ...live.expected, ...saved.expected }
  merged.expected = Object.fromEntries(names.filter(name => Object.hasOwn(expected, name)).map(name => [name, expected[name]!]))
  return merged
}

export class Recorder {
  private sessions = new Map<string, Session>()
  private events: Observation[] = []
  private graph: Inventory
  private queue = Promise.resolve()
  private dirty = false
  private readonly recentFailures: Observation[] = []
  private readonly restore: Promise<void>

  constructor(private host: KeelwatchHost, private profile: string, private dsh: string | null,
    private cost: CostAttributionConfig, private path: string) {
    this.graph = { owners: cost.toolToBundle }
    this.restore = readSnapshot(path, profile).then(saved => {
      if (!saved) return
      const cutoff = Date.now() - cost.retentionDays * 86_400_000
      const live = this.sessions
      this.sessions = new Map()
      for (const s of saved.sessions) {
        if (!Number.isSafeInteger(s.at) || s.at < cutoff) continue
        this.sessions.set(s.id, { ...s, visible: undefined, declared: undefined, truncated: false,
          changed: false, lastCache: undefined, schemaBytes: 0 })
      }
      for (const [id, session] of live) {
        const prior = this.sessions.get(id)
        this.sessions.delete(id)
        this.sessions.set(id, prior ? mergeSession(prior, session) : session)
        if (this.sessions.size > 64) this.sessions.delete(this.sessions.keys().next().value!)
      }
      this.events = [...saved.events.filter(e => e.at >= cutoff), ...this.events].slice(-512)
      this.record({ event: 'resume', target: saved.dsh ?? 'unknown' })
    }).catch(() => {})
  }

  private session(id: string) {
    const key = sessionKey(id)
    const s: Session = this.sessions.get(key) ?? {
      id: key, at: 0, expected: {}, used: {}, requests: 0, measured: 0, input: 0, output: 0,
      attempts: 0, retryInput: 0, compressions: 0, schemaBytes: 0, carriedBytes: 0,
    }
    s.at = Date.now()
    this.sessions.delete(key)
    this.sessions.set(key, s)
    if (this.sessions.size > 64) this.sessions.delete(this.sessions.keys().next().value!)
    this.dirty = true
    return s
  }

  record(event: Omit<Observation, 'at'>) {
    this.events.push({ at: Date.now(), ...event })
    if (this.events.length > 512) this.events.shift()
    this.dirty = true
  }

  observe(id: string, event: { type: string; data: any }) {
    if (!id || !['request/header', 'assistant/message', 'assistant/attempt', 'compaction/summary', 'agent-preset/selected'].includes(event.type)) return
    const s = this.session(id)
    const data = event.data
    if (event.type === 'request/header') {
      const tools: Schema[] = data.header.tools ?? []
      s.model = label(data.header.config?.model)
      s.truncated = tools.length > cap
      const next = catalog(tools)
      s.changed = !!s.declared && JSON.stringify(s.declared) !== JSON.stringify(next)
      s.declared = s.truncated ? undefined : next
      if (this.cost.enabled) s.schemaBytes = Buffer.byteLength(JSON.stringify(tools))
      this.record({ event: event.type, session: s.id, target: label(data.reason) })
    } else if (event.type === 'agent-preset/selected') {
      s.preset = label(data.agentPreset)
    } else if (event.type === 'compaction/summary') {
      s.compressions++
    } else if (this.cost.enabled) {
      const usage = data.usage
      s.requests++
      if (usage && Number.isSafeInteger(usage.inputTokens) && Number.isSafeInteger(usage.outputTokens)) s.measured++
      s.carriedBytes += s.schemaBytes
      if (event.type === 'assistant/attempt') {
        s.attempts++
        s.retryInput += count(usage?.inputTokens)
      }
      s.input += count(usage?.inputTokens)
      s.output += count(usage?.outputTokens)
      if (usage?.cacheReadTokens !== undefined) {
        const read = count(usage.cacheReadTokens)
        s.cacheRead = (s.cacheRead ?? 0) + read
        if (s.changed && s.lastCache && read < s.lastCache / 2) this.record({ event: 'cache', session: s.id, code: 'CACHE_DROP_AFTER_TOOL_CHANGE' })
        s.lastCache = read
      }
      if (usage?.cacheWriteTokens !== undefined) s.cacheWrite = (s.cacheWrite ?? 0) + count(usage.cacheWriteTokens)
      s.changed = false
      this.record({ event: event.type, session: s.id, turn: count(data.turn), step: count(data.step) })
    }
  }

  result(exec: ToolExecutionLike, result: PostToolResultLike, ms?: number) {
    const id = exec.agent?.session?.id ?? exec.agent?.id
    const s = id ? this.session(id) : undefined
    const name = label(exec.name)
    if (!name || typeof result.isError !== 'boolean') return
    const code = result.isError ? label(result.error?.info?.code) ?? 'ERROR' : undefined
    const ignored = result.isError && !isCountableFailure(result)
    const mode = exec.parent ? 'PTC-inner' : 'direct'
    this.record({ event: ignored ? 'ignored' : 'result', session: s?.id, tool: name, mode, ms,
      call: exec.callId && sessionKey(exec.callId), root: exec.rootCallId && sessionKey(exec.rootCallId), code })
    if (!s || ignored) return
    if (code) {
      this.recentFailures.push(this.events.at(-1)!)
      if (this.recentFailures.length > 32) this.recentFailures.shift()
      const recent = this.recentFailures.filter(e => e.session === s.id && e.at > Date.now() - 60_000)
      if (recent.length === 5 && new Set(recent.map(e => e.tool)).size > 1)
        this.record({ event: 'loop', session: s.id, code: 'MULTI_TOOL_FAILURES' })
    }
    if (!Object.hasOwn(s.used, name) && Object.keys(s.used).length >= cap) return
    Object.defineProperty(s.used, name, { enumerable: true, configurable: true, value: (Object.hasOwn(s.used, name) ? s.used[name]! : 0) + 1 })
    if (!code && !exec.parent && !Object.hasOwn(s.expected, name)) {
      const schema = s.declared?.[name] ?? s.visible?.[name]
      Object.defineProperty(s.expected, name, { enumerable: true, configurable: true, value: typeof schema === 'string' ? schema : '' })
    }
  }

  install(invalidate: () => void) {
    const on = (event: string, listener: (...args: any[]) => void) => {
      this.host.on(event, (...args) => {
        try { listener(...args) } catch { /* observation cannot veto host operations */ }
      })
    }
    on('session/event', (session, event) => this.observe(session.id, event))
    on('subagent/start', info => { this.session(info.id).parent = sessionKey(info.parentSessionId) })
    on('agent/created', ({ agent }) => {
      const s = this.session(agent.session?.id ?? agent.id)
      s.visible = visible(this.host, agent)
      s.preset = label(agent.session?.header?.agentPreset ?? agent.options?.preset) ?? s.preset
    })
    this.host.on('agent/pre-step', async ({ agent, step, turn }, next) => {
      try {
        const s = this.session(agent.session?.id ?? agent.id)
        s.visible = visible(this.host, agent)
        this.record({ event: 'step', session: s.id, step, turn })
      } catch { /* always delegate */ }
      return next()
    })
    for (const event of ['tools/change', 'hmr/change', 'hmr/reload', 'plugin-manager/changed', 'plugin-manager/operation']) {
      on(event, data => {
        this.record({ event, target: label(data?.target), mode: label(data?.application ?? data?.stage ?? data?.reason) })
        if (event !== 'tools/change') invalidate()
      })
    }
    this.record({ event: 'boot', target: this.dsh ?? 'unknown' })
  }

  async refresh() {
    await this.restore
    this.graph = await inventory(this.host, this.cost.toolToBundle)
    this.dirty = true
    return this.snapshot()
  }

  snapshot(): Snapshot {
    const cutoff = Date.now() - this.cost.retentionDays * 86_400_000
    return { ...this.graph, format: 1, profile: this.profile, dsh: this.dsh, at: Date.now(),
      sessions: [...this.sessions.values()].filter(s => s.at >= cutoff), events: this.events.filter(e => e.at >= cutoff) }
  }

  flush() {
    return this.queue = this.queue.then(async () => {
      await this.restore
      if (!this.dirty) return
      this.dirty = false
      if (!await writeJsonAtomic(this.path, this.snapshot())) this.dirty = true
    }).catch(() => { this.dirty = true })
  }
}
