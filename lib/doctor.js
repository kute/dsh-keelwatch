import { readFile, stat } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { parseDocument } from 'yaml';
import { collectInstalledBundles, readManifest } from './drift-radar.js';
import { checkEngine, parseVersion } from './semver.js';
import { sessionKey, profileDir } from './profile.js';
import { compare, continuity, impact, isCatalog } from './continuity.js';
import { inspectRowConfig, writeRowConfig } from './patch-writer.js';
import { readJsonFile, writeJsonAtomic } from './state-store.js';
import { validateSubmitted } from './config-api.js';
async function file(directory, name) {
    const path = resolve(directory, name);
    if (!path.startsWith(resolve(directory) + sep))
        throw new Error('Outside package');
    const info = await stat(path);
    if (!info.isFile() || info.size > 2_000_000)
        throw new Error('File unavailable or too large');
    return readFile(path, 'utf8');
}
function layers(raw) {
    const doc = parseDocument(raw, { logLevel: 'silent' });
    if (doc.errors.length)
        throw new Error('Invalid patch');
    const rows = doc.toJS({ maxAliasCount: 0 }) ?? [];
    if (!Array.isArray(rows))
        throw new Error('Expected patch list');
    return rows;
}
export async function inspect(home, profile, target, runtime, candidate) {
    profileDir(home, profile);
    const base = join(home, 'profiles', profile);
    const findings = [];
    const issue = (level, pkg, reason) => findings.push({ level, package: pkg, reason });
    const skipped = [];
    const installed = await collectInstalledBundles(home, profile, skipped);
    if (candidate) {
        const bundle = await readManifest(resolve(candidate), profile);
        if (!bundle?.isBundle)
            throw new Error('Invalid local candidate bundle');
        const i = installed.findIndex(b => b.name === bundle.name);
        if (i >= 0)
            installed.splice(i, 1);
        installed.push(bundle);
    }
    for (const name of skipped)
        issue('unknown', name, 'manifest unreadable');
    const manifest = await readJsonFile(join(base, 'package.json'));
    const selected = manifest?.dsh?.profile?.bundles;
    if (!Array.isArray(selected))
        issue('unknown', profile, 'profile bundle selection unavailable');
    else
        for (const name of selected) {
            if (typeof name !== 'string')
                continue;
            if (!installed.some(b => b.name === name) && !runtime?.bundles?.some(b => b.name === name && !b.error))
                issue('unknown', name, 'selected but not found locally; verify host installation');
        }
    if (!target || !parseVersion(target))
        issue('unknown', profile, 'DSH version unavailable');
    if (!installed.length)
        issue('unknown', profile, 'no readable local packages');
    const known = new Map(installed.map(b => [b.name, b.version]));
    const edges = [];
    const ids = new Map();
    const overrides = [];
    function visit(rows, owner) {
        for (const row of rows) {
            if (row.insert && Array.isArray(row.insert))
                visit(row.insert, owner);
            if (row.id && !row.name)
                overrides.push(row.id);
            if (row.id && row.name) {
                if (ids.has(row.id))
                    issue('risk', owner, `duplicate row ${row.id} with ${ids.get(row.id)}`);
                ids.set(row.id, owner);
                edges.push({ from: owner, to: row.name, kind: `row:${row.id}` });
            }
            if (Array.isArray(row.config?.plugins)) {
                for (const plugin of row.config.plugins) {
                    if (!plugin.name || plugin.disabled === true)
                        continue;
                    edges.push({ from: row.id ?? owner, to: plugin.name, kind: 'preset' });
                    if (target?.startsWith('0.4.') && plugin.name === '@deepseek-ai/dsh-workflow')
                        issue('risk', owner, 'retired workflow reference; verify preset composition');
                }
            }
        }
    }
    async function check(pkg) {
        const { name, directory } = pkg;
        for (const [engine, range, version] of [['dsh', pkg.enginesDsh, target], ['node', pkg.enginesNode, process.versions.node]]) {
            if (!range || !version)
                continue;
            const result = checkEngine(range, version);
            if (result.level !== 'none')
                issue(result.level === 'major' ? 'blocked' : 'unknown', name, `engines.${engine} ${range} vs ${version}`);
        }
        if (pkg.isBundle && !pkg.enginesDsh)
            issue('unknown', name, 'missing engines.dsh');
        if (pkg.isBundle && !pkg.patch)
            issue('unknown', name, 'missing bundle patch declaration');
        if (pkg.patch) {
            try {
                visit(layers(await file(directory, pkg.patch)), name);
            }
            catch {
                issue('unknown', name, 'bundle patch unreadable');
            }
        }
        if (pkg.entry && pkg.isBundle) {
            try {
                const entry = await file(directory, pkg.entry);
                const injection = /\binject\s*=\s*\[([^\]]+)\]/.exec(entry)?.[1] ?? '';
                for (const match of injection.matchAll(/['"]([\w:-]+)['"]/g)) {
                    edges.push({ from: name, to: match[1], kind: 'static-inject' });
                    if (target?.startsWith('0.4.') && match[1] === 'timer')
                        issue('risk', name, 'legacy timer injection: check std:timer and ctx.std.timer');
                }
            }
            catch {
                issue('unknown', name, 'entry unreadable; check exports');
            }
        }
        for (const [kind, deps] of [['dependency', pkg.dependencies], ['peer', pkg.peerDependencies]]) {
            for (const [dep, range] of Object.entries(deps)) {
                if (!/^(?:@[\w.-]+\/)?[\w-][\w.-]*$/.test(dep))
                    continue;
                const nested = await readManifest(join(directory, 'node_modules', dep));
                const version = nested?.version ?? known.get(dep);
                edges.push({ from: name, to: dep, kind, range: parseVersion(range) || /^[\dv<>=~^.*xX |+-]+$/.test(range) ? range : 'non-semver', resolved: version });
                if (version && checkEngine(range, version).level === 'major')
                    issue('risk', name, `${kind} ${dep} resolves to ${version} outside declared range`);
                if (!version && kind === 'peer' && dep.startsWith('@deepseek-ai/'))
                    issue('unknown', name, `check host peer ${dep}`);
            }
        }
    }
    for (const pkg of installed)
        await check(pkg);
    let patch;
    try {
        const raw = await file(base, 'cordis.patch.yml');
        patch = sessionKey(raw);
        visit(layers(raw), 'profile');
    }
    catch {
        issue('unknown', profile, 'profile patch missing or unreadable');
    }
    for (const row of runtime?.rows ?? []) {
        if (row.phase === 'pending' || row.phase === 'failed')
            issue('risk', row.module, `last observed ${row.id}: ${row.phase}`);
    }
    for (const p of runtime?.presets ?? [])
        if (p.broken)
            issue('risk', p.id, 'preset broken at last observation');
    for (const b of runtime?.bundles ?? [])
        if (b.error)
            issue('risk', b.name, 'load error at last observation');
    if (target?.startsWith('0.4.')) {
        for (const s of runtime?.sessions ?? [])
            if (Object.hasOwn(s.expected, 'workflow'))
                issue('risk', s.id, 'session used workflow; verify availability before resuming');
    }
    return { profile, target, observedAt: runtime?.at, patch, overrides, edges,
        packages: installed.map(b => ({ name: b.name, version: b.version, bundle: b.isBundle })),
        verdict: findings.some(f => f.level === 'blocked') ? 'blocked' : findings.some(f => f.level === 'risk') ? 'review'
            : findings.length ? 'unknown' : 'static-checks-only',
        findings, impact: runtime ? [...new Set(findings.map(f => f.package))].map(b => impact(runtime, b)) : [] };
}
export async function checkpoint(home, profile, runtime) {
    const dir = profileDir(home, profile);
    const boot = runtime.events.findLastIndex(e => e.event === 'boot');
    const success = runtime.events.slice(boot + 1).some(e => e.event === 'result' && e.tool && !e.code && e.mode !== 'PTC-inner');
    if (runtime.profile !== profile || !runtime.rows?.some(r => r.phase === 'active') || runtime.rows.some(r => r.phase === 'failed') ||
        runtime.bundles?.some(b => b.error) || !success)
        throw new Error('Need a loaded profile and successful call evidence');
    const path = join(home, 'profiles', profile, 'cordis.patch.yml');
    const raw = await readFile(path, 'utf8');
    const row = inspectRowConfig(raw);
    const patch = sessionKey(raw);
    const packages = Object.fromEntries((await collectInstalledBundles(home, profile)).map(b => [b.name, b.version]));
    const config = row.config && validateSubmitted(row.config);
    if (config && !config.ok)
        throw new Error('Invalid Keelwatch configuration; checkpoint unchanged');
    const safe = config?.ok ? config.config : null;
    if (safe?.driftRadar.registryUrl) {
        const url = new URL(safe.driftRadar.registryUrl);
        if (url.username || url.password || url.search || url.hash)
            throw new Error('Remove private registry credentials before checkpoint');
    }
    if (!await writeJsonAtomic(join(dir, 'checkpoint.json'), { format: 1, runtime, patch, config: safe, packages }))
        throw new Error('Cannot save checkpoint');
    return { profile, patch, at: runtime.at, canRestoreRow: !!safe };
}
export async function changes(home, profile, current, recover, confirm) {
    const saved = await readJsonFile(join(profileDir(home, profile), 'checkpoint.json'));
    if (saved?.format !== 1 || saved.runtime?.profile !== profile)
        throw new Error('No valid profile checkpoint');
    const path = join(home, 'profiles', profile, 'cordis.patch.yml');
    const raw = await readFile(path, 'utf8');
    const patch = sessionKey(raw);
    const row = inspectRowConfig(raw);
    const valid = validateSubmitted(saved.config);
    const canRestoreRow = valid.ok && row.editable;
    const live = validateSubmitted(row.config ?? {});
    // Only list changed keys: the actual settings can contain private values.
    const configChanges = valid.ok && live.ok && row.editable
        ? Object.entries(valid.config).flatMap(([group, values]) => {
            const current = new Map(Object.entries(live.config[group]));
            const previous = new Map(Object.entries(values));
            return [...new Set([...current.keys(), ...previous.keys()])]
                .filter(key => !isDeepStrictEqual(current.get(key), previous.get(key))).map(key => `${group}.${key}`);
        })
        : null;
    const packages = Object.fromEntries((await collectInstalledBundles(home, profile)).map(b => [b.name, b.version]));
    const names = new Set([...Object.keys(packages), ...Object.keys(saved.packages)]);
    const result = { patch, previousPatch: saved.patch, profile, canRestoreRow, configChanges,
        packages: [...names].filter(n => packages[n] !== saved.packages[n]).map(name => ({ name, before: saved.packages[name], after: packages[name] })),
        tools: compare(saved.runtime.tools ?? {}, current?.tools).filter(c => c.state !== 'present'),
        sessions: current ? continuity(saved.runtime, current) : 'unknown' };
    if (!recover || !confirm)
        return result;
    if (confirm !== patch)
        throw new Error('Patch changed; preview again');
    if (!valid.ok)
        throw new Error('No managed Keelwatch configuration to restore');
    if (!row.editable)
        throw new Error('Handwritten configuration; edit manually');
    const written = await writeRowConfig(path, { ...valid.config }, 'keelwatch', patch);
    return { ...result, written, verification: 'restart and run diff / verify' };
}
export function scenario(snapshot, tool) {
    const tools = Object.fromEntries(snapshot.sessions.flatMap(s => Object.entries(s.expected)).filter(([name]) => !tool || name === tool));
    if (tool && !Object.hasOwn(tools, tool)) {
        if (!snapshot.events.some(e => e.event === 'result' && e.mode !== 'PTC-inner' && e.tool === tool && e.code))
            throw new Error('No evidence for this tool');
        return { format: 1, tools: { [tool]: '' }, success: [tool] };
    }
    if (!Object.keys(tools).length)
        throw new Error('No observed direct tool baseline');
    return { format: 1, tools, success: Object.keys(tools) };
}
export function validateScenario(contract) {
    if (contract?.format !== 1 || !isCatalog(contract.tools) || !Object.keys(contract.tools).length || !Array.isArray(contract.success) ||
        !contract.success.length || contract.success.some(t => typeof t !== 'string' || !t || !Object.hasOwn(contract.tools, t)))
        throw new Error('Invalid scenario');
}
export function evaluate(contract, actual, events) {
    validateScenario(contract);
    const schemas = compare(contract.tools, actual);
    const results = contract.success.map(name => {
        const final = events.findLast(e => e.tool === name && e.event === 'result' && e.mode !== 'PTC-inner');
        return { name, status: !final ? 'unknown' : final.code ? 'failed' : 'passed' };
    });
    return { schemas, results, ok: schemas.every(c => c.state === 'present') && results.every(r => r.status === 'passed') };
}
