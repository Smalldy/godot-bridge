import { stageRecordKeyOf } from './stage-coordinator.mjs'
import { nextTestGeneration } from './schema.mjs'
import { writePolicyFor } from './state.mjs'
import { messageOf, failure, ok } from './api-result.mjs'
import * as model from './service.mjs'
import { applyTakeover, recordHandoffDecision } from './handoff.mjs'
import * as locks from './locks.mjs'
import { dispatchPort } from './dispatch-port.mjs'

const {
  brief: { reviewBriefFor, testerBriefFor },
} = dispatchPort

export function createHandoffActions({
  state, stageCoordinator, candidateOf, godotInfoFor, stageAgents, liveChildIdsOf, stageCwdFor,
  readBoardOrFail, handoffOf, projectScopeOf, nextStepForScope, clock, scheduler, emitActivity,
}) {
  /**
   * Drop the deliveredTo of one OPEN round before the round is handed to a new
   * owner/child. Guarded by the id the caller saw: a delivery that landed while
   * the old child was being released is left alone, so nothing clobbers a newer
   * generation.
   */
  async function clearStageDeliveredTo(projectPath, taskId, kind, expectedId) {
    const key = stageRecordKeyOf(kind)
    if (key === null) return false
    // an unguarded clear (expectedId null) is the takeover's "the caller
    // already blanked the record" path. A delivery that LANDS between the caller's
    // read and this write must win: clearing (and bumping) it would leave a live,
    // unrecorded child behind the round and the next ensure would start a second
    // tester. Report the refusal so the caller re-reads instead of spawning.
    let moved = false
    try {
      const applied = await state.apply(
        projectPath,
        (board) => {
          const tasks = board.tasks.map((task) => {
            if (String(task.id) !== String(taskId)) return task
            const record = task[key]
            if (record === null || record === undefined || typeof record !== 'object') return task
            const delivered = record.deliveredTo
            const landed = delivered !== null && delivered !== undefined && typeof delivered.id === 'string' && delivered.id !== ''
            if (landed === true) {
              if (typeof expectedId !== 'string' || expectedId === '' || delivered.id !== expectedId) {
                // A delivery the caller did not expect (or a different child):
                // the landed state wins.
                moved = true
                return task
              }
            }
            // re-delivering the round to a new owner is a new delivery
            // generation, so a late write from the previous owner is refused.
            const cleared = Object.assign({}, record, { deliveredTo: null })
            if (key === 'test') cleared.generation = nextTestGeneration(record)
            return Object.assign({}, task, { [key]: cleared })
          })
          return { ok: true, board: Object.assign({}, board, { tasks: tasks }), events: [] }
        },
        writePolicyFor(projectPath),
      )
      if (moved === true) return false
      return applied.failed === null
    } catch (error) {
      return false
    }
  }

  /**
   * clear a delivery whose child PROVED terminated, keeping the round's
   * generation.
   *
   * clearStageDeliveredTo is the TAKEOVER seam: it bumps the generation because a
   * new owner is bound to a new delivery identity. A terminated child has no
   * write left to refuse, so the orphan repair keeps the round's generation and
   * only removes the stale record: the replacement child then takes the SAME
   * generation, which deliveryRefusal accepts because no record names it.
   *
   * Guarded twice: only a PENDING round is touched, and only while the record
   * still names the exact id the repair saw. A delivery that landed meanwhile
   * answers `delivery-moved` and is left alone — a second tester is never raced.
   */
  async function clearDeadStageDelivery(projectPath, taskId, kind, expectedId) {
    const key = stageRecordKeyOf(kind)
    if (key === null) return { ok: false, code: 'invalid-stage-kind', message: 'unknown stage kind ' + String(kind) }
    if (typeof expectedId !== 'string' || expectedId === '') {
      return { ok: false, code: 'invalid-delivery', message: 'clearing a terminated delivery needs the id it was read with' }
    }
    let moved = false
    try {
      const applied = await state.apply(
        projectPath,
        (board) => {
          const tasks = board.tasks.map((task) => {
            if (String(task.id) !== String(taskId)) return task
            const record = task[key]
            if (record === null || record === undefined || typeof record !== 'object') return task
            if (record.status !== 'pending') return task
            const delivered = record.deliveredTo
            if (delivered === null || delivered === undefined) return task
            if (typeof delivered.id !== 'string' || delivered.id === '') return task
            if (delivered.id !== expectedId) {
              moved = true
              return task
            }
            return Object.assign({}, task, { [key]: Object.assign({}, record, { deliveredTo: null }) })
          })
          return { ok: true, board: Object.assign({}, board, { tasks: tasks }), events: [] }
        },
        writePolicyFor(projectPath),
      )
      if (applied.failed !== null && applied.failed !== undefined) {
        return { ok: false, code: typeof applied.failed.code === 'string' ? applied.failed.code : 'delivery-clear-failed', message: applied.failed.message }
      }
      if (moved === true) return { ok: false, code: 'delivery-moved', message: 'a different child owns the round now' }
      return { ok: true }
    } catch (error) {
      return { ok: false, code: 'delivery-clear-failed', message: messageOf(error) }
    }
  }

  /**
   * provision + deliver the stage brief for a card that just changed
   * owner. The takeover session's reviewer/tester receives the same brief the
   * normal stage path sends; an approved or passed record is never recomputed.
   *
   * this path used to start the child itself. It now proves the old child
   * is gone, clears the stale delivery and lets the StageCoordinator be the one
   * authority that starts (and records) the new child.
   */
  async function redeliverStage(kind, projectPath, board, task) {
    const outcome = { kind: kind, taskId: String(task.id), provisioned: false, delivered: false, position: null, error: null }
    try {
      // Only an OPEN round gets a second brief. An approved review / passed test
      // is a verdict: the takeover keeps it and must not manufacture another turn.
      const record = kind === 'reviewer' ? task.review : task.test
      const open = record !== null && record !== undefined && record.status === 'pending'
      if (!open) return outcome
      if (stageCoordinator === null) {
        outcome.error = 'agent-runtime-unavailable'
        return outcome
      }
      const candidate = kind === 'tester' ? candidateOf(projectPath, board, task) : null
      const text =
        kind === 'reviewer'
          ? reviewBriefFor(task, projectPath)
          : testerBriefFor(task, projectPath, candidate, { godot: await godotInfoFor(projectPath, candidate === null ? null : candidate.path) })
      // The child the record names belongs to the previous owner or to the paused
      // round, so it is NOT reusable for the new owner. Dispose it and prove it is
      // gone BEFORE the record is cleared: a child that cannot be stopped must
      // refuse the hand-off, never run behind a second one (T-197/T-204).
      const delivered = record.deliveredTo
      if (delivered !== null && delivered !== undefined && typeof delivered.id === 'string' && delivered.id !== '') {
        let releaseThrew = false
        try {
          await stageAgents.releaseTask(task, { roles: [kind], reason: 're-delivering the open round to its new owner' })
        } catch (error) {
          releaseThrew = true
        }
        const live = await liveChildIdsOf(task.ownerSession)
        if (releaseThrew === true || (live !== null && live.has(delivered.id))) {
          outcome.error = 'stage-child-still-live'
          return outcome
        }
        const cleared = await clearStageDeliveredTo(projectPath, task.id, kind, delivered.id)
        if (cleared !== true) {
          outcome.error = 'stage-round-not-cleared'
          return outcome
        }
      } else if (kind === 'tester') {
        // the takeover already blanked this round's delivery (the T05
        // 'requeue-stage-delivered-to' effect). Re-delivering it is still a NEW
        // delivery generation for the new owner: without the bump a late write
        // from the previous owner's child would land on the same generation.
        const bumped = await clearStageDeliveredTo(projectPath, task.id, kind, null)
        if (bumped !== true) {
          outcome.error = 'stage-round-not-cleared'
          return outcome
        }
      }
      const cwd = stageCwdFor(candidate)
      const ensured = await stageCoordinator.ensure(kind, task, text, Object.assign({ projectPath: projectPath }, cwd === null ? {} : cwd))
      outcome.stage = ensured
      if (ensured.ok !== true) {
        outcome.error = String(ensured.code === undefined || ensured.code === null ? 'start-failed' : ensured.code)
        return outcome
      }
      if (ensured.action === 'spawned' || ensured.action === 'reused') {
        outcome.provisioned = ensured.action === 'spawned'
        outcome.delivered = true
        outcome.agentId = ensured.agentId
        outcome.name = ensured.name
      } else {
        outcome.error = String(ensured.code === undefined || ensured.code === null ? ensured.action : ensured.code)
      }
    } catch (error) {
      outcome.error = messageOf(error)
    }
    return outcome
  }

  /**
   * the takeover decision. Only cards whose owner is stale/unknown AND
   * whose executors are not alive may move; a live owner is never displaced, and
   * a live executor needs an explicit interrupt first. Every moved card gets an
   * audit row (fromSession/toSession/reason/executorAction/lockAction) and keeps
   * its attempts, worktree and verdict records.
   */
  async function performTakeoverDecision(projectPath, sessionId, input, context) {
    const source = input === undefined || input === null ? {} : input
    const by = context !== undefined && context !== null && typeof context.by === 'string' && context.by !== '' ? context.by : '@user'
    const agent = context === undefined || context === null ? null : context.agent
    const byName = agent !== null && agent !== undefined && typeof agent.name === 'string' && agent.name !== '' ? agent.name : null
    const reason = typeof source.reason === 'string' && source.reason !== '' ? source.reason : 'user confirmed takeover of stale in-progress cards'
    if (sessionId === null || sessionId === undefined || sessionId === '') {
      return failure('no-session-context', 'a takeover needs the session that will own the cards')
    }
    if (source.confirm !== true) {
      const read = await readBoardOrFail(projectPath)
      const handoff = read.failed === undefined ? await handoffOf(projectPath, read.board, sessionId) : null
      const scope = read.failed === undefined ? await projectScopeOf(projectPath, read.board, sessionId, { summaries: false }) : null
      return failure('handoff-confirmation-required', 'takeover changes card ownership; ask the user to confirm it explicitly (confirm: true)', {
        handoff: handoff,
        nextStep: scope === null ? null : nextStepForScope(scope),
      })
    }
    let interruptedOnce = false
    for (let attempt = 0; attempt < 3; attempt++) {
      const read = await readBoardOrFail(projectPath)
      if (read.failed !== undefined) return read.failed
      const handoff = await handoffOf(projectPath, read.board, sessionId)
      const scope = await projectScopeOf(projectPath, read.board, sessionId, { summaries: false })
      const refuse = (code, message) => failure(code, message, { handoff: handoff, nextStep: nextStepForScope(scope) })
      if (handoff.required !== true) return refuse('no-handoff-required', 'no in-progress card is owned by another session')
      // Candidates = the requested cards that are foreign and in progress. A
      // blocked card is still a CANDIDATE: it is why the takeover is refused, so
      // the refusal names the real blocker instead of 'nothing eligible'.
      const requested =
        Array.isArray(source.taskIds) && source.taskIds.length > 0
          ? source.taskIds.map((entry) => String(entry))
          : handoff.cards.map((card) => String(card.id))
      const candidates = handoff.cards.map((card) => String(card.id)).filter((id) => requested.indexOf(id) >= 0)
      if (candidates.length === 0) return refuse('no-takeover-targets', 'none of the requested cards is an in-progress card owned by another session')
      const blockerList = Array.isArray(handoff.eligibility.takeover.blockedBy) ? handoff.eligibility.takeover.blockedBy : []
      const blockedHere = blockerList.filter((entry) => candidates.indexOf(entry.taskId) >= 0)
      const liveOwners = blockedHere.filter((entry) => entry.reason === 'owning-session-live')
      if (liveOwners.length > 0) {
        return refuse('owning-session-live', 'the owning session of ' + liveOwners.map((entry) => entry.taskId).join(', ') + ' is still live; go back to it instead of taking its cards (a takeover only covers stale/unknown sessions)')
      }
      const targets = candidates.filter((id) => blockedHere.every((entry) => entry.taskId !== id))
      const alive = blockedHere.filter((entry) => entry.reason === 'executor-alive')
      if (alive.length > 0) {
        if (source.interrupt !== true) return refuse('executor-alive', 'an executor of ' + alive.map((entry) => entry.taskId).join(', ') + ' is still alive; refusing to steal its lock. Pass interrupt: true to stop it first.')
        if (interruptedOnce) return refuse('executor-still-alive', 'the executor is still alive after the interrupt request; takeover refused')
        interruptedOnce = true
        for (const entry of alive) {
          const task = model.findTask(read.board, entry.taskId)
          // The user asked to stop the executor: dispose the card's live stage
          // children, then re-read the handoff state on the next loop turn.
          if (task !== undefined && stageAgents !== null && typeof stageAgents.releaseTask === 'function') {
            try {
              await stageAgents.releaseTask(task, { roles: ['worker', 'reviewer', 'tester'], reason: 'handoff interrupt requested' })
            } catch (error) {}
          }
        }
        continue
      }
      // Re-read once more before the write: the user's interrupt pass may have
      // changed the eligibility, and a takeover must not proceed on a stale one.
      const freshRead = await readBoardOrFail(projectPath)
      if (freshRead.failed !== undefined) return freshRead.failed
      const fresh = await handoffOf(projectPath, freshRead.board, sessionId)
      const freshBlockers = (Array.isArray(fresh.eligibility.takeover.blockedBy) ? fresh.eligibility.takeover.blockedBy : []).filter((entry) => targets.indexOf(entry.taskId) >= 0)
      const applied = await state.apply(
        projectPath,
        (current) => {
          if (freshBlockers.length > 0) return { ok: false, code: 'handoff-changed', message: 'the handoff state changed while confirming; nothing was taken over' }
          const take = applyTakeover(current, { toSession: sessionId, taskIds: targets, by: by, byName: byName, now: clock(), reason: reason })
          if (take.ok !== true) return take
          return { ok: true, board: take.board, events: take.moved.map((entry) => ({ kind: 'handoff', id: entry.id, from: entry.fromSession, to: sessionId })) }
        },
        writePolicyFor(projectPath),
      )
      if (applied.failed !== null) return applied.failed
      const movedIds = new Set(applied.events.map((entry) => String(entry.id)))
      // Report the paths actually freed. A reviewing/testing card holds no write
      // lock, so "every moved card" would claim a lock action that never happened.
      const releasedLocks = []
      for (const id of movedIds) {
        const released = locks.releaseTask(state.locksFor(projectPath).locks, id)
        if (released.ok === true) {
          state.locksFor(projectPath).locks = released.locks
          for (const path of Array.isArray(released.released) ? released.released : []) releasedLocks.push(String(path))
        }
      }
      const taken = applied.board.tasks.filter((task) => movedIds.has(String(task.id)))
      const stages = []
      for (const task of taken) {
        if (task.status === 'reviewing') stages.push(await redeliverStage('reviewer', projectPath, applied.board, task))
        else if (task.status === 'testing') stages.push(await redeliverStage('tester', projectPath, applied.board, task))
      }
      if (scheduler !== null && scheduler !== undefined && typeof scheduler.kick === 'function') {
        try {
          await scheduler.kick(projectPath)
        } catch (error) {}
      }
      emitActivity(context, 'handoff', 'took over ' + String(movedIds.size) + ' card(s) from a stale session', movedIds.size === 1 ? Array.from(movedIds)[0] : null, 'host')
      return ok({
        board: applied.board,
        handoff: await handoffOf(projectPath, applied.board, sessionId),
        takeover: {
          taskIds: Array.from(movedIds),
          releasedLocks: releasedLocks.sort(),
          attemptsConsumed: 0,
          stages: stages,
          reason: reason,
        },
      })
    }
    return failure('executor-still-alive', 'takeover refused: the old executor could not be stopped')
  }

  /** T-153: the 'join read-only' decision — the old cards stay with their session. */
  async function recordJoinDecision(projectPath, sessionId, input, context) {
    const source = input === undefined || input === null ? {} : input
    if (sessionId === null || sessionId === undefined || sessionId === '') return failure('no-session-context', 'joining read-only needs the session identity')
    const read = await readBoardOrFail(projectPath)
    if (read.failed !== undefined) return read.failed
    const handoff = await handoffOf(projectPath, read.board, sessionId)
    if (handoff.required !== true) return ok({ board: read.board, handoff: handoff, recorded: false })
    const by = context !== undefined && context !== null && typeof context.by === 'string' && context.by !== '' ? context.by : '@user'
    const applied = await state.apply(
      projectPath,
      (current) => {
        const recorded = recordHandoffDecision(current, {
          sessionId: sessionId,
          mode: 'join-read-only',
          by: by,
          now: clock(),
          reason: typeof source.reason === 'string' && source.reason !== '' ? source.reason : 'the user chose to join read-only; the old cards stay with their owning session',
        })
        if (recorded.ok !== true) return recorded
        return { ok: true, board: recorded.board, events: [{ kind: 'handoff-join', id: null }] }
      },
      writePolicyFor(projectPath),
    )
    if (applied.failed !== null) return applied.failed
    emitActivity(context, 'handoff', 'joined the project read-only; the old cards stay with their owning session', null, 'user')
    return ok({ board: applied.board, handoff: await handoffOf(projectPath, applied.board, sessionId), recorded: true })
  }

  return {
    clearDeadStageDelivery, redeliverStage, performTakeoverDecision, recordJoinDecision,
  }
}
