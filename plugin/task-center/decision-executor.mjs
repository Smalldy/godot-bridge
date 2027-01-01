import { failure, ok, messageOf } from './api-result.mjs'
import * as model from './service.mjs'
import * as locks from './locks.mjs'

export function createDecisionExecutor({
  readBoardOrFail, decisionDownstreamOf, sameDecisionIds, requestDeleteTreeDecision, stageAgents,
  state, mutate, clock, decisionInputOf, taskAdminActions, decisionOutcomeCode,
  decisionOutcomeMessage, lifecycleActions, effectiveDecisionEvent, executeStageTimeoutAction,
  deliverDecisionResult, withDecisionPolicy,
}) {
  /**
   * Permanently remove EXACTLY the cards the human confirmed.
   *
   * The live tree is compared with the confirmation's ids/total FIRST. A card
   * that appeared after the panel was shown must never be destroyed by that
   * confirmation: on any difference nothing is deleted and a FRESH DELETE-gated
   * question goes up. Only when the sets are identical are those cards removed.
   */
  async function purgeDecisionTree(projectPath, payload, execContext) {
    const rootId = typeof payload.taskId === 'string' && payload.taskId !== '' ? payload.taskId : ''
    if (rootId === '') return failure('missing-id', 'delete-tree needs a task id')
    const read = await readBoardOrFail(projectPath)
    if (read.failed !== undefined) return read.failed
    const root = model.findTask(read.board, rootId)
    if (root === undefined) return failure('unknown-task', 'no task with id ' + rootId)
    const rows = decisionDownstreamOf(read.board, rootId)
    const ids = [rootId].concat(rows.map((row) => row.id))
    const confirmedIds = Array.isArray(payload.ids) ? payload.ids.map(String) : []
    const confirmedTotal = Number.isFinite(payload.total) ? payload.total : null
    const unchanged = confirmedIds.length > 0 && confirmedTotal === ids.length && sameDecisionIds(confirmedIds, ids)
    if (unchanged !== true) {
      const refreshed = await requestDeleteTreeDecision(
        projectPath,
        { taskId: rootId, requester: payload.requester === undefined ? null : payload.requester },
        execContext.by,
      )
      const fresh = refreshed.ok === true && refreshed.decision !== undefined ? refreshed.decision : null
      const freshTotal = fresh !== null && fresh.payload !== null && fresh.payload !== undefined && Number.isFinite(fresh.payload.total) ? fresh.payload.total : ids.length
      return failure(
        'dependency-tree-changed',
        'the dependency tree changed after the confirmation was shown; NOTHING was deleted.' +
          (fresh === null ? ' Ask again for a fresh confirmation.' : ' The fresh confirmation ' + String(fresh.id) + ' lists ' + String(freshTotal) + ' card(s).'),
        fresh === null ? {} : { next: fresh },
      )
    }
    const tasksById = new Map(read.board.tasks.map((task) => [String(task.id), task]))
    // Stop every stage child and release every lock BEFORE the board forgets
    // the card, exactly like cancel/delete do one card at a time.
    for (const id of ids) {
      const task = tasksById.get(String(id))
      if (task !== undefined && stageAgents !== null && typeof stageAgents.releaseTask === 'function') {
        try {
          await stageAgents.releaseTask(task, { roles: ['worker', 'reviewer', 'tester'], reason: 'dependency tree deleted' })
        } catch (error) {}
      }
      const released = locks.releaseTask(state.locksFor(projectPath).locks, id)
      if (released.ok === true) state.locksFor(projectPath).locks = released.locks
    }
    const order = ids.slice().reverse()
    let deleted = []
    const result = await mutate(
      projectPath,
      (board) => {
        let current = board
        const events = []
        for (const id of order) {
          // A live stage card must be stopped before it can be removed: cancel
          // retires its executors, then delete drops the record in the SAME write.
          const task = model.findTask(current, id)
          if (task !== undefined && task.status !== 'pending' && task.status !== 'done' && task.status !== 'cancelled') {
            const cancelled = model.cancelTask(current, id, clock(), execContext.by, 'dependency tree deleted')
            if (cancelled.ok !== true) return cancelled
            current = cancelled.board
            for (const event of cancelled.events) events.push(event)
          }
          const outcome = model.deleteTask(current, id, clock(), execContext.by, { force: true })
          if (outcome.ok !== true) return outcome
          current = outcome.board
          for (const event of outcome.events) events.push(event)
        }
        deleted = order.slice()
        return { ok: true, board: current, events: events }
      },
      execContext,
    )
    if (result.ok !== true) return result
    for (const id of deleted) {
      const released = locks.releaseTask(state.locksFor(projectPath).locks, id)
      if (released.ok === true) state.locksFor(projectPath).locks = released.locks
    }
    return ok({ deleted: deleted })
  }

  /**
   * Execute the action a DecisionRequest stood for. Called exactly once after
   * the answer (and by the timeout sweep when the safe default applies), in one
   * step, and then delivered to the asking Agent as a message.
   */
  async function executeDecisionAction(projectPath, decision) {
    if (decision === null || decision === undefined) return { ok: true, executed: false, code: 'no-decision' }
    const payload = decision.payload === null || decision.payload === undefined ? {} : decision.payload
    const action = typeof payload.action === 'string' ? payload.action : null
    if (action === null) return { ok: true, executed: false, code: 'no-action' }
    const resolution = decision.resolution === null || decision.resolution === undefined ? null : decision.resolution
    const option = resolution === null ? null : resolution.option
    const panelNote = resolution === null || resolution.text === null || resolution.text === undefined ? null : String(resolution.text)
    // The note the Agent supplied with the request still applies when the panel
    // did not type one.
    const carriedNote =
      payload.input !== null && payload.input !== undefined && typeof payload.input.note === 'string' && payload.input.note.trim() !== '' ? payload.input.note.trim() : null
    const note = panelNote === null ? carriedNote : panelNote
    const viaTimeout = resolution !== null && resolution.via === 'timeout'
    const requester = payload.requester === null || payload.requester === undefined ? {} : payload.requester
    const id = typeof payload.taskId === 'string' && payload.taskId !== '' ? payload.taskId : null
    const execContext = {
      projectPath: projectPath,
      by: resolution !== null && typeof resolution.by === 'string' && resolution.by !== '' ? resolution.by : '@user',
      role: 'user',
      agent: null,
      sessionId: typeof requester.sessionId === 'string' && requester.sessionId !== '' ? requester.sessionId : null,
    }
    const decided = 'Decision ' + String(decision.id) + (viaTimeout ? ' timed out; its safe default applied' : ' answered')
    let outcome = null
    let executed = false
    let text = ''
    let summary = {}
    let nextDecision = null

    if (action === 'create') {
      if (option === 'cancel') {
        outcome = failure('decision-rejected', 'the user cancelled the create request' + (note === null ? '' : ' — ' + note))
        text =
          'decision-rejected: ' + String(payload.previewId === undefined || payload.previewId === null ? 'the requested card' : payload.previewId) + ' was NOT written to the board' +
          (note === null ? '' : ' — note: ' + note) +
          '. Do not retry unless the user asks; apply the note and ask again.'
      } else {
        executed = true
        const loaded = await decisionInputOf(projectPath, payload)
        if (loaded.ok !== true) {
          outcome = loaded
          text = decided + ', but its stored card input could not be loaded (' + String(loaded.code) + '): ' + String(loaded.message)
        } else {
          outcome = await taskAdminActions.create(loaded.input, execContext, projectPath)
        }
        if (outcome.ok === true) {
          const created = outcome.task === null || outcome.task === undefined ? null : String(outcome.task.id)
          summary = { taskId: created }
          text = decided + ': created ' + String(created) + '. It is queued for dispatch on the project board.'
        } else {
          text = decided + ', but the create failed: ' + String(decisionOutcomeCode(outcome)) + (decisionOutcomeMessage(outcome) === null ? '' : ' — ' + decisionOutcomeMessage(outcome))
        }
      }
    } else if (action === 'start') {
      if (option === 'approve') {
        executed = true
        outcome = await taskAdminActions.start({}, execContext, projectPath)
        if (outcome.ok === true) {
          summary = { dispatch: outcome.dispatch === null || outcome.dispatch === undefined ? null : outcome.dispatch.state }
          text = decided + ': dispatch is ' + String(summary.dispatch === null ? 'running' : summary.dispatch) + '.'
        } else {
          text = decided + ', but dispatch could not start: ' + String(decisionOutcomeCode(outcome)) + (decisionOutcomeMessage(outcome) === null ? '' : ' — ' + decisionOutcomeMessage(outcome))
        }
      } else if (option === 'withdraw') {
        outcome = ok({ withdrawn: true })
        text = decided + ': the start request was withdrawn; dispatch stays paused.'
      } else {
        outcome = ok({ held: true })
        text = decided + ': dispatch stays paused (hold); no card was dispatched.' + (viaTimeout ? ' The 300s deadline passed and the default keeps the queue waiting.' : '')
      }
    } else if (action === 'reopen') {
      if (option === 'keep') {
        outcome = ok({ kept: true })
        text = decided + ': ' + String(id) + ' stays closed.'
      } else {
        executed = true
        outcome = await lifecycleActions.reopen({ id: id, note: note === null ? 'reopened by decision ' + String(decision.id) : note }, execContext, projectPath)
        if (outcome.ok === true) {
          summary = { taskId: id, status: outcome.task === null || outcome.task === undefined ? 'pending' : outcome.task.status }
          text = decided + ': ' + String(id) + ' is back in the todo queue, its review/test evidence cleared and dispatch will pick it again.'
        } else {
          text = decided + ', but ' + String(id) + ' could not be reopened: ' + String(decisionOutcomeCode(outcome)) + (decisionOutcomeMessage(outcome) === null ? '' : ' — ' + decisionOutcomeMessage(outcome))
        }
      }
    } else if (action === 'cancel') {
      if (option === 'confirm') {
        executed = true
        outcome = await lifecycleActions.cancel({ id: id, note: note === null ? 'cancelled by decision ' + String(decision.id) : note }, execContext, projectPath)
        if (outcome.ok === true) {
          summary = { taskId: id, status: 'cancelled' }
          text = decided + ': ' + String(id) + ' is cancelled; its worker/reviewer/tester were stopped.'
        } else {
          text = decided + ', but ' + String(id) + ' could not be cancelled: ' + String(decisionOutcomeCode(outcome)) + (decisionOutcomeMessage(outcome) === null ? '' : ' — ' + decisionOutcomeMessage(outcome))
        }
      } else {
        outcome = ok({ kept: true })
        text = decided + ': ' + String(id) + ' stays open; nothing was stopped.'
      }
    } else if (action === 'delete') {
      if (option === 'delete') {
        // T-196 review: the question captured the board when it was asked. The
        // ANSWER must be checked against the board NOW, or a dependent created
        // while the panel waited is silently unlinked instead of getting the
        // DELETE-gated dependency-tree stage.
        const fresh = await readBoardOrFail(projectPath)
        const live = fresh.failed === undefined && id !== null ? model.findTask(fresh.board, id) : undefined
        let rows = []
        if (fresh.failed !== undefined) {
          outcome = fresh.failed
          text = decided + ', but the board could not be read: ' + String(decisionOutcomeCode(fresh.failed))
        } else if (live === undefined) {
          outcome = failure('unknown-task', 'no task with id ' + String(id) + '; it no longer exists')
          text = decided + ', but ' + String(id) + ' no longer exists on the board; nothing was deleted.'
        } else if (live.status === 'running') {
          outcome = failure('running', String(id) + ' is running; cancel it first')
          text = decided + ', but ' + String(id) + ' started running while the question waited; cancel it first. Nothing was deleted.'
        } else {
          rows = decisionDownstreamOf(fresh.board, id)
        }
        if (outcome === null && rows.length > 0) {
          // The stored input/downstream is stale; the second stage recomputes the
          // tree from the live board and is still DELETE-gated.
          const requested = await requestDeleteTreeDecision(projectPath, Object.assign({}, payload, { taskId: id }), execContext.by)
          if (requested.ok !== true) {
            outcome = requested
            text = decided + ', but the dependency-tree confirmation could not be opened: ' + String(decisionOutcomeCode(requested))
          } else {
            nextDecision = requested.decision
            outcome = ok({ next: nextDecision })
            const total = nextDecision.payload !== null && nextDecision.payload !== undefined && Number.isFinite(nextDecision.payload.total) ? nextDecision.payload.total : rows.length + 1
            summary = { nextDecisionId: nextDecision.id, total: total }
            text = decided + ': ' + String(id) + ' is depended on by ' + String(rows.length) + ' live card(s), so it needs the high-risk dependency-tree confirmation (decision ' + String(nextDecision.id) + ', ' + String(total) + ' cards). Nothing has been deleted yet.'
          }
        } else if (outcome === null) {
          executed = true
          outcome = await taskAdminActions.delete({ id: id, force: true }, execContext, projectPath)
          summary = { taskId: id, deleted: outcome.ok === true }
          text = outcome.ok === true ? decided + ': ' + String(id) + ' was removed from the board.' : decided + ', but ' + String(id) + ' could not be deleted: ' + String(decisionOutcomeCode(outcome)) + (decisionOutcomeMessage(outcome) === null ? '' : ' — ' + decisionOutcomeMessage(outcome))
        }
      } else {
        outcome = ok({ kept: true })
        text = decided + ': ' + String(id) + ' was kept; nothing was deleted.'
      }
    } else if (action === 'stage-timeout') {
      // a dev/review/test timeout answer. The scheduler owns the budget;
      // the API owns the host actions (replace/cancel/block/retry).
      // the question carries the event policy it was asked under. An
      // EXPIRED question applies that limit instead of the hardcoded default; a
      // request stored before the policy existed resolves the live policy here.
      let stageLimit = Number.isFinite(payload.policyLimit) ? Math.floor(payload.policyLimit) : null
      if (stageLimit === null) {
        const stageEvent = payload.stage === 'review' ? 'review-timeout' : payload.stage === 'test' ? 'test-timeout' : 'dev-timeout'
        const stagePolicy = await effectiveDecisionEvent(projectPath, stageEvent)
        stageLimit = stagePolicy !== undefined && Number.isFinite(stagePolicy.limit) ? Math.floor(stagePolicy.limit) : null
      }
      const staged = await executeStageTimeoutAction(projectPath, decision, payload, option, {
        viaTimeout: viaTimeout,
        by: execContext.by,
        limit: stageLimit,
        source: 'decision',
      })
      outcome = staged.outcome
      executed = staged.executed === true
      summary = staged.summary === undefined || staged.summary === null ? {} : staged.summary
      nextDecision = staged.next === undefined ? null : staged.next
      text = staged.text
    } else if (action === 'stage-event-ask') {
      // T-197 event 10: the ask an event escalates to after repeated failed
      // auto-recoveries. "continue" keeps the notify path; only a human can veto
      // it with block/cancel.
      const askedId = typeof payload.taskId === 'string' && payload.taskId !== '' ? payload.taskId : null
      const eventLabel = typeof payload.event === 'string' && payload.event !== '' ? payload.event : 'event'
      summary = { taskId: askedId, event: eventLabel }
      if (option === 'block') {
        executed = true
        outcome = askedId === null ? failure('invalid-decision', 'the escalation names no card') : await lifecycleActions.block({ id: askedId, note: 'blocked by event-10 escalation decision ' + String(decision.id) }, execContext, projectPath)
        text = outcome !== null && outcome.ok === true ? decided + ': ' + String(askedId) + ' is blocked for triage; automatic recovery stops here.' : decided + ', but the block failed: ' + String(decisionOutcomeCode(outcome))
      } else if (option === 'cancel') {
        executed = true
        outcome = askedId === null ? failure('invalid-decision', 'the escalation names no card') : await lifecycleActions.cancel({ id: askedId, note: 'cancelled by event-10 escalation decision ' + String(decision.id) }, execContext, projectPath)
        text = outcome !== null && outcome.ok === true ? decided + ': ' + String(askedId) + ' is cancelled.' : decided + ', but the cancel failed: ' + String(decisionOutcomeCode(outcome))
      } else {
        outcome = ok({ continued: true })
        text = decided + ': keep auto-recovering ' + String(eventLabel) + '; the next occurrence is handled automatically again.'
      }
    } else if (action === 'needs-rebase') {
      // the owner-facing "you must rebase" ticket. Acknowledging keeps the
      // card parked exactly where it is (the rebase is manual); blocking parks it
      // for triage. The question has no deadline, so it never answers itself.
      const waitingId = typeof payload.taskId === 'string' && payload.taskId !== '' ? payload.taskId : null
      summary = { taskId: waitingId, reason: typeof payload.reason === 'string' && payload.reason !== '' ? payload.reason : 'needs-rebase' }
      if (option === 'block') {
        executed = true
        outcome =
          waitingId === null
            ? failure('invalid-decision', 'the needs-rebase decision names no card')
            : await lifecycleActions.block({ id: waitingId, note: 'blocked by the needs-rebase decision ' + String(decision.id) }, execContext, projectPath)
        text = outcome !== null && outcome.ok === true ? decided + ': ' + String(waitingId) + ' is blocked for triage.' : decided + ', but the block failed: ' + String(decisionOutcomeCode(outcome))
      } else {
        outcome = ok({ acknowledged: true })
        text = decided + ': ' + String(waitingId) + ' stays parked; rebase the branch, then refresh the merge request.'
      }
    } else if (action === 'delete-tree') {
      if (option === 'purge') {
        executed = true
        outcome = await purgeDecisionTree(projectPath, payload, execContext)
        if (outcome.ok === true) {
          const deleted = Array.isArray(outcome.deleted) ? outcome.deleted : []
          summary = { deleted: deleted }
          text = decided + ': permanently deleted ' + String(deleted.length) + ' card(s) — ' + deleted.join(', ') + '.'
        } else {
          // A changed tree refuses without deleting and puts a FRESH
          // DELETE-gated question up; the panel banner and the queue both show it.
          nextDecision = outcome.next === null || outcome.next === undefined ? null : outcome.next
          if (nextDecision !== null) summary = { nextDecisionId: nextDecision.id }
          text = decided + ', but nothing was deleted: ' + String(decisionOutcomeCode(outcome)) + (decisionOutcomeMessage(outcome) === null ? '' : ' — ' + decisionOutcomeMessage(outcome))
        }
      } else {
        outcome = ok({ kept: true })
        text = decided + ': the dependency tree was kept; nothing was deleted.' + (viaTimeout ? ' The deadline passed and deletion never auto-runs.' : '')
      }
    }

    const delivered = await deliverDecisionResult(decision, payload, text)
    return {
      ok: outcome === null ? true : outcome.ok !== false,
      executed: executed,
      code: decisionOutcomeCode(outcome),
      action: action,
      option: option,
      viaTimeout: viaTimeout,
      summary: summary,
      next: nextDecision,
      notified: delivered,
      message: text,
    }
  }

  /** Apply every timeout default that needs a board action (create/reopen). */
  async function applyExpiredDecisions(projectPath, expired) {
    const applied = []
    for (const decision of Array.isArray(expired) ? expired : []) {
      if (decision === null || decision === undefined) continue
      if (decision.outcome !== 'default' || decision.resolution === null || decision.resolution === undefined) continue
      try {
        applied.push(await executeDecisionAction(projectPath, withDecisionPolicy(decision)))
      } catch (error) {
        applied.push({ ok: false, code: 'apply-failed', message: messageOf(error) })
      }
    }
    return applied
  }

  return {
    executeDecisionAction, applyExpiredDecisions,
  }
}
