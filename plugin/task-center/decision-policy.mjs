import { messageOf } from './api-result.mjs'
import { resolveDecisionPolicy, defaultDecisionEventPolicy } from './schema.mjs'
import { fallbackDecisionPolicyView, decisionPolicyView } from './decisions.mjs'
import * as model from './service.mjs'

export function createDecisionPolicy({
  decisionStore, scheduler, emitActivity, readBoardOrFail,
}) {
  // ── T-198: the effective decision policy ──────────────────────────────────
  // One resolver for the whole API: the fixed guards live in the schema, so this
  // only reads the two files and shapes the answer.

  /** Both scopes, or the built-in defaults when the store itself is broken. */
  async function readDecisionPolicy(projectPath) {
    try {
      return await decisionStore.readPolicy(projectPath)
    } catch (error) {
      return { ok: false, code: 'policy-unreadable', message: messageOf(error) }
    }
  }

  /** { eventKey: { mode, defaultOption, timeoutSeconds, limit, autoRecover } }. */
  async function effectiveDecisionEvents(projectPath) {
    const read = await readDecisionPolicy(projectPath)
    if (read.ok !== true) return resolveDecisionPolicy({}, {})
    return resolveDecisionPolicy(read.global.events, read.project.events)
  }

  /** One event's effective policy, with the built-in fallback. */
  async function effectiveDecisionEvent(projectPath, eventKey) {
    const events = await effectiveDecisionEvents(projectPath)
    const resolved = events[eventKey]
    return resolved === undefined ? defaultDecisionEventPolicy(eventKey) : resolved
  }

  /** The panel-facing policy view; never throws. */
  async function currentDecisionPolicyView(projectPath) {
    const read = await readDecisionPolicy(projectPath)
    if (read.ok !== true) return fallbackDecisionPolicyView(read.code, read.message)
    return decisionPolicyView(read)
  }

  /**
   * The server's timeout policy for one request, exposed so the panel never
   * promises an automatic choice the host would refuse: a danger default is
   * protected (the store expires it "requires-manual") and a request with no
   * deadline never auto-selects.
   */
  function withDecisionPolicy(view) {
    if (view === null || view === undefined) return view
    const options = Array.isArray(view.options) ? view.options : []
    const chosen = options.filter((option) => option.id === view.defaultOption)[0]
    const autoRunAllowed =
      view.status === 'pending' &&
      typeof view.timeoutAt === 'string' &&
      view.timeoutAt !== '' &&
      chosen !== undefined &&
      chosen.danger !== true &&
      chosen.auto !== false
    return Object.assign({}, view, { autoRunAllowed: autoRunAllowed })
  }

  /**
   * T-197 event 10: record a recovery and escalate to an ask once the SAME event
   * has failed its auto-recovery limit.
   *
   * the limit, the escalation and whether the user is told at all come
   * from the event policy. The host's auto action IS the recovery the event
   * names (packet §3.10), so 'ask' means the panel confirms whether to KEEP
   * auto-recovering (continue/block/cancel) — it is not a pre-approval of an
   * incident that has already been handled:
   *   ask    — record, then ask the human at the first occurrence (never silent);
   *   notify — record, tell the user (activity + card history), escalate after
   *            the configured consecutive auto-recoveries;
   *   silent — card history only: no activity entry, no agent message, no ask.
   */
  async function notifyStageRecovery(projectPath, task, event, detail) {
    if (task === null || task === undefined) return null
    const eventKey = String(event)
    const policy = await effectiveDecisionEvent(projectPath, eventKey)
    const mode = policy !== undefined && policy.mode !== undefined ? policy.mode : 'notify'
    const silent = mode === 'silent'
    if (scheduler === null || scheduler === undefined || typeof scheduler.notifyStageEvent !== 'function') {
      if (silent !== true) emitActivity(null, 'stage-event', eventKey + ' auto-recovery (no dispatcher to record it)', String(task.id), 'system')
      return null
    }
    const limit = policy === undefined || policy.autoRecover === undefined ? null : policy.autoRecover
    const notified = await scheduler.notifyStageEvent(projectPath, {
      taskId: String(task.id),
      event: eventKey,
      detail: detail === undefined || detail === null ? null : String(detail),
      limit: limit,
      silent: silent,
    })
    if (notified === null || notified === undefined || notified.ok !== true) return notified
    if (typeof scheduler.requestStageRecoveryAsk !== 'function') return notified
    // 'ask' asks at the FIRST occurrence; 'notify' only after the configured
    // number of consecutive failed auto-recoveries.
    const mustAsk = mode === 'ask' || (mode === 'notify' && notified.escalate === true)
    if (mustAsk !== true) return notified
    const asked = await scheduler.requestStageRecoveryAsk(projectPath, task, eventKey, notified.count, {
      defaultOption: policy === undefined ? null : policy.defaultOption,
      timeoutMs: policy !== undefined && Number.isFinite(policy.timeoutSeconds) ? policy.timeoutSeconds * 1000 : null,
      limit: limit,
    })
    if (asked !== null && asked !== undefined && silent !== true) {
      emitActivity(null, 'stage-event', eventKey + ': asked the human (decision ' + String(asked.id) + ')', String(task.id), 'system')
    }
    return notified
  }

  /**
   * the scheduler's event-10 recovery (worker lost / host restart), routed
   * through the same policy. Reads the card itself so the scheduler does not have
   * to reach into the board.
   */
  async function recoverStageEvent(projectPath, input) {
    const row = input === undefined || input === null ? {} : input
    const taskId = typeof row.taskId === 'string' && row.taskId !== '' ? row.taskId : null
    if (taskId === null) return null
    const event = typeof row.event === 'string' && row.event !== '' ? row.event : null
    if (event === null) return null
    const read = await readBoardOrFail(projectPath)
    const task = read.failed === undefined ? model.findTask(read.board, taskId) : undefined
    if (task === undefined || task === null) return null
    return await notifyStageRecovery(projectPath, task, event, row.detail === undefined || row.detail === null ? null : String(row.detail))
  }

  return {
    withDecisionPolicy, effectiveDecisionEvents, recoverStageEvent, notifyStageRecovery,
    currentDecisionPolicyView, effectiveDecisionEvent,
  }
}
