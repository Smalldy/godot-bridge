import { resolve } from 'node:path'
import { projectIdOf } from './board.mjs'
import { failure, messageOf, ok } from './api-result.mjs'

// One maintenance pass per project. Dispatch handles decision deadlines under
// the same lease, including while the project is paused or no panel is open.
export function createMaintenance({
  leaseGate, maybeArchive, reconcileOrphanTestRounds, readBoardOrFail,
  recoverWaiting, mergeReady, state, clock,
}) {
  const running = new Map()
  let stopped = false

  async function pass(project, key) {
    if (leaseGate && !(await leaseGate.claim(project)).leader) return ok({ skipped: 'not-leader' })
    if (stopped) return ok({ skipped: 'disposed' })
    const context = { projectPath: project, by: 'system', role: 'user', agent: null }
    const started = new Set()
    const rebuilt = new Set()
    let orphans, archive, recoveryError
    try {
      orphans = await reconcileOrphanTestRounds(project, started)
    } catch (error) {
      orphans = failure('reconcile-failed', messageOf(error), { recovered: [], failed: [], superseded: [] })
    }
    try {
      const read = await readBoardOrFail(project)
      if (read.failed) return read.failed
      if (stopped) return ok({ skipped: 'disposed' })
      if (read.board.tasks.some(task => task.waitingReason)) {
        await recoverWaiting(project, read.board, context, rebuilt, started, Boolean(mergeReady))
      }
    } catch (error) {
      recoveryError = failure('recovery-failed', messageOf(error))
    }
    if (stopped) return ok({ skipped: 'disposed' })
    try {
      archive = await maybeArchive(project)
    } catch (error) {
      archive = failure('archive-failed', messageOf(error))
    }
    if (stopped) return ok({ skipped: 'disposed' })
    const result = mergeReady ? await mergeReady(project, context, rebuilt) : ok({ disabled: true, merged: [], skipped: [] })
    if (result.ok && mergeReady) {
      state.memory.maintenanceByProject.set(key, {
        at: new Date(clock()).toISOString(), merged: result.merged.length, skipped: result.skipped.length,
      })
    }
    return { ...result, archive, orphans, ...(recoveryError ? { recoveryError } : {}) }
  }

  function maintainProject(project) {
    if (stopped) return Promise.resolve(ok({ skipped: 'disposed' }))
    const key = projectIdOf(resolve(project))
    if (!running.has(key)) running.set(key, pass(project, key).finally(() => running.delete(key)))
    return running.get(key)
  }

  function stopMaintenance() {
    stopped = true
    return Promise.allSettled(running.values())
  }

  return { maintainProject, stopMaintenance }
}
