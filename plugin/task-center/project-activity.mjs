import { messageOf, failure } from './api-result.mjs'

export function createProjectActivity({
  taskAgents, agentListTimeoutMs, activity, actionTimeoutMs,
}) {
  /** The role a spawned child's name encodes (a worker, reviewer or tester prefix). */
  function roleKindOfAgentName(value) {
    if (typeof value !== 'string' || value === '') return null
    const name = value.charAt(0) === '@' ? value.slice(1) : value
    const match = /^(worker|reviewer|tester)(?:-|$)/.exec(name)
    return match === null ? null : match[1]
  }

  /** Send one notice to a live child by its durable Session id. Best effort. */
  async function notifyAgent(rootId, agentId, text) {
    if (taskAgents === null || typeof taskAgents.send !== 'function') return false
    if (typeof agentId !== 'string' || agentId === '') return false
    try {
      await taskAgents.send(agentId, text, rootId === null || rootId === undefined ? undefined : { rootId: String(rootId) })
      return true
    } catch (error) {
      return false
    }
  }

  /** Tell the merge owner what an outcome needs from them. Best effort. */
  async function notifyMergeOutcome(projectPath, task) {
    if (task === null || task === undefined) return
    const merge = task.merge
    if (merge === null || merge === undefined || typeof merge !== 'object') return
    // a merge-* block clears the claim (INV-blocked) and keeps the
    // implementer as lastAssignee; the repair notice must reach that worker, not
    // be dropped because the live assignee is correctly gone.
    const claimed = task.assignee === null || task.assignee === undefined ? (task.lastAssignee === null || task.lastAssignee === undefined ? null : task.lastAssignee) : task.assignee
    const ownerId = claimed === null || typeof claimed.session !== 'string' ? null : claimed.session
    if (ownerId === null) return
    if (merge.status === 'merged') {
      const commit = merge.mergeCommit === null || merge.mergeCommit === undefined ? '' : ' as ' + String(merge.mergeCommit)
      const target = merge.target === null || merge.target === undefined ? '' : String(merge.target)
      await notifyAgent(task.ownerSession, ownerId, 'Merge request ' + task.id + ' (' + task.title + ') was merged into ' + target + commit + '.')
      return
    }
    if (merge.status !== 'conflict' && merge.status !== 'failed') return
    const detail =
      merge.status === 'conflict'
        ? 'conflict: ' + String(merge.conflict === null || merge.conflict === undefined ? 'unknown conflicted files' : merge.conflict)
        : 'verification output:\n' + String(merge.output === null || merge.output === undefined ? '' : merge.output)
    await notifyAgent(
      task.ownerSession,
      ownerId,
      'Merge request ' + task.id + ' (' + task.title + ') needs repair (' + merge.status + ').\n' +
        '  project: ' + String(projectPath) + '\n' +
        '  branch: ' + String(task.branch === null || task.branch === undefined ? '' : task.branch) + '\n' +
        '  ' + detail + '\n' +
        'Fix it in your task worktree (' + String(task.worktree === null || task.worktree === undefined ? '' : task.worktree) + '), then refresh the merge request with task_center { action: "refreshMerge", id: "' + task.id + '" }.',
    )
  }

  const BOUNDED_TIMEOUT = Symbol('bounded-timeout')

  /**
   * the live rows of one root, bounded.
   *
   * A read that overruns answers NULL — "cannot tell" — instead of []. The empty
   * array is a real answer ("this root has no rows") and the stage service uses
   * that difference: the release gate needs no rows either way, but the orphan
   * reconciler must never read a timed-out or failed catalog as proof that a
   * delivered child terminated (T-261 review: [] plus a missing handle cleared a
   * LIVE tester and started a second one after a reload).
   */
  async function boundedAgentRowsFor(rootId) {
    if (taskAgents === null || taskAgents === undefined || typeof taskAgents.listFor !== 'function') return null
    const read = await boundedAwait(() => taskAgents.listFor(rootId), agentListTimeoutMs)
    if (read.timedOut === true) return null
    return Array.isArray(read.value) ? read.value : null
  }

  /**
   * Record one host activity entry. Actors stay explicit: 'system' for host
   * automation (sweeps, timeouts), 'host' for scheduler/host work, 'agent' for a
   * model-driven action (with the agent's name). Never dresses System up as Agent.
   */
  function emitActivity(context, kind, detail, taskId, override) {
    if (activity === null || typeof activity.push !== 'function') return
    let actor = 'host'
    if (override === 'system' || override === 'host' || override === 'agent') actor = override
    else if (context !== undefined && context !== null && context.role === 'agent') actor = 'agent'
    const agentName = context !== undefined && context !== null && typeof context.by === 'string' && context.by !== '' ? context.by : null
    activity.push({
      kind: kind,
      actor: actor,
      actorName: actor === 'agent' ? agentName : null,
      taskId: typeof taskId === 'string' && taskId !== '' ? taskId : null,
      detail: typeof detail === 'string' ? detail : null,
    })
  }

  /** Race one host await against a bound, with error capture and no unhandled
   * rejection. Returns { timedOut: true } or { timedOut: false, value }. */
  async function boundedAwait(work, timeoutMs) {
    let timer = null
    const timeout = new Promise((resolveTimeout) => {
      timer = setTimeout(() => resolveTimeout(BOUNDED_TIMEOUT), Math.max(1, timeoutMs))
    })
    let value = null
    try {
      value = await Promise.race([Promise.resolve().then(work), timeout])
    } catch (error) {
      value = { __boundedError: messageOf(error) }
    }
    if (timer !== null) clearTimeout(timer)
    if (value === BOUNDED_TIMEOUT) return { timedOut: true }
    if (value !== null && typeof value === 'object' && value.__boundedError !== undefined) {
      return { timedOut: false, value: { ok: false, code: 'action-failed', message: value.__boundedError } }
    }
    return { timedOut: false, value: value }
  }

  /** Readable host-action timeout: keeps the task phase, records system activity,
   * and tells the caller the action can be retried. */
  function actionTimeoutFailure(label, taskId, startedAt) {
    const elapsedMs = Date.now() - startedAt
    emitActivity(null, 'host-action-timeout', label + ' exceeded ' + String(actionTimeoutMs) + 'ms after ' + String(elapsedMs) + 'ms' + (taskId ? ' for ' + taskId : ''), taskId, 'system')
    return failure(
      'action-timeout',
      label + ' exceeded ' + String(actionTimeoutMs) + 'ms' + (taskId ? ' for ' + taskId : '') + '; the task phase is unchanged and the action can be retried',
      { taskId: taskId, elapsedMs: elapsedMs },
    )
  }

  /**
   * RUNNING child ids of one root, or null when the tree cannot be read.
   *
   * T-204 review: the DSH catalog is append-only — a disposed child stays a
   * kind:'child' row with activity:'inactive' (see the T-183 note above and
   * task-agents' deferred-release reader). Catalog MEMBERSHIP is therefore not
   * proof that a child is still executing; only activity:'running' is.
   */
  async function liveChildIdsOf(rootId) {
    if (taskAgents === null || taskAgents === undefined || typeof taskAgents.listFor !== 'function') return null
    if (typeof rootId !== 'string' || rootId === '') return null
    // bounded. This read is O(tree) and a hung catalog used to hold the
    // merge queue's refreshMerge until its unit was abandoned. An unread tree is
    // "cannot tell" (null), never a reason to wait: the release that just ran is
    // the evidence, and only an id it could NOT dispose is treated as still live.
    const read = await boundedAwait(() => taskAgents.listFor(rootId), agentListTimeoutMs)
    if (read.timedOut === true) return null
    const rows = read.value
    if (Array.isArray(rows) === false) return null
    const ids = new Set()
    for (const row of rows) {
      if (row === null || row === undefined || row.kind !== 'child') continue
      if (row.activity !== 'running') continue
      ids.add(String(row.id))
    }
    return ids
  }

  return {
    boundedAgentRowsFor, roleKindOfAgentName, notifyMergeOutcome, emitActivity, liveChildIdsOf,
    boundedAwait, actionTimeoutFailure, notifyAgent,
  }
}
