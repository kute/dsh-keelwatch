import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { readManifest } from './drift-radar.js';
import { catalog, readSnapshot } from './continuity.js';
import { profileDir } from './profile.js';
const run = promisify(execFile);
const self = fileURLToPath(new URL('../', import.meta.url));
/** Exercise only the read-only report. Never forward a prompt or run a captured call. */
export async function rehearse(bin, directories = []) {
    const bundles = [];
    for (const path of [self, ...directories]) {
        const bundle = await readManifest(resolve(path));
        if (!bundle?.isBundle || !/^(?:@[\w.-]+\/)?[\w-][\w.-]*$/.test(bundle.name) || bundle.name.startsWith('@..') ||
            bundles.some(b => b.name === bundle.name))
            throw new Error('Expected unique, installed local DSH bundle directories');
        bundles.push(bundle);
    }
    const home = await mkdtemp(join(tmpdir(), 'keelwatch-'));
    const profile = join(home, 'profiles', 'headless');
    let tools;
    let observed = false, calls = 0;
    const server = createServer(async (req, res) => {
        try {
            if (req.method !== 'POST' || !req.url?.match(/\/(?:messages|chat\/completions)(?:\?|$)/))
                return res.writeHead(404).end();
            let data = '';
            for await (const piece of req.setEncoding('utf8')) {
                data += piece;
                if (data.length > 4_000_000)
                    throw new Error('request limit');
            }
            const request = JSON.parse(data);
            if (!tools && request.tools?.length)
                tools = catalog(request.tools.map((t) => t.function ?? { name: t.name, parameters: t.input_schema }));
            observed ||= !!request.messages?.some((m) => (m.role === 'tool' || m.content?.some?.((b) => b.type === 'tool_result' && b.tool_use_id === 'call_keelwatch'))
                && JSON.stringify(m.content).includes('keelwatch status report'));
            const probe = !!tools?.keelwatch_report && calls++ === 0;
            if (req.url.includes('/messages')) {
                const send = (type, fields) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`);
                res.writeHead(200, { 'Content-Type': 'text/event-stream' });
                send('message_start', { message: { id: 'msg_kw', type: 'message', role: 'assistant', model: request.model,
                        content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 80, output_tokens: 0 } } });
                send('content_block_start', { index: 0, content_block: probe
                        ? { type: 'tool_use', id: 'call_keelwatch', name: 'keelwatch_report', input: {} } : { type: 'text', text: '' } });
                send('content_block_delta', { index: 0, delta: probe ? { type: 'input_json_delta', partial_json: '{"action":"status"}' }
                        : { type: 'text_delta', text: 'KEELWATCH_COMPLETE' } });
                send('content_block_stop', { index: 0 });
                send('message_delta', { delta: { stop_reason: probe ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 5 } });
                send('message_stop', {});
                return res.end();
            }
            const delta = probe ? { role: 'assistant', reasoning_content: 'Check.', tool_calls: [{
                        index: 0, id: 'call_keelwatch', type: 'function', function: { name: 'keelwatch_report', arguments: '{"action":"status"}' },
                    }] } : { role: 'assistant', reasoning_content: 'Done.', content: 'KEELWATCH_COMPLETE' };
            const frame = (delta, finish_reason) => `data: ${JSON.stringify({
                id: 'kw', object: 'chat.completion.chunk', created: 1, model: request.model, choices: [{ index: 0, delta, finish_reason }],
            })}\n\n`;
            res.writeHead(200, { 'Content-Type': 'text/event-stream' });
            res.end(frame(delta, null) + frame({}, probe ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n');
        }
        catch {
            res.writeHead(400).end();
        }
    });
    const started = performance.now();
    try {
        await new Promise((ok, fail) => { server.once('error', fail); server.listen(0, '127.0.0.1', ok); });
        const address = server.address();
        if (!address || typeof address === 'string')
            throw new Error('Mock model unavailable');
        const env = {
            HOME: home, USERPROFILE: home, DSH_HOME: home, DSH_TELEMETRY_DISABLED: '1', NO_COLOR: '1',
            PATH: process.env.PATH, TMPDIR: home, DEEPSEEK_API_KEY: 'mock-only', DEEPSEEK_BASE_URL: `http://127.0.0.1:${address.port}`,
        };
        const dsh = (...args) => run(process.execPath, [resolve(bin), ...args], { env, cwd: home, timeout: 45_000, maxBuffer: 4_000_000, killSignal: 'SIGKILL' });
        const version = (await dsh('--version')).stdout.trim();
        await dsh('headless', '--help');
        const manifestPath = join(profile, 'package.json');
        const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
        for (const bundle of bundles) {
            const link = join(profile, 'node_modules', bundle.name);
            await mkdir(dirname(link), { recursive: true });
            await symlink(bundle.directory, link, 'junction');
            manifest.dependencies[bundle.name] = bundle.version;
            manifest.dsh.profile.bundles.push(bundle.name);
        }
        await writeFile(manifestPath, JSON.stringify(manifest));
        await writeFile(join(profile, 'cordis.patch.yml'), '- id: keelwatch\n  config: {"driftRadar":{"enabled":false}}\n');
        const start = performance.now();
        const { stdout } = await dsh('headless', '--approval-policy', 'never', 'Verify the read-only report.');
        const snapshot = await readSnapshot(join(profileDir(home, 'headless'), 'runtime.json'));
        const recorded = snapshot?.events.some(e => e.event === 'result' && e.tool === 'keelwatch_report' && !e.code) ?? false;
        const active = snapshot?.rows?.some(r => r.module === '@kutebai/dsh-keelwatch' && r.phase === 'active');
        const unverified = bundles.filter(bundle => {
            const entry = snapshot?.bundles?.find(b => b.name === bundle.name);
            return !entry?.selected || entry.error || !entry.rows.some(id => snapshot?.rows?.some(r => r.id === id && r.phase === 'active'));
        }).map(bundle => bundle.name);
        const ok = observed && recorded && !!active && !unverified.length && stdout.includes('KEELWATCH_COMPLETE');
        return { format: 1, version, platform: process.platform, node: process.version, at: Date.now(), ok,
            scenario: 'headless-report', bundles: bundles.map(b => `${b.name}@${b.version}`), declared: tools,
            reportReturned: observed, durationMs: Math.round(performance.now() - start), totalMs: Math.round(performance.now() - started),
            recorded, unverified, header: snapshot?.sessions.find(s => s.declared?.keelwatch_report)?.declared,
            observedVersion: snapshot?.dsh, failedBundles: snapshot?.bundles?.filter(b => b.error).map(b => b.name),
            rows: snapshot?.rows?.filter(r => r.phase === 'failed' || r.phase === 'pending' || r.module === '@kutebai/dsh-keelwatch') };
    }
    finally {
        server.close();
        server.closeAllConnections();
        await rm(home, { recursive: true, force: true, maxRetries: 3 });
    }
}
/** Dependency-closed delta debugging. A result is one minimal observed failing set. */
export async function isolate(names, needs, fails, repetitions = 2, budget = 64) {
    let runs = 0;
    const trial = async (items) => {
        if (items.some(item => needs[item]?.some(dep => !items.includes(dep))))
            return false;
        const outcomes = new Set();
        for (let n = 0; n < repetitions; n++) {
            if (++runs > budget)
                throw new Error('Experiment budget exhausted; inconclusive');
            outcomes.add(await fails(items));
        }
        if (outcomes.size !== 1)
            throw new Error('Unstable reproduction; inconclusive');
        return outcomes.has(true);
    };
    if (await trial([]) || !await trial(names))
        throw new Error('No passing baseline or failing candidate');
    let current = names;
    for (let parts = 2; current.length > 1;) {
        const size = Math.ceil(current.length / parts);
        let reduced = false;
        for (let i = 0; i < current.length; i += size) {
            const rest = current.filter((_, index) => index < i || index >= i + size);
            if (await trial(rest)) {
                current = rest;
                reduced = true;
                break;
            }
        }
        if (reduced)
            parts = Math.max(2, parts - 1);
        else if (parts >= current.length)
            break;
        else
            parts = Math.min(parts * 2, current.length);
    }
    return { candidates: current, runs };
}
