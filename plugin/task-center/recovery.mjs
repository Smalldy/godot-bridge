import { orphanTestRoundOf } from './stage-coordinator.mjs'
import { messageOf } from './api-result.mjs'
import { dispatchPort } from './dispatch-port.mjs'

const {
  brief: { reviewBriefFor, testerBriefFor },
} = dispatchPort

export function createRecovery({
  stageCoordinator, candidateOf, godotInfoFor, stageCwdFor, clearWaiting, readBoardOrFail,
  rebuildAndMergeStale, performResolved, emitActivity,
}) {
  /**
   * The executor may have become available after a gate wrote waitingReason.
   * Every host sweep retries provisioning and clears the marker on success, so a
   * waiting task resumes without a human reopen.
   */
  async function recoverWaiting(projectPath, board, context, attempted, startedThisSweep, allowMerge) {
    const recovered = []
    const tried = attempted === undefined || attempted === null ? new Set() : attempted
    // Never rebuild a candidate under a tester started from this board snapshot.
    const served = new Set()
    const starting = startedThisSweep === undefined || startedThisSweep === null ? new Set() : startedThisSweep
    for (const task of board.tasks) {
      if (typeof task.waitingReason !== 'string' || task.waitingReason === '') continue
      // A needs-rebase card waits for a HUMAN: provisioning must not clear that
      // marker (which would hand it straight back to the rebuild loop).
      if (!allowMerge) continue
      // a reviewing card waiting for its candidate rebuild is owned by the
      // refresh pass below — refreshMerge releases this round's children and
      // starts the reviewer itself, so a reviewer started here would be replaced
      // immediately (and the refresh skipped for a card this pass served).
      if (task.waitingReason === 'candidate-stale' && task.status === 'reviewing') continue
      // v3: only an OPEN stage round can be retried.
      const kind = task.status === 'reviewing' ? 'reviewer' : task.status === 'testing' ? 'tester' : null
      if (kind === null || stageCoordinator === null) continue
      const record = kind === 'reviewer' ? task.review : task.test
      if (record === null || record === undefined || record.status !== 'pending') continue
      const key = String(task.id)
      if (served.has(key) || starting.has(key)) continue
      starting.add(key)
      served.add(key)
      const candidate = kind === 'tester' ? candidateOf(projectPath, board, task) : null
      const text =
        kind === 'reviewer'
          ? reviewBriefFor(task, projectPath)
          : testerBriefFor(task, projectPath, candidate, {
              godot: await godotInfoFor(projectPath, candidate === null || candidate === undefined ? null : candidate.path),
            })
      const cwd = stageCwdFor(candidate)
      // the ONE authority decides. A pending round with a delivery this
      // process can still confirm is kept (T-217: that child owns the round); a
      // delivery it cannot confirm (plugin reload) is NOT raced with a second
      // child — the card waits for reconciliation instead. Only a round with no
      // delivered child is started here.
      const ensured = await stageCoordinator.ensure(kind, task, text, Object.assign({ projectPath: projectPath }, cwd === null ? {} : cwd))
      // a round whose live child was re-briefed for the new generation is
      // just as recovered as a freshly spawned one: the wait is over.
      if (ensured.ok === true && (ensured.action === 'spawned' || ensured.resent === true)) {
        await clearWaiting(projectPath, task.id, context)
        recovered.push(task.id)
      }
    }
    // The pass above may have written (a started child, a cleared wait), so the
    // snapshot this function was handed is already out of date. Re-read before
    // acting on any card it touched: acting on the old snapshot is exactly the
    // T-217 double action (start a tester, then rebuild under it).
    let current = board
    if (served.size > 0) {
      const reread = await readBoardOrFail(projectPath)
      if (reread.failed === undefined) current = reread.board
    }
    // A stale candidate is rebuilt here, before the merge queue runs. A testing
    // card takes the base-only fast path (direct merge, no new review round); a
    // reviewing card (build-time conflict) re-opens its merge request so the
    // candidate is built again. needs-rebase waits for a human/worker rebase.
    for (const task of current.tasks) {
      if (task.waitingReason === 'needs-rebase') continue
      if (task.waitingReason !== 'candidate-stale') continue
      if (served.has(String(task.id))) continue
      if (task.status === 'testing') {
        // a PENDING test round is not a stale candidate. The tester is
        // still finishing; the rebuild (and the merge) belongs to the sweep that
        // sees the passed verdict — never to the one that started the tester.
        const test = task.test
        if (test === null || test === undefined || test.status !== 'passed') continue
        tried.add(task.id)
        const fast = await rebuildAndMergeStale(projectPath, task.id, context)
        if (fast.ok === true) {
          recovered.push(task.id)
          continue
        }
        // The branch moved past the tested commit: content changed, so the card
        // must go back through review + test rather than merge silently.
        if (fast.code === 'diff-changed') {
          const refreshed = await performResolved('refreshMerge', { id: task.id }, context, projectPath)
          if (refreshed.ok === true) recovered.push(task.id)
        }
        continue
      }
      if (task.status === 'reviewing') {
        tried.add(task.id)
        const refreshed = await performResolved('refreshMerge', { id: task.id }, context, projectPath)
        if (refreshed.ok === true) recovered.push(task.id)
      }
    }
    return recovered
  }

  /**
   * the ORPHAN test-round reconciler — the recovery half of T-259.
   *
   * A card can be left in the T-259 shape the lifecycle assumes never happens:
   * `test.status=pending`, no `deliveredTo`, no `waitingReason` (a crash between
   * a reset and its delivery, or a board written by an older plugin), or it can
   * name a child that terminated. The UI could only say "未分配" for all of them.
   *
   * This pass runs at boot and on every host tick (index.mjs drives
   * autoMergePending at both). For every card orphanTestRoundOf() reports:
   *
   *   - adopt a live child the board lost, or re-brief the recorded one the round
   *     generation moved past — never a second child;
   *   - release a child of an older generation instead of adopting it;
   *   - clear a delivery whose child proved terminated and deliver again;
   *   - leave an unprovable delivery alone with a readable `awaiting-tester`;
   *   - write `delivery-failed` + its typed code on a failure and retry with the
   *     coordinator's capped backoff (the card keeps that state if it gives up).
   *
   * Idempotent and non-competing by construction: a card this pass touched is in
   * `startedThisSweep`, so the recoverWaiting pass of the SAME sweep cannot start
   * a second child; concurrent sweeps share ONE flight; and only a pending TEST
   * round is looked at, so the merge worker's passed-round path is never touched.
   */
  const orphanReconcileFlights = new Map()

  async function reconcileOrphanTestRounds(projectPath, startedThisSweep) {
    if (stageCoordinator === null || typeof stageCoordinator.reconcile !== 'function') {
      return { ok: true, recovered: [], failed: [], superseded: [], touched: [], skipped: true, code: 'agent-runtime-unavailable' }
    }
    if (typeof projectPath !== 'string' || projectPath === '') {
      return { ok: false, code: 'missing-project', message: 'the orphan reconciler needs a project', recovered: [], failed: [], superseded: [], touched: [] }
    }
    const flightKey = String(projectPath)
    // Every card this pass EXAMINED — not only the healed/failed ones — is marked
    // in the caller's sweep set. A sweep that merely JOINED the flight must skip
    // those cards in its own recoverWaiting pass as well: the leader may have left
    // a card pending with no delivery and a live child it refused to race
    // (needs-reconciliation), and that is exactly the card a second ensure() would
    // double-spawn behind (T-261 review round 2).
    function seedSweep(shared, target) {
      if (target === undefined || target === null || shared === null || shared === undefined) return
      for (const entry of Array.isArray(shared.recovered) ? shared.recovered : []) target.add(String(entry.id))
      for (const entry of Array.isArray(shared.failed) ? shared.failed : []) target.add(String(entry.id))
      for (const id of Array.isArray(shared.touched) ? shared.touched : []) target.add(String(id))
    }
    const inFlight = orphanReconcileFlights.get(flightKey)
    if (inFlight !== undefined) {
      const shared = await inFlight
      seedSweep(shared, startedThisSweep)
      return shared
    }
    const run = (async function () {
      const read = await readBoardOrFail(projectPath)
      if (read.failed !== undefined) {
        return { ok: false, code: read.failed.code, message: read.failed.message, recovered: [], failed: [], superseded: [], touched: [] }
      }
      const board = read.board
      const running = startedThisSweep === undefined || startedThisSweep === null ? null : startedThisSweep
      const recovered = []
      const failed = []
      const superseded = []
      const touched = []
      for (const task of board.tasks) {
        const orphan = orphanTestRoundOf(task)
        if (orphan === null) continue
        const id = String(task.id)
        if (running !== null) {
          // ONE attempt per card per sweep, shared with recoverWaiting.
          if (running.has(id)) continue
          running.add(id)
        }
        // Record the card even when the reconcile answers live / backoff /
        // needs-reconciliation / skipped: a sweep joining this flight must not let
        // its own recoverWaiting start a child for a round this pass examined.
        touched.push(id)
        const candidate = candidateOf(projectPath, board, task)
        const cwd = stageCwdFor(candidate)
        const extra = Object.assign({ projectPath: projectPath }, cwd === null ? {} : cwd)
        // A round with no candidate checkout cannot be handed to a tester: the
        // repair (adopt/release/clear) still runs, but no child is started for a
        // tree that does not exist.
        if (candidate === null) extra.repairOnly = true
        let result = null
        try {
          if (candidate === null) {
            result = await stageCoordinator.reconcile('tester', task, null, extra)
          } else {
            const brief = testerBriefFor(task, projectPath, candidate, {
              godot: await godotInfoFor(projectPath, candidate.path),
            })
            result = await stageCoordinator.reconcile('tester', task, brief, extra)
          }
        } catch (error) {
          result = { ok: false, code: 'reconcile-failed', message: messageOf(error) }
        }
        if (result === null || result === undefined) continue
        if (Array.isArray(result.superseded) && result.superseded.length > 0) {
          for (const entry of result.superseded) {
            // released:true/false/null — false means the child is STILL running and
            // blocked the delivery, so the sweep report never looks healed.
            const released = entry.released === undefined || entry.released === null ? null : entry.released === true
            superseded.push({ id: id, agentId: entry.agentId, reason: entry.reason, released: released })
            emitActivity(
              null,
              'host-action',
              'superseded the ' + String(entry.reason) + ' ' + String(entry.agentId) + ' of ' + id + (released === false ? ' (could NOT be released)' : ''),
              id,
              'system',
            )
          }
        }
        const healed =
          result.ok === true &&
          (result.action === 'adopted' || result.action === 'spawned' || result.action === 'reused' || result.action === 'rebind' || result.resent === true)
        if (healed) {
          recovered.push({ id: id, action: result.action, agentId: result.agentId === undefined ? null : result.agentId, generation: result.generation === undefined ? null : result.generation })
          continue
        }
        if (result.ok !== true || result.action === 'awaiting-candidate') {
          failed.push({ id: id, code: result.code, message: result.message, attempt: result.attempt === undefined ? null : result.attempt })
        }
      }
      return { ok: true, recovered: recovered, failed: failed, superseded: superseded, touched: touched }
    })()
    orphanReconcileFlights.set(flightKey, run)
    let result = null
    try {
      result = await run
    } finally {
      if (orphanReconcileFlights.get(flightKey) === run) orphanReconcileFlights.delete(flightKey)
    }
    seedSweep(result, startedThisSweep)
    return result
  }

  return {
    reconcileOrphanTestRounds, recoverWaiting,
  }
}
