// Model tests: dependency graph, readiness, transitions, leases and dispatch
// settings. service.mjs itself is pure (no filesystem, no Cordis); the one file
// read below is the T-280 source guard pinning where the attempt budget lives.

import { readFileSync } from 'node:fs'
import { boardPath, emptyBoard, readBoard } from '../../plugin/task-center/board.mjs'
import { createFakeFs } from './support/fixtures.mjs'
import {
  DISPATCH_DEFAULTS,
  DISPATCH_LIMITS,
  TASK_HEARTBEAT_MS,
  TASK_LEASE_EXTENSION_MAX_MS,
  TASK_LEASE_MS,
  TASK_LEASE_REMINDER_MS,
} from '../../plugin/task-center/schema.mjs'
import { mergeEligible, recordMergeResult } from '../../plugin/task-center/merge.mjs'
import {
  approveReview,
  blockTask,
  cancelTask,
  claimTask,
  clearDispatchRequest,
  approveDispatch,
  requestDispatch,
  counts,
  createTask,
  dependencyInfo,
  deleteTask,
  expireLeases,
  failTest,
  findTask,
  passTest,
  requestChanges,
  readyTasks,
  renewLeases,
  renewRunningLeases,
  attemptStartedAt,
  extendLease,
  reopenTask,
  reportTask,
  retryTask,
  setDispatch,
  submitTask,
  unblockTask,
  updateTask,
} from '../../plugin/task-center/service.mjs'
import * as serviceModel from '../../plugin/task-center/service.mjs'
// T-230: the read views live in the FROZEN read model; T-270 removed the thin
// service.summary / service.detail delegations (no production importer), so the
// tests read the builders the server actually uses.
import { buildTaskDetail as detail, buildTaskSummary as taskSummary } from '../../plugin/task-center/read-model.mjs'

let failures = 0
function check(label, condition, detail) {
  if (!condition) failures++
  console.log((condition ? 'PASS' : 'FAIL') + '  ' + label + (condition || detail === undefined ? '' : '  -> ' + detail))
}
const T0 = Date.parse('2026-01-01T00:00:00.000Z')
const at = (offset) => T0 + (offset === undefined ? 0 : offset)
const base = () => emptyBoard(T0)
// T-270: these compatibility exports had NO production importer (T-267). The
// read model is the only card vocabulary, the state machine is the only executor
// retirement path and recordDispatch is the only dispatch write; pin the removal
// so a second copy cannot grow back silently.
for (const dead of ['attachWorker', 'retireExecutors', 'noteDispatchRefused', 'noteReuseRefused', 'summary', 'detail']) {
  check('T-270 service.mjs no longer exports ' + dead, serviceModel[dead] === undefined)
}
// T-192: a NEW dev card must declare an executable probe; these model tests are
// about transitions, not about which probe a card carries, so the helper states
// one (an investigation card is exempt and keeps whatever the caller passes).
const make = (board, title, input) => {
  const probe = { verification: { probes: [{ id: 'suite', command: 'npm test' }] } }
  const merged = Object.assign(probe, { title }, input)
  if (merged.kind === 'investigate') delete merged.verification
  return createTask(board, merged, T0, '@me')
}
const finish = (board, id, offset) => {
  const start = offset === undefined ? 10 : offset
  const claimed = claimTask(board, id, { name: 'worker' }, at(start))
  if (claimed.ok !== true) throw new Error('claim failed: ' + JSON.stringify(claimed))
  const submitted = submitTask(
    claimed.board,
    id,
    {
      evidence: 'done',
      merge: { status: 'open', base: 'base-sha', target: 'main', head: 'head-sha', declaredFiles: [], actualFiles: [] },
    },
    at(start + 1),
    'worker',
  )
  if (submitted.ok !== true) throw new Error('submit failed: ' + JSON.stringify(submitted))
  const approved = approveReview(submitted.board, id, at(start + 2), 'reviewer')
  if (approved.ok !== true) throw new Error('review failed: ' + JSON.stringify(approved))
  const tested = passTest(approved.board, id, at(start + 3), 'tester')
  if (tested.ok !== true) throw new Error('test failed: ' + JSON.stringify(tested))
  const merged = recordMergeResult(tested.board, id, { status: 'merged', mergeCommit: 'merge-sha' }, at(start + 4), 'merger')
  if (merged.ok !== true) throw new Error('merge failed: ' + JSON.stringify(merged))
  return merged.board
}
const ids = (board) => board.tasks.map((task) => task.id).join(',')

// create
{
  let board = base()
  check('a task needs a title', make(board, '   ').code === 'missing-title')
  const created = make(board, 'A')
  check('creating allocates T-1', created.ok === true && created.task.id === 'T-1', JSON.stringify(created))
  check('a new task is pending', created.task.status === 'pending')
  check(
    'a new task defaults the worktree/MR fields',
    created.task.base === null &&
      created.task.target === null &&
      created.task.branch === null &&
      created.task.worktree === null &&
      created.task.commit === null &&
      created.task.requiredRole === null &&
      created.task.merge === null &&
      Array.isArray(created.task.actualFiles) &&
      created.task.actualFiles.length === 0,
    JSON.stringify(created.task),
  )
  check('creation is recorded', created.task.history[0].to === 'pending' && created.task.history[0].by === '@me')
  board = created.board
  const second = make(board, 'B')
  check('the next id is T-2', second.task.id === 'T-2')
}

// ── T-280: the create path takes its attempt budget from schema ────────────
// The default and the bounds live in schema DISPATCH_DEFAULTS / DISPATCH_LIMITS
// only. createTask normalises through normaliseDispatchMaxAttempts, so there is
// no second "3" to drift: a card gets the schema default, an explicit value
// takes effect, and out-of-range or non-numeric input is clamped — never stored
// raw.
{
  const defaulted = make(base(), 'budget default').task
  check(
    'T-280 a created card without a budget takes DISPATCH_DEFAULTS.maxAttempts',
    defaulted.maxAttempts === DISPATCH_DEFAULTS.maxAttempts,
    String(defaulted.maxAttempts),
  )
  const explicit = make(base(), 'budget explicit', { maxAttempts: 7 }).task
  check('T-280 an explicit budget takes effect', explicit.maxAttempts === 7, String(explicit.maxAttempts))
  const below = make(base(), 'budget below', { maxAttempts: 0 }).task
  const above = make(base(), 'budget above', { maxAttempts: 99 }).task
  check(
    'T-280 an out-of-range budget is clamped to DISPATCH_LIMITS',
    below.maxAttempts === DISPATCH_LIMITS.maxAttempts.min && above.maxAttempts === DISPATCH_LIMITS.maxAttempts.max,
    JSON.stringify([below.maxAttempts, above.maxAttempts]),
  )
  const fractional = make(base(), 'budget fraction', { maxAttempts: 2.7 }).task
  check('T-280 a fractional budget is floored', fractional.maxAttempts === 2, String(fractional.maxAttempts))
  for (const missing of [undefined, null, '3', Number.NaN]) {
    const created = make(base(), 'budget missing', { maxAttempts: missing })
    const stored = created.ok === true ? created.task.maxAttempts : undefined
    check(
      'T-280 a missing/invalid budget (' + String(missing) + ') stores the schema default, not an illegal value',
      created.ok === true && stored === DISPATCH_DEFAULTS.maxAttempts && Number.isInteger(stored) && stored >= DISPATCH_LIMITS.maxAttempts.min && stored <= DISPATCH_LIMITS.maxAttempts.max,
      JSON.stringify(created.ok === true ? stored : created.code),
    )
  }
  // The update path shares the normaliser and keeps its old no-op rule: a value
  // that is not a number never overwrites the stored budget.
  const board = make(base(), 'budget update').board
  const lowered = updateTask(board, 'T-1', { maxAttempts: 0 }, T0, '@me')
  check(
    'T-280 an update clamps like create',
    lowered.ok === true && lowered.task.maxAttempts === DISPATCH_LIMITS.maxAttempts.min,
    JSON.stringify(lowered.ok === true ? lowered.task.maxAttempts : lowered.code),
  )
  const noop = updateTask(lowered.board, 'T-1', { maxAttempts: 'many' }, T0, '@me')
  check(
    'T-280 a non-numeric update never stores an illegal budget',
    noop.ok === true && noop.task.maxAttempts === DISPATCH_LIMITS.maxAttempts.min,
    JSON.stringify(noop.ok === true ? noop.task.maxAttempts : noop.code),
  )
}

// T-280 source guard: the literal fallback and the local 1..10 clamp must not
// grow back in service.mjs — schema.normaliseDispatchMaxAttempts is the only
// normaliser for a card budget.
{
  const source = readFileSync(new URL('../../plugin/task-center/service.mjs', import.meta.url), 'utf8')
  const budgetLines = source.split('\n').filter((line) => line.indexOf('maxAttempts') >= 0)
  check(
    'T-280 service.mjs carries no local attempt-budget clamp',
    budgetLines.every((line) => !/Math\.(min|max)\(/.test(line)),
    JSON.stringify(budgetLines.filter((line) => /Math\.(min|max)\(/.test(line))),
  )
  const normaliserCalls = (source.match(/normaliseDispatchMaxAttempts\(/g) || []).length
  check(
    'T-280 both card writers normalise through schema (create + update)',
    normaliserCalls >= 2,
    String(normaliserCalls),
  )
}

// dependency validation
{
  let board = make(base(), 'A').board
  const unknown = make(board, 'B', { dependsOn: ['T-99'] })
  check('an unknown dependency is refused', unknown.code === 'unknown-dependency', JSON.stringify(unknown))
  const self = updateTask(board, 'T-1', { dependsOn: ['T-1'] }, T0, '@me')
  check('a self dependency is refused', self.code === 'self-dependency')
  board = make(board, 'B', { dependsOn: ['T-1'] }).board
  const cycle = updateTask(board, 'T-1', { dependsOn: ['T-2'] }, T0, '@me')
  check('a cycle is refused', cycle.code === 'dependency-cycle', JSON.stringify(cycle))
  const cancelled = cancelTask(board, 'T-1', T0, '@me').board
  const viaCancelled = make(cancelled, 'C', { dependsOn: ['T-1'] })
  check('a cancelled dependency is refused at write time', viaCancelled.code === 'cancelled-dependency', JSON.stringify(viaCancelled))
}

// update rules
{
  let board = make(base(), 'A').board
  board = make(board, 'B').board
  const updated = updateTask(board, 'T-1', { title: 'A2', spec: 's', priority: 3, dependsOn: [] }, T0, '@me')
  check('update changes fields', updated.ok === true && updated.task.title === 'A2' && updated.task.priority === 3)
  check('update records a history entry', updated.task.history[updated.task.history.length - 1].note.indexOf('dependencies') >= 0)
  const claimed = claimTask(updated.board, 'T-1', { name: 'w' }, T0)
  const structural = updateTask(claimed.board, 'T-1', { dependsOn: [] }, T0, '@me')
  check('structural changes are frozen while running', structural.code === 'running-structural', JSON.stringify(structural))
  const content = updateTask(claimed.board, 'T-1', { title: 'A3' }, T0, '@me')
  check('content changes are allowed while running', content.ok === true)
  const files = updateTask(claimed.board, 'T-1', { writeFiles: ['scripts/live.gd'] }, T0, '@me')
  check('a running task may still change writeFiles', files.ok === true && files.task.writeFiles.join(',') === 'scripts/live.gd', JSON.stringify(files))
  check('the writeFiles change is recorded', files.task.history[files.task.history.length - 1].note.indexOf('files') >= 0)
}

// delete
{
  let board = make(base(), 'A').board
  board = make(board, 'B', { dependsOn: ['T-1'] }).board
  const refused = deleteTask(board, 'T-1', T0, '@me')
  check('a referenced task is not deleted', refused.code === 'referenced', JSON.stringify(refused))
  const forced = deleteTask(board, 'T-1', T0, '@me', { force: true })
  check('forcing detaches dependents', forced.ok === true && findTask(forced.board, 'T-2').dependsOn.length === 0)
  check('the dependency is gone', findTask(forced.board, 'T-1') === undefined)
}

// dependency state and readiness
{
  let board = make(base(), 'A').board
  board = make(board, 'B', { dependsOn: ['T-1'] }).board
  check('B waits on A', dependencyInfo(board, findTask(board, 'T-2')).state === 'waiting')
  check('only A is ready', readyTasks(board).map((task) => task.id).join(',') === 'T-1')
  board = finish(board, 'T-1')
  check('B becomes ready when A is done', dependencyInfo(board, findTask(board, 'T-2')).state === 'ready')
  const broken = cancelTask(board, 'T-1', T0, '@me')
  check('cancelling a done task is refused', broken.code === 'done', JSON.stringify(broken))
  let missing = board
  missing = { ...missing, tasks: missing.tasks.filter((task) => task.id !== 'T-1') }
  const info = dependencyInfo(missing, findTask(missing, 'T-2'))
  check('a missing dependency is broken, not ready', info.state === 'broken' && info.brokenOn.join(',') === 'T-1', JSON.stringify(info))
}

// a done dependency only counts when its merge request is merged
{
  const doneWith = (status) => {
    let board = make(base(), 'A').board
    board = make(board, 'B', { dependsOn: ['T-1'] }).board
    board = finish(board, 'T-1')
    const dependency = findTask(board, 'T-1')
    dependency.merge =
      status === null
        ? null
        : {
            status: status,
            base: 'base-sha',
            target: 'main',
            head: 'head-sha',
            declaredFiles: [],
            actualFiles: [],
            tests: null,
            reviewer: null,
            conflict: null,
            output: null,
            at: null,
          }
    return board
  }
  for (const status of ['open', 'conflict', 'failed', 'rejected']) {
    const board = doneWith(status)
    const info = dependencyInfo(board, findTask(board, 'T-2'))
    check(
      'a done dependency with a ' + status + ' merge request keeps its dependent waiting',
      info.state === 'waiting' && info.waitingOn.join(',') === 'T-1' && info.brokenOn.length === 0,
      JSON.stringify(info),
    )
    check('and is not ready to dispatch (' + status + ')', readyTasks(board).every((task) => task.id !== 'T-2'), JSON.stringify(readyTasks(board).map((task) => task.id)))
    const refused = claimTask(board, 'T-2', { name: 'w' }, T0 + 100)
    check('and cannot be claimed (' + status + ')', refused.code === 'dependency-unmet', JSON.stringify(refused))
  }
  const merged = doneWith('merged')
  const info = dependencyInfo(merged, findTask(merged, 'T-2'))
  check('a merged dependency releases its dependent', info.state === 'ready' && info.waitingOn.length === 0, JSON.stringify(info))
  check('and the dependent is ready to dispatch', readyTasks(merged).map((task) => task.id).join(',') === 'T-2', JSON.stringify(readyTasks(merged).map((task) => task.id)))
  const legacy = doneWith(null)
  check('a legacy done dependency with no merge record is still ready', dependencyInfo(legacy, findTask(legacy, 'T-2')).state === 'ready')
}

// readiness order
{
  let board = base()
  board = make(board, 'A', { priority: 0 }).board
  board = make(board, 'B', { priority: 5 }).board
  board = make(board, 'C', { priority: 5 }).board
  check('ready order is priority then creation', readyTasks(board).map((task) => task.id).join(',') === 'T-2,T-3,T-1', readyTasks(board).map((task) => task.id).join(','))
}

// claim and dependencies
{
  let board = make(base(), 'A').board
  board = make(board, 'B', { dependsOn: ['T-1'] }).board
  const unmet = claimTask(board, 'T-2', { name: 'w' }, T0)
  check('a waiting task is not claimable', unmet.code === 'dependency-unmet', JSON.stringify(unmet))
  board = finish(board, 'T-1')
  const claimed = claimTask(board, 'T-2', { name: 'w', session: 's-w' }, T0 + 100)
  check('a ready task is claimable', claimed.ok === true && claimed.task.status === 'running')
  check('claiming increments attempts', claimed.task.attempts === 1)
  check('claiming starts a lease', Date.parse(claimed.task.leaseUntil) === T0 + 100 + TASK_LEASE_MS)
  const twice = claimTask(claimed.board, 'T-2', { name: 'other' }, T0 + 101)
  check('a running task cannot be claimed again', twice.code === 'not-pending', JSON.stringify(twice))
}

// ── T-283: a claim writes no retired compatibility keys, no compat suffix ──
{
  const board = make(base(), 'A').board
  // A compatibility-era dispatcher could still hand the trio over; the claim has
  // to ignore it instead of writing the retired metadata onto the record again.
  const claimed = claimTask(board, 'T-1', { name: 'w', session: 's-w', cardSession: 'session-card', ownerCompat: true, compat: true, compatDetail: 'single-team legacy' }, T0)
  const record = claimed.ok === true ? claimed.task.dispatch : null
  const note = claimed.ok === true ? String(claimed.task.history.slice(-1)[0].note) : ''
  check('T-283 a claim still succeeds', claimed.ok === true, JSON.stringify(claimed))
  check(
    'T-283 the claim record carries none of the retired compatibility keys',
    record !== null && record !== undefined && !('ownerCompat' in record) && !('compat' in record) && !('compatDetail' in record),
    JSON.stringify(record),
  )
  check(
    'T-283 the dispatch note keeps its facts and drops the compat suffix',
    note.indexOf('dispatched to w') === 0 && note.indexOf('(session session-card)') >= 0 && note.indexOf('compat') < 0 && note.indexOf('single-team') < 0,
    note,
  )
}

// ── T-283: history is not migrated — a legacy compat note stays verbatim ───
{
  const board = make(base(), 'A').board
  const legacyNote = 'dispatched to w0 for the demo project (compat: single-team legacy)'
  findTask(board, 'T-1').history.push({ at: new Date(T0).toISOString(), by: 'scheduler', byName: 'w0', from: 'pending', to: 'running', note: legacyNote })
  const claimed = claimTask(board, 'T-1', { name: 'w', session: 's-w' }, T0 + 100)
  const kept = claimed.board.tasks[0].history.filter((entry) => entry.byName === 'w0')[0]
  check(
    'T-283 an old dispatch note keeps its text unchanged',
    kept !== undefined && kept.note === legacyNote,
    JSON.stringify(claimed.board.tasks[0].history.map((entry) => entry.note)),
  )
}

// lease expiry and the attempt budget
{
  let board = make(base(), 'A').board
  board = claimTask(board, 'T-1', { name: 'w' }, T0).board
  let reaped = expireLeases(board, T0 + TASK_LEASE_MS + 1, 3)
  check('an expired claim returns to pending', reaped.ok === true && findTask(reaped.board, 'T-1').status === 'pending')
  check('the expiry is recorded', findTask(reaped.board, 'T-1').dispatch.status === 'lease-expired')
  board = claimTask(reaped.board, 'T-1', { name: 'w' }, T0 + TASK_LEASE_MS + 2).board
  board = expireLeases(board, T0 + 2 * TASK_LEASE_MS + 5, 3).board
  board = claimTask(board, 'T-1', { name: 'w' }, T0 + 2 * TASK_LEASE_MS + 6).board
  const final = expireLeases(board, T0 + 3 * TASK_LEASE_MS + 10, 3)
  check('a task at the attempt budget blocks', findTask(final.board, 'T-1').status === 'blocked', findTask(final.board, 'T-1').status)
  check('and says why', findTask(final.board, 'T-1').dispatch.error === 'lease expired')
}

// ── lease mitigation: 60 minutes, activity renews, fixed host heartbeat ────
{
  check('the task lease is 60 minutes', TASK_LEASE_MS === 60 * 60 * 1000, String(TASK_LEASE_MS))
  check('the host heartbeat window is a fixed interval, not half the lease', TASK_HEARTBEAT_MS > 0 && TASK_HEARTBEAT_MS * 2 <= TASK_LEASE_MS, String(TASK_HEARTBEAT_MS))
  let board = make(base(), 'A').board
  board = claimTask(board, 'T-1', { name: 'w', session: 's-w' }, T0).board
  check('claiming starts the 60 minute lease', Date.parse(findTask(board, 'T-1').leaseUntil) === T0 + TASK_LEASE_MS)
  // The old 15 minute lease is gone: an idle lease survives well past it...
  const pastOldLease = T0 + 16 * 60 * 1000
  const atSixteen = expireLeases(board, pastOldLease, 3)
  check('a lease is not expired sixteen minutes in (the old 15 minute bound is gone)', atSixteen.events.length === 0 && findTask(atSixteen.board, 'T-1').status === 'running', JSON.stringify(atSixteen.events))
  check('the task is still running sixteen minutes in', findTask(board, 'T-1').status === 'running')
  // ...and only a full 60 idle minutes return it to the pool.
  check('a lease is not expired one millisecond before the 60 minutes', expireLeases(board, T0 + TASK_LEASE_MS - 1, 3).events.length === 0)
  const lapsed = expireLeases(board, T0 + TASK_LEASE_MS + 1, 3)
  check('sixty idle minutes expire the lease', lapsed.events.length === 1 && findTask(lapsed.board, 'T-1').status === 'pending', JSON.stringify(lapsed.events))
}

{
  let board = make(base(), 'A').board
  board = claimTask(board, 'T-1', { name: 'w', session: 's-w' }, T0).board
  const leaseEnd = T0 + TASK_LEASE_MS
  // Not due yet: the host heartbeat must not write on every tick.
  const early = renewRunningLeases(board, leaseEnd - TASK_HEARTBEAT_MS - 1, {})
  check('the host heartbeat leaves a lease that is not due alone', early.ok === true && early.renewed.length === 0 && Date.parse(findTask(early.board, 'T-1').leaseUntil) === leaseEnd, JSON.stringify(early.renewed))
  // Inside the fixed window: extended by the full lease, independent of any half-way point.
  const due = renewRunningLeases(board, leaseEnd - TASK_HEARTBEAT_MS + 1, {})
  check(
    'the host heartbeat extends a due lease by the full 60 minutes',
    due.ok === true && due.renewed.join(',') === 'T-1' && Date.parse(findTask(due.board, 'T-1').leaseUntil) === leaseEnd - TASK_HEARTBEAT_MS + 1 + TASK_LEASE_MS,
    JSON.stringify(due.renewed),
  )
  // A lapsed lease is never revived: that is the reap's job.
  const afterLapse = renewRunningLeases(board, leaseEnd + 1, {})
  check('the host heartbeat never revives a lapsed lease', afterLapse.ok === true && afterLapse.renewed.length === 0 && Date.parse(findTask(afterLapse.board, 'T-1').leaseUntil) === leaseEnd, JSON.stringify(afterLapse.renewed))
  check('and the lapsed task is still expired', findTask(board, 'T-1').status === 'running' && Date.parse(findTask(board, 'T-1').leaseUntil) <= leaseEnd + 1)
  // Scope: only running tasks with a known assignee.
  const reviewing = submitTask(board, 'T-1', { evidence: 'done' }, T0 + 1, 'w').board
  check('a task outside running is not heartbeated', renewRunningLeases(reviewing, leaseEnd - 1, {}).renewed.length === 0)
  const orphan = JSON.parse(JSON.stringify(board))
  orphan.tasks[0].assignee = null
  check('a running task without an assignee is not heartbeated', renewRunningLeases(orphan, leaseEnd - 1, {}).renewed.length === 0)
  // A shorter window is honoured (configurable, for tests and future tuning).
  const narrow = renewRunningLeases(board, leaseEnd - 1000, { windowMs: 500 })
  check('the heartbeat window is configurable', narrow.renewed.length === 0 && renewRunningLeases(board, leaseEnd - 1000, { windowMs: 5000 }).renewed.length === 1)
}

// submit enters the review phase: submission is not completion
{
  let board = make(base(), 'A').board
  const early = submitTask(board, 'T-1', {}, T0, 'w')
  check('a pending task cannot be submitted', early.code === 'not-running')
  board = claimTask(board, 'T-1', { name: 'w' }, T0).board
  const submitted = submitTask(
    board,
    'T-1',
    { evidence: 'tests pass', merge: { status: 'open', base: 'base-sha', target: 'main', head: 'head-sha', declaredFiles: [], actualFiles: [] } },
    T0 + 1,
    'w',
  )
  check('submit moves the task to reviewing', submitted.ok === true && submitted.task.status === 'reviewing', JSON.stringify(submitted))
  check('evidence is stored', submitted.task.evidence === 'tests pass')
  check(
    'the first review round is pending',
    submitted.task.review !== null &&
      submitted.task.review.status === 'pending' &&
      submitted.task.review.attempt === 1 &&
      submitted.task.review.by === 'w',
    JSON.stringify(submitted.task.review),
  )
  check('submit clears the lease', submitted.task.leaseUntil === null)
  check(
    'a worktree submit records the open request',
    submitted.task.merge !== null && submitted.task.merge.status === 'open',
    JSON.stringify(submitted.task.merge),
  )

  const reviewingCounts = counts(submitted.board)
  check('counts include the reviewing column', reviewingCounts.reviewing === 1 && reviewingCounts.running === 0, JSON.stringify(reviewingCounts))
  const approved = approveReview(submitted.board, 'T-1', T0 + 2, 'reviewer')
  check('approving the review moves to testing', approved.ok === true && approved.task.status === 'testing', JSON.stringify(approved))
  check('the review records the approval', approved.task.review.status === 'approved' && approved.task.review.by === 'reviewer')
  check(
    'the approval opens the first test round',
    approved.task.test !== null && approved.task.test.status === 'pending' && approved.task.test.attempt === 1,
    JSON.stringify(approved.task.test),
  )

  const testingCounts = counts(approved.board)
  check('counts include the testing column', testingCounts.testing === 1, JSON.stringify(testingCounts))
  const passed = passTest(approved.board, 'T-1', T0 + 3, 'tester')
  check('a passed test stays in testing until the merge', passed.ok === true && passed.task.status === 'testing' && passed.task.test.status === 'passed')

  const merged = recordMergeResult(passed.board, 'T-1', { status: 'merged', mergeCommit: 'merge-sha' }, T0 + 4, 'merger')
  const mergedTask = merged.ok === true ? findTask(merged.board, 'T-1') : null
  check(
    'the merge completes the task',
    merged.ok === true && mergedTask.status === 'done' && mergedTask.merge.status === 'merged',
    JSON.stringify(mergedTask && mergedTask.status),
  )
  check(
    'the history shows the whole chain',
    findTask(merged.board, 'T-1').history.map((entry) => entry.to).join(',') === 'pending,running,reviewing,testing,testing,done',
    findTask(merged.board, 'T-1').history.map((entry) => entry.to).join(','),
  )
}

// a submit without a merge record (no worktree) cannot reach a merge
{
  let board = make(base(), 'A').board
  board = claimTask(board, 'T-1', { name: 'w' }, T0).board
  const submitted = submitTask(board, 'T-1', { evidence: 'plain' }, T0 + 1, 'w')
  check(
    'a task without a worktree has no merge request',
    submitted.task.commit === null && submitted.task.merge === null && submitted.task.actualFiles.length === 0 && submitted.task.worktree === null,
    JSON.stringify({ commit: submitted.task.commit, merge: submitted.task.merge, worktree: submitted.task.worktree }),
  )
  const approved = approveReview(submitted.board, 'T-1', T0 + 2, 'r')
  const passed = passTest(approved.board, 'T-1', T0 + 3, 't')
  const refused = recordMergeResult(passed.board, 'T-1', { status: 'merged' }, T0 + 4, 'm')
  check('a task without a merge request cannot be merged', refused.code === 'no-merge-request', JSON.stringify(refused))
}

// phase attempts: rework opens a new review round, then a new test round
{
  let board = make(base(), 'A').board
  board = claimTask(board, 'T-1', { name: 'w' }, T0).board
  board = submitTask(board, 'T-1', { evidence: 'v1' }, T0 + 1, 'w').board
  const changes = requestChanges(board, 'T-1', 'rename the helper', T0 + 2, 'reviewer')
  check('changes-requested returns to running', changes.ok === true && changes.task.status === 'running', JSON.stringify(changes))
  check(
    'the review keeps the reasons and the round',
    changes.task.review.status === 'changes-requested' && changes.task.review.reasons === 'rename the helper' && changes.task.review.attempt === 1,
    JSON.stringify(changes.task.review),
  )
  check('the rework renews the lease', changes.task.leaseUntil === new Date(T0 + 2 + TASK_LEASE_MS).toISOString(), String(changes.task.leaseUntil))
  const resubmitted = submitTask(changes.board, 'T-1', { evidence: 'v2' }, T0 + 3, 'w')
  check(
    'the resubmission opens round two',
    resubmitted.ok === true && resubmitted.task.status === 'reviewing' && resubmitted.task.review.attempt === 2,
    JSON.stringify(resubmitted.task.review),
  )
  const approved = approveReview(resubmitted.board, 'T-1', T0 + 4, 'reviewer')
  check('an approval opens the first test round of this task', approved.ok === true && approved.task.test.attempt === 1, JSON.stringify(approved.task.test))
  const failed = failTest(approved.board, 'T-1', 'test_board fails on line 3', T0 + 5, 'tester')
  check('a failed test returns to running', failed.ok === true && failed.task.status === 'running', JSON.stringify(failed))
  check(
    'the test keeps the evidence and the round',
    failed.task.test.status === 'failed' && failed.task.test.evidence === 'test_board fails on line 3' && failed.task.test.attempt === 1,
    JSON.stringify(failed.task.test),
  )
  const again = submitTask(failed.board, 'T-1', { evidence: 'v3' }, T0 + 6, 'w')
  check('the next round is round three for the review', again.ok === true && again.task.review.attempt === 3, JSON.stringify(again.task.review))
  const approvedAgain = approveReview(again.board, 'T-1', T0 + 7, 'reviewer')
  check('and the test round follows the review round', approvedAgain.ok === true && approvedAgain.task.test.attempt === 2, JSON.stringify(approvedAgain.task.test))
}

// review/test decisions need the matching phase and an open round
{
  let board = make(base(), 'A').board
  board = claimTask(board, 'T-1', { name: 'w' }, T0).board
  check('a task outside review cannot be approved', approveReview(board, 'T-1', T0, 'r').code === 'not-reviewing')
  board = submitTask(board, 'T-1', {}, T0 + 1, 'w').board
  check('a task outside testing cannot pass', passTest(board, 'T-1', T0 + 2, 't').code === 'not-testing')
  check('changes need reasons', requestChanges(board, 'T-1', '  ', T0 + 2, 'r').code === 'missing-reasons')
  board = approveReview(board, 'T-1', T0 + 2, 'r').board
  check('a test failure needs evidence', failTest(board, 'T-1', '', T0 + 3, 't').code === 'missing-evidence')
  check('a decided round cannot be re-approved', approveReview(board, 'T-1', T0 + 3, 'r').code === 'not-reviewing')
}

// merge eligibility follows the phases, never the old done shortcut
{
  let board = make(base(), 'A').board
  board = claimTask(board, 'T-1', { name: 'w' }, T0).board
  board = submitTask(board, 'T-1', { merge: { status: 'open', base: 'b', target: 'main', head: 'h' } }, T0 + 1, 'w').board
  check('a reviewed-only task is not mergeable', mergeEligible(findTask(board, 'T-1')) === false)
  board = approveReview(board, 'T-1', T0 + 2, 'r').board
  check('a pending test is not mergeable', mergeEligible(findTask(board, 'T-1')) === false)
  board = passTest(board, 'T-1', T0 + 3, 't').board
  check('a passed test is mergeable', mergeEligible(findTask(board, 'T-1')) === true)
  const notReviewing = approveReview(board, 'T-1', T0 + 4, 'r')
  check('a testing task cannot be approved again', notReviewing.code === 'not-reviewing')
}

// dispatch requests: an agent records a request; a user approves it
{
  const requested = requestDispatch(base(), { by: '@agent', note: 'deps ready' }, T0, '@agent')
  check('a start request is recorded', requested.ok === true && requested.request !== null && requested.request.by === '@agent', JSON.stringify(requested))
  check('a request does not start dispatch', requested.board.dispatch.state === 'paused')
  check('the request keeps its note', requested.request.note === 'deps ready')
  const approved = approveDispatch(requested.board, T0 + 1, '@user')
  check('approving starts dispatch', approved.ok === true && approved.board.dispatch.state === 'running')
  check('approving clears the request', approved.board.dispatch.request === null)
  const rejected = clearDispatchRequest(requested.board, T0 + 1, '@user')
  check('rejecting clears the request and leaves dispatch paused', rejected.board.dispatch.request === null && rejected.board.dispatch.state === 'paused')
}

// cancel, reopen, block, unblock, retry
{
  let board = make(base(), 'A').board
  const cancelled = cancelTask(board, 'T-1', T0, '@me', 'not needed')
  check('a pending task can be cancelled', cancelled.ok === true && cancelled.task.status === 'cancelled')
  const reopened = reopenTask(cancelled.board, 'T-1', T0, '@me')
  check('a cancelled task can be reopened', reopened.ok === true && findTask(reopened.board, 'T-1').status === 'pending')
  const blocked = blockTask(reopened.board, 'T-1', T0, '@me', 'waiting for art')
  check('a task can be blocked', blocked.ok === true && blocked.task.status === 'blocked')
  const unblocked = unblockTask(blocked.board, 'T-1', T0, '@me')
  check('a blocked task can be unblocked', unblocked.ok === true && findTask(unblocked.board, 'T-1').status === 'pending')
  const done = finish(unblocked.board, 'T-1')
  check('a done task cannot be cancelled', cancelTask(done, 'T-1', T0, '@me').code === 'done')
  const doneReopen = reopenTask(done, 'T-1', T0, '@me')
  check('a done task can be reopened', doneReopen.ok === true && findTask(doneReopen.board, 'T-1').status === 'pending')
}

// retry resets the budget of a blocked task
{
  let board = make(base(), 'A').board
  board = blockTask(board, 'T-1', T0, '@me', 'boom').board
  const task = findTask(board, 'T-1')
  task.attempts = 3
  task.dispatch = { status: 'exhausted', error: 'boom' }
  const retried = retryTask(board, 'T-1', T0, '@user')
  check('retry returns a blocked task to pending', retried.ok === true && findTask(retried.board, 'T-1').status === 'pending')
  check('retry clears attempts and the dispatch record', findTask(retried.board, 'T-1').attempts === 0 && findTask(retried.board, 'T-1').dispatch === null)
}

// dispatch settings
{
  let board = base()
  check('dispatch starts paused', board.dispatch.state === 'paused')
  const started = setDispatch(board, { state: 'running' }, T0, '@user')
  check('start records the state', started.ok === true && started.dispatch.state === 'running' && started.dispatch.by === '@user')
  const clamped = setDispatch(started.board, { maxConcurrent: 99, maxAttempts: 0 }, T0, '@user')
  check('settings are clamped', clamped.dispatch.maxConcurrent === 8 && clamped.dispatch.maxWorkAgents === undefined && clamped.dispatch.maxAttempts === 1)
  check('an invalid state is refused', setDispatch(board, { state: 'sometimes' }, T0, '@user').code === 'invalid-dispatch')
  check(
    'dispatch.worktree defaults to the internal root with no switch',
    board.dispatch.worktree.root === '.worktrees' && board.dispatch.worktree.enabled === undefined,
    JSON.stringify(board.dispatch.worktree),
  )
  const worktree = setDispatch(board, { worktree: { enabled: true, root: '/tmp/wt' } }, T0, '@user')
  check(
    'dispatch settings keep an absolute worktree root and drop enabled',
    worktree.ok === true && worktree.dispatch.worktree.root === '/tmp/wt' && worktree.dispatch.worktree.enabled === undefined,
    JSON.stringify(worktree.dispatch && worktree.dispatch.worktree),
  )
  check('dispatch no longer carries a testing switch', board.dispatch.testing === undefined, JSON.stringify(board.dispatch))
  const ignored = setDispatch(board, { testing: 'independent' }, T0, '@user')
  check('the old testing setting is ignored', ignored.ok === true && ignored.dispatch.testing === undefined, JSON.stringify(ignored.dispatch))
  const merged = recordMergeResult(
    approveReview(
      submitTask(claimTask(make(base(), 'A').board, 'T-1', { name: 'w' }, T0).board, 'T-1', {}, T0 + 1, 'w').board,
      'T-1',
      T0 + 2,
      'r',
    ).board,
    'T-1',
    { status: 'merged' },
    T0 + 3,
    'm',
  )
  check('a merge without a request is refused', merged.code === 'no-merge-request', JSON.stringify(merged))
}

// renewLeases
{
  let board = make(base(), 'A').board
  board = claimTask(board, 'T-1', { name: 'w', session: 's-1' }, T0).board
  const renewed = renewLeases(board, { session: 's-1', name: '@w' }, T0 + 1000)
  check('the owner can renew', renewed.ok === true && Date.parse(findTask(renewed.board, 'T-1').leaseUntil) === T0 + 1000 + TASK_LEASE_MS)
  const stranger = renewLeases(board, { session: 's-2', name: '@x' }, T0 + 1000)
  check('a stranger does not renew', Date.parse(findTask(stranger.board, 'T-1').leaseUntil) === T0 + TASK_LEASE_MS)
}

// git-derived identity is host-only
{
  const board = make(base(), 'A').board
  for (const field of ['base', 'branch', 'worktree', 'commit', 'actualFiles']) {
    const refused = updateTask(board, 'T-1', { [field]: field === 'actualFiles' ? ['x'] : 'x' }, T0, '@me')
    check('update refuses host-written ' + field, refused.code === 'host-only', JSON.stringify(refused))
  }
  const merge = updateTask(board, 'T-1', { merge: { status: 'open' } }, T0, '@me')
  check('update refuses a host-written merge', merge.code === 'host-only', JSON.stringify(merge))
  // T-71: target is a user/agent field now (a task may pick its own branch).
  const retargeted = updateTask(board, 'T-1', { target: 'main' }, T0 + 1, '@me')
  check('update accepts an explicit target branch', retargeted.ok === true && retargeted.task.target === 'main', JSON.stringify(retargeted))
  const clearedTarget = updateTask(board, 'T-1', { target: '' }, T0 + 1, '@me')
  check('an empty target clears back to the default', clearedTarget.ok === true && clearedTarget.task.target === null, JSON.stringify(clearedTarget))
  check('a refused update leaves the task untouched', findTask(board, 'T-1').base === null && findTask(board, 'T-1').merge === null)
}

// summary/detail carry the worktree and merge-request fields
{
  const board = make(base(), 'A').board
  const task = findTask(board, 'T-1')
  task.base = 'base-sha'
  task.target = 'main'
  task.branch = 'task/T-1'
  task.worktree = 'C:/proj/.worktrees/T-1'
  task.commit = 'commit-sha'
  task.actualFiles = ['scripts/a.gd']
  task.requiredRole = 'reviewer'
  task.merge = {
    status: 'open',
    base: 'base-sha',
    target: 'main',
    head: 'commit-sha',
    declaredFiles: ['scripts/a.gd'],
    actualFiles: ['scripts/a.gd'],
    tests: 'verify',
    reviewer: null,
    conflict: null,
    at: '2026-01-01T00:00:00.000Z',
  }
  const view = taskSummary(board, task, T0)
  check(
    'summary carries the worktree fields',
    view.worktree === task.worktree && view.branch === 'task/T-1' && view.base === 'base-sha' && view.target === 'main' && view.commit === 'commit-sha' && view.requiredRole === 'reviewer',
    JSON.stringify(view),
  )
  // T-230: the summary is the FROZEN read model — it names the file COUNT and
  // the merge state, and the file lists themselves are detail-class.
  check(
    'summary carries the merge state and the declared-file count',
    view.merge.status === 'open' && view.merge.declaredCount === 1 && view.merge.actualCount === 1 && view.actualFiles === undefined,
    JSON.stringify(view.merge),
  )
  check('summary carries the file count, not the list', view.writeFileCount === 0 && view.writeFiles === undefined, JSON.stringify({ count: view.writeFileCount, files: view.writeFiles }))
  const full = detail(board, task, T0)
  check('detail carries the merge record', full.merge.head === 'commit-sha' && full.merge.declaredFiles.join(',') === 'scripts/a.gd' && full.worktree === task.worktree)
  check('detail carries the file lists the summary dropped', Array.isArray(full.actualFiles) && full.actualFiles.join(',') === 'scripts/a.gd' && Array.isArray(full.writeFiles))
  check('detail is the summary plus the detail-class fields', Object.keys(view).every((key) => Object.prototype.hasOwnProperty.call(full, key)))
}

// counts
{
  let board = base()
  board = make(board, 'A').board
  board = make(board, 'B').board
  board = make(board, 'C').board
  board = finish(board, 'T-1')
  const summary = counts(board)
  check('counts know what is ready', summary.ready === 2, JSON.stringify(summary))
  check('counts know what is done', summary.done === 1 && summary.total === 3, JSON.stringify(summary))
}

// ── T-37 liveness: extension, handover options, adoption, views ────────────
{
  let board = make(base(), 'A').board
  board = claimTask(board, 'T-1', { name: 'w', session: 's-w' }, T0).board
  const claimed = findTask(board, 'T-1')

  // extendLease
  const extended = extendLease(board, 'T-1', T0 + 1000, { reason: 'holder alive' })
  const after = findTask(extended.board, 'T-1')
  check('extendLease pushes the lease by a full period', after.leaseUntil === new Date(T0 + 1000 + TASK_LEASE_MS).toISOString(), String(after.leaseUntil))
  check('extendLease keeps the assignee and the attempt', after.assignee.name === claimed.assignee.name && after.assignee.session === claimed.assignee.session && after.attempts === claimed.attempts, JSON.stringify({ assignee: after.assignee, attempts: after.attempts }))
  check('extendLease records the reason in history', String(after.history.slice(-1)[0].note).indexOf('holder alive') >= 0, JSON.stringify(after.history.slice(-1)))
  check('extendLease refuses a task that is not running', extendLease(make(base(), 'B').board, 'T-1', T0).code === 'not-running')

  // attemptStartedAt — the cap needs a claim time, and a missing/broken one must
  // read as "unknown" instead of silently capping at zero.
  check('attemptStartedAt reads the claim time', attemptStartedAt(after) === T0, String(attemptStartedAt(after)))
  const noClaim = JSON.parse(JSON.stringify(after)); noClaim.dispatch = null
  check('attemptStartedAt is null without a claim record', attemptStartedAt(noClaim) === null)
  const badClaim = JSON.parse(JSON.stringify(after)); badClaim.dispatch.at = 'not-a-date'
  check('attemptStartedAt is null for an unreadable claim time', attemptStartedAt(badClaim) === null)

  // expireLeases per-task options keep the claim identity the guard needs.
  const expired = expireLeases(board, T0 + TASK_LEASE_MS + 1, 3, { id: 'T-1', error: 'lease expired (liveness cap)', reason: 'alive but past the liveness cap' })
  const gone = findTask(expired.board, 'T-1')
  check('a per-task expiry writes the caller error and reason', gone.dispatch.error === 'lease expired (liveness cap)' && String(gone.history.slice(-1)[0].note).indexOf('past the liveness cap') >= 0, JSON.stringify({ error: gone.dispatch.error, note: gone.history.slice(-1)[0].note }))
  check('and keeps the previous claim identity for the guard', gone.dispatch.target === 'w' && gone.dispatch.targetId === 's-w', JSON.stringify(gone.dispatch))
  check('and only the named task is reaped', expireLeases(board, T0 + TASK_LEASE_MS + 1, 3, { id: 'T-9' }).events.length === 0)

  // claimTask records adoption instead of pretending it is a fresh attempt.
  const adopted = claimTask(
    expired.board,
    'T-1',
    { name: 'w2', session: 's-2', worktree: { base: 'base-sha', target: 'main', branch: 'task/T-1-1', path: '/tmp/wt', keep: true }, adopt: { fromAttempt: 1, branch: 'task/T-1-1', head: 'old-commit-sha' } },
    T0 + TASK_LEASE_MS + 2,
  )
  const next = findTask(adopted.board, 'T-1')
  check("an adopting claim records via='adopt'", next.dispatch.via === 'adopt', JSON.stringify(next.dispatch))
  check('and says what it adopted', String(next.history.slice(-1)[0].note).indexOf('adopting task/T-1-1 @ old-commit') >= 0 && String(next.history.slice(-1)[0].note).indexOf('from attempt 1') >= 0, JSON.stringify(next.history.slice(-1)))
  check('and keeps the adopted branch and base', next.branch === 'task/T-1-1' && next.base === 'base-sha', JSON.stringify({ branch: next.branch, base: next.base }))

  // Views: the panel needs the remainder and the reminder flag.
  const view = taskSummary(board, findTask(board, 'T-1'), T0 + 1000)
  check('the view exposes the lease remainder', view.leaseRemaining === TASK_LEASE_MS - 1000 && view.leaseExpired === false && view.leaseReminder === false, JSON.stringify({ remaining: view.leaseRemaining, expired: view.leaseExpired }))
  const soon = taskSummary(board, findTask(board, 'T-1'), T0 + TASK_LEASE_MS - 1000)
  check('and flags a lease inside the reminder window', soon.leaseReminder === true && soon.leaseExpired === false && soon.leaseRemaining <= TASK_LEASE_REMINDER_MS, JSON.stringify({ remaining: soon.leaseRemaining, reminder: soon.leaseReminder }))
  const lapsedView = taskSummary(board, findTask(board, 'T-1'), T0 + TASK_LEASE_MS + 1)
  check('and an expired lease reads as expired with nothing left', lapsedView.leaseExpired === true && lapsedView.leaseRemaining === 0, JSON.stringify({ expired: lapsedView.leaseExpired, remaining: lapsedView.leaseRemaining }))

  // The heartbeat policy: liveness gate and hard cap.
  const windowAt = T0 + TASK_LEASE_MS - 1000
  check('the heartbeat renews a live holder inside the window', renewRunningLeases(board, windowAt, { allow: () => true }).renewed.join(',') === 'T-1')
  check('the heartbeat refuses a holder the liveness check rejects', renewRunningLeases(board, windowAt, { allow: () => false }).renewed.length === 0)
  check('the heartbeat stops at the extension cap', renewRunningLeases(board, windowAt, { allow: () => true, maxExtensionMs: 10 * 60 * 1000 }).renewed.length === 0)
  check('the default cap is the schema cap', renewRunningLeases(board, windowAt, { allow: () => true }).renewed.length === 1 && TASK_LEASE_EXTENSION_MAX_MS === 4 * 60 * 60 * 1000)
  const noAtBoard = JSON.parse(JSON.stringify(board))
  noAtBoard.tasks[0].dispatch = null
  check('a task with no claim time cannot be capped, so a live holder is still renewed', renewRunningLeases(noAtBoard, windowAt, { allow: () => true }).renewed.join(',') === 'T-1')
}


// ── T-131: investigation cards (kind investigate) ───────────────────────────
{
  const dev = make(base(), 'Dev work')
  check('T-131 a card defaults to kind dev', dev.ok === true && dev.task.kind === 'dev' && dev.task.report === null, JSON.stringify(dev.task === undefined ? dev : dev.task.kind))
  check('T-131 an unknown kind is refused on create', make(base(), 'X', { kind: 'spike' }).code === 'invalid-kind')
  const made = make(base(), 'Investigate', { kind: 'investigate', spec: 'why is it slow?', acceptance: 'a cause and a measurement' })
  check('T-131 an investigation is created as such', made.ok === true && made.task.kind === 'investigate' && made.task.status === 'pending' && made.task.report === null)
  check('T-131 update cannot change the kind', updateTask(made.board, 'T-1', { kind: 'dev' }, at(2), 'me').code === 'kind-immutable')
  const claimed = claimTask(made.board, 'T-1', { name: 'worker' }, at(5))
  check('T-131 an investigation can be claimed', claimed.ok === true && claimed.task.status === 'running', JSON.stringify(claimed.ok ? claimed.task.status : claimed.code))
  check('T-131 submit refuses an investigation', submitTask(claimed.board, 'T-1', { evidence: 'x' }, at(6), 'worker').code === 'investigation-report-only')
  check('T-131 approveReview refuses an investigation', approveReview(claimed.board, 'T-1', at(7), 'reviewer').code === 'not-a-dev-task')
  check('T-131 requestChanges refuses an investigation', requestChanges(claimed.board, 'T-1', 'x', at(7), 'reviewer').code === 'not-a-dev-task')
  check('T-131 passTest refuses an investigation', passTest(claimed.board, 'T-1', at(7), 'tester').code === 'not-a-dev-task')
  check('T-131 failTest refuses an investigation', failTest(claimed.board, 'T-1', 'x', at(7), 'tester').code === 'not-a-dev-task')
  check('T-131 report needs a summary', reportTask(claimed.board, 'T-1', {}, at(8), 'worker').code === 'missing-summary')
  check('T-131 report refuses a summary over 4 KB', reportTask(claimed.board, 'T-1', { summary: 'x'.repeat(5000) }, at(8), 'worker').code === 'invalid-report')
  check('T-131 a dev card cannot report', reportTask(make(base(), 'd').board, 'T-1', { summary: 'x' }, at(1), 'me').code === 'not-an-investigation')
  const rows = [{ command: 'npm test', exitCode: 1, outputTail: 'z'.repeat(5000) }]
  for (let index = 0; index < 25; index += 1) rows.push({ command: 'step ' + String(index), exitCode: 0, outputTail: '' })
  const reported = reportTask(claimed.board, 'T-1', { summary: 'The cache key ignores the branch.', body: 'y'.repeat(70000), evidence: rows, artifacts: ['.worktrees/probe-T-1-a', ''] }, at(9), 'worker', 'worker-p')
  check('T-131 report completes the card', reported.ok === true && reported.task.status === 'done', JSON.stringify(reported.ok === true ? reported.task.status : reported.code))
  check('T-131 the board body is capped at 64 KB', Buffer.byteLength(reported.task.report.body, 'utf8') <= 64 * 1024, String(Buffer.byteLength(reported.task.report.body, 'utf8')))
  check(
    'T-131 evidence is capped at 20 rows with 4 KB tails',
    reported.task.report.evidence.length === 20 && Buffer.byteLength(reported.task.report.evidence[0].outputTail, 'utf8') <= 4 * 1024,
    JSON.stringify({ rows: reported.task.report.evidence.length, tail: reported.task.report.evidence[0].outputTail.length }),
  )
  check('T-131 artifacts keep only paths', reported.task.report.artifacts.join(',') === '.worktrees/probe-T-1-a', JSON.stringify(reported.task.report.artifacts))
  check('T-131 report clears lease/assignee/dispatch', reported.task.leaseUntil === null && reported.task.assignee === null && reported.task.dispatch === null)
  check('T-131 report creates no merge/review/test record', reported.task.merge === null && reported.task.review === null && reported.task.test === null)
  check('T-131 the history records the report', String(reported.task.history.slice(-1)[0].note).indexOf('investigation report') >= 0, JSON.stringify(reported.task.history.slice(-1)[0]))
  const reportedCounts = counts(reported.board)
  check('T-131 counts report done and zero investigating', reportedCounts.done === 1 && reportedCounts.investigating === 0 && reportedCounts.running === 0, JSON.stringify(reportedCounts))
  const view = taskSummary(reported.board, findTask(reported.board, 'T-1'), at(10))
  check(
    'T-131 the summary carries kind and a report headline',
    view.kind === 'investigate' && view.reportSummary !== null && view.reportSummary.hasBody === true && view.reportSummary.evidence === 20,
    JSON.stringify(view.reportSummary),
  )
  const full = detail(reported.board, findTask(reported.board, 'T-1'), at(10))
  check(
    'T-131 the detail carries the bounded report (the full body lives in the file)',
    full.report !== null && full.report.summary === 'The cache key ignores the branch.' && Buffer.byteLength(full.report.body, 'utf8') <= 64 * 1024,
    JSON.stringify(full.report === null ? null : { summary: full.report.summary, body: Buffer.byteLength(full.report.body, 'utf8') }),
  )
  const reopened = reopenTask(reported.board, 'T-1', at(11), 'me', 'redo')
  check('T-131 reopening an investigation clears its report', reopened.ok === true && reopened.task.report === null && reopened.task.status === 'pending')
  check('T-131 and says the old report was discarded', String(reopened.task.history.slice(-1)[0].note).indexOf('previous report discarded') >= 0)

  // A running investigation is counted separately from dev work.
  const running = claimTask(made.board, 'T-1', { name: 'worker' }, at(5))
  check('T-131 counts investigating separately from running', counts(running.board).investigating === 1 && counts(running.board).running === 1, JSON.stringify(counts(running.board)))

  // Dependencies: investigating done is enough; dev work still needs the merge.
  const dependentOnInvestigation = make(reported.board, 'consumer', { dependsOn: ['T-1'] })
  check(
    'T-131 a done investigation satisfies a dependent',
    dependencyInfo(dependentOnInvestigation.board, findTask(dependentOnInvestigation.board, 'T-2')).state === 'ready',
    JSON.stringify(dependencyInfo(dependentOnInvestigation.board, findTask(dependentOnInvestigation.board, 'T-2'))),
  )
  const devMade = make(base(), 'dev dep')
  const devClaimed = claimTask(devMade.board, 'T-1', { name: 'worker' }, at(5))
  const devSubmitted = submitTask(
    devClaimed.board,
    'T-1',
    { evidence: 'x', merge: { status: 'open', base: 'b', target: 'main', head: 'h', declaredFiles: [], actualFiles: [] } },
    at(6),
    'worker',
  )
  const devApproved = approveReview(devSubmitted.board, 'T-1', at(7), 'reviewer')
  const devTested = passTest(devApproved.board, 'T-1', at(8), 'tester')
  const devDependent = make(devTested.board, 'blocks on merge', { dependsOn: ['T-1'] })
  check(
    'T-131 a dev dependency still waits for the merge',
    dependencyInfo(devDependent.board, findTask(devDependent.board, 'T-2')).state === 'waiting',
    JSON.stringify(dependencyInfo(devDependent.board, findTask(devDependent.board, 'T-2'))),
  )

  // Board compatibility: an old card has no kind and means dev; an unknown one is refused.
  const fakeFs = createFakeFs()
  const project = 'C:/proj-t131'
  fakeFs.dirs.add(project)
  fakeFs.files.set(boardPath(project), { text: JSON.stringify({ version: 2, seq: 3, tasks: [{ id: 'T-1', title: 'old', status: 'pending' }] }), version: 'v1' })
  const oldRead = await readBoard({ fs: fakeFs }, { projectPath: project, now: T0 })
  check('T-131 an old board without kind reads as dev', oldRead.ok === true && oldRead.board.tasks[0].kind === 'dev' && oldRead.board.tasks[0].report === null, JSON.stringify(oldRead.ok === true ? oldRead.board.tasks[0] : oldRead.code))
  fakeFs.files.set(boardPath(project), { text: JSON.stringify({ version: 2, seq: 3, tasks: [{ id: 'T-1', title: 'old', status: 'pending', kind: 'spike' }] }), version: 'v2' })
  const badRead = await readBoard({ fs: fakeFs }, { projectPath: project, now: T0 })
  check('T-131 an unknown kind on the board is refused', badRead.ok !== true && badRead.code === 'invalid-kind', JSON.stringify(badRead.code))
}

// ── T-201: state + phase projection, typed blocked reason, retry/reopen ──
{
  let board = make(base(), 'A').board
  board = claimTask(board, 'T-1', { name: 'w', session: 's' }, T0).board
  board = submitTask(board, 'T-1', { merge: { status: 'open', base: 'b', target: 'main', head: 'h' } }, T0 + 1, 'w').board
  check('T-201 the summary exposes the review phase', taskSummary(board, findTask(board, 'T-1'), T0 + 2).phase === 'review')
  board = approveReview(board, 'T-1', T0 + 2, 'r').board
  const testing = taskSummary(board, findTask(board, 'T-1'), T0 + 3)
  check('T-201 the summary exposes state + the test phase', testing.state === 'testing' && testing.phase === 'test', JSON.stringify({ state: testing.state, phase: testing.phase }))
  board = passTest(board, 'T-1', T0 + 3, 't').board
  check('T-201 a passed test projects the merge phase', taskSummary(board, findTask(board, 'T-1'), T0 + 4).phase === 'merge')
  const blocked = blockTask(board, 'T-1', T0 + 4, 'system', 'merge conflicted', null, { reason: { code: 'merge-conflict' } })
  const blockedTask = findTask(blocked.board, 'T-1')
  check(
    'T-201 a merge outcome blocks the card with a typed reason',
    blocked.ok === true && blockedTask.status === 'blocked' && blockedTask.blockedReason.code === 'merge-conflict' && blockedTask.blockedReason.from === 'testing',
    JSON.stringify(blocked.ok === true ? blockedTask.blockedReason : blocked),
  )
  check('T-201 the summary exposes the typed reason', taskSummary(blocked.board, blockedTask, T0 + 5).blockedReason.code === 'merge-conflict')
  const retried = retryTask(blocked.board, 'T-1', T0 + 6, '@me')
  check('T-201 retry refuses a card paused by a testing-phase outcome', retried.ok !== true && retried.code === 'not-retryable', JSON.stringify(retried))
  const reopened = reopenTask(blocked.board, 'T-1', T0 + 6, '@me')
  const reopenedTask = findTask(reopened.board, 'T-1')
  check(
    'T-201 reopen clears the merge request and the blocked reason',
    reopened.ok === true && reopenedTask.status === 'pending' && reopenedTask.merge === null && reopenedTask.blockedReason === null,
    JSON.stringify(reopened.ok === true ? { merge: reopenedTask.merge, reason: reopenedTask.blockedReason } : reopened),
  )
}

console.log(failures === 0 ? '\nALL CHECKS PASSED' : '\n' + String(failures) + ' CHECK(S) FAILED')
process.exit(failures === 0 ? 0 : 1)