/**
 * Small, crash-safe JSON persistence.
 *
 * Written by hand rather than pulled from `@deepseek-ai/dsh-atomic-write`: that
 * package is a host-internal dependency, and a monitoring plugin that cannot be
 * installed because it guessed a host package name is worthless. The write
 * recipe below uses a private temporary file in the same directory. Failed
 * replacement leaves the previous file intact.
 */
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { dirname, join } from 'node:path'

/** Path of a keelwatch state file inside `$DSH_HOME`. */
export function stateFilePath(dshHome: string, file: string): string {
  return join(dshHome, 'keelwatch', file)
}

/** Read JSON, treating any failure (missing, truncated, malformed) as absent. */
export async function readJsonFile<T>(path: string): Promise<T | null> {
  try {
    const raw = await readFile(path, 'utf8')
    return JSON.parse(raw) as T
  } catch {
    return null
  }
}

/**
 * Write text atomically through a same-directory placeholder.
 *
 * Returns `false` instead of throwing: persistence is an enhancement here, and
 * a read-only or full disk must not turn into a plugin failure.
 */
export async function writeTextAtomic(path: string, text: string): Promise<boolean> {
  const placeholder = `${path}.${randomUUID()}.tmp`
  try {
    await mkdir(dirname(path), { recursive: true })
    await writeFile(placeholder, text, { flag: 'wx', mode: 0o600 })
    await rename(placeholder, path)
    return true
  } catch {
    // Best effort cleanup; a stale temp file is harmless.
    await rm(placeholder, { force: true }).catch(() => undefined)
    return false
  }
}

/** Write JSON atomically. */
export async function writeJsonAtomic(path: string, value: unknown): Promise<boolean> {
  return writeTextAtomic(path, `${JSON.stringify(value, null, 2)}\n`)
}
