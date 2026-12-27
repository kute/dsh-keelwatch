/**
 * Failure Brake: stop a repeatedly failing tool from being retried into a
 * token fire.
 *
 * What the host already guarantees (upstream `docs/subsystems/tools.zh.md`):
 * a thrown tool becomes a structured error and does not end the turn. So the
 * remaining damage is amplification — the model retries a broken tool with new
 * arguments, each attempt paying a timeout plus a round trip. This module
 * brakes that pattern and nothing else: it never kills an in-flight call, never
 * rewrites arguments, and never touches the tool registry.
 */
import type { FailureBrakeConfig } from './config.js'
import { matchesPattern } from './patterns.js'
import type { KeelwatchHost, PostToolResultLike, ToolExecutionLike } from './host.js'
import { sessionKey } from './profile.js'

export interface BrakeState {
  /** Consecutive failures since the last success. */
  failures: number
  /** When the brake opened; `null` while closed. */
  openedAt: number | null
  /** A single half-open probe is already in flight. */
  probeInFlight: boolean
  probeId?: string
  backoff?: number
  window?: boolean[]
  /** Only the structured code is retained. */
  lastError?: { code: string }
}

export type BrakeVerdict = { deny: false; reason?: never } | { deny: true; reason: string }

/**
 * Error codes that must not count as failures.
 *
 * Two families:
 * - cancellation the *user* caused (`ABORTED*`): stopping a turn is not a tool
 *   defect, and counting it would brake a perfectly healthy tool;
 * - this plugin's own denial (`TOOL_COOLED_DOWN`): a denied call is materialized
 *   as an error result, and if that were counted the brake would re-arm itself
 *   forever on the strength of its own refusals.
 */
const NON_COUNTABLE_CODES = new Set(['ABORTED', 'ABORTED_BEFORE_DISPATCH', 'TOOL_COOLED_DOWN'])

/**
 * Whether one settled call is a real failure worth counting.
 *
 * Reads the structured error identity rather than the message text: the host
 * exposes `error.info.code` for exactly this distinction.
 */
export function isCountableFailure(result: PostToolResultLike): boolean {
  if (result?.isError !== true) return false
  const info = (result as { error?: { info?: { code?: unknown } } }).error?.info
  const code = info?.code
  if (typeof code === 'string' && (NON_COUNTABLE_CODES.has(code) || code.startsWith('ABORTED_'))) return false
  return true
}

/**
 * The Closed → Open → Half-open machine, pure and clock-injected.
 *
 * Kept free of host types so it can be unit-tested without a Cordis context and
 * so the persistence layer (Phase 2b) can snapshot it verbatim.
 */
export class FailureBrake {
  private readonly states = new Map<string, BrakeState>()
  /** Monotonic counter of state changes, used by the persistence layer. */
  private revision = 0

  constructor(private readonly config: FailureBrakeConfig, private readonly change?: (tool: string, action: string) => void) {}

  get mode() { return this.config.action }

  /** Whether this tool is subject to braking at all. */
  covers(tool: string): boolean {
    if (!this.config.enabled) return false
    if (this.config.neverBrake.some((pattern) => matchesPattern(pattern, tool))) return false
    if (this.config.exclude.some((pattern) => matchesPattern(pattern, tool))) return false
    if (this.config.tools.length > 0 && !this.config.tools.some((pattern) => matchesPattern(pattern, tool))) return false
    return true
  }

  private stateOf(tool: string): BrakeState {
    const existing = this.states.get(tool)
    if (existing !== undefined) return existing
    const created: BrakeState = { failures: 0, openedAt: null, probeInFlight: false }
    if (this.states.size >= 1024) this.states.delete(this.states.keys().next().value!)
    this.states.set(tool, created)
    return created
  }

  /**
   * Record one settled call.
   *
   * Log mode tracks hypothetical cooldowns separately from enforcement.
   */
  observe(tool: string, isError: boolean, now: number = Date.now(), error?: { code?: string }, key = tool, callId?: string): void {
    if (!this.covers(tool)) return
    const state = this.stateOf(key)
    // A call already in flight when the brake opened cannot act as the probe.
    if (state.openedAt !== null && !state.probeInFlight && this.mode === 'brake') return
    if (state.probeInFlight && state.probeId !== callId) return
    if (error?.code && (NON_COUNTABLE_CODES.has(error.code) || error.code.startsWith('ABORTED_'))) {
      if (error.code !== 'TOOL_COOLED_DOWN') {
        state.probeInFlight = false
        delete state.probeId
      }
      return
    }
    const probe = state.probeInFlight
    state.probeInFlight = false
    delete state.probeId
    if (this.config.windowSize) {
      const window = state.window ??= []
      window.push(isError)
      if (window.length > this.config.windowSize) window.shift()
    }
    this.revision += 1
    if (!isError) {
      if (state.openedAt !== null) {
        delete state.window
        this.change?.(key, 'recovered')
      }
      delete state.backoff
      delete state.lastError
      state.failures = 0
      state.openedAt = null
      state.probeInFlight = false
      return
    }
    state.failures += 1
    state.probeInFlight = false
    if (error?.code) state.lastError = { code: error.code }
    else delete state.lastError
    if (state.openedAt !== null) {
      // A failed probe re-opens for a full cooldown.
      if (probe || this.mode === 'log') {
        state.openedAt = now
        if (probe) state.backoff = Math.min(this.config.maxBackoff ?? 1, 2 * (state.backoff ?? 1))
      }
      return
    }
    const threshold = Object.hasOwn(this.config.thresholds ?? {}, tool) ? this.config.thresholds[tool]! : this.config.maxConsecutiveErrors
    const window = state.window
    if (state.failures >= threshold || (window && window.length === this.config.windowSize &&
        window.filter(Boolean).length * 100 >= this.config.failurePercent * window.length)) {
      state.openedAt = now
      this.change?.(key, this.mode === 'log' ? 'would-brake' : 'opened')
    }
  }

  private cooldownMs(): number {
    return this.config.cooldownMinutes * 60_000
  }

  /**
   * Decide one dispatch.
   *
   * While open, every call is denied. Once the cooldown elapsed, exactly one
   * probe is admitted; if that probe fails, `observe` re-opens the brake.
   */
  check(tool: string, now: number = Date.now(), key = tool, callId?: string): BrakeVerdict {
    if (this.config.action !== 'brake') return { deny: false }
    if (!this.covers(tool)) return { deny: false }
    const state = this.states.get(key)
    if (state === undefined || state.openedAt === null) return { deny: false }

    if (now - state.openedAt < this.cooldownMs() * (state.backoff ?? 1) || state.probeInFlight) {
      return { deny: true, reason: this.denyReason(tool, state) }
    }
    state.probeInFlight = true
    state.probeId = callId
    return { deny: false }
  }

  private denyReason(tool: string, state: BrakeState): string {
    const last = state.lastError
    const detail = last ? ` Last error: ${last.code}.` : ''
    const suggestion = suggestionFor(last?.code)
    return (
      `keelwatch: ${tool} reached its failure threshold and is cooling down ` +
      `for ${this.config.cooldownMinutes * (state.backoff ?? 1)} minute(s). Do not retry the same call; ${suggestion} ` +
      `Otherwise tell the user what failed.${detail}`
    )
  }

  /** Monotonic count of observed calls; the persist layer compares it. */
  getRevision(): number {
    return this.revision
  }

  /** Snapshot for persistence and for the report tool. */
  snapshot(): Record<string, BrakeState> {
    return Object.fromEntries([...this.states].map(([tool, state]) => {
      const { probeId, ...rest } = state
      return [tool, { ...rest, ...(state.window && { window: [...state.window] }), probeInFlight: false }]
    }))
  }

  /** Restore a snapshot taken by {@link snapshot}. */
  restore(snapshot: Readonly<Record<string, BrakeState>>): void {
    for (const [tool, state] of Object.entries(snapshot)) {
      if (this.states.size >= 1024 || this.states.has(tool) || !state || !Number.isSafeInteger(state.failures) ||
        state.failures < 0 || (state.openedAt !== null && (!Number.isSafeInteger(state.openedAt) || state.openedAt > Date.now()))) continue
      const restored: BrakeState = { failures: state.failures, openedAt: state.openedAt, probeInFlight: false }
      if (Array.isArray(state.window) && this.config.windowSize) restored.window = state.window.slice(-this.config.windowSize).map(Boolean)
      if (state.backoff && Number.isInteger(state.backoff)) restored.backoff = Math.max(1, Math.min(this.config.maxBackoff ?? 1, state.backoff))
      if (typeof state.lastError?.code === 'string') restored.lastError = { code: state.lastError.code.slice(0, 64) }
      this.states.set(tool, restored)
    }
  }

  /** Test/report hook: tools currently braking. */
  openTools(now: number = Date.now()): string[] {
    return this.mode === 'brake' ? this.cooldowns(now).map(row => row.key) : []
  }

  cooldowns(now = Date.now()) {
    return [...this.states].flatMap(([key, state]) => {
      if (state.openedAt === null) return []
      const until = state.openedAt + this.cooldownMs() * (state.backoff ?? 1)
      return until > now || state.probeInFlight ? [{ key, until, probe: state.probeInFlight, mode: this.mode }] : []
    })
  }
}

/**
 * Turn an error code into one actionable next step.
 *
 * A brake that only says "no" pushes the retry onto a neighbouring tool; naming
 * the likely cause lets the model change approach instead of repeating it. The
 * mapping is deliberately narrow — it only speaks for codes whose meaning is
 * unambiguous.
 */
export function suggestionFor(code: string | undefined): string {
  switch (code) {
    case 'ENOENT':
      return 'check that the path exists before calling again;'
    case 'EACCES':
    case 'EPERM':
      return 'the path or command is not permitted for this process — pick a writable location;'
    case 'EISDIR':
      return 'that path is a directory — list it instead of reading it as a file;'
    case 'TOOL_TIMEOUT':
      return 'narrow the scope (fewer paths, smaller range) or use a faster tool;'
    case 'UNKNOWN_TOOL':
      return 'confirm the tool name against the available tools;'
    case 'INVALID_ARGUMENTS':
    case 'TOOL_OUTPUT_INVALID':
      return 're-read the tool schema and fix the arguments;'
    default:
      return 'change the approach (different tool, smaller scope, or check the precondition first).'
  }
}

/**
 * Gate dispatch and observe only the final, frozen result.
 *
 * `tools/pre-execute` denies with a structured reason (the model reads it and
 * moves on, the turn continues) and `tools/result` does the accounting.
 * Every listener body is guarded: an exception inside a monitor must never
 * become a tool failure.
 */
export function installFailureBrake(host: KeelwatchHost, config: FailureBrakeConfig, change?: (tool: string, action: string) => void): FailureBrake {
  const brake = new FailureBrake(config, change)
  const key = (exec: ToolExecutionLike) => {
    const id = exec.agent?.session?.id ?? exec.agent?.id
    return id ? `${sessionKey(id)}:${exec.name}` : exec.name
  }

  host.on('tools/result', (exec: ToolExecutionLike, result: PostToolResultLike) => {
    try {
      const code = result.error?.info?.code
      if (typeof result.isError === 'boolean') brake.observe(exec.name, result.isError, Date.now(),
        { code: typeof code === 'string' && /^[A-Z0-9_:-]{1,64}$/.test(code) ? code : undefined }, key(exec), exec.callId)
    } catch (error) {
      host.logger?.warn(`keelwatch: result accounting failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  })

  host.on('tools/pre-execute', async (exec: ToolExecutionLike, next: () => Promise<unknown>) => {
    try {
      const verdict = brake.check(exec.name, Date.now(), key(exec), exec.callId)
      if (verdict.deny) {
        host.logger?.warn(`keelwatch: braked ${exec.name} (cooldown active)`)
        return {
          kind: 'deny',
          reason: verdict.reason,
          info: { name: 'KeelwatchBrake', code: 'TOOL_COOLED_DOWN' },
        }
      }
    } catch (error) {
      host.logger?.warn(`keelwatch: pre-execute check failed: ${error instanceof Error ? error.message : String(error)}`)
    }
    return next()
  })

  return brake
}
