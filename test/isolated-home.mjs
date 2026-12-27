import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Node runs each test file in a separate process. Keep async history writes
// inside that process's temporary home until all pending I/O has drained.
const home = mkdtempSync(join(tmpdir(), 'kw-host-test-'))
process.env.DSH_HOME = home
process.once('exit', () => rmSync(home, { recursive: true, force: true }))
