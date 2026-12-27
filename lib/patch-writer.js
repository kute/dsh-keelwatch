/**
 * The profile patch writer used by the configuration page.
 *
 * Why not `ctx.configEditor`: that service only addresses rows the *profile's own*
 * include tree declares (`entries()` filters on an `include` parent), while a
 * bundle's row arrives through the bundle layer. Verified against this host:
 * `configEditor.configuration()` simply had no `keelwatch` row, so the page
 * answered "row keelwatch not found".
 *
 * So the page owns its row directly, under rules that keep the file safe:
 *
 * - only one row is ever touched, identified by its exact `- id: <rowId>`;
 * - the config value is written as a single-line JSON flow mapping, which is
 *   validated as YAML without re-serializing other rows;
 * - everything else in the file is preserved byte for byte;
 * - the file is backed up before the first modification and replaced atomically.
 */
import { readFile, writeFile } from 'node:fs/promises';
import { parse } from 'yaml';
import { sessionKey } from './profile.js';
import { writeTextAtomic } from './state-store.js';
/** Marks the block this plugin owns, so a human reading the file knows. */
export const ROW_MARKER = '# keelwatch: config managed by the plugin page';
/** System-agnostic row id; also the Loader entry id in the bundle patch. */
export const ROW_ID = 'keelwatch';
function isRowStart(line, rowId) {
    return new RegExp(`^\\s*-\\s*id:\\s*['"]?${rowId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}['"]?\\s*$`).test(line);
}
/** A patch file's entries start at column 0 with `- `. */
function isTopLevelEntry(line) {
    return /^-\s/.test(line);
}
/** Index range [start, end) of the row's block. */
function locateBlock(lines, rowId) {
    const start = lines.findIndex((line) => isTopLevelEntry(line) && isRowStart(line, rowId));
    if (start === -1)
        return null;
    let end = lines.length;
    for (let index = start + 1; index < lines.length; index += 1) {
        if (isTopLevelEntry(lines[index] ?? '')) {
            end = index;
            break;
        }
    }
    return { start, end };
}
/** Inspect the same bytes used for the patch identifier and any subsequent write. */
export function inspectRowConfig(text, rowId = ROW_ID) {
    const rows = parse(text, { maxAliasCount: 0, logLevel: 'silent' }) ?? [];
    if (!Array.isArray(rows))
        throw new Error('Expected a YAML patch list');
    const selected = rows.filter(row => row?.id === rowId);
    const lines = text.split('\n');
    const block = locateBlock(lines, rowId);
    if (selected.length > 1 || Boolean(selected.length) !== Boolean(block))
        throw new Error('Ambiguous patch row; edit manually');
    if (block === null)
        return { found: false, editable: true, config: null, raw: null };
    if (!Object.hasOwn(selected[0], 'config'))
        return { found: true, editable: true, config: null, raw: null };
    for (let index = block.start; index < block.end; index += 1) {
        const line = lines[index] ?? '';
        const match = /^  config:\s*(\S.*)$/.exec(line.trimEnd());
        if (match === null)
            continue;
        const raw = match[1] ?? '';
        try {
            const parsed = JSON.parse(raw);
            if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
                return { found: true, editable: true, config: parsed, raw };
            }
        }
        catch {
            // A hand-written YAML mapping is left alone: reporting "no managed value"
            // is safer than rewriting a file we do not fully parse.
        }
        return { found: true, editable: false, config: null, raw };
    }
    return { found: true, editable: false, config: null, raw: null };
}
export async function readRowConfig(patchPath, rowId = ROW_ID) {
    try {
        return inspectRowConfig(await readFile(patchPath, 'utf8'), rowId);
    }
    catch (error) {
        if (error.code !== 'ENOENT')
            throw error;
        return inspectRowConfig('', rowId);
    }
}
/**
 * Persist one row's config.
 *
 * The value is written as JSON on one line under `config:`; the row's other
 * keys (`disabled`, `name`, ...) survive untouched.
 */
export async function writeRowConfig(patchPath, config, rowId = ROW_ID, expected) {
    let text = '';
    let exists = true;
    try {
        text = await readFile(patchPath, 'utf8');
    }
    catch (error) {
        if (error.code !== 'ENOENT')
            throw error;
        exists = false;
        text = '';
    }
    if (expected && sessionKey(text) !== expected)
        throw new Error('Patch changed; reload before saving');
    const serialized = JSON.stringify(config);
    const configLine = `  config: ${serialized}`;
    const row = inspectRowConfig(text, rowId);
    if (!row.editable)
        throw new Error('Handwritten configuration; edit manually');
    const newline = text.includes('\r\n') ? '\r\n' : '\n';
    let lines = text === '' ? [] : text.split(newline);
    async function save(next) {
        const result = parse(next, { maxAliasCount: 0, logLevel: 'silent' });
        if (!Array.isArray(result) || result.filter(row => row?.id === rowId).length !== 1)
            throw new Error('Invalid patch');
        if (exists && await readFile(patchPath, 'utf8') !== text)
            throw new Error('Patch changed; reload before saving');
        const target = exists ? `${patchPath}.bak-${Date.now()}` : null;
        if (target)
            await writeFile(target, text, { flag: 'wx', mode: 0o600 });
        if (!await writeTextAtomic(patchPath, next))
            throw new Error('Cannot write profile patch');
        return target;
    }
    // An empty document (`[]` or only comments) becomes our block; a JSON flow
    // array is a valid YAML document and cannot hold block entries.
    const meaningful = lines.filter((line) => line.trim() !== '' && !line.trim().startsWith('#'));
    if (!exists || meaningful.length === 0 || (meaningful.length === 1 && (meaningful[0] ?? '').trim() === '[]')) {
        lines = [
            ...lines.filter(line => line.trim().startsWith('#')),
            ROW_MARKER,
            `- id: ${rowId}`,
            configLine,
            '',
        ];
        const savedCopy = await save(lines.join(newline));
        return { changed: true, backupPath: savedCopy, createdRow: true };
    }
    const block = locateBlock(lines, rowId);
    if (block === null) {
        // Append a dedicated row so the block can never be confused with a
        // neighbouring entry's keys.
        lines = [...lines.filter((line, index) => !(index === lines.length - 1 && line === '')), ROW_MARKER, `- id: ${rowId}`, configLine, ''];
        const savedCopy = await save(lines.join(newline));
        return { changed: true, backupPath: savedCopy, createdRow: true };
    }
    let replaced = false;
    for (let index = block.start; index < block.end; index += 1) {
        if (/^  config:\s*/.test(lines[index] ?? '')) {
            if (!/^  config:\s*\{.*\}\s*$/.test(lines[index]))
                throw new Error('Handwritten configuration; edit manually');
            lines[index] = configLine;
            replaced = true;
            break;
        }
    }
    if (!replaced) {
        // Insert after the row's id line so the row keeps its key order.
        lines.splice(block.start + 1, 0, configLine);
    }
    const next = lines.join(newline);
    if (next === text)
        return { changed: false, backupPath: null, createdRow: false };
    const savedCopy = await save(next);
    return { changed: true, backupPath: savedCopy, createdRow: false };
}
