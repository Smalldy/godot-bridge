/**
 * StageCoordinator — the ONE authority that starts a reviewer/tester child.
 *
 * T-223: the incident this replaces. Reviewer/tester starts used to live in six
 * independent call sites (submit, approveReview, refreshMerge, the merge retest,
 * recoverWaiting, takeover/replace), and each one followed the same two steps:
 * "read the board → start a child → record deliveredTo". Two of them could run
 * inside the same sweep (or the same merge-queue turn): both read a pending round
 * with no deliveredTo, both spawned, and the last write overwrote the first
 * child. The card ended up with TWO live testers and only one of them recorded.
 *
 * A mutex around "start + record" would not have been enough. The round has to be
 * re-read INSIDE the serialised section (the state another turn already wrote is
 * the only truth), an existing delivery has to be REUSED instead of replaced, and
 * the delivery has to be recorded BEFORE the section releases, or the next writer
 * repeats the same race. That is what this module owns:
 *
 *   ensure(kind, task, brief, extra)     the ONLY public entry
 *
 * Semantics of ensure (all of it inside one per-root/task/kind queue turn):
 *   1. Re-read the authoritative board and the card.
 *   2. No open round / verdict already landed (passed/approved/changes-requested/
 *      failed) → skip; never spawn for a closed round.
 *   3. The round is pending and already names a deliveredTo child that this
 *      process can confirm (its own in-process registration, or a live local
 *      handle) → reuse it; never dispose and never spawn a second one.
 *   4. The round is pending and names a deliveredTo this process cannot confirm
 *      (plugin reload, a delivery from another process) → needs-reconciliation.
 *      No spawn: an unprovable child is not a reason to race a second one. The
 *      caller that CAN prove the round has no usable child (takeover/unblock/a
 *      stage replacement) resets the round first and calls ensure again.
 *   5. The round is pending with no deliveredTo → the caller that waits here
 *      really owns the spawn. stage-service.start() releases a leaked prior child
 *      of the same role first (T-204); the new delivery is then written with a
 *      generation BEFORE the queue releases. A write that lost the round (the
 *      round moved, a verdict landed, a newer generation was recorded) is
 *      refused; the child this turn started is disposed instead of left running
 *      unrecorded.
 *
 * T-259 adds the missing half of the identity: a TEST round carries a durable,
 * monotonic generation (schema.testGenerationOf), and the delivery is BOUND to
 * it. The reset paths (a drift retest, a replacement, a takeover) bump the
 * generation instead of blanket-clearing the delivery:
 *
 *   - the reset keeps the delivery of a child the coordinator can prove live.
 *     ensure then answers `reused` + `resent`: the SAME child receives the new
 *     candidate brief and its delivery is rebound to the new generation. No
 *     spawn, so a card is never worked by two testers;
 *   - a delivery the reset could prove gone is cleared before the reset lands and
 *     the round waits with `awaiting-tester` until this coordinator delivers the
 *     new generation's child;
 *   - a delivery write that lost the round (an older generation, a replaced
 *     round, a newer child) is refused by deliveryRefusal; the started child is
 *     disposed and the round gets the same readable waiting marker.
 *
 * probe(kind, task) exposes the same liveness tri-state to the host reset path,
 * which must decide "reuse" vs "replace" without guessing.
 *
 * T-261 adds the RECOVERY half. A round can still be left `pending` with no
 * delivery (a crash between a reset and its delivery, a board written by an older
 * plugin), or can name a child that terminated. reconcile(kind, task, brief,
 * extra) repairs that state on the host sweep before delivering:
 *
 *   - a live child of the card the board lost is ADOPTED: the delivery is
 *     recorded bound to the round's generation and the receipt registered, so no
 *     second child is started;
 *   - a child of an OLDER generation is never adopted: it is marked superseded,
 *     released, and the round's own generation is then delivered;
 *   - a recorded delivery whose child PROVED terminated (handle map gone, or the
 *     append-only catalog carries it as activity:'inactive') is cleared with the
 *     exact id it was read with, and the round is delivered again;
 *   - an unprovable child is left alone with an `awaiting-tester` wait — T-223's
 *     rule that an unconfirmed child is never raced still holds;
 *   - a failed repair/delivery writes `waitingReason=delivery-failed` with its
 *     typed code and is retried with a CAPPED exponential backoff. The last
 *     attempt leaves the readable failure on the card instead of looping.
 *
 * The repair never starts a child; ensure() remains the ONE start authority, and
 * reconcile() calls it only after the repair turn released the card's queue. A
 * repaired round is a no-op on the next tick, so an N-tick sweep can never stack
 * testers or board writes.
 *
 * The SPAWN decision never reads the agent tree. The tree is O(host) and was the
 * T-221 incident; for ensure(), "live" means a handle this process registered for
 * THIS delivery (or a live local handle the host facade can name). Nothing else is
 * treated as proof, so a card can wait but can never be double-spawned.
 *
 * T-261's reconciliation DOES ask the stage service for the card's own children
 * (name-attributed, host-bounded), because adopting a live child the board lost —
 * or clearing a delivery that proved terminated — is the only way to end the
 * T-223 "wait forever" state without racing a second tester. A tree answer never
 * starts a child on its own: the delivery still goes through ensure(), and an
 * unprovable child still waits.
 */

import { testGenerationOf } from './schema.mjs'

export const STAGE_KINDS = Object.freeze(['reviewer', 'tester'])

/**
 * T-261: the delivery retry policy of the orphan reconciler.
 *
 * A repair that fails writes `waitingReason=delivery-failed` with the typed code
 * and is retried with a capped exponential backoff — never in a tight loop. After
 * `maxAttempts` the round stops trying and keeps the readable failure ON the
 * card until the round's generation changes (a reset, a new review round) or a
 * person refreshes it. A NEW generation resets the attempt counter: it is a new
 * round, not a retry of the old one.
 */
export const STAGE_RETRY_DEFAULTS = Object.freeze({ baseMs: 5000, maxMs: 300000, maxAttempts: 6 })
/** T-261: how long a tree-confirmed live child is trusted without a fresh proof. */
export const STAGE_LIVE_CONFIRM_MS = 30 * 1000

const STAGE_STATUS = Object.freeze({ reviewer: 'reviewing', tester: 'testing' })
const RECORD_KEY = Object.freeze({ reviewer: 'review', tester: 'test' })

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function messageOf(error) {
  return error === null || error === undefined ? 'unknown error' : String((error && error.message) || error)
}

/** The board key a stage round lives under ("review" | "test"), or null. */
export function stageRecordKeyOf(kind) {
  return typeof kind === 'string' && Object.prototype.hasOwnProperty.call(RECORD_KEY, kind) ? RECORD_KEY[kind] : null
}

/** The card's round record for a stage kind, or null. */
export function stageRecordOf(task, kind) {
  const key = stageRecordKeyOf(kind)
  if (key === null || isObject(task) === false) return null
  const record = task[key]
  return isObject(record) ? record : null
}

/** The delivered child a round records, normalised, or null. */
export function deliveredOf(record) {
  if (isObject(record) === false) return null
  const delivered = record.deliveredTo
  if (isObject(delivered) === false) return null
  if (typeof delivered.id !== 'string' || delivered.id === '') return null
  return {
    id: delivered.id,
    name: typeof delivered.name === 'string' && delivered.name !== '' ? delivered.name : null,
    generation: Number.isFinite(delivered.generation) ? Math.floor(delivered.generation) : null,
    at: typeof delivered.at === 'string' && delivered.at !== '' ? delivered.at : null,
  }
}

/**
 * T-261: the waiting reasons the coordinator OWNS. A card carrying one of these
 * is still the reconciler's to repair; any other reason belongs to another gate
 * (candidate-stale, needs-rebase, file-lock, tester-unavailable, ...) and must
 * not be touched — that is what keeps the orphan pass from competing with the
 * merge worker or the dispatch gate.
 */
export const STAGE_WAITING_REASONS = Object.freeze(['awaiting-tester', 'delivery-failed'])

/**
 * T-261: is this TEST round an orphan the reconciler must look at? PURE.
 *
 * The T-259 shape (`pending` + no `deliveredTo` + no `waitingReason`) is what a
 * crash between the reset and the delivery leaves behind, and it used to render
 * as "未分配" forever. The second shape is a round that NAMES a delivery whose
 * child terminated; the liveness proof needs the runtime, so this detector only
 * reports that the round is worth reconciling and the reconciler decides.
 *
 * Answers null for every card another gate owns: the round is closed, the card
 * left testing, a merge-* block is recorded, or the waiting reason is not one of
 * the coordinator's own. A delivery is NEVER overridden here; only a card whose
 * delivery already proved gone reaches the repair.
 *
 * @returns {null | { taskId, generation, delivered, waitingReason, reason }}
 *   reason: 'no-delivery' | 'awaiting-tester' | 'delivery-failed' |
 *           'referenced-delivery'
 */
export function orphanTestRoundOf(task) {
  if (isObject(task) === false) return null
  if (String(task.status) !== 'testing') return null
  const record = stageRecordOf(task, 'tester')
  if (record === null || record.status !== 'pending') return null
  const waitingReason = typeof task.waitingReason === 'string' && task.waitingReason !== '' ? task.waitingReason : null
  if (waitingReason !== null && STAGE_WAITING_REASONS.indexOf(waitingReason) < 0) return null
  const merge = isObject(task.merge) ? task.merge : null
  // The merge worker owns a close request; a pending round can only belong to an
  // OPEN one. A conflict/failed/rejected request is a merge-* block, not this.
  if (merge !== null && merge.status !== 'open') return null
  const delivered = deliveredOf(record)
  const generation = testGenerationOf(record)
  const reason = delivered === null ? (waitingReason === null ? 'no-delivery' : waitingReason) : waitingReason === null ? 'referenced-delivery' : waitingReason
  return { taskId: String(task.id), generation: generation, delivered: delivered, waitingReason: waitingReason, reason: reason }
}

/**
 * Why a delivery write may NOT land, or null when it may. PURE, so the exact
 * rule can be unit-tested without a board.
 *
 * T-259: a TEST round owns a durable, monotonic generation (testGenerationOf).
 * The delivery is BOUND to that number:
 *   - a write from an OLDER generation is refused (`stale-generation`): it lost
 *     the round to a reset that already opened a newer one;
 *   - a write from a FUTURE generation is refused (`generation-ahead`): the round
 *     has not been reset to it, so a decision taken on a newer round must not
 *     bind this one;
 *   - at the round's own generation only the SAME child may (re)write its
 *     delivery; a different child would be a second tester behind one round
 *     (`delivery-conflict`). Re-recording the same child under the round's new
 *     generation is the "a live tester was reused after a reset" path.
 *
 * A legacy round with no generation keeps the original delivered-counter rule:
 * it cannot prove its own number, so the delivery already recorded is the truth.
 * `delivery.roundAt` additionally refuses a write decided on a round that was
 * replaced while the child was starting.
 */
export function deliveryRefusal(record, delivery) {
  if (isObject(record) === false) {
    return { code: 'stage-round-closed', message: 'the card has no stage round to deliver to' }
  }
  if (record.status !== 'pending') {
    return { code: 'stage-round-closed', message: 'the stage round already has a verdict (' + String(record.status) + '); a late child must not land on it' }
  }
  const roundAt = isObject(delivery) && typeof delivery.roundAt === 'string' && delivery.roundAt !== '' ? delivery.roundAt : null
  if (roundAt !== null && typeof record.at === 'string' && record.at !== '' && record.at !== roundAt) {
    return { code: 'stale-round', message: 'the stage round was replaced while the child was starting (round ' + String(record.at) + ' != ' + roundAt + ')' }
  }
  if (isObject(delivery) === false || typeof delivery.id !== 'string' || delivery.id === '') {
    return { code: 'invalid-delivery', message: 'a stage delivery needs the child id it records' }
  }
  const mine = Number.isFinite(delivery.generation) ? Math.floor(delivery.generation) : null
  const roundGeneration = testGenerationOf(record)
  const existing = deliveredOf(record)
  if (roundGeneration > 0) {
    if (mine === null || mine < roundGeneration) {
      return {
        code: 'stale-generation',
        message:
          'the stage round is at generation ' +
          String(roundGeneration) +
          '; generation ' +
          String(mine === null ? '(none)' : mine) +
          ' must not overwrite it',
      }
    }
    if (mine > roundGeneration) {
      return {
        code: 'generation-ahead',
        message: 'the stage round is only generation ' + String(roundGeneration) + '; generation ' + String(mine) + ' belongs to a newer round that this one has not become',
      }
    }
    if (existing !== null && existing.id !== delivery.id) {
      // T-259: a delivery bound to an OLDER generation is stale evidence, not the
      // owner of this generation. The reset that bumped the round may have kept
      // it for a child that was live then and is gone now; the new generation's
      // child (a different id, at the round's generation) may take the round.
      const existingGeneration = Number.isFinite(existing.generation) ? Math.floor(existing.generation) : null
      if (existingGeneration !== null && existingGeneration < roundGeneration) return null
      return { code: 'delivery-conflict', message: 'generation ' + String(mine) + ' already delivers to ' + existing.id + '; it cannot also deliver to ' + delivery.id }
    }
    return null
  }
  if (existing === null) return null
  // The same child re-recorded is idempotent (a retried write, not a replacement).
  if (existing.id === delivery.id) return null
  if (existing.generation === null) {
    // A legacy delivery has no generation, so no turn can prove it is newer.
    return { code: 'delivery-conflict', message: 'the round already delivers to ' + existing.id + '; a different child must not overwrite it' }
  }
  if (mine === null || existing.generation > mine) {
    return { code: 'stale-generation', message: 'a newer generation (' + String(existing.generation) + ') owns this round; generation ' + String(mine === null ? '(none)' : mine) + ' must not overwrite it' }
  }
  if (existing.generation === mine) {
    return { code: 'delivery-conflict', message: 'generation ' + String(mine) + ' already delivered to ' + existing.id + '; it cannot also deliver to ' + delivery.id }
  }
  return null
}

/**
 * Apply a stage delivery to a board snapshot. PURE: returns the next board or a
 * typed refusal, so state.apply can CAS it and a unit test can drive the exact
 * rule. Used by the API's delivery write (the coordinator's recordDelivery hook).
 */
export function applyStageDelivery(board, taskId, kind, delivery) {
  const key = stageRecordKeyOf(kind)
  if (key === null) return { ok: false, code: 'invalid-stage-kind', message: 'a stage kind must be one of ' + STAGE_KINDS.join(', ') }
  if (isObject(board) === false || Array.isArray(board.tasks) === false) {
    return { ok: false, code: 'invalid-board', message: 'a delivery needs a board with tasks' }
  }
  if (isObject(delivery) === false || typeof delivery.id !== 'string' || delivery.id === '') {
    return { ok: false, code: 'invalid-delivery', message: 'a stage delivery needs the child id it records' }
  }
  let found = false
  let refusal = null
  const tasks = board.tasks.map(function (task) {
    if (isObject(task) === false || String(task.id) !== String(taskId)) return task
    found = true
    const record = stageRecordOf(task, kind)
    refusal = deliveryRefusal(record, delivery)
    if (refusal !== null) return task
    const delivered = {
      name: typeof delivery.name === 'string' && delivery.name !== '' ? delivery.name : null,
      id: delivery.id,
      at: typeof delivery.at === 'string' && delivery.at !== '' ? delivery.at : null,
      generation: Number.isFinite(delivery.generation) ? Math.floor(delivery.generation) : null,
    }
    return Object.assign({}, task, { [key]: Object.assign({}, record, { deliveredTo: delivered }) })
  })
  if (found === false) return { ok: false, code: 'unknown-task', message: 'no task with id ' + String(taskId) }
  if (refusal !== null) return { ok: false, code: refusal.code, message: refusal.message }
  return { ok: true, board: Object.assign({}, board, { tasks: tasks }), events: [] }
}

/**
 * @param options - injected seams, so this module owns the decision and the host
 *   owns storage/agents:
 *   { stageService, readBoard, recordDelivery, localHandle?, releaseChild?,
 *     sendBrief?, noteWaiting?, clock? }
 *
 *   stageService    createStageService() result (startX/release/available)
 *   readBoard       async (projectPath) => { board } | { failure: {code,message} }
 *   recordDelivery  async (projectPath, taskId, kind, delivery) => { ok } | { ok:false, code, message }
 *   localHandle     (rootId, agentId) => true | false | null   (null = cannot tell)
 *   releaseChild    async (agentId) => boolean                 (rollback of our own spawn)
 *   sendBrief       async (task, kind, agentId, brief, extra) => true | { ok:false, message } | false
 *                   T-259: re-brief the SAME live child after a reset opened a
 *                   newer generation. Never a spawn.
 *   noteWaiting     async (projectPath, taskId, reason, detail) => anything
 *                   reason === null clears the coordinator's own marker. Writes
 *                   are best effort: a waiting marker must never fail an action.
 *   clearDelivery   async (projectPath, taskId, kind, expectedId) => { ok } |
 *                   { ok:false, code, message }   (T-261) removes a delivery whose
 *                   child PROVED terminated, guarded by the id the repair saw.
 *   liveConfirmMs   how long a tree-confirmed child is trusted (T-261)
 *   retryBaseMs / retryMaxMs / retryMaxAttempts
 *                   the bounded delivery backoff (T-261)
 *   clock           () => ms
 */
export function createStageCoordinator(options) {
  const opts = isObject(options) ? options : {}
  const stageService = opts.stageService === undefined ? null : opts.stageService
  const readBoard = typeof opts.readBoard === 'function' ? opts.readBoard : null
  const recordDelivery = typeof opts.recordDelivery === 'function' ? opts.recordDelivery : null
  const localHandle = typeof opts.localHandle === 'function' ? opts.localHandle : function () { return null }
  // T-259: a reset does not blank a live tester's delivery; the same child is
  // re-briefed for the new generation instead of a second one being started.
  const sendBrief = typeof opts.sendBrief === 'function' ? opts.sendBrief : null
  // T-259: the round's waiting marker ("awaiting-tester") is owned by whoever
  // tried to deliver. Best effort: a marker write never fails a start.
  const noteWaiting = typeof opts.noteWaiting === 'function' ? opts.noteWaiting : null
  const clock = typeof opts.clock === 'function' ? opts.clock : function () { return Date.now() }
  const releaseChild =
    typeof opts.releaseChild === 'function'
      ? opts.releaseChild
      : stageService !== null && typeof stageService.release === 'function'
        ? function (agentId) {
            return stageService.release(agentId)
          }
        : async function () {
            return false
          }
  // T-261: the one seam that removes a delivery whose child PROVED terminated.
  // Guarded by the delivered id: a delivery that landed meanwhile is left alone,
  // so a repair can never blank a newer child's record.
  const clearDelivery = typeof opts.clearDelivery === 'function' ? opts.clearDelivery : null
  // One queue and one generation counter per rootId + taskId + kind.
  const queues = new Map()
  const generations = new Map()
  // Children THIS process started and still owns. Deliberately ignorant of the
  // agent tree: "registered here" is the only liveness a spawn decision may use.
  const registry = new Map()
  // T-261: per rootId|taskId|kind, the failed repair attempt of ONE round
  // generation. A new generation resets it; a repeated tick inside the backoff
  // window is a no-op instead of another spawn.
  const retries = new Map()
  const retryBaseMs = Number.isFinite(opts.retryBaseMs) ? Math.max(1, Math.floor(opts.retryBaseMs)) : STAGE_RETRY_DEFAULTS.baseMs
  const retryMaxMs = Number.isFinite(opts.retryMaxMs) ? Math.max(retryBaseMs, Math.floor(opts.retryMaxMs)) : STAGE_RETRY_DEFAULTS.maxMs
  const retryMaxAttempts = Number.isFinite(opts.retryMaxAttempts) ? Math.max(1, Math.floor(opts.retryMaxAttempts)) : STAGE_RETRY_DEFAULTS.maxAttempts
  // A child the runtime tree confirmed live stays trusted this long without a
  // fresh proof; after it, the tree is asked again (a cancelled child never keeps
  // owning a round just because this process once saw it).
  const liveConfirmMs = Number.isFinite(opts.liveConfirmMs) ? Math.max(0, Math.floor(opts.liveConfirmMs)) : STAGE_LIVE_CONFIRM_MS

  function unavailable() {
    return { ok: false, code: 'agent-runtime-unavailable', message: 'no reviewer/tester runtime is attached' }
  }

  function queueKeyOf(task, kind) {
    const rootId = isObject(task) && typeof task.ownerSession === 'string' && task.ownerSession !== '' ? task.ownerSession : ''
    const taskId = isObject(task) && task.id !== undefined && task.id !== null ? String(task.id) : ''
    return rootId + '|' + taskId + '|' + kind
  }

  /**
   * Serialise one key. The returned promise is the work's own result; the queue
   * only chains the NEXT turn behind it (a failure does not poison the chain).
   */
  function serialise(key, work) {
    const previous = queues.get(key)
    const run = previous === undefined ? Promise.resolve().then(work) : previous.then(work, work)
    const settled = run.then(
      function () {},
      function () {},
    )
    queues.set(key, settled)
    settled.then(function () {
      if (queues.get(key) === settled) queues.delete(key)
    })
    return run
  }

  function registeredLive(agentId) {
    const entry = registry.get(String(agentId))
    return entry !== undefined && entry.released !== true
  }

  function handleConfirmed(rootId, agentId) {
    return handleState(rootId, agentId) === true
  }

  /** The tri-state handle answer: true (ours), false (gone/not ours), null (cannot tell). */
  function handleState(rootId, agentId) {
    try {
      const answer = localHandle(rootId, agentId)
      return answer === true ? true : answer === false ? false : null
    } catch (error) {
      return null
    }
  }

  /** Best-effort waiting marker; a marker write never fails the action. */
  async function noteWaitingBestEffort(projectPath, taskId, reason, detail) {
    if (noteWaiting === null) return false
    try {
      await noteWaiting(projectPath, taskId, reason, detail === undefined ? null : detail)
      return true
    } catch (error) {
      return false
    }
  }

  function findTask(board, taskId) {
    if (isObject(board) === false || Array.isArray(board.tasks) === false) return null
    const found = board.tasks.filter(function (task) {
      return isObject(task) && String(task.id) === String(taskId)
    })[0]
    return found === undefined ? null : found
  }

  // ── T-261: orphan test-round reconciler ────────────────────────────────
  //
  // The T-259 lifecycle assumes the reset that opened a round also delivered it.
  // A crash between the two, a board written by an older plugin, or a tester that
  // terminated without a verdict leaves the state the incident reported:
  // `test.status=pending`, no `deliveredTo`, no `waitingReason` — and the UI can
  // only say "未分配". This reconciler repairs that state on every host sweep:
  //
  //   - a recorded child this process can prove live still owns the round;
  //   - a live child the board lost (a card written by an older process, a reset
  //     that blanked the record while the child stayed alive) is ADOPTED: the
  //     delivery is recorded bound to the round's generation, no second child;
  //   - a live child of an OLDER generation is never adopted: it is marked
  //     superseded and released, and the round's own generation is delivered;
  //   - a recorded child that PROVED terminated is removed from the round and the
  //     round is delivered again;
  //   - anything the runtime cannot prove is left alone (T-223: an unprovable
  //     child is never raced) with a readable `awaiting-tester` wait;
  //   - a failed delivery writes `waitingReason=delivery-failed` with its typed
  //     code and is retried with a capped exponential backoff, never in a loop.
  //
  // The repair NEVER starts a child: repairNow() only records, adopts, releases or
  // clears. The actual delivery is ensure()'s job, called by reconcile() after the
  // card's queue turn released the repair — ensure stays the ONE start authority.

  /** Register (or refresh) a child this process can act on. */
  function registerChild(agentId, fields) {
    const id = String(agentId)
    const previous = registry.get(id)
    const entry = Object.assign(
      { agentId: id, rootId: '', taskId: '', kind: '', generation: null, registeredAt: clock(), released: false, adopted: false },
      previous === undefined ? {} : previous,
      fields === undefined ? {} : fields,
      { confirmedAt: clock() },
    )
    registry.set(id, entry)
    return entry
  }

  /** A registered child whose liveness proof is still inside its window. */
  function registeredRecentlyLive(agentId) {
    const entry = registry.get(String(agentId))
    if (entry === undefined || entry.released === true) return false
    const confirmedAt = Number.isFinite(entry.confirmedAt) ? entry.confirmedAt : entry.registeredAt
    return Number.isFinite(confirmedAt) && clock() - confirmedAt <= liveConfirmMs
  }

  function generationOfRegistered(agentId) {
    const entry = registry.get(String(agentId))
    if (entry === undefined || Number.isFinite(entry.generation) !== true) return 0
    return Math.floor(entry.generation)
  }

  function registrationTimeOf(agentId) {
    const entry = registry.get(String(agentId))
    return entry !== undefined && Number.isFinite(entry.registeredAt) ? entry.registeredAt : 0
  }

  /** The name-attributed rows of ONE card (including activity:'inactive' ones). */
  async function liveChildrenOf(task, kind) {
    if (stageService === null || typeof stageService.liveStageChildren !== 'function') {
      return { rows: null, code: 'agent-tree-unavailable' }
    }
    try {
      const answer = await stageService.liveStageChildren(task, kind)
      if (isObject(answer) !== true || answer.ok !== true || Array.isArray(answer.rows) !== true) {
        return { rows: null, code: isObject(answer) && typeof answer.code === 'string' ? answer.code : 'agent-tree-unavailable' }
      }
      return { rows: answer.rows }
    } catch (error) {
      return { rows: null, code: 'agent-tree-failed' }
    }
  }

  function liveRowsOf(answer) {
    return answer.rows.filter(function (row) {
      return isObject(row) && row.activity !== 'inactive'
    })
  }

  function matchingRowOf(answer, agentId) {
    const found = answer.rows.filter(function (row) {
      return isObject(row) && String(row.id) === String(agentId)
    })[0]
    return found === undefined ? null : found
  }

  /**
   * Release one child a repair decided is superseded; never throws.
   *
   * The receipt is dropped only when the child is really gone. A FAILED release
   * keeps it (with its old generation) on purpose: otherwise the next discovery
   * would see a live child with an unknown generation and ADOPT the very child it
   * could not dispose — binding a stale-generation tester to the new round.
   */
  async function releaseSupersededChild(agentId) {
    let released = false
    try {
      released = (await releaseChild(agentId)) === true
    } catch (error) {
      released = false
    }
    if (released === true) registry.delete(String(agentId))
    return released
  }

  /** Write a marker only when it changes, so a repeated tick stays a pure read. */
  async function writeWaitingMarker(projectPath, taskId, current, reason, detail) {
    const existing = isObject(current) && typeof current.waitingReason === 'string' && current.waitingReason !== '' ? current.waitingReason : null
    if (existing === reason) return false
    return noteWaitingBestEffort(projectPath, taskId, reason, detail)
  }

  /**
   * What this process can PROVE about the child a round recorded:
   *   live        a handle it owns, a recently tree-confirmed child, or a live row;
   *   terminated  the handle map says gone, or the catalog carries the child as
   *               activity:'inactive' (the append-only proof of disposal);
   *   unknown     nothing answers. Absence from a list is NOT proof — a facade
   *               that lists only running rows answers absence for a live child
   *               too, so an unprovable child is never raced with a second one.
   */
  async function proveDeliveredChild(rootId, delivered, task, kind) {
    // A recent confirmation — a handle this process owned, or a catalog row it
    // read — answers for the whole window. The handle map cannot name a child this
    // process did not start (a reload, another process), so asking it FIRST would
    // turn every tick into an O(tree) read and would read "no handle here" as
    // "gone" (T-261 review).
    if (registeredRecentlyLive(delivered.id)) return { state: 'live' }
    const handle = handleState(rootId, delivered.id)
    if (handle === true) {
      registerChild(delivered.id, { rootId: rootId, taskId: String(task.id), kind: kind, generation: delivered.generation, released: false })
      return { state: 'live' }
    }
    // Everything else is answered by the catalog when it can be read: a row (the
    // append-only catalog keeps disposed children as activity:'inactive') outranks
    // the handle map, which loses a live child's handle across a plugin reload.
    const answer = await liveChildrenOf(task, kind)
    if (answer.rows !== null) {
      const found = matchingRowOf(answer, delivered.id)
      if (found !== null && found.activity !== 'inactive') {
        registerChild(delivered.id, { rootId: rootId, taskId: String(task.id), kind: kind, generation: delivered.generation, released: false })
        return { state: 'live' }
      }
      // A row that says inactive, or a handle map that says gone on a root whose
      // COMPLETE catalog does not carry the child at all: both are disposal proof.
      if (found !== null || handle === false) return { state: 'terminated', reason: 'delivery-terminated' }
      // Absence alone is NOT proof: a facade that lists only running rows answers
      // absence for a live child too. Keep waiting (T-223).
      return { state: 'unknown', code: 'delivery-unconfirmed' }
    }
    // T-261 review: an UNREADABLE catalog (a timed-out or failed read, no runtime)
    // is never termination proof, whatever the handle map says. After a reload a
    // live child looks exactly like this, so the round waits instead of clearing.
    return { state: 'unknown', code: answer.code }
  }

  /**
   * One repair turn for an orphan round. Runs under the card's queue and NEVER
   * starts a child. Answers `deliver:true` when the round has no usable child and
   * ensure() must deliver one.
   */
  async function repairNow(key, kind, task, projectPath, taskId) {
    if (stageService === null) return unavailable()
    if (stageService.available === false) return unavailable()
    const read = await readBoard(projectPath)
    if (read === null || read === undefined || read.failure !== undefined) {
      const failed = read === null || read === undefined ? null : read.failure
      return {
        ok: false,
        code: failed !== null && failed !== undefined && typeof failed.code === 'string' ? failed.code : 'board-unreadable',
        message: 'the board could not be read for ' + taskId,
        taskId: taskId,
        kind: kind,
      }
    }
    const current = findTask(read.board, taskId)
    if (current === null) return { ok: true, action: 'skipped', code: 'unknown-task', deliver: false, taskId: taskId, kind: kind }
    const openStatus = STAGE_STATUS[kind]
    if (current.status !== openStatus) return { ok: true, action: 'skipped', code: 'not-in-stage', deliver: false, taskId: taskId, kind: kind }
    const record = stageRecordOf(current, kind)
    if (record === null) return { ok: true, action: 'skipped', code: 'no-round', deliver: false, taskId: taskId, kind: kind }
    if (record.status !== 'pending') return { ok: true, action: 'skipped', code: 'round-resolved', deliver: false, taskId: taskId, kind: kind }
    const roundGeneration = testGenerationOf(record)
    const rootId = typeof current.ownerSession === 'string' ? current.ownerSession : ''
    const superseded = []
    const delivered = deliveredOf(record)
    if (delivered !== null) {
      const proof = await proveDeliveredChild(rootId, delivered, current, kind)
      if (proof.state === 'live') {
        if (roundGeneration > 0 && (delivered.generation === null || delivered.generation < roundGeneration)) {
          // The child is alive but still bound to an older generation: ensure()
          // re-briefs the SAME child and rebinds its delivery (T-259), never a spawn.
          return { ok: true, action: 'rebind', deliver: true, agentId: delivered.id, generation: roundGeneration, superseded: superseded, taskId: taskId, kind: kind }
        }
        // The round has a confirmed live owner, so a marker an earlier failed
        // attempt left on the card is stale: it must not keep the row "waiting".
        if (isObject(current) && (current.waitingReason === 'awaiting-tester' || current.waitingReason === 'delivery-failed')) {
          await noteWaitingBestEffort(projectPath, taskId, null, null)
        }
        return { ok: true, action: 'live', deliver: false, agentId: delivered.id, generation: roundGeneration, superseded: superseded, taskId: taskId, kind: kind }
      }
      if (proof.state === 'unknown') {
        await writeWaitingMarker(
          projectPath,
          taskId,
          current,
          'awaiting-tester',
          'the recorded ' + kind + ' (' + delivered.id + ') could not be confirmed (' + String(proof.code === undefined ? 'unknown' : proof.code) + '); nothing was started behind it',
        )
        return {
          ok: true,
          action: 'needs-reconciliation',
          deliver: false,
          agentId: delivered.id,
          code: proof.code === undefined ? null : proof.code,
          generation: roundGeneration,
          superseded: superseded,
          taskId: taskId,
          kind: kind,
        }
      }
      // Proved terminated: the record is stale evidence, not the round's owner.
      if (clearDelivery === null) {
        await writeWaitingMarker(projectPath, taskId, current, 'awaiting-tester', 'the recorded ' + kind + ' (' + delivered.id + ') terminated but this coordinator cannot clear its delivery')
        return { ok: true, action: 'needs-reconciliation', deliver: false, code: 'clear-delivery-unwired', generation: roundGeneration, superseded: superseded, taskId: taskId, kind: kind }
      }
      let cleared = null
      try {
        cleared = await clearDelivery(projectPath, taskId, kind, delivered.id)
      } catch (error) {
        cleared = { ok: false, code: 'delivery-clear-failed', message: messageOf(error) }
      }
      if (isObject(cleared) !== true || cleared.ok !== true) {
        const code = isObject(cleared) && typeof cleared.code === 'string' ? cleared.code : 'delivery-clear-failed'
        if (code === 'delivery-moved' || code === 'stage-round-closed' || code === 'stale-round') {
          // A newer delivery landed (or the round closed) while the repair ran:
          // that state wins and there is nothing to repair here.
          return { ok: true, action: 'skipped', deliver: false, code: code, taskId: taskId, kind: kind }
        }
        return {
          ok: false,
          code: code,
          message: isObject(cleared) && typeof cleared.message === 'string' ? cleared.message : 'the terminated delivery could not be cleared',
          generation: roundGeneration,
          taskId: taskId,
          kind: kind,
        }
      }
      registry.delete(delivered.id)
      superseded.push({ agentId: delivered.id, reason: proof.reason === undefined || proof.reason === null ? 'delivery-terminated' : proof.reason })
    }
    // No usable delivery: adopt a live child the board lost, release a child of an
    // OLDER generation, or hand the round to ensure() when nothing is live.
    const answer = await liveChildrenOf(current, kind)
    if (answer.rows === null) {
      await writeWaitingMarker(
        projectPath,
        taskId,
        current,
        'awaiting-tester',
        'no live ' + kind + ' could be listed (' + String(answer.code === undefined ? 'agent-tree-unavailable' : answer.code) + '); the round waits instead of racing a second child',
      )
      return { ok: true, action: 'needs-reconciliation', deliver: false, code: answer.code === undefined ? null : answer.code, generation: roundGeneration, superseded: superseded, taskId: taskId, kind: kind }
    }
    const adoptable = []
    // T-261 review: a child that could not be disposed still runs. Starting (or
    // recording) another tester behind it is the T-197 double-child state, so the
    // repair fails with a readable wait instead of delivering.
    let blockedRelease = null
    function releaseBlock() {
      if (blockedRelease === null) return null
      return {
        ok: false,
        code: 'superseded-child-still-live',
        message: 'the superseded ' + kind + ' (' + blockedRelease + ') could not be released; no new child is started behind it',
        generation: roundGeneration,
        superseded: superseded,
        taskId: taskId,
        kind: kind,
      }
    }
    for (const row of liveRowsOf(answer)) {
      const knownGeneration = generationOfRegistered(row.id)
      if (roundGeneration > 0 && knownGeneration > 0 && knownGeneration < roundGeneration) {
        const released = await releaseSupersededChild(row.id)
        superseded.push({ agentId: row.id, reason: 'stale-generation', released: released })
        if (released !== true) blockedRelease = row.id
        continue
      }
      adoptable.push(row)
    }
    if (adoptable.length === 0) {
      const staleBlock = releaseBlock()
      if (staleBlock !== null) return staleBlock
    }
    if (adoptable.length > 0) {
      adoptable.sort(function (left, right) {
        const byGeneration = generationOfRegistered(right.id) - generationOfRegistered(left.id)
        return byGeneration !== 0 ? byGeneration : registrationTimeOf(right.id) - registrationTimeOf(left.id)
      })
      const chosen = adoptable[0]
      for (const row of adoptable.slice(1)) {
        // Two live testers behind one round is the state this task exists to end:
        // keep ONE (the round generation's own child, else the newest) and release
        // the rest.
        const released = await releaseSupersededChild(row.id)
        superseded.push({ agentId: row.id, reason: 'duplicate-live-tester', released: released })
        if (released !== true) blockedRelease = row.id
      }
      // A duplicate that is still live must not be left behind an adopted one.
      const duplicateBlock = releaseBlock()
      if (duplicateBlock !== null) return duplicateBlock
      const knownGeneration = generationOfRegistered(chosen.id)
      const generation = roundGeneration > 0 ? roundGeneration : knownGeneration > 0 ? knownGeneration : 0
      const delivery = {
        id: chosen.id,
        name: chosen.name,
        at: new Date(clock()).toISOString(),
        generation: generation > 0 ? generation : null,
        roundAt: typeof record.at === 'string' && record.at !== '' ? record.at : null,
      }
      let written = null
      try {
        written = await recordDelivery(projectPath, taskId, kind, delivery)
      } catch (error) {
        written = { ok: false, code: 'delivery-write-failed', message: messageOf(error) }
      }
      if (isObject(written) !== true || written.ok !== true) {
        const code = isObject(written) && typeof written.code === 'string' ? written.code : 'delivery-write-failed'
        registry.delete(chosen.id)
        if (code === 'delivery-conflict' || code === 'stale-generation' || code === 'generation-ahead' || code === 'stage-round-closed' || code === 'stale-round') {
          return { ok: true, action: 'skipped', deliver: false, code: code, generation: generation, superseded: superseded, taskId: taskId, kind: kind }
        }
        return {
          ok: false,
          code: code,
          message: isObject(written) && typeof written.message === 'string' ? written.message : 'the adopted delivery could not be recorded',
          generation: generation,
          taskId: taskId,
          kind: kind,
        }
      }
      registerChild(chosen.id, { rootId: rootId, taskId: taskId, kind: kind, generation: generation, released: false, adopted: true })
      if (roundGeneration === 0 && generation > 0) generations.set(key, generation)
      await noteWaitingBestEffort(projectPath, taskId, null, null)
      return {
        ok: true,
        action: 'adopted',
        deliver: false,
        agentId: chosen.id,
        name: chosen.name,
        generation: generation,
        superseded: superseded,
        taskId: taskId,
        kind: kind,
      }
    }
    const pendingGeneration = roundGeneration > 0 ? roundGeneration : generations.get(key) === undefined ? 0 : generations.get(key)
    await writeWaitingMarker(projectPath, taskId, current, 'awaiting-tester', 'no live ' + kind + ' owns the open ' + kind + ' round; the coordinator will deliver one')
    return { ok: true, action: 'deliver', deliver: true, generation: pendingGeneration, superseded: superseded, taskId: taskId, kind: kind }
  }

  function retryEntryOf(key, generation) {
    const entry = retries.get(key)
    if (entry === undefined) return null
    const entryGeneration = Number.isFinite(entry.generation) ? Math.floor(entry.generation) : 0
    const asked = Number.isFinite(generation) ? Math.floor(generation) : 0
    return entryGeneration === asked ? entry : null
  }

  /** Record a failed repair/delivery: typed marker on the card + bounded backoff. */
  async function recordDeliveryFailure(key, kind, taskId, result, generation, projectPath) {
    const gen = Number.isFinite(generation) ? Math.floor(generation) : 0
    const previous = retryEntryOf(key, gen)
    const attempt = (previous === null ? 0 : previous.attempts) + 1
    const exhausted = attempt >= retryMaxAttempts
    const delay = Math.min(retryMaxMs, retryBaseMs * Math.pow(2, Math.max(0, attempt - 1)))
    const nextAt = exhausted ? Number.POSITIVE_INFINITY : clock() + delay
    const code = isObject(result) && typeof result.code === 'string' && result.code !== '' ? result.code : 'delivery-failed'
    const reason = isObject(result) && typeof result.message === 'string' && result.message !== '' ? result.message : 'the ' + kind + ' round could not be delivered'
    retries.set(key, { attempts: attempt, nextAt: nextAt, code: code, generation: gen, kind: kind })
    const detail =
      'the ' + kind + ' round (generation ' + String(gen) + ') could not be delivered: ' + code + ' — ' + reason +
      ' [attempt ' + String(attempt) + '/' + String(retryMaxAttempts) +
      (exhausted ? ', retries exhausted; refresh the round or open a new one' : ', next retry after ' + String(delay) + 'ms') + ']'
    await noteWaitingBestEffort(projectPath, taskId, 'delivery-failed', detail)
    return {
      ok: false,
      action: 'delivery-failed',
      code: code,
      message: reason,
      taskId: taskId,
      kind: kind,
      attempt: attempt,
      attemptsLeft: exhausted ? 0 : retryMaxAttempts - attempt,
      nextRetryAt: exhausted ? null : new Date(nextAt).toISOString(),
      generation: gen,
      detail: detail,
      // The children a failed repair already touched (a release that did NOT
      // succeed keeps released:false, so the sweep can report it).
      superseded: Array.isArray(result.superseded) ? result.superseded : [],
    }
  }

  /**
   * T-261: repair ONE orphan round, then deliver it through ensure() when the
   * repair left nothing usable.
   *
   * Idempotent per round generation: a repaired board (adopted or delivered) is
   * a no-op on the next tick, a proven-live delivery is not touched, and a failed
   * delivery is retried only after its backoff — so an N-tick sweep cannot stack
   * testers or board writes. A new generation resets the backoff, because it is a
   * new round rather than a retry of the old one.
   */
  async function reconcile(kind, task, brief, extra) {
    if (STAGE_KINDS.indexOf(kind) < 0) {
      return { ok: false, code: 'invalid-stage-kind', message: 'reconcile needs a stage kind: ' + STAGE_KINDS.join(', ') }
    }
    const requested = isObject(extra) ? extra : {}
    const projectPath = typeof requested.projectPath === 'string' && requested.projectPath !== '' ? requested.projectPath : null
    const taskId = isObject(task) && task.id !== undefined && task.id !== null && String(task.id) !== '' ? String(task.id) : null
    if (projectPath === null) return { ok: false, code: 'missing-project', message: 'reconcile needs extra.projectPath to read the authoritative board' }
    if (taskId === null) return { ok: false, code: 'missing-task-id', message: 'reconcile needs a task with an id' }
    if (readBoard === null || recordDelivery === null) {
      return { ok: false, code: 'coordinator-unwired', message: 'the stage coordinator needs readBoard and recordDelivery' }
    }
    const key = queueKeyOf(task, kind)
    const hint = testGenerationOf(stageRecordOf(task, kind))
    const blocked = retryEntryOf(key, hint)
    if (blocked !== null && blocked.nextAt > clock()) {
      const exhausted = blocked.attempts >= retryMaxAttempts
      return {
        ok: true,
        action: exhausted ? 'retry-exhausted' : 'backoff',
        code: exhausted ? 'retry-exhausted' : 'retry-backoff',
        deliver: false,
        taskId: taskId,
        kind: kind,
        attempt: blocked.attempts,
        attemptsLeft: exhausted ? 0 : retryMaxAttempts - blocked.attempts,
        nextRetryAt: Number.isFinite(blocked.nextAt) ? new Date(blocked.nextAt).toISOString() : null,
        generation: blocked.generation,
        message: exhausted
          ? 'the ' + kind + ' delivery gave up after ' + String(blocked.attempts) + ' attempts; the card keeps its delivery-failed wait'
          : 'the ' + kind + ' delivery is backing off until ' + String(new Date(blocked.nextAt).toISOString()),
      }
    }
    const repair = await serialise(key, function () {
      return repairNow(key, kind, task, projectPath, taskId)
    })
    if (repair.ok !== true) {
      return await recordDeliveryFailure(key, kind, taskId, repair, repair.generation === undefined ? hint : repair.generation, projectPath)
    }
    if (repair.deliver !== true) {
      if (repair.action !== 'needs-reconciliation') retries.delete(key)
      return repair
    }
    if (requested.repairOnly === true) {
      // The caller cannot hand the round a usable candidate (no checkout to test),
      // so the repair stops after its bookkeeping. The round keeps its
      // awaiting-tester marker; starting a tester with no candidate would only
      // produce a child that cannot work.
      retries.delete(key)
      return Object.assign({}, repair, {
        deliver: false,
        action: 'awaiting-candidate',
        code: 'no-candidate-checkout',
        message: 'the round has no candidate checkout to test, so nothing was delivered',
      })
    }
    const delivered = await ensure(kind, task, brief, extra)
    if (delivered.ok === true) {
      retries.delete(key)
      // A repair that marked the round waiting must not leave the marker behind
      // when the delivery turn found a child anyway (a concurrent delivery it
      // reused) or found the round closed. A spawn/re-brief already cleared it;
      // these two answers did not touch the marker.
      if (delivered.action === 'skipped' || delivered.action === 'reused') {
        await noteWaitingBestEffort(projectPath, taskId, null, null)
      }
      return Object.assign({}, delivered, {
        superseded: repair.superseded === undefined ? [] : repair.superseded,
        generation: delivered.generation === undefined || delivered.generation === null ? repair.generation : delivered.generation,
      })
    }
    return await recordDeliveryFailure(key, kind, taskId, delivered, repair.generation, projectPath)
  }

  /**
   * T-259: re-brief the live child a reset KEPT and rebind its delivery to the
   * round's new generation.
   *
   * This is the "old tester is still live" branch: the reset did not blank the
   * delivery, so the child that owns the round simply receives the new candidate
   * brief. Nothing is spawned. A failed send or a refused rebind records the
   * round's waiting marker and starts NOTHING: the live child still owns the
   * round, so racing a second one is the one thing that must not happen.
   */
  async function rebriefLiveChild(key, kind, current, record, delivered, roundGeneration, brief, requested, projectPath, taskId) {
    let sent = null
    if (sendBrief === null) {
      sent = { ok: false, code: 'brief-send-unwired', message: 'the coordinator has no sendBrief seam to re-brief a live ' + kind }
    } else {
      try {
        const answer = await sendBrief(current, kind, delivered.id, brief, requested)
        sent = answer === true || answer === undefined || answer === null ? { ok: answer === true } : answer
      } catch (error) {
        sent = { ok: false, code: 'brief-send-failed', message: messageOf(error) }
      }
    }
    if (isObject(sent) === false || sent.ok !== true) {
      const reason = isObject(sent) && typeof sent.code === 'string' ? sent.code : 'brief-send-failed'
      const detail = isObject(sent) && typeof sent.message === 'string' ? sent.message : 'the child could not be re-briefed'
      await noteWaitingBestEffort(
        projectPath,
        taskId,
        'awaiting-tester',
        'the live ' + kind + ' (' + delivered.id + ') could not be re-briefed for generation ' + String(roundGeneration) + ': ' + detail,
      )
      return { ok: false, code: reason, message: detail, taskId: taskId, kind: kind, agentId: delivered.id, generation: roundGeneration }
    }
    const delivery = {
      id: delivered.id,
      name: delivered.name,
      at: new Date(clock()).toISOString(),
      generation: roundGeneration,
      roundAt: typeof record.at === 'string' && record.at !== '' ? record.at : null,
    }
    let written = null
    try {
      written = await recordDelivery(projectPath, taskId, kind, delivery)
    } catch (error) {
      written = { ok: false, code: 'delivery-write-failed', message: messageOf(error) }
    }
    if (written === null || written === undefined || written.ok !== true) {
      const reason = written !== null && written !== undefined && typeof written.code === 'string' ? written.code : 'delivery-write-failed'
      await noteWaitingBestEffort(
        projectPath,
        taskId,
        'awaiting-tester',
        'the re-briefed ' + kind + ' (' + delivered.id + ') could not be recorded on generation ' + String(roundGeneration) + ' (' + reason + ')',
      )
      return {
        ok: false,
        code: reason,
        message: 'the re-briefed ' + kind + ' (' + delivered.id + ') could not be recorded on generation ' + String(roundGeneration),
        taskId: taskId,
        kind: kind,
        agentId: delivered.id,
        generation: roundGeneration,
      }
    }
    generations.set(key, roundGeneration)
    // T-261: the same child is now BOUND to the new generation, so the receipt
    // must say so — otherwise a later reconcile would read it as a child of an
    // older generation and release a tester that is doing the current work.
    registerChild(delivered.id, {
      rootId: typeof current.ownerSession === 'string' ? current.ownerSession : '',
      taskId: taskId,
      kind: kind,
      generation: roundGeneration,
      released: false,
    })
    await noteWaitingBestEffort(projectPath, taskId, null, null)
    return {
      ok: true,
      action: 'reused',
      resent: true,
      agentId: delivered.id,
      name: delivered.name,
      generation: roundGeneration,
      deliveredAt: delivery.at,
      taskId: taskId,
      kind: kind,
      message:
        'the ' + kind + ' round moved to generation ' + String(roundGeneration) + '; re-briefed the live child (' + delivered.id + ') instead of starting a second one',
    }
  }

  /**
   * One queue turn. Everything below runs under the key's serialisation and the
   * delivery write is awaited before this returns (the queue releases after it).
   */
  async function ensureNow(key, kind, task, brief, requested, projectPath, taskId) {
    if (stageService === null) return unavailable()
    if (stageService.available === false) return unavailable()
    const read = await readBoard(projectPath)
    if (read === null || read === undefined || read.failure !== undefined) {
      const failed = read === null || read === undefined ? null : read.failure
      return {
        ok: false,
        code: failed !== null && failed !== undefined && typeof failed.code === 'string' ? failed.code : 'board-unreadable',
        message: 'the board could not be read for ' + taskId + ': ' + String(failed !== null && failed !== undefined ? failed.message : 'no answer'),
      }
    }
    const current = findTask(read.board, taskId)
    if (current === null) {
      return { ok: true, action: 'skipped', code: 'unknown-task', taskId: taskId, kind: kind, message: 'no task with id ' + taskId }
    }
    const openStatus = STAGE_STATUS[kind]
    if (current.status !== openStatus) {
      return { ok: true, action: 'skipped', code: 'not-in-stage', taskId: taskId, kind: kind, status: current.status, message: taskId + ' is ' + String(current.status) + ', not ' + openStatus }
    }
    const record = stageRecordOf(current, kind)
    if (record === null) {
      return { ok: true, action: 'skipped', code: 'no-round', taskId: taskId, kind: kind, message: taskId + ' has no ' + kind + ' round' }
    }
    if (record.status !== 'pending') {
      // "This generation already passed/approved" is exactly a closed record: a
      // verdict is never re-run and never re-spawned.
      return { ok: true, action: 'skipped', code: 'round-resolved', taskId: taskId, kind: kind, status: record.status, message: 'the ' + kind + ' round is already ' + String(record.status) }
    }
    const roundGeneration = testGenerationOf(record)
    const delivered = deliveredOf(record)
    if (delivered !== null) {
      if (delivered.generation !== null) {
        const known = generations.get(key) === undefined ? 0 : generations.get(key)
        if (delivered.generation > known) generations.set(key, delivered.generation)
      }
      const rootId = typeof current.ownerSession === 'string' ? current.ownerSession : ''
      // T-259: the facade's own handle answer is the truth when it has one — a
      // child released by a verdict (outside this coordinator) must not be
      // "reused" from a stale spawn receipt. The registry is only the fallback
      // for a facade that cannot answer at all.
      const handle = handleState(rootId, delivered.id)
      if (handle === true || (handle === null && registeredLive(delivered.id))) {
        // T-261: refresh the receipt so a later reconcile trusts this proof for
        // its window instead of paying for the agent tree again.
        registerChild(delivered.id, {
          rootId: rootId,
          taskId: taskId,
          kind: kind,
          generation: delivered.generation,
          released: false,
        })
        // T-259: the round moved to a newer generation while this child stayed
        // alive. A reset deliberately KEEPS a live child's delivery instead of
        // blanking it, so the SAME child is re-briefed for the new candidate —
        // never a second one started behind it. The rebind records the round's
        // new generation, which is what refuses every older write from then on.
        const staleBrief = roundGeneration > 0 && (delivered.generation === null || delivered.generation < roundGeneration)
        if (staleBrief) {
          return await rebriefLiveChild(key, kind, current, record, delivered, roundGeneration, brief, requested, projectPath, taskId)
        }
        return {
          ok: true,
          action: 'reused',
          resent: false,
          agentId: delivered.id,
          name: delivered.name,
          generation: roundGeneration > 0 ? roundGeneration : delivered.generation,
          taskId: taskId,
          kind: kind,
          message: 'the round already owns a live ' + kind + ' (' + delivered.id + '); reusing it',
        }
      }
      // T-259: a delivery from an OLDER generation that this process cannot
      // confirm is not the owner of the current round. It was kept by a reset for
      // a child that was live then; a re-brief that failed (or a child that died
      // afterwards) must not wedge the round forever. Start the round
      // generation's child instead — the delivery refusal replaces the stale
      // record, and a child that is still alive keeps its own turn.
      const deliveredGeneration = delivered.generation === null ? 0 : delivered.generation
      if (roundGeneration > 0 && deliveredGeneration < roundGeneration) {
        // Fall through to the spawn path below.
      } else {
        return {
          ok: true,
          action: 'needs-reconciliation',
          agentId: delivered.id,
          name: delivered.name,
          generation: delivered.generation,
          taskId: taskId,
          kind: kind,
          message:
            'the round records ' +
          delivered.id +
          ' as its ' +
          kind +
          ', but this process cannot confirm that child (no local handle). Nothing was started: a second ' +
          kind +
          ' must not race an unconfirmed one.',
        }
      }
    }
    // No delivered child in the authoritative round: this turn owns the spawn.
    // T-259: a test round's durable generation IS the identity of its delivery,
    // so a spawned child is bound to it. A legacy round (generation 0) keeps the
    // in-process counter the T-223 code used.
    const knownGeneration = generations.get(key) === undefined ? 0 : generations.get(key)
    const generation = roundGeneration > 0 ? roundGeneration : knownGeneration + 1
    if (roundGeneration === 0) generations.set(key, generation)
    const startedAt = clock()
    const spawnExtra =
      isObject(requested) && typeof requested.cwd === 'string' && requested.cwd.trim() !== '' ? { cwd: requested.cwd.trim() } : undefined
    let started = null
    try {
      started =
        kind === 'reviewer' ? await stageService.startReviewer(current, brief, spawnExtra) : await stageService.startTester(current, brief, spawnExtra)
    } catch (error) {
      return {
        ok: false,
        code: typeof error === 'object' && error !== null && typeof error.code === 'string' ? error.code : 'spawn-failed',
        message: 'could not start a ' + kind + ' for ' + taskId + ': ' + messageOf(error),
        taskId: taskId,
        kind: kind,
      }
    }
    if (started === null || started === undefined || started.ok !== true) {
      return {
        ok: false,
        code: started !== null && started !== undefined && typeof started.code === 'string' ? started.code : 'spawn-failed',
        message: 'could not start a ' + kind + ' for ' + taskId + ': ' + String(started !== null && started !== undefined && started.message !== undefined ? started.message : 'no child was started'),
        taskId: taskId,
        kind: kind,
      }
    }
    const agentId = started.agentId === undefined || started.agentId === null ? '' : String(started.agentId)
    if (agentId === '') {
      // A spawn that cannot name its child cannot be recorded or disposed: it is
      // not a start the round can own, so it must not be treated as one.
      return { ok: false, code: 'spawn-failed', message: 'the ' + kind + ' service answered ok without a child id for ' + taskId, taskId: taskId, kind: kind }
    }
    const name = typeof started.name === 'string' && started.name !== '' ? started.name : null
    registerChild(agentId, {
      rootId: typeof current.ownerSession === 'string' ? current.ownerSession : '',
      taskId: taskId,
      kind: kind,
      generation: generation,
      registeredAt: startedAt,
      released: false,
    })
    const delivery = {
      id: agentId,
      name: name,
      at: new Date(clock()).toISOString(),
      generation: generation,
      // The round identity this spawn was decided on. A round replaced while the
      // child was starting refuses the write.
      roundAt: typeof record.at === 'string' && record.at !== '' ? record.at : null,
    }
    let written = null
    try {
      written = await recordDelivery(projectPath, taskId, kind, delivery)
    } catch (error) {
      written = { ok: false, code: 'delivery-write-failed', message: messageOf(error) }
    }
    if (written === null || written === undefined || written.ok !== true) {
      // Never leave an unrecorded child running behind a round that refused it.
      registry.delete(agentId)
      let released = false
      try {
        released = (await releaseChild(agentId)) === true
      } catch (error) {
        released = false
      }
      const reason = written !== null && written !== undefined && typeof written.code === 'string' ? written.code : 'delivery-write-failed'
      // T-259: the refused delivery leaves the round with a readable wait, and
      // never with a live child behind it.
      await noteWaitingBestEffort(
        projectPath,
        taskId,
        'awaiting-tester',
        'the ' + kind + ' (' + agentId + ') was started for generation ' + String(generation) + ' but its delivery was refused (' + reason + ')',
      )
      return {
        ok: false,
        code: reason,
        message:
          'the ' +
          kind +
          ' (' +
          agentId +
          ') was started but its delivery was refused (' +
          reason +
          '); ' +
          (released ? 'the child was disposed and the round keeps waiting' : 'the child could not be disposed, so it needs reconciliation'),
        taskId: taskId,
        kind: kind,
        agentId: agentId,
        generation: generation,
        released: released,
      }
    }
    // The round now owns a recorded child: a stale "awaiting-tester" marker is
    // the coordinator's own and must not survive the delivery that resolved it.
    await noteWaitingBestEffort(projectPath, taskId, null, null)
    return {
      ok: true,
      action: 'spawned',
      agentId: agentId,
      name: name,
      generation: generation,
      deliveredAt: delivery.at,
      taskId: taskId,
      kind: kind,
      message: 'started ' + kind + ' ' + agentId + ' for ' + taskId,
    }
  }

  /**
   * The only public entry. See the module comment for the full contract.
   *
   * @param kind    'reviewer' | 'tester'
   * @param task    the card the caller believes it is acting on (its id + root
   *                key the queue; the AUTHORITATIVE card is re-read inside)
   * @param brief   the text handed to the child
   * @param extra   { projectPath, cwd?, ... } — projectPath is required
   */
  async function ensure(kind, task, brief, extra) {
    if (STAGE_KINDS.indexOf(kind) < 0) {
      return { ok: false, code: 'invalid-stage-kind', message: 'ensure needs a stage kind: ' + STAGE_KINDS.join(', ') }
    }
    const requested = isObject(extra) ? extra : {}
    const projectPath = typeof requested.projectPath === 'string' && requested.projectPath !== '' ? requested.projectPath : null
    const taskId = isObject(task) && task.id !== undefined && task.id !== null && String(task.id) !== '' ? String(task.id) : null
    if (projectPath === null) return { ok: false, code: 'missing-project', message: 'ensure needs extra.projectPath to read the authoritative board' }
    if (taskId === null) return { ok: false, code: 'missing-task-id', message: 'ensure needs a task with an id' }
    if (readBoard === null || recordDelivery === null) {
      return { ok: false, code: 'coordinator-unwired', message: 'the stage coordinator needs readBoard and recordDelivery' }
    }
    const key = queueKeyOf(task, kind)
    return serialise(key, function () {
      return ensureNow(key, kind, task, brief, requested, projectPath, taskId)
    })
  }

  /**
   * T-259: what this process knows about a round's delivered child, WITHOUT
   * reading the agent tree.
   *
   * `live` is tri-state, because "gone" and "cannot tell" must not be confused
   * once a reset decides whether to keep or replace a delivery:
   *   true   this process owns a handle for the child (it can be re-briefed);
   *   false  the handle map this process CAN read has no handle for it (the
   *          reset may dispose it and open the new generation's delivery);
   *   null   the facade cannot answer at all (a reload, no handle map).
   *
   * The caller decides what "null" means: it must never be read as "live", and
   * it is not proof of a terminated child either.
   */
  function probe(kind, task) {
    const record = stageRecordOf(task, kind)
    const delivered = deliveredOf(record)
    const rootId = isObject(task) && typeof task.ownerSession === 'string' ? task.ownerSession : ''
    const generation = testGenerationOf(record)
    if (delivered === null) {
      return { ok: true, agentId: null, name: null, live: false, generation: generation, deliveredGeneration: null }
    }
    // Deliberately NOT the spawn receipt: a verdict action may have released the
    // child outside this coordinator, so only the facade's live handle proves it
    // can still be re-briefed. false and null both take the replace path.
    const live = handleState(rootId, delivered.id)
    return { ok: true, agentId: delivered.id, name: delivered.name, live: live, generation: generation, deliveredGeneration: delivered.generation }
  }

  return { ensure: ensure, probe: probe, reconcile: reconcile }
}
