import Schema from '@deepseek-ai/schemastery'
import { appendFileSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname } from 'node:path'

// Settings exposes volatile fields. Older hosts can still configure the row in YAML.
const enabled = Schema.boolean().default(true)
let field = enabled
try { field = enabled.volatile?.() ?? enabled } catch {}
export const Config = Schema.object({ taskCenterEnabled: field })
export const inject = ['fs', 'sandboxPolicy', 'tools', 'webServer']

/**
 * Where activation failures are written. The file lives next to the project
 * registry so a dead row is diagnosable without a live host; tests override the
 * path through GODOT_BRIDGE_ACTIVATION_LOG.
 */
export function activationLogPath() {
  const override = typeof process.env.GODOT_BRIDGE_ACTIVATION_LOG === 'string' ? process.env.GODOT_BRIDGE_ACTIVATION_LOG.trim() : ''
  if (override !== '') return override
  return homedir() + '/.dsh/godot-bridge/activation-error.log'
}

/**
 * Persist one activation failure (module load or apply) and report it through
 * the host logger. Never throws: a broken logger/file must not hide the failure
 * it is trying to report.
 */
export function recordActivationError(stage, error, ctx) {
  const at = new Date().toISOString()
  const detail = error === null || error === undefined ? 'unknown error' : String(error && error.stack ? error.stack : error)
  const line = '[' + at + '] ' + String(stage) + ' FAILED\n' + detail + '\n'
  let path = null
  try {
    path = activationLogPath()
    mkdirSync(dirname(path), { recursive: true })
    appendFileSync(path, line)
  } catch (writeError) {
    path = null
  }
  try {
    const logger = ctx === undefined || ctx === null ? undefined : ctx.logger
    if (logger !== undefined && logger !== null && typeof logger.error === 'function') {
      logger.error('[godot-bridge] task center ' + String(stage) + ' failed: ' + detail)
    }
  } catch (logError) {}
  return { at: at, stage: String(stage), path: path, line: line }
}

/** The host loader cannot call into a module that failed to import: this is the entry point it can use when it catches that failure. */
export function reportLoadFailure(error, ctx) {
  return recordActivationError('load', error, ctx)
}

export async function apply(ctx, config = {}) {
  // Cordis owns the child and all of its effects. A disabled row keeps only
  // the config listener, so enabling it again does not require a new install.
  let child = null
  let disposed = false
  async function sync() {
    if (disposed) return
    if (config.taskCenterEnabled === false) {
      const previous = child
      child = null
      await previous?.dispose()
      return
    }
    if (child) return
    const runtime = await import('./runtime.mjs').catch(error => {
      reportLoadFailure(error, ctx)
      throw error
    })
    if (disposed || config.taskCenterEnabled === false) return
    if (typeof ctx.plugin !== 'function') return runtime.activate(ctx)
    child = ctx.plugin({ inject, apply: runtime.activate })
  }
  try {
    if (typeof ctx?.plugin === 'function') {
      let pending = Promise.resolve()
      const refresh = () => {
        pending = pending.then(sync).catch(error => { recordActivationError('update', error, ctx) })
        return pending
      }
      ctx.effect(() => {
        const off = ctx.on('loader/volatile-update', refresh)
        return () => {
          disposed = true
          if (typeof off === 'function') off()
        }
      }, 'godot-bridge: task center switch')
      pending = sync()
      await pending
    } else {
      await sync()
    }
  } catch (error) {
    recordActivationError('apply', error, ctx)
    throw error
  }
}
