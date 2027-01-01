import * as model from './service.mjs'
import { TASK_LEASE_MS } from './schema.mjs'
import { resolve } from 'node:path'
import * as locks from './locks.mjs'
import { writePolicyFor } from './state.mjs'
import { enterState, blockedReasonOf, isMergeReason } from './state-machine.mjs'
import { failure, ok } from './api-result.mjs'
import { READ_ACTIONS } from './actions/registry.mjs'

export function createBoardWrites({
  state, readBoardOrFail, clock, callerMemberOf, isAssignee, scheduler, sessionIdOf, detailOf,
}) {
  /** Release locks whose task is gone or no longer running. */
  function reconcileLocks(projectPath, board) {
    let next = state.locksFor(projectPath).locks
    let changed = false
    for (const path of Object.keys(next)) {
      const taskId = next[path].taskId
      if (taskId === null || taskId === undefined) continue
      const task = model.findTask(board, taskId)
      if (task !== undefined && task.status === 'running') continue
      delete next[path]
      changed = true
    }
    if (changed) state.locksFor(projectPath).locks = next
  }

  /**
   * when a heartbeat is worth a board write.
   *
   * Every tool call by an agent runs this path, and it used to rewrite the WHOLE
   * board every time (read the 5 MB file, clone it, pretty-print it, write it),
   * serialised per board path. With dozens of live workers that queue is what made
   * an ordinary `board` call take over a minute. The lease is a full hour, so a
   * call inside its first half has NOTHING to renew: the call answers off the
   * stat-validated board cache and the file is not written at all (its mtime does
   * not move). Only a lease inside its last half is extended — in ONE write — and
   * concurrent calls of the same owner join a renewal already in flight (single
   * flight), so N simultaneous tool calls inside the window cost one write, not N.
   */
  const LEASE_RENEWAL_WINDOW_MS = TASK_LEASE_MS / 2

  /** True while this card's lease still has MORE than the renewal window left. */
  function leaseIsFresh(task, now) {
    if (task.leaseUntil === null || task.leaseUntil === undefined) return false
    const until = Date.parse(task.leaseUntil)
    if (!Number.isFinite(until)) return false
    return until - now > LEASE_RENEWAL_WINDOW_MS
  }

  /** Does this card's assignee match the calling identity? */
  function ownedBy(task, owner) {
    if (task.assignee === null || task.assignee === undefined) return false
    const sessionMatch = owner.session !== null && owner.session !== undefined && task.assignee.session === owner.session
    const nameMatch = owner.name !== null && owner.name !== undefined && task.assignee.name === owner.name
    return sessionMatch === true || nameMatch === true
  }

  // one renewal per (project, owner) at a time. A second call that arrives
  // while a renewal is in flight awaits it instead of queueing another write behind
  // the same board path.
  const heartbeatFlights = new Map()

  function heartbeatKeyOf(projectPath, owner) {
    const session = owner.session === null || owner.session === undefined ? '' : String(owner.session)
    const name = owner.name === null || owner.name === undefined ? '' : String(owner.name)
    return [resolve(projectPath), session, name].join('\u0000')
  }

  /**
   * Renew the lease of every running task the caller owns. Any activity by the
   * assignee is a heartbeat, but a FRESH lease is left exactly as it is (T-238 —
   * see LEASE_RENEWAL_WINDOW_MS). Skipping the write can never let a task drift
   * into expiry while it is being worked on: a call inside the window always
   * extends it, and the scheduler's host tick covers an assignee that produces no
   * calls at all.
   */
  async function heartbeat(projectPath, owner) {
    if (owner === null || owner === undefined) return
    const key = heartbeatKeyOf(projectPath, owner)
    const inFlight = heartbeatFlights.get(key)
    if (inFlight !== undefined) return inFlight
    let flight = null
    flight = renewOwnLeases(projectPath, owner)
      // A heartbeat must never break the action it precedes: a failed lease write
      // is reported by the board/host, not raised into the tool call.
      .catch(function () {})
      .then(function () {
        if (heartbeatFlights.get(key) === flight) heartbeatFlights.delete(key)
      })
    heartbeatFlights.set(key, flight)
    return flight
  }

  async function renewOwnLeases(projectPath, owner) {
    const read = await readBoardOrFail(projectPath)
    if (read.failed !== undefined) return
    const now = clock()
    const owned = read.board.tasks.filter((task) => task.status === 'running' && ownedBy(task, owner))
    if (owned.length === 0) return
    // File locks live in host memory, not in the board: extending them costs no
    // write, so they stay fresh even when the board write is skipped.
    for (const task of owned) {
      const renewed = locks.renewTask(state.locksFor(projectPath).locks, task.id, now, TASK_LEASE_MS)
      if (renewed.ok === true) state.locksFor(projectPath).locks = renewed.locks
    }
    const due = owned.filter((task) => leaseIsFresh(task, now) !== true)
    // Fresh: no board write, no mtime change, the memo is not touched.
    if (due.length === 0) return
    const dueIds = new Set(due.map((task) => String(task.id)))
    await state.apply(projectPath, (board) => renewDueLeases(board, owner, dueIds, clock()), writePolicyFor(projectPath))
  }

  /**
   * The renewal mutation (T-238): ONLY the cards whose lease is inside the window
   * move; a fresh card of the same owner is returned untouched. `state.apply` runs
   * this under the board's CAS, so a lost version race re-reads the file and
   * another card's concurrent write is never overwritten.
   *
   * It goes through `enterState` directly rather than the model's `renewLeases`
   * because that function extends EVERY card the owner holds: reusing it would
   * move the fresh ones too (and cloning the whole board a second time to pick the
   * due cards back out). The row is the same declared running -> running
   * transition, so the two cannot drift.
   */
  function renewDueLeases(board, owner, dueIds, now) {
    let renewed = 0
    const tasks = board.tasks.map((task) => {
      if (dueIds.has(String(task.id)) !== true) return task
      if (task.status !== 'running' || ownedBy(task, owner) !== true) return task
      const next = Object.assign({}, task)
      // The same declared running -> running row the model's renewLeases uses.
      const entered = enterState(next, 'heartbeat', { task: next, actor: 'scheduler' }, now)
      if (entered.ok !== true) return task
      next.updatedAt = new Date(now).toISOString()
      renewed += 1
      return next
    })
    // The board moved on between the read and the write (the card left running):
    // abandon instead of writing a no-op copy of the board.
    if (renewed === 0) return null
    return { ok: true, board: Object.assign({}, board, { tasks: tasks }), events: [] }
  }

/** Actions that address one task: the stopped-task guard reads the board for
   * them only, so board/list/openProject stay free of a second read. */
  const STOPPED_GUARD_ACTIONS = [
    'get',
    'update',
    'delete',
    'submit',
    'approveReview',
    'requestChanges',
    'passTest',
    'failTest',
    'mergeRequest',
    'refreshMerge',
    'rejectMerge',
    'cancel',
    'reopen',
    'block',
    'unblock',
    'retry',
  ]

  /**
   * A cancelled/blocked task is not work any more. The assignee's later calls are
   * refused with a readable code (/task-cancelled/, /task-blocked/) so its model
   * stops instead of continuing to patch a task the board no longer runs — the
   * host interrupt is the hard half, this is the soft one. Other agents and the
   * user are unaffected: they may still inspect or repair the task.
   */
  async function stoppedTaskRefusal(projectPath, action, source, context, owner) {
    if (context === undefined || context === null || context.role !== 'agent') return null
    if (STOPPED_GUARD_ACTIONS.indexOf(action) < 0) return null
    const id = typeof source.id === 'string' ? source.id : typeof source.taskId === 'string' ? source.taskId : ''
    if (id === '') return null
    const read = await readBoardOrFail(projectPath)
    if (read.failed !== undefined) return null
    const task = model.findTask(read.board, id)
    if (task === undefined || task === null) return null
    if (task.status !== 'cancelled' && task.status !== 'blocked') return null
    const member = callerMemberOf(context)
    // cancel/block clear the live assignee, so the worker that held the task is
    // recognised through `lastAssignee` as well: without it the soft refusal
    // would never fire for the transitions that actually produce these statuses.
    const previous = task.lastAssignee === null || task.lastAssignee === undefined ? null : task.lastAssignee
    function matchesMember(candidate, who) {
      if (candidate === null || candidate === undefined) return false
      const sessionMatch =
        typeof candidate.session === 'string' && candidate.session !== '' && who.id !== undefined && candidate.session === who.id
      const nameMatch = typeof candidate.name === 'string' && candidate.name !== '' && who.name !== undefined && candidate.name === who.name
      return sessionMatch || nameMatch
    }
    const mine =
      (member !== null && isAssignee(task, member)) ||
      (previous !== null &&
        (member !== null
          ? matchesMember(previous, member)
          : owner !== null && owner !== undefined && typeof previous.name === 'string' && previous.name === owner.name))
    if (mine !== true) return null
    // a merge-* block is repaired by its implementer through refreshMerge
    // (T27 allows user/implementer; the host notifies that worker). The soft
    // "stop working" guard must not refuse the exact action the worker was told
    // to run; the merge action re-checks ownership and the merge request itself.
    if (action === 'refreshMerge' && task.status === 'blocked') {
      const reason = blockedReasonOf(task)
      if (reason !== null && isMergeReason(reason.code) === true) return null
    }
    const code = task.status === 'cancelled' ? 'task-cancelled' : 'task-blocked'
    return failure(
      code,
      id + ' is ' + task.status + '; stop working on it now. Do not submit and discard uncommitted changes — the host already interrupted the worker.',
      { taskId: id, status: task.status },
    )
  }

  /**
   * remember what one action call wrote, for the success envelope.
   *
   * The handler answers are task-shaped (task/events/dispatch, no board), so the
   * sequence number the board recorded during the write is not visible to the
   * caller. Rather than reading the whole board a second time, the write seam
   * records it on the per-call tracker perform() put on the context; a write
   * that bypasses mutate() (an expired decision applied during a sweep, for
   * example) is covered by perform()'s single fallback read.
   */
  function recordWrite(context, board, events) {
    const tracker = context === undefined || context === null ? null : context.writeTracker
    if (tracker === null || tracker === undefined) return
    if (Number.isFinite(board === null || board === undefined ? undefined : board.seq)) tracker.seq = board.seq
    for (const event of Array.isArray(events) ? events : []) {
      if (event !== null && event !== undefined && typeof event.id === 'string' && event.id !== '' && tracker.ids.indexOf(event.id) < 0) tracker.ids.push(event.id)
    }
  }

  /** The domains an action can invalidate. Advisory data for the reader's cache. */
  const META_DOMAIN_ACTIONS = [
    'rolesCreate',
    'rolesUpdate',
    'rolesDelete',
    'rolesBind',
    'rolesReset',
    'decisionPolicy',
    'worktreesCleanup',
    'harnessStart',
    'harnessStop',
    'harnessRestart',
    'harnessSmoke',
  ]

  // These write board state AND the metadata a panel refreshes (dispatch settings
  // live on the board; a settle can dispatch cards).
  const BOARD_AND_META_ACTIONS = ['settings', 'tick']

  const MERGE_DOMAIN_ACTIONS = ['mergeRequest', 'refreshMerge', 'rejectMerge', 'passTest', 'failTest', 'approveReview', 'requestChanges']

  // A read NEVER grows a write envelope; the two roles-list answers are reads in
  // practice even though the registry marks them user-scope, not readOnly.
  const ENVELOPE_SKIP_ACTIONS = READ_ACTIONS.concat(['rolesList', 'rolesPreview'])

  function changedDomainsOf(action, result, ids) {
    const detail = Array.isArray(ids) && ids.length > 0 ? ['detail'] : []
    if (action === 'decisionAnswer') {
      const applied = result.applied
      const executed = applied !== null && applied !== undefined && applied.executed === true
      return executed ? ['board'].concat(detail, ['decisions']) : ['decisions']
    }
    if (MERGE_DOMAIN_ACTIONS.indexOf(action) >= 0) return ['board'].concat(detail, ['meta'])
    if (BOARD_AND_META_ACTIONS.indexOf(action) >= 0) return ['board', 'meta']
    if (META_DOMAIN_ACTIONS.indexOf(action) >= 0) return ['meta']
    return ['board'].concat(detail)
  }

  /** The ids of the cards this call demonstrably touched. */
  function affectedIdsOf(result, tracker) {
    const ids = []
    const push = (value) => {
      if (typeof value === 'string' && value !== '' && ids.indexOf(value) < 0) ids.push(value)
    }
    if (tracker !== null && tracker !== undefined) for (const id of tracker.ids) push(id)
    if (result.task !== null && result.task !== undefined) push(result.task.id)
    push(result.taskId)
    push(result.deleted)
    if (Array.isArray(result.deleted)) for (const id of result.deleted) push(id)
    if (Array.isArray(result.events)) {
      for (const event of result.events) push(event === null || event === undefined ? null : event.id)
    }
    const applied = result.applied
    if (applied !== null && applied !== undefined && typeof applied === 'object') {
      const summary = applied.summary
      if (summary !== null && summary !== undefined && typeof summary === 'object') {
        push(summary.taskId)
        if (Array.isArray(summary.deleted)) for (const id of summary.deleted) push(id)
        if (Array.isArray(summary.ids)) for (const id of summary.ids) push(id)
      }
      push(applied.taskId)
    }
    return ids
  }

  /**
   * one WRITE answer carries what changed, not the board.
   *
   * The HTTP route used to attach a full light snapshot to every successful
   * action (and the tool answered nothing about what moved), so a write repeated
   * on every 2.5 s poll the board the panel already had. A writer now answers
   * { ok, seq, affected:{ids,count}, changed:[domains] }; a reader that wants the
   * refreshed board asks for it (the versioned delta stays an explicit opt-in,
   * see routes.mjs). Handlers keep their own task/dispatch/events fields.
   */
  async function attachActionEnvelope(action, result, tracker, projectPath) {
    if (result === null || result === undefined || result.ok !== true) return result
    if (ENVELOPE_SKIP_ACTIONS.indexOf(action) >= 0) return result
    const ids = affectedIdsOf(result, tracker)
    const changed = changedDomainsOf(action, result, ids)
    let seq = tracker !== null && tracker !== undefined && Number.isFinite(tracker.seq) ? tracker.seq : null
    // A card write that did not pass through mutate() (decision execution, a
    // stage delivery) still names the board seq — one bounded read, only there.
    if (seq === null && changed.indexOf('board') >= 0 && typeof projectPath === 'string' && projectPath !== '') {
      const read = await readBoardOrFail(projectPath)
      if (read.failed === undefined && Number.isFinite(read.board.seq)) seq = read.board.seq
    }
    result.seq = seq
    result.affected = { ids: ids, count: ids.length }
    result.changed = changed
    return result
  }

  /** One board write. The heartbeat is NOT repeated here: perform() already ran it
   * for this call, so re-running it would double-write for every write action. */
  async function mutate(projectPath, mutator, context) {
    const applied = await state.apply(projectPath, mutator, writePolicyFor(projectPath))
    if (applied.failed !== null) return applied.failed
    reconcileLocks(projectPath, applied.board)
    // the envelope's seq/affected come from the write that just landed.
    recordWrite(context, applied.board, applied.events)
    if (scheduler !== null) void scheduler.kick(projectPath)
    return ok({ board: applied.board, events: applied.events })
  }

  async function writeTask(projectPath, id, mutator, context) {
    const adoptedBy = sessionIdOf(context)
    const adopting = function (board) {
      const outcome = mutator(board)
      if (outcome === null || outcome === undefined || outcome.ok !== true || adoptedBy === null) return outcome
      // a pre-T-97 card has no ownerSession. The first session that writes
      // it adopts it, in the SAME transaction, and the history says so.
      let changed = false
      const tasks = outcome.board.tasks.map((entry) => {
        if (String(entry.id) !== String(id)) return entry
        if (typeof entry.ownerSession === 'string' && entry.ownerSession !== '') return entry
        changed = true
        const history = Array.isArray(entry.history) ? entry.history : []
        // Prepend: the adoption is context for this write, and the write's own
        // history entry (verdict/transition) stays the newest one.
        return Object.assign({}, entry, {
          ownerSession: adoptedBy,
          history: [
            { at: new Date(clock()).toISOString(), by: 'host', byName: null, from: entry.status, to: entry.status, note: 'owner session adopted: ' + adoptedBy },
          ].concat(history),
        })
      })
      if (!changed) return outcome
      return Object.assign({}, outcome, { board: Object.assign({}, outcome.board, { tasks: tasks }) })
    }
    const result = await mutate(projectPath, adopting, context)
    if (result.ok !== true) return result
    const task = model.findTask(result.board, id)
    return ok({
      task: task === undefined ? null : detailOf(result.board, task, clock()),
      events: result.events,
    })
  }

  return {
    mutate, writeTask, heartbeat, stoppedTaskRefusal, attachActionEnvelope,
  }
}
