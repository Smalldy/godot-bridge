import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

export function parseVersion(v) {
  if (typeof v !== 'string') return null
  const m = v.trim().match(/^(\d+)\.(\d+)\.(\d+)/)
  return m ? [parseInt(m[1], 10), parseInt(m[2], 10), parseInt(m[3], 10)] : null
}

export function isNewer(latest, installed) {
  const a = parseVersion(latest)
  const b = parseVersion(installed)
  if (!a || !b) return false
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] > b[i]
  }
  return false
}

export function normalizeUpdateNoticeMode(value) {
  if (typeof value !== 'string') return 'once'
  const normalized = value.trim().toLowerCase()
  if (normalized === 'off' || normalized === 'once' || normalized === 'always') {
    return normalized
  }
  return 'once'
}

export function shouldCheckForUpdate(mode) {
  return normalizeUpdateNoticeMode(mode) !== 'off'
}

export function defaultUpdateStatePath() {
  return join(homedir(), '.godot-bridge', 'update-notice.json')
}

export function readLastNotifiedVersion(statePath) {
  if (!statePath) return null
  try {
    const raw = JSON.parse(readFileSync(statePath, 'utf8'))
    return typeof raw?.lastNotifiedVersion === 'string' && raw.lastNotifiedVersion.trim().length > 0
      ? raw.lastNotifiedVersion.trim()
      : null
  } catch {
    return null
  }
}

export function writeLastNotifiedVersion(statePath, version) {
  if (!statePath || typeof version !== 'string' || !version.trim()) return false
  try {
    mkdirSync(dirname(statePath), { recursive: true })
    writeFileSync(
      statePath,
      JSON.stringify({ lastNotifiedVersion: version.trim(), updatedAt: new Date().toISOString() }, null, 2) + '\n',
      'utf8',
    )
    return true
  } catch {
    return false
  }
}

export function shouldRegisterUpdateNotice({ mode, installed, latest, statePath }) {
  const resolvedMode = normalizeUpdateNoticeMode(mode)
  if (resolvedMode === 'off') return false
  if (!latest || !isNewer(latest, installed)) return false
  if (resolvedMode === 'once') {
    const lastNotified = readLastNotifiedVersion(statePath)
    if (lastNotified === latest.trim()) return false
  }
  return true
}

export function buildUpdateNoticeText(installed, latest) {
  return 'godot-bridge has an optional update available (installed '
    + (installed || '?') + ', latest ' + latest
    + '). When relevant, mention that it can be updated with `dsh plugin --profile web update godot-bridge` and restarting DSH.'
}
