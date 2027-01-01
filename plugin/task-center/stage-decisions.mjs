import * as model from './service.mjs'
import { failure, ok } from './api-result.mjs'
import { nextTestGeneration } from './schema.mjs'
import { dispatchPort } from './dispatch-port.mjs'

const {
  brief: { reviewBriefFor, testerBriefFor },
} = dispatchPort

export function createStageDecisions({
  readBoardOrFail, decisionOutcomeCode, stageAgents, liveChildIdsOf, clock, writeTask, scheduler,
  stageCoordinator, candidateOf, godotInfoFor, stageCwdFor, emitActivity, lifecycleActions,
  decisionOutcomeMessage, decisionDownstreamOf, requestDeleteTreeDecision, effectiveDecisionEvent,
}) {
  // ── T-197: stage-timeout / event-10 decision execution ────────────────────
  // The scheduler owns the stage budget and the timeout detection; the API owns
  // what the packet calls a host action: replacing a stage child, the lifecycle
  // cancel/block and the DELETE-gated dependency tree. A continue NEVER restarts
  // the worker and never touches the worktree or the candidate.

  /**
   * The ids a release sweep reported as NOT released (failed/unresolved), or a
   * marker when the sweep itself threw. T-204 review: a teardown that failed is
   * proof the child is still there, independent of what the catalog says.
   */
  function stageChildStillThere(released, threw) {
    const ids = []
    if (threw === true) {
      ids.push('release-failed')
      return ids
    }
    if (released === null || released === undefined || typeof released !== 'object') return ids
    for (const bucket of [released.failed, released.unresolved]) {
      if (Array.isArray(bucket) === false) continue
      for (const entry of bucket) {
        if (entry === null || entry === undefined) continue
        if (typeof entry.agentId === 'string' && entry.agentId !== '' && ids.indexOf(entry.agentId) < 0) ids.push(entry.agentId)
      }
    }
    return ids
  }

  /**
   * Replace the reviewer/tester of an OPEN round: release the OLD child first,
   * prove it is gone, then start exactly ONE fresh child on the same candidate.
   * A card may never be worked by two live stage agents, and a new round starts
   * with a full budget (the scheduler's counter resets).
   */
  async function executeStageReplace(projectPath, taskId, stage, decision, execContext) {
    const via = decision.resolution === null || decision.resolution === undefined ? null : decision.resolution.via
    const decided =
      via === 'policy'
        ? '决策策略自动处置（' + stage + '）'
        : 'Decision ' + String(decision.id) + (via === 'timeout' ? ' timed out; its safe default applied' : ' answered')
    const read = await readBoardOrFail(projectPath)
    if (read.failed !== undefined) {
      return { outcome: read.failed, executed: false, summary: {}, text: decided + ', but the board could not be read: ' + String(decisionOutcomeCode(read.failed)) }
    }
    const task = model.findTask(read.board, taskId)
    if (task === undefined || task === null) {
      return { outcome: failure('unknown-task', 'no task with id ' + String(taskId)), executed: false, summary: {}, text: decided + ', but ' + String(taskId) + ' no longer exists.' }
    }
    const kind = stage === 'review' ? 'reviewer' : 'tester'
    const openStatus = stage === 'review' ? 'reviewing' : 'testing'
    const record = stage === 'review' ? task.review : task.test
    const open = task.status === openStatus && record !== null && record !== undefined && record.status === 'pending'
    if (open === false) {
      return { outcome: failure('stage-closed', String(taskId) + ' is no longer in its ' + String(stage) + ' stage'), executed: false, summary: {}, text: decided + ', but ' + String(taskId) + ' left its ' + String(stage) + ' stage meanwhile; nothing was replaced.' }
    }
    // The round identity the decision was answered against. The write below
    // re-checks it under the board CAS: a verdict that lands while the old child
    // is being released must win over a replacement prepared from stale state.
    const roundAt = typeof record.at === 'string' && record.at !== '' ? record.at : null
    const old = record.deliveredTo === null || record.deliveredTo === undefined ? null : record.deliveredTo
    let oldRelease = null
    let oldReleaseThrew = false
    if (stageAgents !== null && old !== null && typeof old.id === 'string' && old.id !== '') {
      try {
        oldRelease = await stageAgents.releaseTask(task, { roles: [kind], reason: 'replaced by a stage decision' })
      } catch (error) {
        oldReleaseThrew = true
      }
    }
    if (old !== null && typeof old.id === 'string' && old.id !== '') {
      // A child that could not be released (a thrown release, or ids the release
      // reported as unresolved/failed) is still there; only a clean release plus
      // no RUNNING row proves it is gone.
      const stillThere = stageChildStillThere(oldRelease, oldReleaseThrew)
      const live = await liveChildIdsOf(task.ownerSession)
      if (stillThere.length > 0 || (live !== null && live.has(old.id))) {
        const detail = stillThere.length > 0 ? stillThere.join(', ') : String(old.id)
        return {
          outcome: failure('stage-agent-still-live', 'the old ' + kind + ' (' + detail + ') is still running; refusing to start a second one'),
          executed: false,
          summary: { taskId: String(taskId), old: String(old.id) },
          text: decided + ', but the old ' + kind + ' is still running; the card keeps its current round instead of starting a second ' + kind + '.',
        }
      }
    }
    const at = clock()
    const written = await writeTask(
      projectPath,
      String(taskId),
      (board) => {
        const key = stage === 'review' ? 'review' : 'test'
        // TOCTOU guard: the old child was being released while this write was
        // prepared. If a verdict (or a replacement) landed in that window, the
        // card already left the round the decision was answered against: refuse
        // instead of overwriting the landed verdict and starting a second child.
        const live = model.findTask(board, String(taskId))
        const liveRecord = live === null || live === undefined ? null : live[key]
        const liveAt = liveRecord !== null && liveRecord !== undefined && typeof liveRecord.at === 'string' ? liveRecord.at : null
        if (
          live === null ||
          live === undefined ||
          live.status !== openStatus ||
          liveRecord === null ||
          liveRecord === undefined ||
          liveRecord.status !== 'pending' ||
          (roundAt !== null && liveAt !== roundAt)
        ) {
          return failure('stage-closed', String(taskId) + ' left its ' + stage + ' round while the replacement was being prepared; the landed state wins')
        }
        const tasks = board.tasks.map((row) => {
          if (String(row.id) !== String(taskId)) return row
          const previous = row[key] === null || row[key] === undefined ? {} : row[key]
          const history = Array.isArray(row.history) ? row.history : []
          const attempt = (Number.isFinite(previous.attempt) ? previous.attempt : 1) + 1
          const fresh = Object.assign({}, previous, {
            status: 'pending',
            by: null,
            byName: null,
            at: new Date(at).toISOString(),
            reasons: null,
            attempt: attempt,
            deliveredTo: null,
          })
          // replacing the tester is a NEW delivery generation; a late
          // write from the child that was just released must not land on it.
          if (key === 'test') fresh.generation = nextTestGeneration(previous)
          return Object.assign({}, row, {
            [key]: fresh,
            history: history.concat([
              { at: new Date(at).toISOString(), by: 'system', byName: null, from: row.status, to: row.status, note: 'stage timeout: replaced the ' + kind + ' after decision ' + String(decision.id) + ' (round ' + String(attempt) + ')' },
            ]),
          })
        })
        return { ok: true, board: Object.assign({}, board, { tasks: tasks }), events: [] }
      },
      execContext,
    )
    if (written.ok !== true) {
      const code = decisionOutcomeCode(written)
      const text =
        code === 'stage-closed'
          ? decided + ', but ' + String(taskId) + ' left its ' + String(stage) + ' stage while the old ' + kind + ' was being released; the new state wins and nothing was replaced.'
          : decided + ', but the new ' + kind + ' round could not be recorded: ' + String(code)
      return { outcome: written, executed: false, summary: {}, text: text }
    }
    if (scheduler !== null && scheduler !== undefined && typeof scheduler.resetStageBudget === 'function') {
      try {
        scheduler.resetStageBudget(String(taskId), stage)
      } catch (error) {}
    }
    if (stageCoordinator === null) {
      return { outcome: failure('agent-runtime-unavailable', 'no subagent runtime is attached'), executed: true, summary: { taskId: String(taskId) }, text: decided + ': the round was reset but no ' + kind + ' could be started (no subagent runtime).' }
    }
    const freshRead = await readBoardOrFail(projectPath)
    const freshTask = freshRead.failed === undefined ? model.findTask(freshRead.board, String(taskId)) : undefined
    if (freshTask === undefined || freshTask === null) {
      return { outcome: failure('unknown-task', 'the card disappeared before the replacement started'), executed: true, summary: {}, text: decided + ': the round was reset but the card disappeared before the new ' + kind + ' started.' }
    }
    const candidate = kind === 'tester' ? candidateOf(projectPath, freshRead.board, freshTask) : null
    const brief =
      kind === 'reviewer'
        ? reviewBriefFor(freshTask, projectPath)
        : testerBriefFor(freshTask, projectPath, candidate, { godot: await godotInfoFor(projectPath, candidate === null ? null : candidate.path) })
    // the round was just reset (deliveredTo null, new round stamp), so the
    // coordinator can prove there is no child and start the ONE replacement.
    const cwd = stageCwdFor(candidate)
    const ensured = await stageCoordinator.ensure(
      kind,
      freshTask,
      brief,
      Object.assign({ projectPath: projectPath }, cwd === null ? {} : cwd),
    )
    if (ensured.ok !== true || (ensured.action !== 'spawned' && ensured.action !== 'reused')) {
      const code = ensured.code === undefined || ensured.code === null ? 'start-failed' : String(ensured.code)
      const detail = ensured.message === undefined ? 'the replacement failed to start' : String(ensured.message)
      emitActivity(null, 'error', 'the replacement ' + kind + ' could not be started (' + code + ')', String(taskId), 'system')
      return {
        outcome: failure(code, detail),
        executed: true,
        summary: { taskId: String(taskId) },
        text: decided + ': the old ' + kind + ' was released and the round reset, but the new ' + kind + ' could not be started (' + code + '); the card waits for triage.',
      }
    }
    emitActivity(null, 'stage-replace', 'released the old ' + kind + ' and started ' + String(ensured.name) + ' on the same candidate', String(taskId), 'system')
    return {
      outcome: ok({ taskId: String(taskId), agentId: ensured.agentId, name: ensured.name }),
      executed: true,
      summary: { taskId: String(taskId), agentId: ensured.agentId, name: ensured.name },
      text: decided + ': the old ' + kind + ' was released and ' + String(ensured.name) + ' started a fresh ' + String(stage) + ' round on the same candidate. The worker was not restarted.',
    }
  }

  /** Execute one stage-timeout option; the caller stores the returned text. */
  async function executeStageTimeoutAction(projectPath, decision, payload, option, context) {
    const stage = payload.stage === 'review' ? 'review' : payload.stage === 'test' ? 'test' : 'dev'
    const taskId = typeof payload.taskId === 'string' && payload.taskId !== '' ? payload.taskId : null
    // a notify/silent policy applies the default WITHOUT a decision; the
    // text must say that instead of pretending a human answered or timed out.
    const decided =
      context.source === 'policy'
        ? '决策策略自动处置（' + stage + ' ' + (context.mode === 'silent' ? 'silent' : 'notify') + '）'
        : 'Decision ' + String(decision.id) + (context.viaTimeout === true ? ' timed out; its safe default applied' : ' answered')
    if (taskId === null) return { outcome: failure('invalid-decision', 'the stage question carries no task id'), executed: false, summary: {}, text: decided + ', but it names no card; nothing was changed.' }
    const execContext = { projectPath: projectPath, by: context.by, role: 'user', agent: null, sessionId: null }
    if (option === 'cancel') {
      const outcome = await lifecycleActions.cancel({ id: taskId, note: 'cancelled by stage decision ' + String(decision.id) }, execContext, projectPath)
      const text =
        outcome.ok === true
          ? decided + ': ' + taskId + ' is cancelled; its stage children were stopped.'
          : decided + ', but ' + taskId + ' could not be cancelled: ' + String(decisionOutcomeCode(outcome)) + (decisionOutcomeMessage(outcome) === null ? '' : ' — ' + decisionOutcomeMessage(outcome))
      return { outcome: outcome, executed: outcome.ok === true, summary: { taskId: taskId, status: 'cancelled' }, text: text }
    }
    if (option === 'cancel-tree') {
      const read = await readBoardOrFail(projectPath)
      if (read.failed !== undefined) {
        return { outcome: read.failed, executed: false, summary: {}, text: decided + ', but the board could not be read: ' + String(decisionOutcomeCode(read.failed)) }
      }
      const rows = decisionDownstreamOf(read.board, taskId)
      if (rows.length === 0) {
        const outcome = await lifecycleActions.cancel({ id: taskId, note: 'cancelled (no downstream) by stage decision ' + String(decision.id) }, execContext, projectPath)
        return {
          outcome: outcome,
          executed: outcome.ok === true,
          summary: { taskId: taskId },
          text: decided + ': no downstream card exists, so ' + taskId + (outcome.ok === true ? ' is cancelled.' : ' could not be cancelled.'),
        }
      }
      const requested = await requestDeleteTreeDecision(projectPath, { taskId: taskId, requester: null }, String(context.by === undefined || context.by === null ? '@user' : context.by))
      if (requested.ok !== true) {
        return { outcome: requested, executed: false, summary: {}, text: decided + ', but the dependency-tree confirmation could not be opened: ' + String(decisionOutcomeCode(requested)) }
      }
      const total =
        requested.decision !== null && requested.decision !== undefined && requested.decision.payload !== null && requested.decision.payload !== undefined && Number.isFinite(requested.decision.payload.total)
          ? requested.decision.payload.total
          : rows.length + 1
      return {
        outcome: ok({ next: requested.decision }),
        executed: false,
        summary: { nextDecisionId: requested.decision.id, total: total },
        next: requested.decision,
        text: decided + ': ' + String(rows.length) + ' live downstream card(s) need the high-risk dependency-tree confirmation (decision ' + String(requested.decision.id) + ', ' + String(total) + ' cards). Nothing has been deleted yet.',
      }
    }
    if (option === 'block') {
      const outcome = await lifecycleActions.block({ id: taskId, note: 'blocked by stage decision ' + String(decision.id) }, execContext, projectPath)
      const text =
        outcome.ok === true
          ? decided + ': ' + taskId + ' is blocked; the worktree and candidate are kept for triage.'
          : decided + ', but ' + taskId + ' could not be blocked: ' + String(decisionOutcomeCode(outcome))
      return { outcome: outcome, executed: outcome.ok === true, summary: { taskId: taskId, status: 'blocked' }, text: text }
    }
    if (option === 'retry-dev') {
      const outcome = scheduler === null || typeof scheduler.retryDevelopment !== 'function' ? failure('no-scheduler', 'no dispatcher is attached') : await scheduler.retryDevelopment(projectPath, taskId)
      // The text must match what actually happened: a failed worktree removal
      // means the uncommitted work was NOT discarded, and the next attempt may
      // reuse or recreate that checkout.
      let text
      if (outcome.ok !== true) {
        text = decided + ', but the development retry failed: ' + String(decisionOutcomeCode(outcome)) + (decisionOutcomeMessage(outcome) === null ? '' : ' — ' + decisionOutcomeMessage(outcome))
      } else if (typeof outcome.worktree !== 'string' || outcome.worktree === '') {
        text = decided + ': the worker was stopped and ' + taskId + ' is back in the todo queue for a fresh attempt from the target branch.'
      } else if (outcome.removed === true) {
        text = decided + ': the uncommitted work was discarded (the attempt worktree was removed), the worker was stopped, and ' + taskId + ' is back in the todo queue for a fresh attempt from the target branch.'
      } else {
        text = decided + ': the worker was stopped and ' + taskId + ' is back in the todo queue, but the attempt worktree ' + String(outcome.worktree) + ' could not be removed — its uncommitted changes were NOT discarded and the next attempt may reuse or recreate it.'
      }
      return { outcome: outcome, executed: outcome.ok === true, summary: { taskId: taskId, status: outcome.ok === true ? 'pending' : null }, text: text }
    }
    if (option === 'replace') {
      return await executeStageReplace(projectPath, taskId, stage, decision, execContext)
    }
    // The default (and the only safe timeout default): continue. T-198 passes the
    // configured consecutive limit and lets 'silent' suppress the notices.
    const applied =
      scheduler === null || typeof scheduler.applyStageContinue !== 'function'
        ? null
        : await scheduler.applyStageContinue(projectPath, {
            taskId: taskId,
            stage: stage,
            viaTimeout: context.viaTimeout === true,
            limit: context.limit === undefined || context.limit === null ? null : context.limit,
            silent: context.silent === true,
            source: context.source === 'policy' ? 'policy' : 'decision',
            mode: context.mode === undefined || context.mode === null ? null : context.mode,
          })
    if (applied === null) {
      return { outcome: failure('no-scheduler', 'no dispatcher is attached'), executed: false, summary: {}, text: decided + ', but no scheduler can extend the stage.' }
    }
    if (applied.ok !== true) {
      return { outcome: applied, executed: false, summary: { taskId: taskId }, text: decided + ', but the stage budget was not extended: ' + String(decisionOutcomeCode(applied)) + (decisionOutcomeMessage(applied) === null ? '' : ' — ' + decisionOutcomeMessage(applied)) }
    }
    if (applied.blocked === true) {
      if (context.silent !== true) emitActivity(null, 'stage-timeout', 'continuous default-continues reached ' + String(applied.count) + '; card blocked', taskId, 'system')
      return {
        outcome: ok({ blocked: true }),
        executed: true,
        summary: { taskId: taskId, status: 'blocked', count: applied.count },
        text: decided + ' — this was consecutive default-continue ' + String(applied.count) + '/' + String(applied.limit) + ', so ' + taskId + ' is now blocked for triage and will not be asked again.',
      }
    }
    const minutes = String(Math.max(1, Math.round((Number.isFinite(applied.extendedMs) ? applied.extendedMs : 0) / 60000)))
    if (context.silent !== true) emitActivity(null, 'stage-timeout', 'stage budget extended by ' + minutes + 'm (continue ' + String(applied.continues) + ')', taskId, 'host')
    return {
      outcome: ok({ continues: applied.continues, defaults: applied.defaults }),
      executed: true,
      summary: { taskId: taskId, continues: applied.continues, defaults: applied.defaults },
      text:
        decided + ': the ' + stage + ' stage budget was extended by ' + minutes + 'm (continue ' + String(applied.continues) + ', consecutive defaults ' + String(applied.defaults) + '/' + String(applied.limit) + '). The worker was not restarted; the worktree and candidate are unchanged.',
    }
  }

  /**
   * apply one stage timeout's default option for a notify/silent policy —
   * no modal, no new decision. The option is re-validated by the caller's policy
   * resolution; a destructive default can never reach here (the schema refuses
   * it), and a non-continue option runs the same host action an answer would.
   */
  async function applyStagePolicyOption(projectPath, input) {
    const row = input === undefined || input === null ? {} : input
    const taskId = typeof row.taskId === 'string' && row.taskId !== '' ? row.taskId : null
    const stage = row.stage === 'review' ? 'review' : row.stage === 'test' ? 'test' : 'dev'
    if (taskId === null) return { ok: false, code: 'invalid-stage', message: 'a stage policy action needs a task id' }
    const option = typeof row.option === 'string' && row.option !== '' ? row.option : 'continue'
    const policy = await effectiveDecisionEvent(projectPath, stage === 'dev' ? 'dev-timeout' : stage === 'review' ? 'review-timeout' : 'test-timeout')
    if (policy !== undefined && policy.mode === 'ask') {
      // The policy changed between the scheduler's read and this call: ask.
      return { ok: false, code: 'policy-ask', message: 'the ' + stage + ' event is configured to ask; no automatic option was applied' }
    }
    const decision = {
      id: 'policy-' + stage + '-' + taskId,
      resolution: { option: option, text: null, by: '@policy', via: 'policy', at: new Date(clock()).toISOString() },
      payload: { action: 'stage-timeout', stage: stage, taskId: taskId },
    }
    const executed = await executeStageTimeoutAction(projectPath, decision, { stage: stage, taskId: taskId }, option, {
      viaTimeout: true,
      by: '@policy',
      source: 'policy',
      mode: policy === undefined ? 'notify' : policy.mode,
      limit: policy === undefined ? null : policy.limit,
      silent: policy !== undefined && policy.mode === 'silent',
    })
    return { ok: executed.outcome === null || executed.outcome.ok !== false, option: option, executed: executed.executed === true, message: executed.text }
  }

  return {
    applyStagePolicyOption, executeStageTimeoutAction,
  }
}
