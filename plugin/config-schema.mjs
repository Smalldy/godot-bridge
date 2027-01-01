/**
 * Build the plugin's exported Config without assuming optional schemastery
 * capabilities. DSH hosts can resolve an older copy of @deepseek-ai/schemastery
 * from the profile even when the app itself is new; calling .volatile() there
 * would throw during the module import and take the whole host down.
 *
 * Pure and injectable so the fallback can be tested without a full DSH host.
 */
export function buildConfig(Schema) {
  let supportsVolatile = true
  function field(value) {
    const base = Schema.string().default(value)
    if (typeof base.volatile === 'function') {
      try { return base.volatile() } catch {}
    }
    supportsVolatile = false
    return base
  }
  const Config = Schema.object({ godotPath: field(''), updateNotice: field('manual') })
  return { supportsVolatile, Config }
}
