#!/usr/bin/env node
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { join } from 'node:path';
import { writeFile } from 'node:fs/promises';
import { resolveDshHome, readManifest } from './drift-radar.js';
import { profileDir } from './profile.js';
import { compare, continuity, impact, incidents, isCatalog, readSnapshot, simulate } from './continuity.js';
import { changes, checkpoint, evaluate, inspect, scenario, validateScenario } from './doctor.js';
import { isolate, rehearse } from './rehearsal.js';
import { readJsonFile } from './state-store.js';
import { DEFAULTS, normalizeConfig } from './config.js';
import { parseVersion } from './semver.js';
const usage = `keelwatch <command> [--profile web] [--out new.json]
  doctor | inspect [--candidate local-bundle]
  preflight --target version [--candidate local-bundle]
  sessions [--from-profile name] | incidents | impact --bundle name
  simulate [--threshold n] | checkpoint | diff
  recover --dry-run | recover --confirm <current-patch-id>  (Keelwatch row only)
  scenario [--tool name] | verify --scenario path [--session pseudonym]
  rehearse --bin path/to/dsh/lib/bin.js --allow-exec [--with local-bundle ...]
           [--baseline receipt.json] [--repeat n] [--tool required-tool] [--max-ms n]
           [--profile observed-profile] [--scenario scenario.json]
  isolate --bin path/to/dsh/lib/bin.js --allow-exec --with local-bundle ... [--tool required-tool]
Dynamic tests execute trusted local code in a temporary headless profile, not an OS sandbox.`;
async function run() {
    const { positionals, values: v } = parseArgs({ allowPositionals: true, options: {
            profile: { type: 'string' }, target: { type: 'string' }, 'from-profile': { type: 'string' },
            bundle: { type: 'string' }, candidate: { type: 'string' }, threshold: { type: 'string' }, session: { type: 'string' },
            'allow-exec': { type: 'boolean' }, 'dry-run': { type: 'boolean' }, confirm: { type: 'string' }, help: { type: 'boolean' },
            bin: { type: 'string' }, with: { type: 'string', multiple: true }, repeat: { type: 'string' },
            baseline: { type: 'string' }, tool: { type: 'string' }, scenario: { type: 'string' }, out: { type: 'string' },
            'max-ms': { type: 'string' },
        } });
    const [command] = positionals;
    if (!command || v.help)
        return console.log(usage);
    if (positionals.length > 1)
        throw new Error(usage);
    const home = resolveDshHome();
    const profile = v.profile ?? 'web';
    const load = (name) => readSnapshot(join(profileDir(home, name), 'runtime.json'), name);
    const output = async (result, status = 0) => {
        const json = JSON.stringify(result, null, 2);
        if (v.out)
            await writeFile(v.out, json + '\n', { mode: 0o600, flag: 'wx' });
        else
            console.log(json);
        process.exitCode = status;
    };
    if (command === 'rehearse' || command === 'isolate') {
        if (!v.bin || !v['allow-exec'])
            throw new Error('Requires --bin and --allow-exec for trusted local code');
        const dirs = v.with ?? [];
        const maxMs = Number(v['max-ms'] ?? Infinity);
        if (!(maxMs > 0))
            throw new Error('--max-ms must be positive');
        const scope = v.profile ? await load(v.profile) : null;
        if (v.profile && !scope)
            throw new Error('No source observations to compare');
        const contract = v.scenario ? await readJsonFile(v.scenario) : null;
        if (v.scenario !== undefined)
            validateScenario(contract);
        const repeat = Number(v.repeat ?? (command === 'isolate' ? 2 : 1));
        if (!Number.isInteger(repeat) || repeat < 1 || repeat > 10)
            throw new Error('repeat: 1..10');
        const probe = async (paths) => {
            const receipt = await rehearse(v.bin, paths);
            const required = v.tool ? !!receipt.declared && Object.hasOwn(receipt.declared, v.tool) : true;
            const checks = contract && evaluate(contract, receipt.header, receipt.recorded
                ? [{ at: receipt.at, event: 'result', tool: 'keelwatch_report' }] : []);
            const atRisk = scope?.sessions.flatMap(s => {
                const changes = compare(s.expected, receipt.header).filter(c => c.state !== 'present');
                return changes.length ? [{ id: s.id, preset: s.preset, changes }] : [];
            });
            const ok = receipt.ok && required && !receipt.failedBundles?.length && receipt.durationMs <= maxMs &&
                !atRisk?.length && (!checks || checks.ok);
            return { ...receipt, required, checks, atRiskInHeadless: atRisk, ok };
        };
        if (command === 'isolate') {
            if (!dirs.length || repeat < 2)
                throw new Error('Supply --with and at least two repetitions');
            const manifests = await Promise.all(dirs.map(d => readManifest(d)));
            const needs = Object.fromEntries(dirs.map((d, i) => {
                const dependencies = { ...manifests[i]?.dependencies, ...manifests[i]?.peerDependencies };
                return [d, dirs.filter((_, j) => Object.hasOwn(dependencies, manifests[j]?.name ?? ''))];
            }));
            return output(await isolate(dirs, needs, async (paths) => {
                try {
                    return !(await probe(paths)).ok;
                }
                catch (error) {
                    // A nonzero exit from an otherwise working launcher is an observable
                    // failure. Keep infrastructure errors and timeouts inconclusive.
                    if (error instanceof Error && 'code' in error && typeof error.code === 'number' && error.code > 0)
                        return true;
                    throw error;
                }
            }, repeat));
        }
        const previous = v.baseline ? await readJsonFile(v.baseline) : null;
        if (v.baseline !== undefined && (previous?.format !== 1 || previous.ok !== true || previous.scenario !== 'headless-report' ||
            !isCatalog(previous.declared) || !previous.declared.keelwatch_report || !Number.isFinite(previous.median ?? previous.durationMs)))
            throw new Error('Invalid baseline receipt');
        const trials = [];
        for (let i = 0; i < repeat; i++)
            trials.push(await probe(dirs));
        const receipt = trials.at(-1);
        const durations = trials.map(t => t.durationMs).sort((a, b) => a - b);
        const median = (durations[Math.floor((repeat - 1) / 2)] + durations[Math.floor(repeat / 2)]) / 2;
        const differences = compare(previous?.declared ?? {}, receipt.declared).filter(d => d.state !== 'present');
        const stable = trials.every(t => t.ok === receipt.ok && isDeepStrictEqual(t.declared, receipt.declared) &&
            isDeepStrictEqual(t.header, receipt.header));
        const ok = stable && receipt.ok && !differences.length;
        return output({ ...receipt, ok, stable, differences, durations, median,
            durationDeltaMs: previous ? median - (previous.median ?? previous.durationMs) : undefined }, ok ? 0 : 1);
    }
    const snapshot = await load(profile);
    if (['preflight', 'doctor', 'inspect'].includes(command)) {
        if ((command === 'preflight' || v.target) && !parseVersion(v.target ?? ''))
            throw new Error('Expected --target <exact DSH version>');
        const report = await inspect(home, profile, v.target ?? snapshot?.dsh ?? null, snapshot, v.candidate);
        return output(report, report.verdict === 'blocked' ? 1 : command === 'preflight' && report.findings.length ? 2 : 0);
    }
    if (command === 'diff' || command === 'recover') {
        if (v['dry-run'] && v.confirm)
            throw new Error('Choose preview or confirm');
        return output(await changes(home, profile, snapshot, command === 'recover', v.confirm));
    }
    if (!snapshot)
        throw new Error(`No valid observations for ${profile}; use doctor for static checks`);
    switch (command) {
        case 'checkpoint': return output(await checkpoint(home, profile, snapshot));
        case 'incidents': return output(incidents(snapshot.events));
        case 'impact':
            if (!v.bundle)
                throw new Error('Expected --bundle <name>');
            return output(impact(snapshot, v.bundle));
        case 'simulate': {
            const threshold = Number(v.threshold ?? DEFAULTS.failureBrake.maxConsecutiveErrors);
            if (!Number.isInteger(threshold) || threshold < 2 || threshold > 100)
                throw new Error('threshold: 2..100');
            const config = normalizeConfig({ ...DEFAULTS, failureBrake: { ...DEFAULTS.failureBrake, maxConsecutiveErrors: threshold } });
            return output({ threshold: config.failureBrake.maxConsecutiveErrors, ...simulate(snapshot.events, config.failureBrake) });
        }
        case 'sessions': {
            const base = v['from-profile'] ? await load(v['from-profile']) : snapshot;
            if (!base)
                throw new Error('No valid source profile observations');
            return output(continuity(base, snapshot));
        }
        case 'scenario': return output(scenario(snapshot, v.tool));
        case 'verify': {
            const contract = v.scenario && await readJsonFile(v.scenario);
            if (!contract)
                throw new Error('Expected --scenario <path>');
            const session = v.session ? snapshot.sessions.find(s => s.id === v.session) : snapshot.sessions.at(-1);
            const boot = snapshot.events.findLastIndex(e => e.event === 'boot');
            const events = snapshot.events.slice(boot + 1).filter(e => e.session === session?.id);
            const result = evaluate(contract, session?.declared, events);
            return output({ format: 1, profile, session: session?.id, dsh: snapshot.dsh, platform: process.platform, at: snapshot.at, ...result }, result.ok ? 0 : 1);
        }
        default: throw new Error(usage);
    }
}
run().catch(error => {
    console.error(`keelwatch: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 2;
});
