// T-223 StageCoordinator: one authoritative spawn per round, idempotent ensure,
// delivery-before-unlock, stale-generation rejection and the safe "cannot tell"
// answer that never turns into a second live child.

import assert from 'node:assert/strict'
import { applyStageDelivery, createStageCoordinator, deliveredOf, deliveryRefusal, orphanTestRoundOf } from '../../plugin/task-center/stage-coordinator.mjs'
import { normaliseDeliveredTo } from '../../plugin/task-center/schema.mjs'
import { boardPath } from '../../plugin/task-center/board.mjs'
import { createStageService as createRealStageService, stageChildNameMatches } from '../../plugin/task-center/stage-service.mjs'
import { createApi } from '../../plugin/task-center/api.mjs'
import { PROJECT, boardText, createFakeTaskAgents, createRig as createApiRig } from './support/fixtures.mjs'

const AT = Date.parse('2026-11-22T00:00:00.000Z')
const ROUND_AT = new Date(AT).toISOString()
const checks = []
async function check(name, fn) {
  try {
    await fn()
    checks.push({ name, ok: true })
  } catch (error) {
    checks.push({ name, ok: false, error })
  }
}

function boardWith(overrides) {
  return {
    version: 2,
    tasks: [
      Object.assign(
        {
          id: 'T-1',
          title: 'stage card',
          status: 'reviewing',
          ownerSession: 'root-session',
          review: { status: 'pending', attempt: 1, at: ROUND_AT, deliveredTo: null },
          test: null,
        },
        overrides === undefined ? {} : overrides,
      ),
    ],
  }
}

function testerBoard(overrides) {
  return boardWith(
    Object.assign(
      {
        status: 'testing',
        review: { status: 'approved', attempt: 1, at: ROUND_AT },
        test: { status: 'pending', attempt: 1, at: ROUND_AT, deliveredTo: null },
      },
      overrides === undefined ? {} : overrides,
    ),
  )
}

function taskOf(board) {
  return board.tasks[0]
}

/**
 * A fake stage service: records starts, keeps a live set, can run a hook mid-spawn.
 *
 * T-261: it also answers liveStageChildren() the way the real stage service does
 * (name-attributed rows, activity:'inactive' rows included), so adoption and the
 * old-generation release are exercised through the coordinator's real seam.
 * opts.liveRows supplies extra rows (an unrecorded live child, a terminated one);
 * opts.treeUnavailable makes the list unreadable ("cannot tell").
 */
function createStageService(options) {
  const opts = options === undefined ? {} : options
  const calls = []
  const live = new Set()
  const names = new Map()
  let counter = 0
  const events = opts.events === undefined ? null : opts.events
  function nextId(kind) {
    counter += 1
    return kind + '-' + String(counter)
  }
  function nameFor(kind, taskId, agentId) {
    const token = String(agentId).slice(String(agentId).lastIndexOf('-') + 1)
    // The real agentNameFor needs a lowercase slug: T-1 becomes tester-t-1-<token>.
    const slug = String(taskId)
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 18)
    return kind + '-' + (slug === '' ? 'task' : slug) + '-' + token
  }
  async function start(kind, task, brief, extra) {
    const method = kind === 'reviewer' ? 'startReviewer' : 'startTester'
    calls.push({ kind: method, taskId: String(task.id), brief: brief, extra: extra })
    if (events !== null) events.push('start:' + kind)
    if (opts.startThrows === true) throw Object.assign(new Error('the spawn was refused'), { code: 'spawn-refused' })
    if (typeof opts.duringSpawn === 'function') await opts.duringSpawn({ kind, task })
    const agentId = nextId(kind === 'reviewer' ? 'reviewer' : 'tester')
    live.add(agentId)
    names.set(agentId, nameFor(kind === 'reviewer' ? 'reviewer' : 'tester', task.id, agentId))
    return { ok: true, agentId, name: names.get(agentId) }
  }
  const service = {
    available: opts.available !== false,
    calls,
    live,
    names,
    events,
    // T-261 review: how many times this process paid for the O(tree) catalog read.
    treeReads: 0,
    startReviewer(task, brief, extra) {
      return start('reviewer', task, brief, extra)
    },
    startTester(task, brief, extra) {
      return start('tester', task, brief, extra)
    },
    async liveStageChildren(task, kind) {
      service.treeReads += 1
      if (opts.treeUnavailable === true) return { ok: false, code: 'agent-tree-unavailable', rows: null }
      const rows = []
      for (const id of live) rows.push({ id: id, name: names.has(id) ? names.get(id) : String(id), activity: 'running' })
      for (const row of opts.liveRows === undefined ? [] : opts.liveRows) rows.push(row)
      return { ok: true, rows: rows }
    },
    /** The name the fake gave a started child (a test may move it to an inactive row). */
    nameOf(agentId) {
      return names.has(String(agentId)) ? names.get(String(agentId)) : String(agentId)
    },
    async release(agentId) {
      calls.push({ kind: 'release', agentId: agentId })
      return live.delete(String(agentId))
    },
  }
  return service
}

function createRig(options) {
  const opts = options === undefined ? {} : options
  const board = opts.board === undefined ? boardWith() : opts.board
  const service =
    opts.service === undefined
      ? createStageService(
          Object.assign(opts.events === undefined ? {} : { events: opts.events }, {
            liveRows: opts.liveRows,
            treeUnavailable: opts.treeUnavailable,
            startThrows: opts.startThrows,
            available: opts.available,
            duringSpawn: opts.duringSpawn,
          }),
        )
      : opts.service
  const deliveries = []
  const sent = []
  const waits = []
  const events = opts.events === undefined ? null : opts.events
  const coordinator = createStageCoordinator({
    stageService: service,
    readBoard: async function () {
      if (events !== null) events.push('read')
      return { board }
    },
    recordDelivery:
      opts.recordDelivery === undefined
        ? async function (projectPath, taskId, kind, delivery) {
            if (events !== null) events.push('deliver')
            deliveries.push({ projectPath, taskId, kind, delivery })
            const applied = applyStageDelivery(board, taskId, kind, delivery)
            if (applied.ok !== true) return applied
            board.tasks = applied.board.tasks
            return { ok: true }
          }
        : async function (projectPath, taskId, kind, delivery) {
            deliveries.push({ projectPath, taskId, kind, delivery })
            return opts.recordDelivery(projectPath, taskId, kind, delivery)
          },
    // T-259: the two seams a reset needs. A send is recorded so a test can prove
    // the SAME child was re-briefed and never replaced.
    sendBrief:
      opts.sendBrief === undefined
        ? async function (task, kind, agentId, brief) {
            sent.push({ taskId: String(task.id), kind: kind, agentId: agentId, brief: brief })
            return opts.sendFails === true ? { ok: false, code: 'send-failed', message: 'the child refused the brief' } : { ok: true }
          }
        : opts.sendBrief,
    noteWaiting: async function (projectPath, taskId, reason, detail) {
      waits.push({ taskId: String(taskId), reason: reason, detail: detail })
    },
    // T-261: the terminated-delivery clear seam, against the same board.
    clearDelivery:
      opts.clearDelivery === undefined
        ? async function (projectPath, taskId, kind, expectedId) {
            const task = findBoardTask(board, taskId)
            const key = kind === 'reviewer' ? 'review' : 'test'
            const record = task === null ? null : task[key]
            if (record === null || record === undefined || record.status !== 'pending') return { ok: false, code: 'stage-round-closed' }
            const delivered = record.deliveredTo
            if (delivered === null || delivered === undefined) return { ok: true }
            if (delivered.id !== expectedId) return { ok: false, code: 'delivery-moved' }
            task[key] = Object.assign({}, record, { deliveredTo: null })
            return { ok: true }
          }
        : opts.clearDelivery,
    localHandle: opts.localHandle === undefined ? function () { return null } : opts.localHandle,
    liveConfirmMs: opts.liveConfirmMs,
    retryBaseMs: opts.retryBaseMs,
    retryMaxMs: opts.retryMaxMs,
    retryMaxAttempts: opts.retryMaxAttempts,
    clock: opts.clock === undefined ? function () { return AT } : opts.clock,
  })
  return { coordinator, board, service, deliveries, sent, waits }
}

function findBoardTask(board, taskId) {
  if (board === null || board === undefined || Array.isArray(board.tasks) !== true) return null
  const found = board.tasks.filter(function (task) {
    return String(task.id) === String(taskId)
  })[0]
  return found === undefined ? null : found
}

function startCount(service) {
  return service.calls.filter(function (call) {
    return call.kind === 'startReviewer' || call.kind === 'startTester'
  }).length
}

const ensureOpts = { projectPath: '/demo-project' }

// ── the pure delivery guard: a late generation can never overwrite a newer one ──
await check('a pending round with no delivery may be delivered', () => {
  assert.equal(deliveryRefusal({ status: 'pending', deliveredTo: null }, { id: 'a', generation: 1 }), null)
})

await check('a round that already has a verdict refuses every delivery', () => {
  for (const status of ['approved', 'passed', 'failed', 'changes-requested']) {
    const refusal = deliveryRefusal({ status: status, at: ROUND_AT, deliveredTo: null }, { id: 'a', generation: 1, roundAt: ROUND_AT })
    assert.equal(refusal === null ? null : refusal.code, 'stage-round-closed', status)
  }
})

await check('an older generation is refused even with a different child', () => {
  const refusal = deliveryRefusal(
    { status: 'pending', at: ROUND_AT, deliveredTo: { id: 'newer', generation: 3 } },
    { id: 'older', generation: 2, roundAt: ROUND_AT },
  )
  assert.ok(refusal !== null)
  assert.equal(refusal.code, 'stale-generation')
})

await check('the same generation cannot deliver a different child', () => {
  const refusal = deliveryRefusal(
    { status: 'pending', at: ROUND_AT, deliveredTo: { id: 'a', generation: 4 } },
    { id: 'b', generation: 4, roundAt: ROUND_AT },
  )
  assert.ok(refusal !== null)
  assert.equal(refusal.code, 'delivery-conflict')
})

await check('a newer generation replaces an older delivery; the same child is idempotent', () => {
  const round = { status: 'pending', at: ROUND_AT, deliveredTo: { id: 'old', generation: 2 } }
  assert.equal(deliveryRefusal(round, { id: 'new', generation: 3, roundAt: ROUND_AT }), null)
  assert.equal(deliveryRefusal(round, { id: 'old', generation: 3, roundAt: ROUND_AT }), null)
})

await check('a replaced round refuses the delivery of the round it replaced', () => {
  const refusal = deliveryRefusal(
    { status: 'pending', at: '2026-11-22T01:00:00.000Z', deliveredTo: null },
    { id: 'late', generation: 1, roundAt: ROUND_AT },
  )
  assert.ok(refusal !== null)
  assert.equal(refusal.code, 'stale-round')
})

await check('applyStageDelivery is pure: it returns the next board and never mutates the old one', () => {
  const board = boardWith()
  const before = JSON.stringify(board)
  const applied = applyStageDelivery(board, 'T-1', 'reviewer', { id: 'reviewer-1', name: 'reviewer-t-T-1', at: ROUND_AT, generation: 1, roundAt: ROUND_AT })
  assert.equal(applied.ok, true)
  assert.equal(JSON.stringify(board), before, 'the input board was mutated')
  assert.equal(deliveredOf(applied.board.tasks[0].review).id, 'reviewer-1')
  assert.equal(deliveredOf(applied.board.tasks[0].review).generation, 1)
  const refused = applyStageDelivery(applied.board, 'T-1', 'reviewer', { id: 'reviewer-2', generation: 1, roundAt: ROUND_AT })
  assert.equal(refused.ok, false)
  assert.equal(refused.code, 'delivery-conflict')
})

await check('the delivery generation survives the board normaliser (durable across reads)', () => {
  const normalised = normaliseDeliveredTo({ name: 'reviewer-t-T-1', id: 'reviewer-1', at: ROUND_AT, generation: 3 })
  assert.equal(normalised.generation, 3)
  // A legacy delivery keeps its shape; no invented generation.
  assert.equal(Object.prototype.hasOwnProperty.call(normaliseDeliveredTo({ name: 'legacy', id: 'agent-old', at: ROUND_AT }), 'generation'), false)
})

// ── T-259: the delivery is BOUND to the round's durable generation ──────────
await check('a delivery from an older generation than the round is refused', () => {
  const refusal = deliveryRefusal(
    { status: 'pending', at: ROUND_AT, generation: 2, deliveredTo: null },
    { id: 'old', generation: 1, roundAt: ROUND_AT },
  )
  assert.ok(refusal !== null)
  assert.equal(refusal.code, 'stale-generation')
})

await check('a delivery from a FUTURE generation is refused instead of landing early', () => {
  const refusal = deliveryRefusal(
    { status: 'pending', at: ROUND_AT, generation: 2, deliveredTo: null },
    { id: 'ahead', generation: 3, roundAt: ROUND_AT },
  )
  assert.ok(refusal !== null)
  assert.equal(refusal.code, 'generation-ahead')
})

await check('a delivery bound to the round generation lands', () => {
  assert.equal(deliveryRefusal({ status: 'pending', at: ROUND_AT, generation: 2, deliveredTo: null }, { id: 'tester-1', generation: 2, roundAt: ROUND_AT }), null)
})

await check('a live tester rebound to the new generation keeps the round', () => {
  const kept = { status: 'pending', at: ROUND_AT, generation: 3, deliveredTo: { id: 'tester-live', generation: 2 } }
  // The reset kept the delivery; the same child is re-briefed under generation 3.
  assert.equal(deliveryRefusal(kept, { id: 'tester-live', generation: 3, roundAt: ROUND_AT }), null)
  // A second child for the SAME round generation is still refused.
  const owned = { status: 'pending', at: ROUND_AT, generation: 3, deliveredTo: { id: 'tester-live', generation: 3 } }
  const conflict = deliveryRefusal(owned, { id: 'tester-second', generation: 3, roundAt: ROUND_AT })
  assert.ok(conflict !== null)
  assert.equal(conflict.code, 'delivery-conflict')
})

await check('a stale delivery is replaceable by the round generation child', () => {
  const round = { status: 'pending', at: ROUND_AT, generation: 3, deliveredTo: { id: 'tester-dead', generation: 2 } }
  // The reset kept a live child's delivery; that child is gone and a new child
  // takes the round's own generation.
  assert.equal(deliveryRefusal(round, { id: 'tester-fresh', generation: 3, roundAt: ROUND_AT }), null)
})

await check('applyStageDelivery refuses an old generation on a generated round', () => {
  const board = testerBoard({ test: { status: 'pending', attempt: 2, at: ROUND_AT, generation: 2, deliveredTo: null } })
  const refused = applyStageDelivery(board, 'T-1', 'tester', { id: 'tester-old', generation: 1, roundAt: ROUND_AT })
  assert.equal(refused.ok, false)
  assert.equal(refused.code, 'stale-generation')
  const accepted = applyStageDelivery(board, 'T-1', 'tester', { id: 'tester-new', generation: 2, roundAt: ROUND_AT })
  assert.equal(accepted.ok, true)
  assert.equal(deliveredOf(accepted.board.tasks[0].test).generation, 2)
})

// ── concurrent ensure: ONE spawn, the second reuses it ──────────────────────
await check('two concurrent ensures spawn exactly one reviewer; the second reuses it', async () => {
  const rig = createRig({})
  const first = rig.coordinator.ensure('reviewer', taskOf(rig.board), 'review brief', ensureOpts)
  const second = rig.coordinator.ensure('reviewer', taskOf(rig.board), 'review brief', ensureOpts)
  const results = await Promise.all([first, second])
  assert.equal(results.every(function (result) { return result.ok === true }), true, JSON.stringify(results))
  assert.equal(startCount(rig.service), 1, 'starts: ' + JSON.stringify(rig.service.calls))
  assert.equal(results[0].action, 'spawned')
  assert.equal(results[1].action, 'reused')
  assert.equal(results[1].agentId, results[0].agentId)
  assert.equal(deliveredOf(taskOf(rig.board).review).id, results[0].agentId)
  assert.equal(rig.deliveries.length, 1)
})

await check('deliveredTo is written BEFORE the queue releases the next ensure', async () => {
  const events = []
  const rig = createRig({ events })
  const first = rig.coordinator.ensure('reviewer', taskOf(rig.board), 'review brief', ensureOpts)
  const second = rig.coordinator.ensure('reviewer', taskOf(rig.board), 'review brief', ensureOpts)
  const results = await Promise.all([first, second])
  assert.deepEqual(events, ['read', 'start:reviewer', 'deliver', 'read'], JSON.stringify(events))
  assert.equal(results[1].action, 'reused')
  assert.equal(rig.deliveries.length, 1)
})

await check('a pending test round + a retest in the same moment produce ONE tester', async () => {
  const rig = createRig({ board: testerBoard() })
  const retest = rig.coordinator.ensure('tester', taskOf(rig.board), 'retest brief', ensureOpts)
  const recovery = rig.coordinator.ensure('tester', taskOf(rig.board), 'recovery brief', ensureOpts)
  const results = await Promise.all([retest, recovery])
  assert.equal(results.every(function (result) { return result.ok === true }), true, JSON.stringify(results))
  assert.equal(startCount(rig.service), 1, 'testers started: ' + JSON.stringify(rig.service.calls))
  const delivered = deliveredOf(taskOf(rig.board).test)
  assert.ok(delivered !== null)
  assert.equal(delivered.id, results[0].agentId)
  assert.equal(rig.service.live.size, 1)
  assert.equal(rig.service.live.has(delivered.id), true)
})

await check('a sequential second ensure reuses the registered child without touching it', async () => {
  const rig = createRig({})
  const first = await rig.coordinator.ensure('reviewer', taskOf(rig.board), 'review brief', ensureOpts)
  const second = await rig.coordinator.ensure('reviewer', taskOf(rig.board), 'review brief', ensureOpts)
  assert.equal(first.action, 'spawned')
  assert.equal(second.action, 'reused')
  assert.equal(startCount(rig.service), 1)
  assert.equal(rig.service.calls.filter(function (call) { return call.kind === 'release' }).length, 0, 'reuse disposed a child')
})

// ── T-259: a reset that KEPT the delivery re-briefs the live child ──────────
await check('a live tester from the previous generation is re-briefed, never replaced', async () => {
  const board = testerBoard({
    test: { status: 'pending', attempt: 2, at: ROUND_AT, generation: 2, deliveredTo: { name: 'tester-t-T-1', id: 'tester-live', at: ROUND_AT, generation: 1 } },
  })
  const rig = createRig({ board, localHandle: function (rootId, agentId) { return agentId === 'tester-live' ? true : null } })
  const result = await rig.coordinator.ensure('tester', taskOf(rig.board), 'retest brief for the rebuilt candidate', ensureOpts)
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.action, 'reused')
  assert.equal(result.resent, true)
  assert.equal(result.agentId, 'tester-live')
  assert.equal(result.generation, 2)
  assert.equal(startCount(rig.service), 0, 'a second tester was started: ' + JSON.stringify(rig.service.calls))
  assert.equal(rig.service.calls.filter(function (call) { return call.kind === 'release' }).length, 0, 'the live tester was disposed')
  assert.equal(rig.sent.length, 1, 'the live tester was not re-briefed')
  assert.equal(rig.sent[0].agentId, 'tester-live')
  assert.match(rig.sent[0].brief, /retest brief/)
  const delivered = deliveredOf(taskOf(rig.board).test)
  assert.equal(delivered.id, 'tester-live', 'the delivery was replaced instead of rebound')
  assert.equal(delivered.generation, 2, 'the delivery was not rebound to the round generation')
  assert.equal(rig.deliveries.length, 1)
  assert.equal(rig.deliveries[0].delivery.generation, 2)
})

await check('a re-briefed tester is not re-briefed twice for the same generation', async () => {
  const board = testerBoard({
    test: { status: 'pending', attempt: 2, at: ROUND_AT, generation: 2, deliveredTo: { name: 'tester-t-T-1', id: 'tester-live', at: ROUND_AT, generation: 1 } },
  })
  const rig = createRig({ board, localHandle: function (rootId, agentId) { return agentId === 'tester-live' ? true : null } })
  const first = await rig.coordinator.ensure('tester', taskOf(rig.board), 'retest brief', ensureOpts)
  const second = await rig.coordinator.ensure('tester', taskOf(rig.board), 'retest brief', ensureOpts)
  assert.equal(first.resent, true)
  assert.equal(second.action, 'reused')
  assert.equal(second.resent, false, 'the same generation re-briefed the child again')
  assert.equal(rig.sent.length, 1, 'the live tester was briefed twice for one generation')
  assert.equal(startCount(rig.service), 0)
})

await check('a round with no delivery spawns a tester BOUND to the round generation', async () => {
  const board = testerBoard({ test: { status: 'pending', attempt: 3, at: ROUND_AT, generation: 7, deliveredTo: null } })
  const rig = createRig({ board })
  const result = await rig.coordinator.ensure('tester', taskOf(rig.board), 'test brief', ensureOpts)
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.action, 'spawned')
  assert.equal(result.generation, 7, 'the spawn used an in-memory counter instead of the round generation')
  const delivered = deliveredOf(taskOf(rig.board).test)
  assert.equal(delivered.generation, 7)
  assert.equal(delivered.id, result.agentId)
  // The successful delivery clears the round's own waiting marker.
  assert.deepEqual(rig.waits[rig.waits.length - 1], { taskId: 'T-1', reason: null, detail: null })
})

await check('a live tester that cannot be re-briefed keeps the round and marks awaiting-tester', async () => {
  const board = testerBoard({
    test: { status: 'pending', attempt: 2, at: ROUND_AT, generation: 2, deliveredTo: { name: 'tester-t-T-1', id: 'tester-live', at: ROUND_AT, generation: 1 } },
  })
  const rig = createRig({ board, sendFails: true, localHandle: function (rootId, agentId) { return agentId === 'tester-live' ? true : null } })
  const result = await rig.coordinator.ensure('tester', taskOf(rig.board), 'retest brief', ensureOpts)
  assert.equal(result.ok, false)
  assert.equal(result.code, 'send-failed')
  assert.equal(startCount(rig.service), 0, 'a tester was started although the live child still owns the round')
  assert.equal(deliveredOf(taskOf(rig.board).test).generation, 1, 'a failed re-brief rewrote the delivery')
  assert.equal(rig.waits[rig.waits.length - 1].reason, 'awaiting-tester')
})

await check('a delivery refused because the round moved disposes the child and marks awaiting-tester', async () => {
  const board = testerBoard({ test: { status: 'pending', attempt: 2, at: ROUND_AT, generation: 2, deliveredTo: null } })
  const service = createStageService({
    duringSpawn: async function () {
      // Another writer reset the round to a newer generation while the child started.
      board.tasks[0].test = Object.assign({}, board.tasks[0].test, { generation: 3 })
    },
  })
  const rig = createRig({ board, service })
  const result = await rig.coordinator.ensure('tester', taskOf(rig.board), 'test brief', ensureOpts)
  assert.equal(result.ok, false, JSON.stringify(result))
  assert.equal(result.code, 'stale-generation')
  assert.equal(result.released, true)
  assert.equal(rig.service.live.has(result.agentId), false, 'the refused child is still live')
  assert.equal(deliveredOf(taskOf(rig.board).test), null)
  assert.equal(rig.waits[rig.waits.length - 1].reason, 'awaiting-tester')
})

await check('an unconfirmed delivery from an older generation does not wedge the round', async () => {
  const board = testerBoard({
    test: { status: 'pending', attempt: 2, at: ROUND_AT, generation: 3, deliveredTo: { name: 'tester-old', id: 'tester-dead', at: ROUND_AT, generation: 2 } },
  })
  const rig = createRig({ board, localHandle: function () { return false } })
  const result = await rig.coordinator.ensure('tester', taskOf(rig.board), 'test brief', ensureOpts)
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.action, 'spawned', 'the round waited forever for a child that cannot own its generation')
  assert.equal(result.generation, 3)
  const delivered = deliveredOf(taskOf(rig.board).test)
  assert.equal(delivered.id, result.agentId)
  assert.equal(delivered.generation, 3)
})

await check('probe reports live / gone / cannot-tell for a delivered tester', () => {
  for (const pair of [[true, true], [false, false], [null, null]]) {
    const board = testerBoard({
      test: { status: 'pending', attempt: 2, at: ROUND_AT, generation: 4, deliveredTo: { name: 'tester-t-T-1', id: 'tester-live', at: ROUND_AT, generation: 3 } },
    })
    const rig = createRig({ board, localHandle: function () { return pair[0] } })
    const probed = rig.coordinator.probe('tester', taskOf(rig.board))
    assert.equal(probed.agentId, 'tester-live')
    assert.equal(probed.live, pair[1], 'handle answer ' + String(pair[0]) + ' was reported as ' + String(probed.live))
    assert.equal(probed.generation, 4)
    assert.equal(probed.deliveredGeneration, 3)
  }
  const empty = createRig({ board: testerBoard({ test: { status: 'pending', attempt: 1, at: ROUND_AT, generation: 2, deliveredTo: null } }) })
  assert.equal(empty.coordinator.probe('tester', taskOf(empty.board)).agentId, null)
  assert.equal(empty.coordinator.probe('tester', taskOf(empty.board)).live, false)
})

// ── a verdict/closed round never spawns ─────────────────────────────────────
await check('an approved review round never starts a reviewer', async () => {
  const board = boardWith({ review: { status: 'approved', attempt: 1, at: ROUND_AT } })
  const rig = createRig({ board })
  const result = await rig.coordinator.ensure('reviewer', taskOf(rig.board), 'brief', ensureOpts)
  assert.equal(result.ok, true)
  assert.equal(result.action, 'skipped')
  assert.equal(result.code, 'round-resolved')
  assert.equal(startCount(rig.service), 0)
})

await check('a passed test round never starts a tester', async () => {
  const board = testerBoard({ test: { status: 'passed', attempt: 1, at: ROUND_AT, deliveredTo: { id: 'tester-done', name: 'tester-t-T-1' } } })
  const rig = createRig({ board })
  const result = await rig.coordinator.ensure('tester', taskOf(rig.board), 'brief', ensureOpts)
  assert.equal(result.action, 'skipped')
  assert.equal(result.code, 'round-resolved')
  assert.equal(startCount(rig.service), 0)
})

await check('a card that left its stage never starts a child', async () => {
  const board = boardWith({ status: 'running' })
  const rig = createRig({ board })
  const result = await rig.coordinator.ensure('reviewer', taskOf(rig.board), 'brief', ensureOpts)
  assert.equal(result.action, 'skipped')
  assert.equal(result.code, 'not-in-stage')
  assert.equal(startCount(rig.service), 0)
})

// ── restart/pending without a live handle: wait, never a second child ───────
await check('a pending round with a delivery this process cannot confirm is NOT raced', async () => {
  const board = testerBoard({ test: { status: 'pending', attempt: 1, at: ROUND_AT, deliveredTo: { id: 'tester-old', name: 'tester-t-T-1' } } })
  const rig = createRig({ board })
  const result = await rig.coordinator.ensure('tester', taskOf(rig.board), 'brief', ensureOpts)
  assert.equal(result.ok, true)
  assert.equal(result.action, 'needs-reconciliation')
  assert.equal(result.agentId, 'tester-old')
  assert.equal(startCount(rig.service), 0, 'a second tester was started behind an unconfirmed one')
  assert.equal(rig.service.calls.filter(function (call) { return call.kind === 'release' }).length, 0, 'the unconfirmed child was disposed')
  assert.equal(deliveredOf(taskOf(rig.board).test).id, 'tester-old', 'the recorded delivery was overwritten')
})

await check('a pending round whose delivery has a local handle is reused, not replaced', async () => {
  const board = testerBoard({ test: { status: 'pending', attempt: 1, at: ROUND_AT, deliveredTo: { id: 'tester-live', name: 'tester-t-T-1' } } })
  const rig = createRig({
    board,
    localHandle: function (rootId, agentId) {
      return rootId === 'root-session' && agentId === 'tester-live' ? true : null
    },
  })
  const result = await rig.coordinator.ensure('tester', taskOf(rig.board), 'brief', ensureOpts)
  assert.equal(result.action, 'reused')
  assert.equal(result.agentId, 'tester-live')
  assert.equal(startCount(rig.service), 0)
  assert.equal(rig.service.calls.filter(function (call) { return call.kind === 'release' }).length, 0)
})

// ── late-generation writes are rejected and the child is disposed ───────────
await check('a delivery from an older generation is refused and its child disposed', async () => {
  const board = boardWith()
  const rigOptions = {}
  const service = createStageService({
    duringSpawn: async function () {
      // Another writer delivered a NEWER generation while this child started.
      board.tasks[0].review = Object.assign({}, board.tasks[0].review, { deliveredTo: { name: 'newer', id: 'reviewer-newer', at: ROUND_AT, generation: 99 } })
      service.live.add('reviewer-newer')
    },
  })
  const rig = createRig(Object.assign({ board, service }, rigOptions))
  const result = await rig.coordinator.ensure('reviewer', taskOf(rig.board), 'brief', ensureOpts)
  assert.equal(result.ok, false, JSON.stringify(result))
  assert.equal(result.code, 'stale-generation')
  assert.equal(result.released, true)
  assert.equal(deliveredOf(taskOf(rig.board).review).id, 'reviewer-newer', 'the newer generation was overwritten')
  assert.equal(rig.service.live.has(result.agentId), false, 'the rejected child is still live')
  assert.equal(rig.deliveries.length, 1, 'the delivery write was retried behind the newer one')
})

await check('a round that closes while the child starts refuses the delivery and disposes the child', async () => {
  const board = boardWith()
  const service = createStageService({
    duringSpawn: async function () {
      board.tasks[0].status = 'testing'
      board.tasks[0].review = Object.assign({}, board.tasks[0].review, { status: 'approved' })
    },
  })
  const rig = createRig({ board, service })
  const result = await rig.coordinator.ensure('reviewer', taskOf(rig.board), 'brief', ensureOpts)
  assert.equal(result.ok, false)
  assert.equal(result.code, 'stage-round-closed')
  assert.equal(result.released, true)
  assert.equal(rig.service.live.has(result.agentId), false)
  assert.equal(deliveredOf(taskOf(rig.board).review), null)
})

// ── safe degradation ───────────────────────────────────────────────────────
await check('no stage service answers agent-runtime-unavailable', async () => {
  const coordinator = createStageCoordinator({
    stageService: null,
    readBoard: async function () {
      return { board: boardWith() }
    },
    recordDelivery: async function () {
      return { ok: true }
    },
  })
  const result = await coordinator.ensure('reviewer', boardWith().tasks[0], 'brief', ensureOpts)
  assert.equal(result.ok, false)
  assert.equal(result.code, 'agent-runtime-unavailable')
})

await check('an unavailable stage service answers agent-runtime-unavailable', async () => {
  const rig = createRig({ service: createStageService({ available: false }) })
  const result = await rig.coordinator.ensure('reviewer', taskOf(rig.board), 'brief', ensureOpts)
  assert.equal(result.ok, false)
  assert.equal(result.code, 'agent-runtime-unavailable')
  assert.equal(startCount(rig.service), 0)
})

await check('a refused spawn is a typed failure and never writes a delivery', async () => {
  const rig = createRig({ service: createStageService({ startThrows: true }) })
  const result = await rig.coordinator.ensure('reviewer', taskOf(rig.board), 'brief', ensureOpts)
  assert.equal(result.ok, false)
  assert.equal(result.code, 'spawn-refused')
  assert.equal(rig.deliveries.length, 0)
  assert.equal(deliveredOf(taskOf(rig.board).review), null)
})

await check('ensure refuses an unusable request instead of guessing', async () => {
  const rig = createRig({})
  const noProject = await rig.coordinator.ensure('reviewer', taskOf(rig.board), 'brief', {})
  assert.equal(noProject.code, 'missing-project')
  const badKind = await rig.coordinator.ensure('worker', taskOf(rig.board), 'brief', ensureOpts)
  assert.equal(badKind.code, 'invalid-stage-kind')
  assert.equal(startCount(rig.service), 0)
})


// ── T-261: orphan test-round recovery ───────────────────────────────────────
const LOST_ROUND = { status: 'pending', attempt: 1, at: ROUND_AT, generation: 3, deliveredTo: null }

await check('T-261 orphan detection names the lost-delivery and referenced-delivery shapes', () => {
  assert.equal(orphanTestRoundOf(boardWith()), null, 'a reviewing card is not a test orphan')
  assert.equal(orphanTestRoundOf(testerBoard({ test: { status: 'passed', attempt: 1, at: ROUND_AT } })), null, 'a closed round is not an orphan')
  const lost = orphanTestRoundOf(taskOf(testerBoard({ test: LOST_ROUND })))
  assert.equal(lost.reason, 'no-delivery')
  assert.equal(lost.generation, 3)
  const referenced = orphanTestRoundOf(
    taskOf(testerBoard({ test: { status: 'pending', attempt: 1, at: ROUND_AT, deliveredTo: { id: 'tester-x', name: 'tester-t-1-x' } } })),
  )
  assert.equal(referenced.reason, 'referenced-delivery')
  assert.equal(referenced.delivered.id, 'tester-x')
  // Another gate's wait is never touched: the merge/dispatch passes own those.
  assert.equal(orphanTestRoundOf(taskOf(testerBoard({ waitingReason: 'needs-rebase', test: LOST_ROUND }))), null)
  assert.equal(orphanTestRoundOf(taskOf(testerBoard({ waitingReason: 'candidate-stale', test: LOST_ROUND }))), null)
  assert.equal(orphanTestRoundOf(taskOf(testerBoard({ waitingReason: 'awaiting-tester', test: LOST_ROUND }))).reason, 'awaiting-tester')
  assert.equal(orphanTestRoundOf(taskOf(testerBoard({ waitingReason: 'delivery-failed', test: LOST_ROUND }))).reason, 'delivery-failed')
})

await check('T-261 reconcile adopts a live tester the board lost instead of starting a second', async () => {
  const board = testerBoard({ test: LOST_ROUND })
  const rig = createRig({ board, liveRows: [{ id: 'tester-lost', name: 'tester-t-1-lost', activity: 'running' }] })
  const result = await rig.coordinator.reconcile('tester', taskOf(rig.board), 'test brief', ensureOpts)
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.action, 'adopted')
  assert.equal(result.agentId, 'tester-lost')
  assert.equal(result.generation, 3)
  assert.equal(startCount(rig.service), 0, 'a second tester was started: ' + JSON.stringify(rig.service.calls))
  assert.equal(rig.service.calls.filter(function (call) { return call.kind === 'release' }).length, 0, 'the live child was disposed')
  const delivered = deliveredOf(taskOf(rig.board).test)
  assert.equal(delivered.id, 'tester-lost')
  assert.equal(delivered.generation, 3, 'the adopted delivery was not bound to the round generation')
  assert.deepEqual(rig.waits[rig.waits.length - 1], { taskId: 'T-1', reason: null, detail: null })
})

await check('T-261 reconcile delivers a new tester when nothing is live', async () => {
  const board = testerBoard({ test: LOST_ROUND })
  const rig = createRig({ board })
  const result = await rig.coordinator.reconcile('tester', taskOf(rig.board), 'test brief', ensureOpts)
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.action, 'spawned')
  assert.equal(result.generation, 3)
  assert.equal(startCount(rig.service), 1)
  const delivered = deliveredOf(taskOf(rig.board).test)
  assert.equal(delivered.id, result.agentId)
  assert.equal(delivered.generation, 3)
  // The round was marked waiting while it had no tester, and the delivery cleared it.
  assert.ok(rig.waits.some(function (wait) { return wait.reason === 'awaiting-tester' }), 'the round never said it was waiting: ' + JSON.stringify(rig.waits))
  assert.deepEqual(rig.waits[rig.waits.length - 1], { taskId: 'T-1', reason: null, detail: null })
})

await check('T-261 a live child of an OLDER generation is never adopted: superseded, released, new one delivered', async () => {
  const board = testerBoard({ test: LOST_ROUND })
  const rig = createRig({ board })
  const first = await rig.coordinator.reconcile('tester', taskOf(rig.board), 'generation 3 brief', ensureOpts)
  assert.equal(first.action, 'spawned')
  const oldAgent = first.agentId
  assert.equal(rig.service.live.has(oldAgent), true)
  // A reset opened generation 4 and lost the delivery while the old tester was alive.
  board.tasks[0].test = { status: 'pending', attempt: 2, at: ROUND_AT, generation: 4, deliveredTo: null }
  const second = await rig.coordinator.reconcile('tester', taskOf(rig.board), 'generation 4 brief', ensureOpts)
  assert.equal(second.ok, true, JSON.stringify(second))
  assert.equal(second.action, 'spawned')
  assert.equal(second.generation, 4)
  assert.notEqual(second.agentId, oldAgent, 'the older generation child was adopted')
  assert.equal(rig.service.live.has(oldAgent), false, 'the older generation child was not released')
  assert.equal(rig.service.calls.filter(function (call) { return call.kind === 'release' && call.agentId === oldAgent }).length, 1)
  assert.deepEqual(
    second.superseded.map(function (entry) { return [entry.agentId, entry.reason] }),
    [[oldAgent, 'stale-generation']],
    JSON.stringify(second.superseded),
  )
  const delivered = deliveredOf(taskOf(rig.board).test)
  assert.equal(delivered.id, second.agentId)
  assert.equal(delivered.generation, 4)
  assert.equal(rig.service.live.size, 1, 'two testers are live: ' + JSON.stringify(Array.from(rig.service.live)))
})

await check('T-261 a recorded delivery that PROVED terminated is cleared and replaced at the same generation', async () => {
  const board = testerBoard({ test: { status: 'pending', attempt: 2, at: ROUND_AT, generation: 5, deliveredTo: { name: 'tester-t-1-7', id: 'tester-dead', at: ROUND_AT, generation: 5 } } })
  const rig = createRig({ board, localHandle: function (rootId, agentId) { return agentId === 'tester-dead' ? false : null } })
  const result = await rig.coordinator.reconcile('tester', taskOf(rig.board), 'test brief', ensureOpts)
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.action, 'spawned')
  assert.equal(startCount(rig.service), 1)
  const delivered = deliveredOf(taskOf(rig.board).test)
  assert.equal(delivered.id, result.agentId, 'the terminated delivery was not replaced')
  assert.equal(delivered.generation, 5, 'the replacement did not take the round generation')
  assert.deepEqual(
    result.superseded.map(function (entry) { return [entry.agentId, entry.reason] }),
    [['tester-dead', 'delivery-terminated']],
    JSON.stringify(result.superseded),
  )
})

await check('T-261 an activity:inactive catalog row also proves a recorded delivery terminated', async () => {
  const board = testerBoard({ test: { status: 'pending', attempt: 2, at: ROUND_AT, generation: 6, deliveredTo: { name: 'tester-t-1-8', id: 'tester-dead', at: ROUND_AT, generation: 6 } } })
  const rig = createRig({ board, liveRows: [{ id: 'tester-dead', name: 'tester-t-1-8', activity: 'inactive' }] })
  const result = await rig.coordinator.reconcile('tester', taskOf(rig.board), 'test brief', ensureOpts)
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.action, 'spawned')
  assert.equal(startCount(rig.service), 1)
  assert.equal(deliveredOf(taskOf(rig.board).test).id, result.agentId)
})

await check('T-261 an unprovable delivery is left alone with awaiting-tester, never raced', async () => {
  const board = testerBoard({ test: { status: 'pending', attempt: 1, at: ROUND_AT, deliveredTo: { id: 'tester-unknown', name: 'tester-t-1-x' } } })
  const rig = createRig({ board })
  const result = await rig.coordinator.reconcile('tester', taskOf(rig.board), 'brief', ensureOpts)
  assert.equal(result.ok, true)
  assert.equal(result.action, 'needs-reconciliation')
  assert.equal(startCount(rig.service), 0, 'a second tester was started behind an unprovable one')
  assert.equal(deliveredOf(taskOf(rig.board).test).id, 'tester-unknown', 'the recorded delivery was overwritten')
  assert.equal(rig.waits[rig.waits.length - 1].reason, 'awaiting-tester')
})

await check('T-261 a runtime that cannot list its children is a wait, not a spawn', async () => {
  const board = testerBoard({ test: LOST_ROUND })
  const rig = createRig({ board, treeUnavailable: true })
  const result = await rig.coordinator.reconcile('tester', taskOf(rig.board), 'brief', ensureOpts)
  assert.equal(result.ok, true)
  assert.equal(result.action, 'needs-reconciliation')
  assert.equal(startCount(rig.service), 0)
  assert.equal(rig.waits[rig.waits.length - 1].reason, 'awaiting-tester')
})

await check('T-261 a confirmed live owner clears a stale awaiting-tester marker', async () => {
  const board = testerBoard({
    waitingReason: 'awaiting-tester',
    test: { status: 'pending', attempt: 2, at: ROUND_AT, generation: 4, deliveredTo: { name: 'tester-t-1-live', id: 'tester-live', at: ROUND_AT, generation: 4 } },
  })
  const rig = createRig({ board, localHandle: function () { return true } })
  const result = await rig.coordinator.reconcile('tester', taskOf(rig.board), 'brief', ensureOpts)
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.action, 'live')
  assert.equal(startCount(rig.service), 0)
  assert.deepEqual(rig.waits[rig.waits.length - 1], { taskId: 'T-1', reason: null, detail: null }, 'the stale wait stayed on the card')
})

await check('T-261 a stale handle map never terminates a child the catalog still lists live', async () => {
  const board = testerBoard({
    test: { status: 'pending', attempt: 1, at: ROUND_AT, generation: 2, deliveredTo: { name: 'tester-t-1-live', id: 'tester-live', at: ROUND_AT, generation: 2 } },
  })
  const rig = createRig({
    board,
    localHandle: function () { return false },
    liveRows: [{ id: 'tester-live', name: 'tester-t-1-live', activity: 'running' }],
  })
  const result = await rig.coordinator.reconcile('tester', taskOf(rig.board), 'brief', ensureOpts)
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.action, 'live', JSON.stringify(result))
  assert.equal(startCount(rig.service), 0, 'a live child was replaced because of a stale handle map')
  assert.equal(deliveredOf(taskOf(rig.board).test).id, 'tester-live')
})

await check('T-261 an UNREADABLE catalog plus a missing handle is never termination proof', async () => {
  const board = testerBoard({
    test: { status: 'pending', attempt: 2, at: ROUND_AT, generation: 4, deliveredTo: { name: 'tester-t-1-old', id: 'tester-old', at: ROUND_AT, generation: 4 } },
  })
  // Production shape: the per-root handle map cannot name a child this process did
  // not start (after a reload it answers false), and the bounded catalog read can
  // fail. Neither may clear the delivery.
  const rig = createRig({ board, treeUnavailable: true, localHandle: function () { return false } })
  const result = await rig.coordinator.reconcile('tester', taskOf(rig.board), 'brief', ensureOpts)
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.action, 'needs-reconciliation', JSON.stringify(result))
  assert.equal(startCount(rig.service), 0, 'a second tester was started behind an unreadable catalog')
  assert.equal(deliveredOf(taskOf(rig.board).test).id, 'tester-old', 'the delivery was cleared without proof')
  assert.equal(rig.waits[rig.waits.length - 1].reason, 'awaiting-tester')
})

await check('T-261 a superseded child that cannot be released BLOCKS the delivery', async () => {
  let now = AT
  const board = testerBoard({ test: LOST_ROUND })
  const rig = createRig({ board, clock: function () { return now }, retryBaseMs: 1000, retryMaxMs: 4000 })
  const first = await rig.coordinator.reconcile('tester', taskOf(rig.board), 'generation 3 brief', ensureOpts)
  assert.equal(first.action, 'spawned')
  const oldAgent = first.agentId
  // The old tester refuses to be disposed (no handle / dispose throws).
  rig.service.release = async function (agentId) {
    rig.service.calls.push({ kind: 'release', agentId: agentId })
    return false
  }
  board.tasks[0].test = { status: 'pending', attempt: 2, at: ROUND_AT, generation: 4, deliveredTo: null }
  const second = await rig.coordinator.reconcile('tester', taskOf(rig.board), 'generation 4 brief', ensureOpts)
  assert.equal(second.ok, false, JSON.stringify(second))
  assert.equal(second.code, 'superseded-child-still-live')
  assert.equal(second.action, 'delivery-failed')
  assert.equal(startCount(rig.service), 1, 'a new tester was started behind an undisposable one')
  assert.equal(rig.service.live.has(oldAgent), true, 'the old child is still live but the test says otherwise')
  assert.deepEqual(
    second.superseded.map(function (entry) { return [entry.agentId, entry.reason, entry.released] }),
    [[oldAgent, 'stale-generation', false]],
    JSON.stringify(second.superseded),
  )
  assert.equal(rig.waits[rig.waits.length - 1].reason, 'delivery-failed')
  assert.match(String(rig.waits[rig.waits.length - 1].detail), /superseded-child-still-live/)
  // After the backoff the retry must STILL treat the child as superseded: a
  // failed release cannot silently turn it into the round's own tester.
  now += 2000
  const third = await rig.coordinator.reconcile('tester', taskOf(rig.board), 'generation 4 brief', ensureOpts)
  assert.equal(third.ok, false, JSON.stringify(third))
  assert.equal(third.code, 'superseded-child-still-live')
  assert.equal(deliveredOf(taskOf(rig.board).test), null, 'the stale child was adopted after a failed release')
  assert.equal(startCount(rig.service), 1, 'the retry spawned a tester although the release still fails')
})

await check('T-261 a catalog confirmation covers later ticks: a second reconcile reads no tree', async () => {
  const board = testerBoard({ test: LOST_ROUND })
  const rig = createRig({
    board,
    liveRows: [{ id: 'tester-lost', name: 'tester-t-1-lost', activity: 'running' }],
    // The production answer for a child this process did not start.
    localHandle: function () { return false },
  })
  const first = await rig.coordinator.reconcile('tester', taskOf(rig.board), 'brief', ensureOpts)
  assert.equal(first.action, 'adopted', JSON.stringify(first))
  const readsAfterAdopt = rig.service.treeReads
  const second = await rig.coordinator.reconcile('tester', taskOf(rig.board), 'brief', ensureOpts)
  assert.equal(second.ok, true, JSON.stringify(second))
  assert.equal(second.action, 'live', JSON.stringify(second))
  assert.equal(rig.service.treeReads, readsAfterAdopt, 'a tick inside the confirmation window paid for the catalog again')
})

// ── T-261: the REAL identity matcher and the stage service's row contract ───
await check('T-261 the real stage name matcher attributes only this card\'s children', () => {
  assert.equal(stageChildNameMatches('tester', 'T-1', 'tester-t-1-abc123'), true)
  assert.equal(stageChildNameMatches('tester', 'T-1', 'TESTER-T-1-ABC123'), true, 'names are compared case-insensitively')
  assert.equal(stageChildNameMatches('tester', 'T-1', 'tester-t-1'), true, 'a legacy pre-generation name still matches')
  assert.equal(stageChildNameMatches('tester', 'T-1', 'tester-t-1-extra-abc123'), false, 'T-1 claimed the child of T-1-extra')
  assert.equal(stageChildNameMatches('tester', 'T-1', 'tester-t-10-abc123'), false, 'T-1 claimed the child of T-10')
  assert.equal(stageChildNameMatches('reviewer', 'T-1', 'tester-t-1-abc123'), false, 'a role prefix cannot cross')
  assert.equal(stageChildNameMatches('tester', 'T-1', 'worker-t-1-abc123'), false)
  assert.equal(stageChildNameMatches('tester', 'T-1', ''), false)
  assert.equal(stageChildNameMatches('tester', 'T-1', null), false)
})

await check('T-261 the real stage service answers live rows, inactive rows and cannot-tell', async () => {
  const rows = [
    { id: 'tester-1', name: 'tester-t-1-abc123', activity: 'running' },
    { id: 'tester-dead', name: 'tester-t-1-dead', activity: 'inactive' },
    { id: 'reviewer-1', name: 'reviewer-t-1-abc123', activity: 'running' },
    { id: 'tester-other', name: 'tester-t-10-abc123', activity: 'running' },
  ]
  const runtime = {
    available: true,
    async listAgentsFor() {
      return rows
    },
    async release() {
      return true
    },
  }
  const service = createRealStageService({ taskAgents: runtime })
  const answer = await service.liveStageChildren({ id: 'T-1', ownerSession: 'root' }, 'tester')
  assert.equal(answer.ok, true, JSON.stringify(answer))
  assert.deepEqual(
    answer.rows.map(function (row) { return [row.id, row.activity] }),
    [['tester-1', 'running'], ['tester-dead', 'inactive']],
    'the service keeps the named rows (including the disposable one) and drops other cards/roles',
  )
  const throwing = createRealStageService({
    taskAgents: {
      available: true,
      async listAgentsFor() {
        throw new Error('the catalog hung up')
      },
    },
  })
  const unreadable = await throwing.liveStageChildren({ id: 'T-1', ownerSession: 'root' }, 'tester')
  assert.equal(unreadable.ok, false)
  assert.equal(unreadable.rows, null, 'a failed read is "cannot tell", never an empty list')
  const odd = createRealStageService({ taskAgents: { available: true, async listAgentsFor() { return { timedOut: true } } } })
  const oddAnswer = await odd.liveStageChildren({ id: 'T-1', ownerSession: 'root' }, 'tester')
  assert.equal(oddAnswer.rows, null)
  const rootless = await service.liveStageChildren({ id: 'T-1', ownerSession: '' }, 'tester')
  assert.equal(rootless.rows, null, 'a card with no owning Session cannot be attributed')
})

await check('T-261 failing deliveries are retried with a capped backoff and end in delivery-failed', async () => {
  let now = AT
  const board = testerBoard({ test: LOST_ROUND })
  const rig = createRig({
    board,
    startThrows: true,
    clock: function () { return now },
    retryBaseMs: 1000,
    retryMaxMs: 4000,
    retryMaxAttempts: 3,
  })
  const first = await rig.coordinator.reconcile('tester', taskOf(rig.board), 'brief', ensureOpts)
  assert.equal(first.ok, false, JSON.stringify(first))
  assert.equal(first.action, 'delivery-failed')
  assert.equal(first.code, 'spawn-refused')
  assert.equal(first.attempt, 1)
  assert.equal(rig.waits[rig.waits.length - 1].reason, 'delivery-failed')
  assert.match(rig.waits[rig.waits.length - 1].detail, /spawn-refused/)
  assert.match(rig.waits[rig.waits.length - 1].detail, /attempt 1\/3/)
  assert.equal(startCount(rig.service), 1)

  // A repeated tick inside the window is a no-op: no second spawn.
  const backedOff = await rig.coordinator.reconcile('tester', taskOf(rig.board), 'brief', ensureOpts)
  assert.equal(backedOff.ok, true, JSON.stringify(backedOff))
  assert.equal(backedOff.action, 'backoff')
  assert.equal(startCount(rig.service), 1, 'the backoff window was ignored')

  for (let round = 2; round <= 3; round += 1) {
    now += 5000
    const retried = await rig.coordinator.reconcile('tester', taskOf(rig.board), 'brief', ensureOpts)
    assert.equal(retried.ok, false, JSON.stringify(retried))
    assert.equal(retried.attempt, round)
    assert.equal(startCount(rig.service), round)
  }
  const exhausted = await rig.coordinator.reconcile('tester', taskOf(rig.board), 'brief', ensureOpts)
  assert.equal(exhausted.action, 'retry-exhausted', JSON.stringify(exhausted))
  assert.equal(startCount(rig.service), 3, 'the exhausted round kept spawning')
})

await check('T-261 a repaired round is a no-op on the next tick: no spawn, no delivery rewrite', async () => {
  const board = testerBoard({ test: LOST_ROUND })
  const rig = createRig({ board })
  const first = await rig.coordinator.reconcile('tester', taskOf(rig.board), 'brief', ensureOpts)
  assert.equal(first.action, 'spawned')
  const deliveriesAfterFirst = rig.deliveries.length
  const second = await rig.coordinator.reconcile('tester', taskOf(rig.board), 'brief', ensureOpts)
  assert.equal(second.ok, true, JSON.stringify(second))
  assert.equal(second.action, 'live', JSON.stringify(second))
  assert.equal(startCount(rig.service), 1, 'a repeated tick started another tester')
  assert.equal(rig.deliveries.length, deliveriesAfterFirst, 'a repeated tick rewrote the delivery')
})

await check('T-261 concurrent reconciles make exactly ONE delivery', async () => {
  const board = testerBoard({ test: LOST_ROUND })
  const rig = createRig({ board })
  const results = await Promise.all([
    rig.coordinator.reconcile('tester', taskOf(rig.board), 'brief', ensureOpts),
    rig.coordinator.reconcile('tester', taskOf(rig.board), 'brief', ensureOpts),
  ])
  assert.equal(results.every(function (result) { return result.ok === true }), true, JSON.stringify(results))
  assert.equal(startCount(rig.service), 1, 'starts: ' + JSON.stringify(rig.service.calls))
  assert.equal(rig.service.live.size, 1)
  const delivered = deliveredOf(taskOf(rig.board).test)
  assert.equal(delivered.id, results[0].agentId === undefined ? results[1].agentId : results[0].agentId)
  assert.equal(delivered.generation, 3)
})

// ── T-261: the real sweep repairs orphan test rounds ────────────────────────
// The API-level checks drive autoMergePending (what the host runs at boot and on
// every tick) against a seeded board, so adoption/delivery/idempotency are proved
// through the real paths rather than the coordinator alone.
function writeSeededBoard(fs, text) {
  fs.dirs.add(PROJECT)
  fs.dirs.add(PROJECT + '/.git')
  fs.dirs.add(PROJECT + '/.agents')
  fs.files.set(boardPath(PROJECT), { text: text, version: 'seed-' + String(Math.random()) })
}
function seededRig(options) {
  const opts = options === undefined ? {} : options
  const rig = createApiRig({ now: opts.now, taskAgents: opts.taskAgents })
  writeSeededBoard(rig.fs, JSON.stringify({ version: 2, seq: 9, dispatch: { state: 'paused' }, tasks: opts.tasks }))
  // A rig may need its own host bound (the T-261 review's timed-out catalog probe).
  if (opts.apiOptions !== undefined && opts.apiOptions !== null) {
    rig.api = createApi(
      rig.ctx,
      Object.assign({ state: rig.state, scheduler: rig.scheduler, git: rig.git, taskAgents: opts.taskAgents, now: opts.now }, opts.apiOptions),
    )
  }
  return rig
}
function rawCard(rig, id) {
  const board = JSON.parse(boardText(rig.fs, PROJECT))
  return board.tasks.filter(function (task) { return String(task.id) === String(id) })[0]
}
function rewriteCard(rig, id, mutate) {
  const board = JSON.parse(boardText(rig.fs, PROJECT))
  board.tasks = board.tasks.map(function (task) {
    if (String(task.id) !== String(id)) return task
    return mutate(Object.assign({}, task))
  })
  writeSeededBoard(rig.fs, JSON.stringify(board))
}

const ORPHAN_STAMP = '2026-11-20T00:00:00.000Z'
function testingCard(id, overrides) {
  return Object.assign(
    {
      id: id,
      title: 'orphan card ' + id,
      status: 'testing',
      kind: 'dev',
      target: 'main',
      base: 'a'.repeat(40),
      branch: 'task/' + id + '-1',
      commit: 'b'.repeat(40),
      worktree: PROJECT + '\\.worktrees\\' + id + '-1',
      ownerSession: 'session-lead',
      writeFiles: [],
      verify: { command: 'npm test', timeoutMs: 5000 },
      verification: { probes: [{ id: 'probe-a', command: 'node --test scripts/a.test.mjs' }] },
      review: { status: 'approved', attempt: 1 },
      test: { status: 'pending', attempt: 1, at: ORPHAN_STAMP, generation: 3, deliveredTo: null },
      // The candidate checkout approveReview builds: the tester brief names it.
      merge: { status: 'open', base: 'a'.repeat(40), head: 'c'.repeat(40), target: 'main', mergeCommit: 'c'.repeat(40), actualFiles: [] },
      history: [],
      createdAt: ORPHAN_STAMP,
      updatedAt: ORPHAN_STAMP,
    },
    overrides === undefined ? {} : overrides,
  )
}
const orphanAgents = function () {
  const agents = createFakeTaskAgents()
  agents.listAgentsFor = agents.listFor
  return agents
}

{
  const taskAgents = orphanAgents()
  // A tester started long ago still runs, but the card lost its deliveredTo.
  taskAgents.live.add('tester-T-960-1')
  const rig = seededRig({ tasks: [testingCard('T-960')], taskAgents })
  const sweep = await rig.api.autoMergePending(PROJECT)
  const after = rawCard(rig, 'T-960')
  check('T-261 the sweep adopts a live tester the board lost (no second tester)', () => {
    assert.equal(sweep.ok, true, JSON.stringify(sweep).slice(0, 700))
    assert.equal(taskAgents.calls.filter(function (call) { return call.kind === 'startTester' }).length, 0, 'a tester was started although one is live')
    assert.equal(taskAgents.calls.filter(function (call) { return call.kind === 'releaseTask' || call.kind === 'release' }).length, 0, 'the live tester was disposed')
    assert.equal(after.test.deliveredTo.id, 'tester-T-960-1', 'the tester was not adopted')
    assert.equal(after.test.deliveredTo.generation, 3, 'the adoption was not bound to the round generation')
    assert.equal(after.waitingReason, null)
    assert.deepEqual(sweep.orphans.recovered.map(function (entry) { return entry.action }), ['adopted'])
  })
  // Two more ticks change nothing: the same round is not adopted/spawned again.
  const again = await rig.api.autoMergePending(PROJECT)
  const still = rawCard(rig, 'T-960')
  check('T-261 a repaired round is idempotent across ticks', () => {
    assert.equal(again.ok, true, JSON.stringify(again).slice(0, 700))
    assert.equal(again.orphans.recovered.length, 0, JSON.stringify(again.orphans))
    assert.equal(still.test.deliveredTo.id, 'tester-T-960-1')
    assert.equal(taskAgents.calls.filter(function (call) { return call.kind === 'startTester' }).length, 0)
  })
  rig.scheduler.dispose()
}

{
  const taskAgents = orphanAgents()
  const rig = seededRig({ tasks: [testingCard('T-961')], taskAgents })
  const sweep = await rig.api.autoMergePending(PROJECT)
  const after = rawCard(rig, 'T-961')
  const starts = taskAgents.calls.filter(function (call) { return call.kind === 'startTester' })
  check('T-261 a lost delivery with NO live tester is delivered through the coordinator', () => {
    assert.equal(sweep.ok, true, JSON.stringify(sweep).slice(0, 700))
    assert.equal(starts.length, 1, 'startTester calls: ' + JSON.stringify(starts.map(function (call) { return call.agentId })))
    assert.equal(taskAgents.live.has(starts[0].agentId), true)
    assert.equal(after.test.deliveredTo.id, starts[0].agentId)
    assert.equal(after.test.deliveredTo.generation, 3)
    assert.equal(after.waitingReason, null, 'the delivery left its awaiting-tester marker behind')
  })
  const again = await rig.api.autoMergePending(PROJECT)
  check('T-261 a delivered round is not delivered twice by a later tick', () => {
    assert.equal(again.ok, true)
    assert.equal(taskAgents.calls.filter(function (call) { return call.kind === 'startTester' }).length, 1)
  })
  rig.scheduler.dispose()
}

{
  const taskAgents = orphanAgents()
  taskAgents.live.add('tester-T-962-1')
  const rig = seededRig({ tasks: [testingCard('T-962')], taskAgents })
  // A reset opened generation 4 and cleared the delivery while the old tester ran.
  rewriteCard(rig, 'T-962', function (task) {
    return Object.assign({}, task, { test: { status: 'pending', attempt: 2, at: ORPHAN_STAMP, generation: 4, deliveredTo: null } })
  })
  // Make the OLD tester a receipt of THIS process: the sweep that opened the
  // round is the one that started it, so a stale-generation child is detectable.
  await rig.api.reconcileStageRounds(PROJECT)
  const afterAdopt = rawCard(rig, 'T-962')
  check('T-261 the first pass adopts the live tester at the round generation', () => {
    assert.equal(afterAdopt.test.deliveredTo.id, 'tester-T-962-1')
    assert.equal(afterAdopt.test.deliveredTo.generation, 4)
    assert.equal(taskAgents.calls.filter(function (call) { return call.kind === 'startTester' }).length, 0)
  })
  rig.scheduler.dispose()
}

{
  // The generation a child was started under lives in the coordinator's receipt.
  // Drive the real coordinator through the API: start a tester via the sweep on a
  // round with no delivery, then move the round to a newer generation with a
  // cleared delivery and prove the OLD child is released, not adopted.
  const taskAgents = orphanAgents()
  const rig = seededRig({ tasks: [testingCard('T-963', { test: { status: 'pending', attempt: 1, at: ORPHAN_STAMP, generation: 3, deliveredTo: null } })], taskAgents })
  const firstSweep = await rig.api.autoMergePending(PROJECT)
  const startedId = rawCard(rig, 'T-963').test.deliveredTo.id
  rewriteCard(rig, 'T-963', function (task) {
    return Object.assign({}, task, { test: { status: 'pending', attempt: 2, at: ORPHAN_STAMP, generation: 4, deliveredTo: null } })
  })
  const secondSweep = await rig.api.autoMergePending(PROJECT)
  const after = rawCard(rig, 'T-963')
  check('T-261 a child of an older generation is superseded and released, never adopted', () => {
    assert.equal(firstSweep.ok, true, JSON.stringify(firstSweep).slice(0, 700))
    assert.equal(secondSweep.ok, true, JSON.stringify(secondSweep).slice(0, 700))
    assert.notEqual(after.test.deliveredTo.id, startedId, 'the older generation child was adopted')
    assert.equal(after.test.deliveredTo.generation, 4)
    assert.equal(taskAgents.live.has(startedId), false, 'the older generation child is still live')
    assert.equal(taskAgents.calls.filter(function (call) { return call.kind === 'startTester' }).length, 2)
    assert.equal(after.test.deliveredTo.id, taskAgents.calls.filter(function (call) { return call.kind === 'startTester' }).pop().agentId)
    const superseded = secondSweep.orphans.superseded.filter(function (entry) { return entry.id === 'T-963' })
    assert.deepEqual(
      superseded.map(function (entry) { return [entry.reason, entry.released] }),
      [['stale-generation', true]],
      JSON.stringify(superseded),
    )
  })
  rig.scheduler.dispose()
}

{
  // A failed delivery writes the readable failure ON the card and backs off.
  let now = Date.parse('2026-11-20T00:00:00.000Z')
  const taskAgents = orphanAgents()
  taskAgents.startTester = async function (task, prompt) {
    taskAgents.calls.push({ kind: 'startTester', taskId: String(task.id), agentId: null, text: prompt })
    throw new Error('no tester runtime in this profile')
  }
  const rig = seededRig({ tasks: [testingCard('T-964')], taskAgents, now: function () { return now } })
  const sweep = await rig.api.autoMergePending(PROJECT)
  const after = rawCard(rig, 'T-964')
  const attemptsFirst = taskAgents.calls.filter(function (call) { return call.kind === 'startTester' }).length
  await rig.api.autoMergePending(PROJECT)
  const attemptsSecond = taskAgents.calls.filter(function (call) { return call.kind === 'startTester' }).length
  check('T-261 a failed delivery writes delivery-failed with its code and backs off', () => {
    assert.equal(sweep.ok, true, JSON.stringify(sweep).slice(0, 700))
    assert.equal(after.test.deliveredTo, null, 'a tester was recorded although none started')
    assert.equal(after.waitingReason, 'delivery-failed')
    assert.match(String(after.waitingDetail), /attempt 1\//)
    assert.match(String(after.waitingDetail), /spawn-failed|no tester runtime/)
    assert.equal(attemptsFirst, 1)
    assert.equal(attemptsSecond, 1, 'the backoff window was ignored by the next tick')
    assert.equal(sweep.orphans.failed.length, 1, JSON.stringify(sweep.orphans.failed))
  })
  now += 3600 * 1000
  const later = await rig.api.autoMergePending(PROJECT)
  check('T-261 the backed-off repair retries after the window', () => {
    assert.equal(later.ok, true)
    assert.equal(taskAgents.calls.filter(function (call) { return call.kind === 'startTester' }).length, 2)
    assert.equal(rawCard(rig, 'T-964').waitingReason, 'delivery-failed')
  })
  rig.scheduler.dispose()
}

{
  // Concurrent sweeps share ONE orphan flight: one tester, one delivery.
  const taskAgents = orphanAgents()
  const rig = seededRig({ tasks: [testingCard('T-965')], taskAgents })
  const sweeps = await Promise.all([rig.api.autoMergePending(PROJECT), rig.api.autoMergePending(PROJECT)])
  const starts = taskAgents.calls.filter(function (call) { return call.kind === 'startTester' })
  check('T-261 two concurrent sweeps still deliver exactly ONE tester', () => {
    assert.equal(sweeps.every(function (sweep) { return sweep.ok === true }), true, JSON.stringify(sweeps).slice(0, 900))
    assert.equal(starts.length, 1, 'startTester calls: ' + JSON.stringify(starts.map(function (call) { return call.agentId })))
    assert.equal(rawCard(rig, 'T-965').test.deliveredTo.id, starts[0].agentId)
    assert.equal(rawCard(rig, 'T-965').test.deliveredTo.generation, 3)
  })
  rig.scheduler.dispose()
}

{
  // The recorded tester terminated: the append-only catalog still carries its row
  // as activity:'inactive'. The sweep must clear the dead record and deliver the
  // round's OWN generation again.
  const taskAgents = orphanAgents()
  taskAgents.listFor = async function (rootId) {
    return [{ kind: 'child', id: 'tester-T-966-1', name: 'tester-T-966-1', activity: 'inactive', parentId: rootId }]
  }
  const rig = seededRig({
    tasks: [
      testingCard('T-966', {
        test: { status: 'pending', attempt: 2, at: ORPHAN_STAMP, generation: 4, deliveredTo: { name: 'tester-t-966-1', id: 'tester-T-966-1', at: ORPHAN_STAMP, generation: 4 } },
      }),
    ],
    taskAgents,
  })
  const sweep = await rig.api.autoMergePending(PROJECT)
  const after = rawCard(rig, 'T-966')
  const starts = taskAgents.calls.filter(function (call) { return call.kind === 'startTester' })
  check('T-261 a recorded delivery that terminated is cleared and replaced by the sweep', () => {
    assert.equal(sweep.ok, true, JSON.stringify(sweep).slice(0, 800))
    assert.equal(starts.length, 1, 'startTester calls: ' + JSON.stringify(starts.map(function (call) { return call.agentId })))
    assert.equal(after.test.deliveredTo.id, starts[0].agentId, 'the dead delivery was not replaced')
    assert.equal(after.test.deliveredTo.generation, 4, 'the replacement did not take the round generation')
    assert.deepEqual(sweep.orphans.superseded.map(function (entry) { return entry.reason }), ['delivery-terminated'])
  })
  rig.scheduler.dispose()
}

{
  // No candidate checkout: the round is repaired but never handed to a tester that
  // has no tree to test.
  const taskAgents = orphanAgents()
  const rig = seededRig({ tasks: [testingCard('T-967', { merge: null })], taskAgents })
  const sweep = await rig.api.autoMergePending(PROJECT)
  const after = rawCard(rig, 'T-967')
  check('T-261 a round with no candidate checkout waits instead of spawning a tester', () => {
    assert.equal(sweep.ok, true, JSON.stringify(sweep).slice(0, 800))
    assert.equal(taskAgents.calls.filter(function (call) { return call.kind === 'startTester' }).length, 0, 'a tester was started with no candidate to test')
    assert.equal(after.test.deliveredTo, null)
    assert.equal(after.waitingReason, 'awaiting-tester')
    assert.deepEqual(sweep.orphans.failed.map(function (entry) { return entry.code }), ['no-candidate-checkout'])
  })
  rig.scheduler.dispose()
}

{
  // T-261 review (blocking 1): the REAL bounded adapter. After a reload the handle
  // map cannot name a child this process did not start (it answers false), and a
  // failed catalog read must NOT be read as termination.
  const taskAgents = orphanAgents()
  taskAgents.taskAgentsFor = function () {
    return { handleFor: function () { return null } }
  }
  taskAgents.listFor = async function () {
    throw new Error('catalog unavailable')
  }
  const rig = seededRig({
    tasks: [
      testingCard('T-968', {
        test: { status: 'pending', attempt: 2, at: ORPHAN_STAMP, generation: 4, deliveredTo: { name: 'tester-t-968-1', id: 'tester-T-968-1', at: ORPHAN_STAMP, generation: 4 } },
      }),
    ],
    taskAgents,
  })
  const sweep = await rig.api.autoMergePending(PROJECT)
  const after = rawCard(rig, 'T-968')
  check('T-261 a failed catalog read plus a missing handle never clears a delivered tester', () => {
    assert.equal(sweep.ok, true, JSON.stringify(sweep).slice(0, 800))
    assert.equal(taskAgents.calls.filter(function (call) { return call.kind === 'startTester' }).length, 0, 'a second tester was started')
    assert.equal(after.test.deliveredTo.id, 'tester-T-968-1', 'the live delivery was cleared without proof')
    assert.equal(after.waitingReason, 'awaiting-tester')
    assert.deepEqual(sweep.orphans.superseded, [], 'a failed read was reported as a superseded child')
    assert.deepEqual(sweep.orphans.failed, [])
  })
  rig.scheduler.dispose()
}

{
  // T-261 review (blocking 1): the TIMED-OUT variant of the same shape, through
  // the production bound (api.mjs boundedAgentRowsFor).
  const taskAgents = orphanAgents()
  taskAgents.taskAgentsFor = function () {
    return { handleFor: function () { return null } }
  }
  taskAgents.listFor = function () {
    return new Promise(function () {})
  }
  const rig = seededRig({
    tasks: [
      testingCard('T-968', {
        test: { status: 'pending', attempt: 2, at: ORPHAN_STAMP, generation: 4, deliveredTo: { name: 'tester-t-968-1', id: 'tester-T-968-1', at: ORPHAN_STAMP, generation: 4 } },
      }),
    ],
    taskAgents,
    apiOptions: { agentListTimeoutMs: 25 },
  })
  const sweep = await rig.api.autoMergePending(PROJECT)
  const after = rawCard(rig, 'T-968')
  check('T-261 a timed-out catalog read never clears a delivered tester', () => {
    assert.equal(sweep.ok, true, JSON.stringify(sweep).slice(0, 800))
    assert.equal(taskAgents.calls.filter(function (call) { return call.kind === 'startTester' }).length, 0, 'a second tester was started behind a hung catalog')
    assert.equal(after.test.deliveredTo.id, 'tester-T-968-1')
    assert.equal(after.waitingReason, 'awaiting-tester')
    assert.deepEqual(sweep.orphans.superseded, [])
  })
  rig.scheduler.dispose()
}

{
  // T-261 review (blocking 2): an old-generation child that cannot be disposed
  // blocks the delivery and the sweep reports released:false.
  const taskAgents = orphanAgents()
  const rig = seededRig({ tasks: [testingCard('T-969')], taskAgents })
  await rig.api.autoMergePending(PROJECT)
  const startedId = rawCard(rig, 'T-969').test.deliveredTo.id
  taskAgents.release = async function (agentId) {
    taskAgents.calls.push({ kind: 'release', agentId: agentId })
    return false
  }
  rewriteCard(rig, 'T-969', function (task) {
    return Object.assign({}, task, { test: { status: 'pending', attempt: 2, at: ORPHAN_STAMP, generation: 4, deliveredTo: null } })
  })
  const secondSweep = await rig.api.autoMergePending(PROJECT)
  const after = rawCard(rig, 'T-969')
  check('T-261 an undisposable superseded tester blocks the new delivery and is reported', () => {
    assert.equal(secondSweep.ok, true, JSON.stringify(secondSweep).slice(0, 800))
    assert.equal(taskAgents.calls.filter(function (call) { return call.kind === 'startTester' }).length, 1, 'a second tester was started behind an undisposable one')
    assert.equal(taskAgents.live.has(startedId), true)
    assert.equal(after.test.deliveredTo, null, 'a delivery was recorded while the old child still runs')
    assert.equal(after.waitingReason, 'delivery-failed')
    const failed = secondSweep.orphans.failed.filter(function (entry) { return entry.id === 'T-969' })
    assert.deepEqual(failed.map(function (entry) { return entry.code }), ['superseded-child-still-live'])
    const superseded = secondSweep.orphans.superseded.filter(function (entry) { return entry.id === 'T-969' })
    assert.deepEqual(superseded.map(function (entry) { return [entry.agentId, entry.released] }), [[startedId, false]], JSON.stringify(superseded))
  })
  rig.scheduler.dispose()
}

{
  // T-261 review round 2 (blocking): a sweep that JOINS an in-flight orphan flight
  // must not start a child for a card the flight examined but refused to race. The
  // leader leaves the card pending with no delivery + awaiting-tester; the joiner's
  // recoverWaiting used to start a tester behind the live child.
  const taskAgents = orphanAgents()
  taskAgents.live.add('tester-T-970-1')
  let releaseFirstRead = null
  let reads = 0
  taskAgents.listFor = function () {
    reads += 1
    if (reads === 1) {
      return new Promise(function (_resolve, reject) {
        releaseFirstRead = function () {
          reject(new Error('catalog unavailable'))
        }
      })
    }
    return Promise.reject(new Error('catalog unavailable'))
  }
  taskAgents.listAgentsFor = taskAgents.listFor
  const rig = seededRig({ tasks: [testingCard('T-970')], taskAgents })
  const first = rig.api.autoMergePending(PROJECT)
  const second = rig.api.autoMergePending(PROJECT)
  // Both sweeps reach the orphan pass; the first holds the catalog read and the
  // second joins its flight. Releasing then makes the read fail ("cannot tell").
  await new Promise(function (resolve) { setTimeout(resolve, 30) })
  assert.equal(typeof releaseFirstRead, 'function', 'the first sweep never reached the catalog read')
  releaseFirstRead()
  const sweeps = await Promise.all([first, second])
  const after = rawCard(rig, 'T-970')
  check('T-261 a sweep joining an orphan flight never starts a child the flight left waiting', () => {
    assert.equal(sweeps.every(function (sweep) { return sweep.ok === true }), true, JSON.stringify(sweeps).slice(0, 900))
    assert.equal(reads, 1, 'the second sweep did not join the first flight (catalog reads: ' + String(reads) + ')')
    assert.equal(taskAgents.calls.filter(function (call) { return call.kind === 'startTester' }).length, 0, 'the joining sweep started a second tester')
    assert.equal(after.test.deliveredTo, null, 'the joining sweep recorded a tester')
    assert.equal(after.waitingReason, 'awaiting-tester')
    assert.equal(taskAgents.live.has('tester-T-970-1'), true, 'the existing live child was touched')
  })
  rig.scheduler.dispose()
}

const failed = checks.filter(function (row) { return !row.ok })
for (const row of checks) {
  console.log((row.ok ? 'PASS' : 'FAIL') + '  ' + row.name + (row.ok ? '' : '\n  ' + String(row.error && row.error.stack ? row.error.stack : row.error)))
}
console.log(String(checks.length - failed.length) + '/' + String(checks.length) + ' checks passed')
process.exit(failed.length === 0 ? 0 : 1)
