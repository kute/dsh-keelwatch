/**
 * Drift Radar: watch what the installed bundles declare against what upstream
 * has actually published, and against the DSH version that is running.
 *
 * The install-time checks already exist (preflight, `engines.dsh` enforcement,
 * market-index filtering); nothing watches *afterwards*. This module only
 * reports — it never edits a manifest and never runs a package manager.
 */
import { readFile, readdir } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import type { DriftRadarConfig } from './config.js'
import { timers, type KeelwatchHost } from './host.js'
import { matchesPattern } from './patterns.js'
import { lookupPackage } from './registry.js'
import { checkEngine, classifyDrift, type DriftLevel } from './semver.js'

export type FindingKind = 'engine-incompatible' | 'dependency-drift' | 'peer-mismatch'

export interface DriftFinding {
  readonly dependency?: string
  readonly packageName: string
  readonly kind: FindingKind
  readonly level: DriftLevel
  readonly declared: string
  readonly latest?: string
  readonly message: string
  /**
   * What to do about it, in one line.
   *
   * Text only, on purpose: writing a pin into a user's manifest is a change
   * this plugin has no business making on its own. The suggestion names the
   * exact version or the exact file so the fix is a copy-paste away.
   */
  readonly suggestion?: string
}

export interface DriftReport {
  readonly scannedAt: number
  readonly dshVersion: string | null
  readonly bundlesScanned: number
  readonly findings: readonly DriftFinding[]
  /** Packages the scanner deliberately did not judge, with the reason. */
  readonly skipped: readonly { packageName: string; reason: string }[]
}

export interface BundleManifest {
  readonly profile: string
  readonly patch?: string
  readonly entry?: string
  readonly enginesNode?: string
  readonly name: string
  readonly version: string
  readonly directory: string
  readonly enginesDsh?: string
  readonly peerDependencies: Readonly<Record<string, string>>
  readonly dependencies: Readonly<Record<string, string>>
  readonly isBundle: boolean
}

export type { KeelwatchHost } from './host.js'

/** `$DSH_HOME`, defaulting to the documented platform location. */
export function resolveDshHome(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env['DSH_HOME']
  return configured === undefined || configured === '' ? join(homedir(), '.dsh') : configured
}

/**
 * The running DSH version.
 *
 * Every official `@deepseek-ai/dsh*` package is versioned in lockstep with the
 * launcher, so a resolvable sibling is a sound fallback when the launcher
 * package itself is not reachable from the profile.
 */
export function runningDshVersion(): string | null {
  const fromEnv = process.env['DSH_VERSION']
  if (fromEnv !== undefined && fromEnv.trim() !== '') return fromEnv.trim()

  const require = createRequire(import.meta.url)
  // DSH 0.3 launches the CLI without profileContext.runtimeVersion.
  if (process.argv[1]) {
    try {
      const launcher = require(join(dirname(process.argv[1]), '..', 'package.json'))
      if (launcher.name === '@deepseek-ai/dsh' && typeof launcher.version === 'string') return launcher.version
    } catch { /* not a packaged CLI */ }
  }
  for (const candidate of ['@deepseek-ai/dsh/package.json', '@deepseek-ai/dsh-tools/package.json']) {
    try {
      const manifest = require(candidate) as { version?: unknown }
      if (typeof manifest.version === 'string') return manifest.version
    } catch {
      // Fall through: the profile resolution may hide this package.
    }
  }
  return null
}

export async function readManifest(directory: string, profile = ''): Promise<BundleManifest | null> {
  try {
    const raw = await readFile(join(directory, 'package.json'), 'utf8')
    const parsed = JSON.parse(raw) as Record<string, unknown>
    const name = parsed['name']
    const version = parsed['version']
    if (typeof name !== 'string' || typeof version !== 'string') return null
    const engines = parsed['engines']
    const dshEngine =
      typeof engines === 'object' && engines !== null ? (engines as Record<string, unknown>)['dsh'] : undefined
    const dsh = parsed['dsh']
    const bundle = typeof dsh === 'object' && dsh !== null ? (dsh as Record<string, unknown>)['bundle'] : undefined
    const asRecord = (value: unknown): Record<string, string> => {
      if (typeof value !== 'object' || value === null) return {}
      const result: Record<string, string> = {}
      for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
        if (typeof raw === 'string') result[key] = raw
      }
      return result
    }
    const patch = asRecord(bundle).patch
    return {
      profile, patch, entry: typeof parsed.main === 'string' ? parsed.main : undefined,
      enginesNode: asRecord(engines).node,
      name,
      version,
      directory,
      ...(typeof dshEngine === 'string' ? { enginesDsh: dshEngine } : {}),
      peerDependencies: asRecord(parsed['peerDependencies']),
      dependencies: asRecord(parsed['dependencies']),
      isBundle: typeof bundle === 'object' && bundle !== null,
    }
  } catch {
    return null
  }
}

async function listPackageDirectories(nodeModules: string): Promise<string[]> {
  let entries: string[]
  try {
    entries = await readdir(nodeModules)
  } catch {
    return []
  }
  const directories: string[] = []
  for (const entry of entries) {
    if (entry.startsWith('.')) continue
    if (entry.startsWith('@')) {
      let scoped: string[]
      try {
        scoped = await readdir(join(nodeModules, entry))
      } catch {
        continue
      }
      for (const child of scoped) directories.push(join(nodeModules, entry, child))
      continue
    }
    directories.push(join(nodeModules, entry))
  }
  return directories
}

/** Keep copies from different profiles separate. */
export async function collectInstalledBundles(dshHome: string, selected?: string, unreadable?: string[]): Promise<BundleManifest[]> {
  const profilesDirectory = join(dshHome, 'profiles')
  let profiles: string[]
  try {
    profiles = selected === undefined ? await readdir(profilesDirectory) : [selected]
  } catch {
    return []
  }

  const found: BundleManifest[] = []
  for (const profile of profiles) {
    const directories = await listPackageDirectories(join(profilesDirectory, profile, 'node_modules'))
    for (const directory of directories) {
      const manifest = await readManifest(directory, profile)
      if (!manifest) unreadable?.push(directory.split('node_modules/').pop() ?? profile)
      if (manifest === null) continue
      found.push(manifest)
    }
  }
  return found.sort((a, b) => a.name.localeCompare(b.name))
}

export function suggestionForFinding(finding: Pick<DriftFinding, 'kind' | 'declared' | 'latest' | 'packageName' | 'dependency'>): string {
  if (finding.kind === 'engine-incompatible') {
    return `upgrade ${finding.packageName} to a version whose engines.dsh admits this DSH, or disable it (keelwatch_report action=disable bundle=${finding.packageName})`
  }
  return `check the resolved ${finding.dependency ?? 'dependency'} against ${finding.declared}; verify before you upgrade ${finding.packageName}`
}

function isWhitelisted(name: string, whitelist: readonly string[]): boolean {
  return whitelist.some((pattern) => matchesPattern(pattern, name))
}

function severityOf(level: DriftLevel, alertLevel: DriftRadarConfig['alertLevel']): boolean {
  if (alertLevel === 'all') return level !== 'none' && level !== 'skipped'
  if (alertLevel === 'minor') return level === 'major' || level === 'minor'
  return level === 'major'
}

export interface ScanOptions {
  readonly profile?: string
  readonly dshHome?: string
  readonly dshVersion?: string | null
  /** Injected for tests; defaults to the real registry lookup. */
  readonly lookup?: typeof lookupPackage
}

/**
 * One full scan.
 *
 * Ordering matters: an `engines.dsh` mismatch means the launcher will refuse
 * the bundle outright, so that finding is emitted before any registry work.
 */
export async function scanDrift(config: DriftRadarConfig, options: ScanOptions = {}): Promise<DriftReport> {
  const dshHome = options.dshHome ?? resolveDshHome()
  const dshVersion = options.dshVersion === undefined ? runningDshVersion() : options.dshVersion
  const lookup = options.lookup ?? lookupPackage
  const unreadable: string[] = []
  const bundles = config.enabled ? await collectInstalledBundles(dshHome, options.profile, unreadable) : []

  const findings: DriftFinding[] = []
  const skipped = unreadable.map(packageName => ({ packageName, reason: 'manifest unreadable' }))
  let scanned = 0
  // One unreachable registry stops the rest of this scan: offline and
  // intranet-only machines would otherwise pay one timeout per dependency and
  // then report every package as "skipped", which reads as 19 problems.
  let registryDown: string | null = null

  for (const bundle of bundles) {
    if (isWhitelisted(bundle.name, config.whitelist)) {
      skipped.push({ packageName: bundle.name, reason: 'whitelisted' })
      continue
    }
    scanned += 1
    if (bundle.enginesDsh && !dshVersion) skipped.push({ packageName: bundle.name, reason: 'unknown DSH version' })
    for (const [dependency, declared] of Object.entries(bundle.peerDependencies)) {
      if (!/^@deepseek-ai\/[\w.-]+$/.test(dependency)) continue
      const lockstep = /^@deepseek-ai\/dsh(?:-|$)/.test(dependency)
      const resolved = await readManifest(join(bundle.directory, 'node_modules', dependency))
      const actual = resolved?.version ?? bundles.find(b => b.name === dependency && b.profile === bundle.profile)?.version
      const version = actual ?? (lockstep ? dshVersion : undefined)
      if (!version && !lockstep) continue // host-supplied peer: no claim without a resolved version
      const peer = checkEngine(declared, version ?? '')
      if (peer.level === 'skipped') skipped.push({ packageName: bundle.name, reason: peer.reason })
      if (peer.level === 'major') findings.push({ packageName: bundle.name, dependency, kind: 'peer-mismatch',
        declared, level: 'major', message: `${dependency} ${declared} vs ${actual ? 'resolved' : 'inferred from DSH'} ${version}` })
    }

    if (bundle.enginesDsh !== undefined && dshVersion !== null) {
      const engine = checkEngine(bundle.enginesDsh, dshVersion)
      if (engine.level === 'major') {
        const engineFinding: DriftFinding = {
          packageName: bundle.name,
          kind: 'engine-incompatible',
          level: 'major',
          declared: bundle.enginesDsh,
          message: `${bundle.name}@${bundle.version} declares engines.dsh "${bundle.enginesDsh}" but DSH ${dshVersion} is running`,
        }
        findings.push({ ...engineFinding, suggestion: suggestionForFinding(engineFinding) })
      } else if (engine.level === 'skipped') {
        skipped.push({ packageName: bundle.name, reason: engine.reason })
      }
    }

    // Only the official `@deepseek-ai/*` dependencies are re-checked: they move
    // in lockstep with DSH, which is the failure mode this radar exists for.
    for (const [dependency, declared] of Object.entries(bundle.dependencies)) {
      if (!dependency.startsWith('@deepseek-ai/')) continue
      if (registryDown !== null) {
        skipped.push({ packageName: `${bundle.name} -> ${dependency}`, reason: `registry unreachable earlier in this scan (${registryDown})` })
        continue
      }
      const facts = await lookup(dependency, { registryUrl: config.registryUrl, timeoutMs: config.requestTimeoutMs })
      if (facts.status !== 'ok' || facts.latest === undefined) {
        if (facts.status === 'unreachable') registryDown = facts.detail ?? 'unreachable'
        skipped.push({ packageName: `${bundle.name} -> ${dependency}`, reason: facts.detail ?? facts.status })
        continue
      }
      const drift = classifyDrift(declared, facts.latest)
      if (drift.level === 'skipped') {
        skipped.push({ packageName: `${bundle.name} -> ${dependency}`, reason: drift.reason })
        continue
      }
      if (!severityOf(drift.level, config.alertLevel)) continue
      const driftFinding: DriftFinding = {
        dependency,
        packageName: bundle.name,
        kind: 'dependency-drift',
        level: drift.level,
        declared,
        latest: facts.latest,
        message: `${bundle.name} pins ${dependency} "${declared}" but upstream latest is ${facts.latest} (${drift.level})`,
      }
      findings.push({ ...driftFinding, suggestion: suggestionForFinding(driftFinding) })
    }
  }

  return { scannedAt: Date.now(), dshVersion, bundlesScanned: scanned, findings, skipped }
}

/** Format a report as the log line the user actually reads. */
export function summarize(report: DriftReport): string {
  const head = `keelwatch: drift scan over ${report.bundlesScanned} bundle(s)`
  if (!report.bundlesScanned || report.skipped.length) {
    if (!report.findings.length) return `${head}: incomplete (${report.skipped.length} skipped)`
  }
  if (report.findings.length === 0) return `${head}: no findings`
  const lines = report.findings.map((finding) =>
    finding.suggestion === undefined ? `  - ${finding.message}` : `  - ${finding.message}\n    → ${finding.suggestion}`,
  )
  return [`${head}: ${report.findings.length} finding(s)`, ...lines].join('\n')
}

/**
 * Register the periodic scan.
 *
 * The timer comes from the host (`ctx.timer`, provided by
 * `@deepseek-ai/cordis-plugin-timer`) so the interval dies with the fiber; a
 * bare `setInterval` would keep the process awake after unload.
 */
export function startDriftRadar(
  host: KeelwatchHost,
  config: DriftRadarConfig,
  onReport?: (report: DriftReport) => void,
  scan: () => Promise<DriftReport> = () => scanDrift(config),
): void {
  const run = (): void => {
    void scan()
      .then((report) => {
        if (report.findings.length > 0) host.logger?.warn(summarize(report))
        try {
          onReport?.(report)
        } catch {
          // A history hook must never fail the scan that produced the data.
        }
      })
      .catch((error: unknown) => {
        host.logger?.warn(`keelwatch: drift scan failed: ${error instanceof Error ? error.message : String(error)}`)
      })
  }

  run()
  if (config.checkIntervalHours > 0) {
    timers(host).interval(run, config.checkIntervalHours * 3_600_000)
  }
}

/** One shared scan for the timer, report and dashboard. Invalidate on profile changes. */
export function driftCache(config: DriftRadarConfig, options: ScanOptions) {
  let current: Promise<DriftReport> | undefined
  let until = 0
  function scan() {
    if (!current || Date.now() >= until) {
      until = Infinity
      const request = scanDrift(config, options)
      current = request
      request.then(report => {
        if (request === current) until = Date.now() + (report.skipped.length ? 30_000 : 300_000)
      }, () => { if (request === current) until = 0 })
    }
    return current
  }
  return { scan, invalidate() { until = 0 } }
}
