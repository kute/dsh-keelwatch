import { normalizeConfig } from './config.js';
import { registerConfigApi } from './config-api.js';
import { registerDashboard } from './dashboard.js';
import { installCostAttribution } from './cost-attribution.js';
import { driftCache, startDriftRadar } from './drift-radar.js';
import { join } from 'node:path';
import { Recorder } from './continuity.js';
import { profileOf } from './profile.js';
import { installFailureBrake } from './failure-brake.js';
import { timers } from './host.js';
import { HistoryLog } from './history.js';
import { readHealth } from './plugin-health.js';
import { registerReportTool } from './report-tool.js';
import { TokenAttribution } from './token-attribution.js';
import { readJsonFile, writeJsonAtomic } from './state-store.js';
/** Cordis row name; short because it prefixes every log line. */
export const name = 'keelwatch';
/**
 * Required services.
 *
 * `tools` is declared statically rather than reached through `ctx.inject` or
 * `ctx.get`: reading an un-injected service off a Cordis context throws
 * `cannot get property "tools" without inject`, and that throw silently cost
 * this plugin its only tool. Timer names differ between host versions.
 */
export const inject = ['tools'];
export { Config } from './config.js';
const SAVE_INTERVAL_MS = 30_000;
/**
 * Restore and continuously persist the brake state.
 *
 * Persistence is best effort in both directions: an unreadable snapshot means
 * "start closed" (the safe direction — never brake on stale evidence), and a
 * failed write only costs continuity, never a tool call.
 */
function wirePersistence(host, brake, path) {
    let savedRevision = 0;
    let pending = Promise.resolve();
    const save = () => {
        const revision = brake.getRevision();
        if (revision === savedRevision)
            return pending;
        const payload = { version: 2, mode: brake.mode, savedAt: Date.now(), tools: brake.snapshot() };
        return pending = pending.then(async () => {
            if (await writeJsonAtomic(path, payload))
                savedRevision = revision;
        }).catch(() => { });
    };
    void readJsonFile(path).then((state) => {
        if (state?.version !== 2 || state.mode !== brake.mode || !Number.isFinite(state.savedAt) ||
            Date.now() - state.savedAt > 86400000 || state.savedAt > Date.now())
            return;
        try {
            brake.restore(state.tools);
            const open = brake.openTools();
            if (open.length > 0)
                host.logger?.warn(`keelwatch: restored brake state, still braking ${open.join(', ')}`);
        }
        catch (error) {
            host.logger?.warn(`keelwatch: brake snapshot ignored: ${error instanceof Error ? error.message : String(error)}`);
        }
    });
    timers(host).interval(save, SAVE_INTERVAL_MS);
    // Final flush on unload; the disposer runs before the fiber's other resources
    // are released, so the timer and the disk write still work here.
    host.effect?.(() => () => save());
}
/**
 * Plugin entry point.
 *
 * Every branch is guarded and nothing here throws: a monitoring plugin that can
 * stop the host from booting is a net loss, so a broken configuration degrades
 * to "no monitoring" with one log line.
 */
export function apply(ctx, config) {
    const host = ctx;
    const normalized = normalizeConfig(config);
    const scope = profileOf(host);
    const history = new HistoryLog(join(scope.dir, 'history.jsonl'), normalized.costAttribution.retentionDays);
    const timer = timers(host);
    const radar = driftCache(normalized.driftRadar, scope);
    const recorder = normalized.costAttribution.captureRuntime && (normalized.costAttribution.enabled || normalized.driftRadar.enabled || normalized.dashboard.enabled)
        ? new Recorder(host, scope.profile, scope.dshVersion, normalized.costAttribution, join(scope.dir, 'runtime.json')) : undefined;
    if (recorder) {
        try {
            let scheduled = false;
            recorder.install(() => {
                radar.invalidate();
                if (scheduled)
                    return;
                scheduled = true;
                timer.timeout?.(() => {
                    scheduled = false;
                    void recorder.refresh().catch(() => { });
                }, 500);
            });
            timer.interval(() => void recorder.flush(), SAVE_INTERVAL_MS);
            host.effect?.(() => () => recorder.flush());
            if (!normalized.costAttribution.enabled)
                host.on('tools/result', (exec, result) => {
                    try {
                        recorder.result(exec, result);
                    }
                    catch { /* optional */ }
                });
        }
        catch (error) {
            host.logger?.warn(`keelwatch: observation unavailable: ${describe(error)}`);
        }
    }
    const injectService = ctx.inject;
    let brake;
    let ledger;
    let tokens;
    if (normalized.driftRadar.enabled) {
        try {
            startDriftRadar(host, normalized.driftRadar, (report) => {
                const findings = report.findings.length;
                if (!findings && (!report.bundlesScanned || report.skipped.length)) {
                    void history.append({ kind: 'drift', level: 'info',
                        en: `Incomplete scan: ${report.bundlesScanned} packages, ${report.skipped.length} skipped.`,
                        zh: `扫描证据不足：${report.bundlesScanned} 个包，跳过 ${report.skipped.length} 项。` });
                    return;
                }
                const major = report.findings.filter((finding) => finding.level === 'major').length;
                void history.append({
                    kind: 'drift',
                    level: findings === 0 ? 'ok' : major > 0 ? 'warn' : 'info',
                    en: findings === 0
                        ? `Drift scan: ${report.bundlesScanned} packages scanned, nothing drifted past the "${normalized.driftRadar.alertLevel}" level.`
                        : `Drift scan: ${findings} finding(s) across ${report.bundlesScanned} packages${major > 0 ? `, ${major} major` : ''}.`,
                    zh: findings === 0
                        ? `依赖漂移扫描：扫描 ${report.bundlesScanned} 个包，没有超出「${normalized.driftRadar.alertLevel}」级别的漂移。`
                        : `依赖漂移扫描：${report.bundlesScanned} 个包中发现 ${findings} 处${major > 0 ? `，其中 ${major} 处为大版本` : ''}。`,
                    detail: report.findings.map((finding) => `${finding.packageName}: ${finding.message}`).join('\n'),
                });
            }, radar.scan);
        }
        catch (error) {
            host.logger?.warn(`keelwatch: drift radar disabled after load error: ${describe(error)}`);
        }
    }
    if (normalized.failureBrake.enabled) {
        try {
            brake = installFailureBrake(host, normalized.failureBrake, (tool, action) => {
                recorder?.record({ event: 'brake', target: tool, mode: action });
                void history.append({ kind: 'brake', level: action === 'recovered' ? 'ok' : 'warn',
                    en: `${tool}: ${action}`, zh: `刹车策略 ${tool}: ${action}` });
            });
            wirePersistence(host, brake, join(scope.dir, 'brake.json'));
        }
        catch (error) {
            host.logger?.warn(`keelwatch: failure brake disabled after load error: ${describe(error)}`);
        }
    }
    if (normalized.costAttribution.enabled) {
        try {
            ledger = installCostAttribution(host, normalized.costAttribution, recorder?.result.bind(recorder));
        }
        catch (error) {
            host.logger?.warn(`keelwatch: cost attribution disabled after load error: ${describe(error)}`);
        }
    }
    if (normalized.costAttribution.enabled) {
        try {
            const attribution = new TokenAttribution(host.logger, normalized.costAttribution.previews);
            // The append feed is fire-and-forget and observer failures are contained
            // by the host; the extra guard keeps a bug here from ever touching a turn.
            host.on('session/event', (session, event) => {
                try {
                    attribution.observe(session, event);
                }
                catch (error) {
                    host.logger?.warn(`keelwatch: token observation failed: ${describe(error)}`);
                }
            });
            tokens = attribution;
        }
        catch (error) {
            host.logger?.warn(`keelwatch: token attribution disabled after load error: ${describe(error)}`);
        }
    }
    // Same pattern as the tool registry: wait for the service instead of probing
    // for it, because a missing provider at this instant is a load-order artefact,
    // not a profile without a webserver.
    const mountConfigPage = (webServer) => {
        try {
            registerConfigApi({ host, history, activeConfig: normalized, ...(webServer === undefined ? {} : { webServer }) });
        }
        catch (error) {
            host.logger?.warn(`keelwatch: config page disabled after load error: ${describe(error)}`);
        }
        // Opt-in: default off, so an install exposes no extra route until asked.
        if (normalized.dashboard.enabled) {
            try {
                registerDashboard({
                    host,
                    recorder, scan: radar.scan,
                    ...(webServer === undefined ? {} : { webServer }),
                    ...(history === undefined ? {} : { history }),
                    ...(brake === undefined ? {} : { brake }),
                    ...(ledger === undefined ? {} : { ledger }),
                    ...(tokens === undefined ? {} : { tokens }),
                    driftConfig: normalized.driftRadar,
                    brakeConfig: normalized.failureBrake,
                    costConfig: normalized.costAttribution,
                    refreshSeconds: normalized.dashboard.refreshSeconds,
                });
            }
            catch (error) {
                host.logger?.warn(`keelwatch: dashboard disabled after load error: ${describe(error)}`);
            }
        }
    };
    if (typeof injectService === 'function') {
        try {
            injectService.call(ctx, ['webServer'], (inner) => mountConfigPage(inner.webServer));
        }
        catch (error) {
            host.logger?.warn(`keelwatch: config page injection failed: ${describe(error)}`);
        }
    }
    else {
        mountConfigPage();
    }
    // Report one broken bundle early instead of waiting for the user to notice a
    // missing capability. Deferred: the manager lists bundles only after the
    // loader has settled.
    // Bundle health: one check shortly after startup (the manager lists bundles
    // only once the loader settled) and then on the same period as the drift
    // scan, so "checkIntervalHours" is the single answer to "how often does this
    // look at my plugins?".
    const checkBundles = () => {
        void recorder?.refresh().catch(() => { });
        void readHealth(host)
            .then((health) => {
            if (!health.available)
                return;
            if (health.problems.length === 0) {
                void history.append({
                    kind: 'bundle',
                    level: 'ok',
                    en: `Bundle check: ${health.scanned} bundles tracked, none failed to load.`,
                    zh: `插件包检查：跟踪 ${health.scanned} 个包，没有加载失败。`,
                });
                return;
            }
            const lines = health.problems.map((problem) => `  - ${problem.bundle}: ${problem.detail}`);
            host.logger?.warn([`keelwatch: ${health.problems.length} bundle(s) failed to load`, ...lines, '  run keelwatch_report to inspect'].join('\n'));
            // stderr too: a broken bundle must be visible in the launcher's log even
            // when nobody opens a session.
            console.error([
                `[keelwatch] ${health.problems.length} bundle(s) failed to load`,
                ...lines,
                '  fix: keelwatch_report action=disable bundle=<name>, then restart',
            ].join('\n'));
            void history.append({
                kind: 'bundle',
                level: 'error',
                en: `Bundle check: ${health.problems.length} of ${health.scanned} bundles failed to load (${health.problems
                    .map((problem) => problem.bundle)
                    .join(', ')}).`,
                zh: `插件包检查：${health.scanned} 个包里有 ${health.problems.length} 个加载失败（${health.problems
                    .map((problem) => problem.bundle)
                    .join('、')}）。`,
            });
        })
            .catch(() => undefined);
    };
    if (typeof timer.timeout === 'function')
        timer.timeout(checkBundles, 5_000);
    else
        checkBundles();
    if (normalized.driftRadar.enabled && normalized.driftRadar.checkIntervalHours > 0) {
        timer.interval(checkBundles, normalized.driftRadar.checkIntervalHours * 3_600_000);
    }
    const reportDeps = {
        host,
        recorder, scan: radar.scan, history,
        driftConfig: normalized.driftRadar,
        costConfig: normalized.costAttribution,
        ...(brake === undefined ? {} : { brake }),
        ...(ledger === undefined ? {} : { ledger }),
        ...(tokens === undefined ? {} : { tokens }),
    };
    // `tools` is a static inject, so the service is guaranteed present here and
    // may be read as a property.
    try {
        const registry = ctx.tools;
        const registered = registerReportTool({ ...reportDeps, ...(registry === undefined ? {} : { registry }) });
        if (!registered) {
            console.error('[keelwatch] report tool not registered: no tool registry reachable');
        }
    }
    catch (error) {
        // stderr as well as the host logger: losing the tool must be visible in the
        // launcher's own log file, not only inside a session.
        console.error(`[keelwatch] report tool registration threw: ${describe(error)}`);
        host.logger?.warn(`keelwatch: report tool disabled after load error: ${describe(error)}`);
    }
}
function describe(error) {
    return error instanceof Error ? error.message : String(error);
}
