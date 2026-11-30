/**
 * Build the plugin's exported Config without assuming optional schemastery
 * capabilities. DSH hosts can resolve an older copy of @deepseek-ai/schemastery
 * from the profile even when the app itself is new; calling .volatile() there
 * would throw during the module import and take the whole host down.
 *
 * Pure and injectable so the fallback can be tested without a full DSH host.
 */
export function buildConfig(Schema) {
  const base = Schema.string().default('')
  let supportsVolatile = false
  let field = base
  if (typeof base.volatile === 'function') {
    try {
      field = base.volatile()
      supportsVolatile = true
    } catch (error) {
      field = base
    }
  }
  return {
    supportsVolatile: supportsVolatile,
    Config: Schema.object({ godotPath: field }),
  }
}
