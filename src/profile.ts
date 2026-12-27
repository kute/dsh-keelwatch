import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { resolveDshHome, runningDshVersion } from './drift-radar.js'
import { service, type KeelwatchHost } from './host.js'

export const sessionKey = (id: string) => createHash('sha256').update(id).digest('hex').slice(0, 16)

export function profileDir(home: string, profile: string) {
  if (!/^[\w-][\w.-]{0,127}$/.test(profile)) throw new Error('Invalid profile name')
  return join(home, 'keelwatch', 'profiles', profile)
}

export function profileOf(host: KeelwatchHost) {
  const profile = service<{ name: string; runtimeVersion?: string; home: string }>(host, 'profileContext')
  const dshHome = profile?.home || resolveDshHome()
  const name = profile?.name || process.env.DSH_PROFILE || `unbound-${process.pid}`
  return { dshHome, profile: name, dshVersion: profile?.runtimeVersion ?? runningDshVersion(), dir: profileDir(dshHome, name) }
}
