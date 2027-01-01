/**
 * A dispatcher's environment probe is only useful while it is fresh. If the
 * scheduler is paused, stuck in a sweep, or another host owns the project, the
 * last reading can be hours old. The panel must not keep claiming the main tree
 * is dirty from that stale snapshot.
 */
export const ENVIRONMENT_READING_MAX_AGE_MS = 30000

export function isFreshEnvironmentReading(reading, projectId, now, maxAgeMs) {
  if (reading === null || reading === undefined || typeof reading !== 'object') return false
  if (typeof reading.project !== 'string' || reading.project !== projectId) return false
  if (typeof reading.checkedAt !== 'string') return false
  const at = Date.parse(reading.checkedAt)
  if (!Number.isFinite(at)) return false
  // A future timestamp is not fresh evidence; clock skew must not hide it.
  if (at > now) return false
  const limit = maxAgeMs === undefined ? ENVIRONMENT_READING_MAX_AGE_MS : maxAgeMs
  return now - at <= limit
}
