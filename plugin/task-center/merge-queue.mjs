import { projectIdOf } from './board.mjs'
import { resolve } from 'node:path'
import { AsyncLocalStorage } from 'node:async_hooks'
import { failure, ok, messageOf } from './api-result.mjs'
import * as model from './service.mjs'
import { forgetDeferredRelease } from './task-agents.mjs'
import { mergeEligible, recordMergeResult, recordCandidate } from './merge.mjs'
import { normaliseVerify } from './schema.mjs'
import { buildCandidateArtifact, summariseArtifact } from './stage-contract.mjs'
import { enterState } from './state-machine.mjs'
import { dispatchPort } from './dispatch-port.mjs'

const {
  task: { runHostCheck, verifyFingerprintFor, hostCheckEvidence },
  brief: { testerBriefFor },
} = dispatchPort

export function createMergeQueue({
  readTargetHead, merger, writeTask, markWaiting, clearWaiting, readBoardOrFail, stageCoordinator, emitActivity,
  stageAgents, boundedAwait, actionTimeoutFailure, actionTimeoutMs, worktreeRootOf, clock,
  writeByName, notifyMergeOutcome, notifyStageRecovery, STAGE_EVENT_KEYS, buildArtifactFor, ctx,
  candidateWorkflow, notifyRetestFailure, stageCwdFor, godotInfoFor, readBranchHead, git,
}) {
  // a task can be merged by the explicit mergeRequest action and by the
  // host sweep (passTest no longer merges). The second caller must not take the
  // stale branch and rebuild a candidate for a task that is already done; one
  // in-process claim per task makes merging idempotent.
  const mergingCandidates = new Set()

  const scopedKey = (project, key) => JSON.stringify([projectIdOf(resolve(project)), key])

  /**
   * the cancellation signal of the merge-queue unit this code runs in.
   *
   * merge.mjs hands a unit a token and marks it aborted when the unit overruns
   * its bound: the caller is answered 'queue-timeout' and moves on, but the unit
   * itself keeps running in the background. Without a signal the background turn
   * could still spawn a stage child and WRITE the board minutes later, landing a
   * refresh nobody is waiting for (and, worse, after a later action already
   * changed the same card). The token is put in an async-local store while the
   * unit runs, so every write seam the unit was handed can refuse to land once the
   * turn is abandoned.
   */
  const queueTurn = new AsyncLocalStorage()

  /** Was the merge-queue unit this call runs in abandoned after its bound? */
  function queueTurnAbandoned() {
    const token = queueTurn.getStore()
    return token !== undefined && token !== null && token.aborted === true
  }

  /** The readable refusal used by every seam that must not land after abandonment. */
  function abandonedRefusal(what, id) {
    const card = typeof id === 'string' && id !== '' ? id : 'this card'
    return failure('action-abandoned', 'the merge queue turn for ' + card + ' was abandoned after its bound; nothing was written (' + what + ')')
  }

  /** Merge actions are one-at-a-time: the queue serialises the whole read+git+write. */
  function serialised(work, key) {
    if (merger !== null && typeof merger.enqueue === 'function') {
      // the unit's token rides along in the async context of the work, so
      // a background continuation can ask whether it may still land anything.
      return merger.enqueue(function (token) {
        return queueTurn.run(token === undefined ? null : token, function () {
          return work(token)
        })
      }, key)
    }
    return work()
  }

  /**
   * the board writes handed to the merge actions.
   *
   * An abandoned queue turn must never record a late outcome, a late refresh or a
   * wait marker: the caller was already told nothing landed. The check runs BEFORE
   * the write and once more inside the board transaction, so the window between
   * the decision and the CAS write cannot land either.
   */
  async function queueGuardedWriteTask(projectPath, id, mutator, context) {
    if (queueTurnAbandoned()) return abandonedRefusal('board write', id)
    return writeTask(
      projectPath,
      id,
      function (board) {
        if (queueTurnAbandoned()) return abandonedRefusal('board write', id)
        return mutator(board)
      },
      context,
    )
  }

  /** A wait marker is a board write too; an abandoned turn may not persist it. */
  async function queueGuardedMarkWaiting(projectPath, id, reason, detail, context) {
    if (queueTurnAbandoned()) return { failed: abandonedRefusal('wait marker', id) }
    return markWaiting(projectPath, id, reason, detail, context)
  }

  /** Clearing a wait marker is the same write, guarded the same way. */
  async function queueGuardedClearWaiting(projectPath, id, context) {
    if (queueTurnAbandoned()) return { failed: abandonedRefusal('wait marker', id) }
    return clearWaiting(projectPath, id, context)
  }

  /** The queue key of a task: merges into one target are serial, targets are not. */
  function targetKey(projectPath, task) {
    return scopedKey(projectPath, task?.target || '_default')
  }

  async function mergeQueueKey(projectPath, id) {
    const read = await readBoardOrFail(projectPath)
    return targetKey(projectPath, read.failed ? null : model.findTask(read.board, id))
  }

  /**
   * decide what the invalidated generation's tester becomes.
   *
   * A tester this process can PROVE live is REUSED: its delivery survives the
   * reset (keepDeliveryId) and the coordinator re-briefs the SAME child for the
   * rebuilt candidate. Nothing is disposed here — the child still works for this
   * card, and its queued self-release (armed by its own passTest) is cancelled so
   * the reconciler cannot retire the child we just asked to keep working.
   *
   * A tester that is gone (or that this process cannot prove live) is released
   * first and proven gone; the reset then clears its delivery and the round waits
   * with 'awaiting-tester' until the coordinator delivers the new child.
   *
   * `options.reuse === false` forces the replace path: the retest host check
   * failed, so the kept child's round is dead and must not outlive it.
   */
  async function settleInvalidatedTester(task, id, deadlineAt, startedAt, options) {
    const opts = options === undefined || options === null ? {} : options
    const test = task === null || task === undefined ? null : task.test
    const delivered = test === null || test === undefined ? null : test.deliveredTo
    if (delivered === null || delivered === undefined || typeof delivered.id !== 'string' || delivered.id === '') {
      return ok({ keepId: null })
    }
    if (opts.reuse !== false && stageCoordinator !== null && typeof stageCoordinator.probe === 'function') {
      const probe = stageCoordinator.probe('tester', task)
      if (probe !== null && probe !== undefined && probe.live === true) {
        try {
          forgetDeferredRelease(delivered.id)
        } catch (error) {}
        emitActivity(null, 'test-start', 'the invalidated tester is still live; it is re-briefed for the new generation instead of spawning a second one', id, 'host')
        return ok({ keepId: delivered.id, live: true })
      }
    }
    const released = await releaseInvalidatedTester(task, id, deadlineAt, startedAt)
    if (released.ok !== true) return released
    return ok({ keepId: null, live: false })
  }

  /**
   * close the test generation a target drift invalidates.
   *
   * The passed round still names the tester that produced the verdict; the
   * rebuilt candidate opens a NEW pending round (recordCandidate retest). A child
   * that is GONE is released and proven gone BEFORE the reset, so the board never
   * shows "deliveredTo null + live tester" (T-254) and the new generation starts
   * only after the old one is gone. When the release cannot be proven, the
   * rebuild is refused and the card keeps its (still named) passed round, so the
   * next sweep can retry instead of opening a round nobody owns.
   */
  async function releaseInvalidatedTester(task, id, deadlineAt, startedAt) {
    if (stageAgents === null || typeof stageAgents.releaseTask !== 'function') return ok({})
    const test = task === null || task === undefined ? null : task.test
    const delivered = test === null || test === undefined ? null : test.deliveredTo
    if (delivered === null || delivered === undefined || typeof delivered.id !== 'string' || delivered.id === '') return ok({})
    const bounded = await boundedAwait(
      () => stageAgents.releaseTask(task, { roles: ['tester'], reason: 'candidate rebuilt after target drift' }),
      Math.max(1, deadlineAt - Date.now()),
    )
    if (bounded.timedOut === true) return actionTimeoutFailure('mergeTestedCandidate release invalidated tester', id, startedAt)
    const released = bounded.value
    if (released === null || released === undefined || released.ok !== true) {
      return failure(
        'tester-release-failed',
        'the tester of the invalidated round (' + delivered.id + ') could not be released; the retest round was not opened',
      )
    }
    if (Array.isArray(released.released) && released.released.length > 0) {
      emitActivity(null, 'test-end', 'invalidated tester released before the retest', id, 'host')
    }
    return ok({ released: delivered.id })
  }

  /**
   * Merge the tester-accepted candidate. On a moved target the verdict is
   * invalidated: the old candidate is discarded, a new one is built from the
   * current target head, the test round resets and the tester is asked to retest.
   */
  async function mergeTestedCandidate(projectPath, id, by, context, options) {
    const mergeOptions = options === undefined || options === null ? {} : options
    // When the caller already holds the merge-queue turn (mergeOne inside
    // serialised), enqueueing again would deadlock: run the queue methods inline.
    let queueTarget = '_global'
    const viaQueue = mergeOptions.inQueue === true ? function (work) { return work() } : function (work) { return serialised(work, scopedKey(projectPath, queueTarget)) }
    const isAbandoned = function () {
      return mergeOptions.token !== undefined && mergeOptions.token !== null && mergeOptions.token.aborted === true
    }
    if (mergingCandidates.has(scopedKey(projectPath, id))) return failure('merge-in-flight', id + ' is already being merged by the host')
    mergingCandidates.add(scopedKey(projectPath, id))
    try {
    const read = await readBoardOrFail(projectPath)
    if (read.failed !== undefined) return read.failed
    const task = model.findTask(read.board, id)
    if (task === undefined) return failure('unknown-task', 'no task with id ' + id)
    queueTarget = typeof task.target === 'string' && task.target !== '' ? task.target : '_default'
    if (task.status !== 'testing' || !mergeEligible(task)) {
      return failure('no-open-merge', id + ' is no longer waiting to merge')
    }
    const startedAt = Date.now()
    const deadlineAt = startedAt + actionTimeoutMs
    const root = worktreeRootOf(read.board)
    const boundedMerge = await boundedAwait(
      () => viaQueue(() => merger.mergeCandidate(task, projectPath, { worktreeRoot: root })),
      Math.max(1, deadlineAt - Date.now()),
    )
    if (boundedMerge.timedOut === true) {
      // The awaiting action returns now; the claim must not outlive it (the
      // hung queue unit may never settle). The deadline guards below stop any
      // late write from that abandoned unit.
      mergingCandidates.delete(scopedKey(projectPath, id))
      return actionTimeoutFailure('mergeTestedCandidate merge', id, startedAt)
    }
    const outcome = boundedMerge.value
    if (outcome === null || outcome === undefined || outcome.ok !== true) {
      return failure(
        outcome === null || outcome === undefined ? 'merge-failed' : String(outcome.code),
        outcome === null || outcome === undefined ? 'the merge queue returned no result' : String(outcome.message),
      )
    }
    if (outcome.status === 'merged') {
      if (isAbandoned()) return failure('action-abandoned', 'the merge queue turn for ' + id + ' was abandoned after its bound; nothing was recorded')
      if (Date.now() > deadlineAt) return actionTimeoutFailure('mergeTestedCandidate record', id, startedAt)
      const recorded = await writeTask(
        projectPath,
        id,
        (board) => recordMergeResult(board, id, { status: 'merged', mergeCommit: outcome.mergeCommit, conflict: null, output: null }, clock(), by, by === 'system' || by === 'host' || by === 'scheduler' ? by : writeByName(context)),
        context,
      )
      if (recorded.ok !== true) return recorded
      await notifyMergeOutcome(projectPath, recorded.task)
      emitActivity(context, 'merge', 'merged as ' + String(outcome.mergeCommit) + ' (tested candidate)', id)
      if (outcome.candidateRemoved === true) emitActivity(null, 'worktree-remove', 'test candidate removed after merge', id, 'host')
      if (outcome.taskWorktreeRemoved === true) emitActivity(null, 'worktree-remove', 'task worktree removed after merge', id, 'host')
      recorded.merged = true
      recorded.retest = false
      return recorded
    }
    if (outcome.status === 'stale') {
      // Re-read inside the queue turn: another merge may have completed while
      // this caller waited. Never rebuild a candidate for a task that is already
      // done; that is what left the merge queue permanently occupied.
      const latestRead = await readBoardOrFail(projectPath)
      if (latestRead.failed !== undefined) return latestRead.failed
      const latestTask = model.findTask(latestRead.board, id)
      if (
        latestTask === undefined ||
        latestTask.status !== 'testing' ||
        !mergeEligible(latestTask) ||
        latestTask.merge === null ||
        latestTask.merge === undefined ||
        latestTask.merge.status !== 'open'
      ) {
        return failure('no-open-merge', id + ' is no longer waiting to merge; nothing was rebuilt')
      }
      const latestRoot = worktreeRootOf(latestRead.board)
      const boundedDiscard = await boundedAwait(
        () => viaQueue(() => merger.discardCandidate(latestTask, projectPath, { worktreeRoot: latestRoot })),
        Math.max(1, deadlineAt - Date.now()),
      )
      if (boundedDiscard.timedOut === true) {
        mergingCandidates.delete(scopedKey(projectPath, id))
        return actionTimeoutFailure('mergeTestedCandidate discard stale candidate', id, startedAt)
      }
      emitActivity(null, 'worktree-remove', 'stale test candidate discarded', id, 'system')
      const boundedRebuild = await boundedAwait(
        () => viaQueue(() => merger.createCandidate(latestTask, projectPath, { worktreeRoot: latestRoot })),
        Math.max(1, deadlineAt - Date.now()),
      )
      if (boundedRebuild.timedOut === true) {
        mergingCandidates.delete(scopedKey(projectPath, id))
        return actionTimeoutFailure('mergeTestedCandidate rebuild candidate', id, startedAt)
      }
      const rebuilt = boundedRebuild.value
      if (rebuilt !== null && rebuilt !== undefined && rebuilt.ok === true) {
        emitActivity(null, 'worktree-create', 'rebuilt test candidate', id, 'system')
        emitActivity(null, 'test-start', 'target moved; retest required', id, 'host')
        // T-197 event 10: target drift is NOTIFY by default. The host already
        // rebuilt the candidate from the new target and reset the test round.
        await notifyStageRecovery(projectPath, latestTask, STAGE_EVENT_KEYS.targetDrift, 'the target moved; rebuilt the candidate on ' + String(rebuilt.base === undefined || rebuilt.base === null ? 'the new target head' : rebuilt.base) + ' and reset the test round')
      }
      if (rebuilt === null || rebuilt === undefined || rebuilt.ok !== true) {
        return failure(
          rebuilt === null || rebuilt === undefined ? 'candidate-failed' : String(rebuilt.code),
          rebuilt === null || rebuilt === undefined ? 'could not rebuild the test candidate' : String(rebuilt.message),
        )
      }
      if (isAbandoned()) return failure('action-abandoned', 'the merge queue turn for ' + id + ' was abandoned after its bound; nothing was recorded')
      if (Date.now() > deadlineAt) return actionTimeoutFailure('mergeTestedCandidate record retest', id, startedAt)
      // The rebuilt candidate must prove itself the same way the first build did:
      // the declared mechanical check runs on the HOST before any tester round.
      // A failure is a host failTest (back to running) and the tester is not
      // notified; a success enters testing with test.hostCheck recorded.
      const declaredRetestVerify = normaliseVerify(latestTask.verify)
      // the rebuilt candidate's artifact is the retest round's hand-off.
      const rebuiltArtifactBase = await buildArtifactFor(latestTask, rebuilt, null)
      let retestCheck = null
      let retestFailed = false
      if (declaredRetestVerify !== null) {
        const checked = await runHostCheck(ctx, { verify: declaredRetestVerify, cwd: rebuilt.path, now: () => clock() })
        if (checked.ok !== true) return failure(checked.code, checked.message)
        // The check is fingerprinted by the candidate it ran against.
        retestCheck = Object.assign({}, checked.check, { fingerprint: rebuiltArtifactBase.hash })
        retestFailed = retestCheck.timedOut === true || retestCheck.exitCode !== 0
      }
      const rebuiltArtifact =
        retestCheck === null
          ? rebuiltArtifactBase
          : buildCandidateArtifact(
              latestTask,
              {
                base: rebuiltArtifactBase.base,
                head: rebuiltArtifactBase.head,
                changedFiles: rebuiltArtifactBase.changedFiles,
                diffstat: rebuiltArtifactBase.diffstat,
                keyHunks: rebuiltArtifactBase.keyHunks,
              },
              retestCheck,
            )
      // The check can outlive the caller's bound (verify.timeoutMs is often
      // longer than actionTimeoutMs). Never write from an abandoned or expired
      // turn: discard the rebuilt candidate and report the timeout instead.
      const discardRebuilt = async function () {
        if (!candidateWorkflow) return
        await boundedAwait(
          () => viaQueue(() => merger.discardCandidate({ id: id, branch: rebuilt.branch, base: rebuilt.base, head: rebuilt.head, path: rebuilt.path }, projectPath, { worktreeRoot: worktreeRootOf(read.board) })),
          actionTimeoutMs,
        )
      }
      if (isAbandoned()) {
        await discardRebuilt()
        return failure('action-abandoned', 'the merge queue turn for ' + id + ' was abandoned after the retest host check; nothing was recorded')
      }
      // settle the invalidated generation's tester BEFORE the reset write.
      // A child this process can prove live KEEPS its delivery and is re-briefed
      // by the coordinator after the reset; one that is gone is released and
      // proven gone, so the new generation never starts behind it. A retest
      // host-check failure retires the kept child too: its round is dead.
      const settledTester = await settleInvalidatedTester(latestTask, id, deadlineAt, startedAt, { reuse: retestFailed !== true })
      if (settledTester.ok !== true) return settledTester
      const keepDeliveryId =
        settledTester.keepId === undefined || settledTester.keepId === null || String(settledTester.keepId) === '' ? null : String(settledTester.keepId)
      // the retest path records the SAME audit signals as a first build:
      // the candidate's base may already differ from the submitted base (that is
      // why the target moved), and the declaration may have changed meanwhile.
      const retestVerifyPrint = await verifyFingerprintFor(ctx, projectPath, latestTask.verify)
      const recorded = await writeTask(
        projectPath,
        id,
        (board) => {
          // A passed round cannot be failed directly (failTest requires a pending
          // decision): recording the rebuilt candidate first resets the round to
          // pending, then the host verdict can land. The hostCheck record is kept
          // on the failed round exactly like the first-build path.
          const candidateRecorded = recordCandidate(board, id, rebuilt, clock(), {
            retest: true,
            // a live tester's delivery survives the reset so the SAME child
            // can be re-briefed; a released one is cleared here.
            keepDeliveryId: keepDeliveryId,
            by: by,
            verifyFingerprint: retestVerifyPrint,
          })
          if (candidateRecorded.ok !== true) return candidateRecorded
          // the rebuilt candidate replaces the board's artifact summary.
          const rebuiltTask = model.findTask(candidateRecorded.board, id)
          if (rebuiltTask !== null && rebuiltTask !== undefined && rebuiltTask.merge !== null && rebuiltTask.merge !== undefined) {
            rebuiltTask.merge.artifact = summariseArtifact(rebuiltArtifact)
          }
          if (!retestFailed) {
            const checkedTask = model.findTask(candidateRecorded.board, id)
            if (checkedTask !== null && checkedTask !== undefined && checkedTask.test !== null && checkedTask.test !== undefined) {
              checkedTask.test.hostCheck = retestCheck
            }
            return candidateRecorded
          }
          const failed = model.failTest(candidateRecorded.board, id, hostCheckEvidence(retestCheck), clock(), 'host', 'host')
          if (failed.ok !== true) return failed
          const failedTask = model.findTask(failed.board, id)
          if (failedTask !== null && failedTask !== undefined && failedTask.test !== null && failedTask.test !== undefined) {
            failedTask.test.hostCheck = retestCheck
          }
          // The rebuilt candidate was just discarded: forget its commit so the
          // merge sweep cannot see a stale candidate to retry or loop on.
          if (failedTask !== null && failedTask !== undefined && failedTask.merge !== null && failedTask.merge !== undefined) {
            failedTask.merge = Object.assign({}, failedTask.merge, { mergeCommit: null, conflict: null, output: null })
          }
          return failed
        },
        context,
      )
      if (recorded.ok !== true) return recorded
      recorded.merged = false
      recorded.retest = retestFailed !== true
      if (retestFailed) {
        await discardRebuilt()
        emitActivity(null, 'host-check', 'retest mechanical verification failed (' + String(retestCheck.timedOut === true ? 'timed out' : 'exit ' + String(retestCheck.exitCode)) + '); back to running', id, 'host')
        // The card is back in running: tell the live worker in its own session,
        // not the merge-outcome mailbox (merge.status is still open here).
        await notifyRetestFailure(stageAgents, recorded.task, id, retestCheck)
        // T-197 event 10: a host verify failure is NOTIFY by default. The host has
        // already returned the card to running; this records the recovery on the
        // activity stream and in the card's history, and escalates after repeats.
        await notifyStageRecovery(
          projectPath,
          recorded.task,
          STAGE_EVENT_KEYS.hostVerifyFail,
          'the retest mechanical verification failed (' + String(retestCheck.timedOut === true ? 'timed out' : 'exit ' + String(retestCheck.exitCode)) + ')',
        )
        return recorded
      }
      recorded.candidate = rebuilt
      // a tester that is gone was replaced by a never-before-delivered
      // child of the new generation. Until the coordinator delivers it the card
      // says what it waits for, so "pending round + no tester" is never silent.
      const retestTest = recorded.task === null || recorded.task === undefined ? null : recorded.task.test
      if (keepDeliveryId === null && retestTest !== null && retestTest !== undefined) {
        await markWaiting(
          projectPath,
          id,
          'awaiting-tester',
          'the invalidated tester was released; test generation ' + String(retestTest.generation) + ' waits for its tester',
          context,
        )
      }
      // the retest tester goes through the ONE authority. It re-reads the
      // board this write just landed and either reuses the live tester the reset
      // kept (re-briefing it) or starts the new generation's tester — once.
      if (stageCoordinator !== null) {
        const cwd = stageCwdFor(rebuilt)
        const ensured = await stageCoordinator.ensure(
          'tester',
          recorded.task,
          testerBriefFor(recorded.task, projectPath, rebuilt, { godot: await godotInfoFor(projectPath, rebuilt.path), hostCheck: retestCheck, artifact: rebuiltArtifact }),
          Object.assign({ projectPath: projectPath }, cwd === null ? {} : cwd),
        )
        recorded.stage = ensured
        if (ensured.ok === true && (ensured.action === 'spawned' || ensured.resent === true)) recorded.provisioned = ensured
      }
      return recorded
    }
    // T22/T23: a candidate merge that conflicts or fails is a MERGE OUTCOME, not
    // an opaque failure. Record it through the state machine so the card leaves
    // testing (blocked + typed merge-* reason), its claim is cleared with the
    // implementer kept as lastAssignee, and the worker the host must notify is
    // told to repair the branch. Returning a bare failure left the card
    // testing + test.passed + merge.open (still eligible), so the sweep retried
    // the same conflict forever and nobody was ever asked to fix it.
    if (outcome.status === 'conflict' || outcome.status === 'failed') {
      if (isAbandoned()) return failure('action-abandoned', 'the merge queue turn for ' + id + ' was abandoned after its bound; nothing was recorded')
      if (Date.now() > deadlineAt) return actionTimeoutFailure('mergeTestedCandidate record ' + String(outcome.status), id, startedAt)
      const recorded = await writeTask(
        projectPath,
        id,
        (board) =>
          recordMergeResult(
            board,
            id,
            {
              status: outcome.status,
              mergeCommit: null,
              conflict: outcome.conflict === undefined ? null : outcome.conflict,
              output: outcome.output === undefined ? null : outcome.output,
            },
            clock(),
            by,
            writeByName(context),
            'host',
          ),
        context,
      )
      if (recorded.ok !== true) return recorded
      await notifyMergeOutcome(projectPath, recorded.task)
      emitActivity(null, 'merge', String(outcome.status) + ' on the test candidate; the implementer repairs it', id, 'host')
      recorded.merged = false
      recorded.retest = false
      return recorded
    }
    return failure('merge-failed', 'the candidate merge returned an unexpected status ' + String(outcome.status))
    } finally {
      mergingCandidates.delete(scopedKey(projectPath, id))
    }
  }

  /**
   * One merge pipeline: re-read, validate, gate on the review/test phases,
   * run the queue, record the outcome. Shared by the explicit mergeRequest
   * action and the host-driven sweep, so both follow exactly the same rules.
   */
  async function mergeOne(projectPath, id, by, context, actorOverride, token) {
    const isAbandoned = function () {
      return token !== undefined && token !== null && token.aborted === true
    }
    const read = await readBoardOrFail(projectPath)
    if (read.failed !== undefined) return read.failed
    const task = model.findTask(read.board, id)
    if (task === undefined) return failure('unknown-task', 'no task with id ' + id)
    const merge = task.merge
    if (merge === null || merge === undefined || typeof merge !== 'object' || merge.status !== 'open') {
      return failure('no-open-merge', id + ' has no open merge request')
    }
    if (merger === null || (typeof merger.mergeRequest !== 'function' && typeof merger.mergeCandidate !== 'function')) {
      return failure('no-merge-service', 'the merge queue is not available in this profile')
    }
    // Tester workflow: the candidate was built at review approval and tested
    // independently; a passed test now merges that exact tree (no verify).
    if (candidateWorkflow && mergeEligible(task) && typeof merge.mergeCommit === 'string' && merge.mergeCommit.length > 0) {
      return mergeTestedCandidate(projectPath, id, by, context, { inQueue: true, token: token })
    }
    // The phase machine is the merge gate: only a task in TESTING whose test
    // phase passed may reach the queue. A submission under review, or a failed
    // test, refuses here before any git read — no integration worktree, no
    // verification, no main change.
    if (!mergeEligible(task)) {
      if (task.status === 'reviewing') {
        return failure('review-required', id + ' is still in review; approve the review and pass its tests before merging.')
      }
      if (task.status === 'testing') {
        const review = task.review
        if (review === null || review === undefined || review.status !== 'approved') {
          return failure('review-required', id + ' is testing but its review was not approved; approve the review before merging.')
        }
        const test = task.test
        const status = test === null || test === undefined ? 'pending' : String(test.status)
        if (status === 'failed') {
          const evidence = typeof test.evidence === 'string' && test.evidence !== '' ? ' Reported evidence: ' + test.evidence : ''
          return failure('test-failed', id + ' failed its test phase; fix the branch and submit it again.' + evidence)
        }
        return failure('test-required', id + ' needs a passing test phase before it can be merged (test: ' + status + ').')
      }
      return failure('not-mergeable-phase', id + ' is ' + task.status + '; only a task in testing with a passed test can be merged.')
    }
    // The request records the head it was submitted at. If the branch moved
    // after that submit, the merger would verify a tree nobody reviewed:
    // refuse, touch nothing, and tell the owner to refresh explicitly.
    const startedAt = Date.now()
    const boundedHead = await boundedAwait(() => readBranchHead(projectPath, task), actionTimeoutMs)
    if (boundedHead.timedOut === true) return actionTimeoutFailure('mergeRequest branch head', id, startedAt)
    const currentHead = boundedHead.value
    if (currentHead.ok !== true) return currentHead
    const recordedHead = typeof merge.head === 'string' ? merge.head : null
    if (String(currentHead.head) !== String(recordedHead)) {
      return failure(
        'head-drift',
        task.id +
          "'s branch " +
          String(task.branch) +
          ' is now at ' +
          String(currentHead.head) +
          ', but its merge request records ' +
          String(recordedHead) +
          '; run task_center { action: "refreshMerge", id: "' +
          task.id +
          '" } to refresh the request, then retry the merge',
      )
    }
    const settings = read.board.dispatch === undefined || read.board.dispatch === null ? null : read.board.dispatch.worktree
    const worktreeRoot = settings !== null && settings !== undefined && typeof settings.root === 'string' ? settings.root : '.worktrees'
    const boundedQueue = await boundedAwait(() => merger.mergeRequest(task, projectPath, { worktreeRoot: worktreeRoot }), actionTimeoutMs)
    if (boundedQueue.timedOut === true) {
      // Nothing was recorded; the task is still testing and the merge can be
      // retried (the queue resets its chain on a hung unit).
      return actionTimeoutFailure('mergeRequest queue', id, startedAt)
    }
    const outcome = boundedQueue.value
    if (outcome === null || outcome === undefined || outcome.ok !== true) {
      emitActivity(context, 'error', 'merge failed: ' + (outcome === null || outcome === undefined ? 'no result' : String(outcome.message)), id, actorOverride)
      return failure(
        outcome === null || outcome === undefined ? 'merge-failed' : String(outcome.code),
        outcome === null || outcome === undefined ? 'the merge queue returned no result' : String(outcome.message),
      )
    }
    // Only a queue outcome that actually created the integration checkout reports
    // worktree activity; preconditions that refuse before creating it report none.
    const integration = outcome.integration !== undefined && outcome.integration !== null ? outcome.integration : null
    if (integration !== null && integration.created === true) {
      emitActivity(context, 'worktree-create', 'merge worktree ' + String(integration.path), id, actorOverride)
      emitActivity(context, 'worktree-remove', 'merge worktree cleaned', id, actorOverride)
    }
    if (isAbandoned() || Date.now() - startedAt > actionTimeoutMs) {
      // The queue turn was abandoned (or overran the action bound): never record
      // a late result for it.
      return failure('action-abandoned', 'the merge queue turn for ' + id + ' was abandoned after its bound; nothing was recorded')
    }
    const recorded = await writeTask(projectPath, id, (board) => recordMergeResult(board, id, outcome, clock(), by, writeByName(context)), context)
    if (recorded.ok !== true) return recorded
    emitActivity(context, 'merge', String(outcome.status) + (outcome.mergeCommit !== undefined && outcome.mergeCommit !== null ? ' as ' + String(outcome.mergeCommit) : ''), id, actorOverride)
    // v3: a merged card's worker has no more work. Release its child handle;
    // process restart may already have lost the handle, which is harmless.
    if (outcome.status === 'merged' && stageAgents !== null && task.assignee !== null && task.assignee !== undefined && typeof task.assignee.session === 'string') {
      await stageAgents.release(task.assignee.session)
    }
    if (outcome.status === 'merged' && outcome.taskWorktreeRemoved === true) {
      emitActivity(null, 'worktree-remove', 'task worktree removed after merge', id, 'host')
    }
    return ok({ task: recorded.task, events: recorded.events, merge: recorded.task === null ? null : recorded.task.merge })
  }

  /**
   * The host-driven merge sweep: merge every request that is ready RIGHT NOW.
   * State-driven and idempotent — it re-reads the board, so an already merged
   * (or no longer open, or not yet through review/testing) request simply drops
   * out. The index row calls this on a timer, which is what lets a passed test
   * integrate without any model action.
   */
  /**
   * Base drift fast path (T-94). Rebuild the test candidate against the CURRENT
   * target head and merge it directly when the verified branch head did not move:
   * only the base changed, so the tested content is identical and no new review
   * or test round is needed. A real conflict is downgraded to candidate-stale
   * with the conflicted files; a repeated conflict becomes needs-rebase. A branch
   * that moved past the verified commit keeps the normal (re-review) path.
   */
  /** How many automatic rebuild failures escalate candidate-stale to needs-rebase. */
  const REBUILD_ATTEMPT_LIMIT = 2

  /**
   * Does the task branch already contain the CURRENT target head? A branch that
   * does not is BEHIND: an automatic candidate rebuild can conflict, and no
   * amount of rebuilding fixes that — only a rebase does. The trigger upgrades to
   * needs-rebase on the FIRST conflict instead of spinning rounds of
   * candidate-stale. Unknown git/ref is "not behind": the guard must not misfire.
   */
  async function branchBehind(projectPath, task) {
    if (git === null || typeof git.isAncestor !== 'function') return { behind: false, known: false }
    const targetRef = typeof task.target === 'string' && task.target !== '' ? task.target : 'main'
    const branch = typeof task.branch === 'string' && task.branch !== '' ? task.branch : ''
    if (branch === '') return { behind: false, known: false }
    const check = await git.isAncestor(projectPath, targetRef, branch)
    if (check === null || check === undefined || check.ok !== true) return { behind: false, known: false, targetRef: targetRef }
    return { behind: check.ancestor === false, known: true, targetRef: targetRef }
  }

  /** Persist the cross-round rebuild counter on the merge record. */
  async function setRebuildAttempts(projectPath, id, value, context) {
    await writeTask(
      projectPath,
      id,
      (board) => {
        const tasks = board.tasks.map((entry) => {
          if (String(entry.id) !== String(id) || entry.merge === null || entry.merge === undefined) return entry
          return Object.assign({}, entry, { merge: Object.assign({}, entry.merge, { rebuildAttempts: value }) })
        })
        return { ok: true, board: Object.assign({}, board, { tasks: tasks }), events: [] }
      },
      context,
    )
  }

  /** The readable "you must rebase" sentence, with the conflicted files when known. */
  function rebaseDetail(task, ancestry, files) {
    const target = ancestry.targetRef === undefined || ancestry.targetRef === null ? 'the target' : String(ancestry.targetRef)
    const branch = typeof task.branch === 'string' && task.branch !== '' ? task.branch : '(no branch)'
    return (
      'branch ' + branch + ' does not contain ' + target + ' head, so no automatic rebuild can succeed: rebase the branch onto ' + target +
      ', push the worktree commit and refresh the merge request' +
      (files ? '; conflicted files: ' + files : '')
    )
  }

  async function rebuildAndMergeStale(projectPath, id, context) {
    const read = await readBoardOrFail(projectPath)
    if (read.failed !== undefined) return read.failed
    const task = model.findTask(read.board, id)
    if (task === undefined) return failure('unknown-task', 'no task with id ' + id)
    if (task.status !== 'testing' || task.merge === null || task.merge === undefined) {
      return failure('not-testing', id + ' is not a testing card with an open merge request')
    }
    // A card already waiting for a human rebase is NOT rebuilt again: rebuilding
    // the same behind-branch re-runs the same conflict and wakes the same roles.
    if (task.waitingReason === 'needs-rebase') {
      return failure('needs-rebase', id + ' is waiting for a manual rebase: ' + String(task.waitingDetail === null ? '' : task.waitingDetail))
    }
    // the rebuild belongs to a PASSED test round on an OPEN request. While
    // the test round is still pending the candidate is the tester's checkout:
    // rebuilding it replaced the tree under the running tester, the merge then
    // refused (no-open-merge) and the card went straight back to candidate-stale,
    // so every sweep started yet another tester and the round never finished.
    // Returning here has no side effect: no candidate, no merge, no markWaiting
    // (the wait marker the caller wrote stays exactly as it was).
    const test = task.test
    if (test === null || test === undefined || test.status !== 'passed') {
      return failure('test-pending', id + ' still has an open test round; the candidate is rebuilt only after the tester passes it')
    }
    if (task.merge.status !== 'open') {
      return failure('no-open-merge', id + ' has no open merge request to rebuild')
    }
    if (merger === null || typeof merger.createCandidate !== 'function') {
      await markWaiting(projectPath, id, 'candidate-stale', 'no merge service to rebuild the candidate', context)
      return failure('candidate-stale', 'the merge service cannot rebuild the candidate')
    }
    const branchHead = await readBranchHead(projectPath, task)
    if (branchHead.ok !== true) {
      await markWaiting(projectPath, id, 'candidate-stale', 'branch head unreadable: ' + String(branchHead.message || branchHead.code || ''), context)
      return failure('candidate-stale', 'could not read the branch head')
    }
    const verified = typeof task.commit === 'string' && task.commit !== '' ? task.commit : null
    const diffUnchanged = verified !== null && branchHead.head === verified
    const ancestry = await branchBehind(projectPath, task)
    const built = await merger.createCandidate(task, projectPath, { worktreeRoot: worktreeRootOf(read.board) })
    if (built === null || built === undefined || built.ok !== true) {
      const conflicted = built !== null && built !== undefined && built.code === 'candidate-conflict'
      const files = built !== null && built !== undefined && typeof built.conflict === 'string' && built.conflict !== '' ? built.conflict : built !== null && built !== undefined ? String(built.message) : 'candidate rebuild failed'
      if (conflicted) {
        const attempts = Number.isFinite(task.merge.rebuildAttempts) ? task.merge.rebuildAttempts : 0
        const nextAttempts = Math.min(10, attempts + 1)
        await setRebuildAttempts(projectPath, id, nextAttempts, context)
        // Behind the target, or the same conflict again: rebuilding cannot fix it.
        if (ancestry.behind === true || nextAttempts >= REBUILD_ATTEMPT_LIMIT) {
          const detail =
            ancestry.behind === true
              ? rebaseDetail(task, ancestry, files)
              : 'the candidate still conflicts after ' + String(nextAttempts) + ' automatic rebuilds (' + files + '); rebase the branch and refresh the merge request'
          // markWaiting owns the "needs a person" announcement (activity +
          // owner/Lead message + the T-198 merge-conflict event), so this path and
          // the approveReview candidate-conflict path share one helper.
          await markWaiting(projectPath, id, 'needs-rebase', detail, context)
          return failure('needs-rebase', detail)
        }
        await markWaiting(projectPath, id, 'candidate-stale', conflictsPrefix(conflicted) + files + ' (automatic rebuild ' + String(nextAttempts) + '/' + String(REBUILD_ATTEMPT_LIMIT) + ')', context)
        await notifyStageRecovery(projectPath, task, STAGE_EVENT_KEYS.mergeConflict, 'the candidate rebuild conflicts (' + files + '); automatic rebuild ' + String(nextAttempts) + '/' + String(REBUILD_ATTEMPT_LIMIT))
        return failure('candidate-stale', 'the candidate rebuild conflicts: ' + files)
      }
      await markWaiting(projectPath, id, 'candidate-stale', conflictsPrefix(false) + files, context)
      return failure('candidate-stale', 'the candidate rebuild failed: ' + files)
    }
    if (diffUnchanged !== true) {
      // The branch moved past the tested commit: content changed, so the normal
      // review + test path must run again.
      try {
        if (typeof merger.discardCandidate === 'function') await merger.discardCandidate(task, projectPath, { worktreeRoot: worktreeRootOf(read.board) })
      } catch (error) {}
      await markWaiting(projectPath, id, 'candidate-stale', 'diff changed: verified ' + String(verified) + ', branch is ' + String(branchHead.head), context)
      return failure('diff-changed', 'the branch moved past the verified commit; a new review and test round is required')
    }
    // A Godot project need not have npm or any default verification command.
    const verifySpec = normaliseVerify(task.verify)
    if (!verifySpec) {
      const detail = 'Declare a verification command or request a new test round for the rebuilt candidate.'
      await markWaiting(projectPath, id, 'candidate-stale', detail, context)
      return failure('verify-unavailable', detail)
    }
    const checked = await runHostCheck(ctx, { verify: verifySpec, cwd: built.path, now: () => clock() })
    if (checked.ok !== true) {
      await markWaiting(projectPath, id, 'candidate-stale', 'verification could not run on the rebuilt candidate (' + String(checked.code) + '): ' + String(checked.message), context)
      return failure('verify-unavailable', 'the rebuilt candidate could not be verified: ' + String(checked.message))
    }
    const check = checked.check
    if (check.timedOut === true || check.exitCode !== 0) {
      const attempts = Number.isFinite(task.merge.rebuildAttempts) ? task.merge.rebuildAttempts : 0
      await setRebuildAttempts(projectPath, id, Math.min(10, attempts + 1), context)
      const detail =
        'verification FAILED on the rebuilt candidate: ' + String(verifySpec.command) +
        ' (exit ' + String(check.timedOut === true ? 'timeout' : check.exitCode) + '); the card was not merged'
      await markWaiting(projectPath, id, 'candidate-stale', detail, context)
      return failure('verify-failed', detail)
    }
    // the auto-rebuild path is still a target move — record the same audit
    // fields the first build would have written, so the panel/get tells the truth.
    const rebuildVerifyPrint = await verifyFingerprintFor(ctx, projectPath, task.verify)
    const recorded = await writeTask(
      projectPath,
      id,
      (board) => {
        // A refusal must leave the mutator as { ok:false, code, message }: returning
        // it from inside a map() turns it into a task element and the real typed code
        // dies in board normalisation (invalid-task).
        const tasks = board.tasks.slice()
        for (let index = 0; index < tasks.length; index += 1) {
          const entry = tasks[index]
          if (String(entry.id) !== String(id) || entry.merge === null || entry.merge === undefined) continue
          const evidence = String(entry.evidence === undefined || entry.evidence === null ? '' : entry.evidence)
          const at = new Date(clock()).toISOString()
          const previousBase = typeof entry.merge.base === 'string' && entry.merge.base !== '' ? entry.merge.base : null
          const drift = previousBase !== null && previousBase !== built.base ? { from: previousBase, to: built.base, at: at } : entry.merge.targetDrift === undefined ? null : entry.merge.targetDrift
          const previousPrint = typeof entry.verifyFingerprint === 'string' && entry.verifyFingerprint !== '' ? entry.verifyFingerprint : null
          const verifyChanged = previousPrint !== null && rebuildVerifyPrint !== null && previousPrint !== rebuildVerifyPrint
          const note =
            'base-only drift：已在 ' + String(built.base) + ' 上重建候选并复跑验证（' + String(verifySpec.command) + '，通过），diff 与已验证提交等价，不新增评审轮次。' +
            (drift === null ? '' : ' target drift ' + drift.from + ' -> ' + drift.to + '。') +
            (verifyChanged ? ' verify fingerprint ' + previousPrint + ' -> ' + rebuildVerifyPrint + '。' : '')
          // T-201 baseOnlyDrift (table T25, document T25): a transition of the SAME
          // testing state (no new review/test round); routing it through the table
          // proves the merge request is still open and records the audit event.
          // A legacy card with testing + a resolved merge refuses here with
          // no-open-merge, and the caller must see that code.
          const driftEvent = enterState(entry, 'baseOnlyDrift', { task: entry, actor: 'host' }, clock())
          if (driftEvent.ok !== true) return { ok: false, code: driftEvent.code, message: driftEvent.message }
          tasks[index] = Object.assign({}, entry, {
            waitingReason: null,
            waitingDetail: null,
            base: built.base,
            targetBase: built.base,
            verifyFingerprint: rebuildVerifyPrint === null ? entry.verifyFingerprint : rebuildVerifyPrint,
            merge: Object.assign({}, entry.merge, {
              base: built.base,
              mergeCommit: built.head,
              rebuildAttempts: 0,
              targetDrift: drift,
              verifyChanged: verifyChanged ? true : entry.merge.verifyChanged === true,
              verifyFingerprints: verifyChanged ? { from: previousPrint, to: rebuildVerifyPrint } : entry.merge.verifyFingerprints === undefined ? null : entry.merge.verifyFingerprints,
            }),
            evidence: evidence === '' ? note : evidence + '\n' + note,
            history: (Array.isArray(entry.history) ? entry.history : []).concat([
              {
                at: new Date(clock()).toISOString(),
                by: 'scheduler',
                byName: null,
                from: 'testing',
                to: 'testing',
                note: '自动重建并合并（无冲突）：候选重建到 ' + String(built.base) + '，验证 ' + String(verifySpec.command) + ' 通过，不新增评审轮次',
              },
            ]),
          })
        }
        return { ok: true, board: Object.assign({}, board, { tasks: tasks }), events: [] }
      },
      context,
    )
    if (recorded.ok !== true) return recorded
    const merged = await mergeTestedCandidate(projectPath, id, 'system', context, { inQueue: false })
    // A conflict/failed candidate merge is RECORDED on the card (T22/T23) and
    // returns ok with merged=false; the fast path must not report it as merged.
    if (merged.ok === true && merged.merged !== true && merged.task !== null && merged.task !== undefined && merged.task.status === 'blocked') {
      const reason = merged.task.blockedReason === null || merged.task.blockedReason === undefined ? 'merge failed' : String(merged.task.blockedReason.code)
      return failure(reason, 'the rebuilt candidate could not be merged (' + reason + '); the card is blocked for its implementer')
    }
    if (merged.ok === true) return { ok: true, code: 'merged', merged: merged }
    await markWaiting(projectPath, id, 'candidate-stale', 'rebuilt candidate could not be merged: ' + String(merged.message || merged.code || ''), context)
    return failure('candidate-stale', 'the rebuilt candidate could not be merged: ' + String(merged.message || merged.code || ''))
  }

  function conflictsPrefix(conflicted) {
    return conflicted ? 'conflicted files: ' : ''
  }

  async function mergeReady(projectPath, systemContext, rebuiltThisSweep) {
    const read = await readBoardOrFail(projectPath)
    if (read.failed) return read.failed
    const candidates = read.board.tasks
      .filter((task) => mergeEligible(task))
      .map((task) => task.id)
      .sort()
    const merged = []
    const skipped = []
    for (const id of candidates) {
      if (mergingCandidates.has(scopedKey(projectPath, id))) {
        skipped.push({ id: id, code: 'merge-in-flight' })
        continue
      }
      const before = model.findTask(read.board, id)
      // Waiting for a manual rebase: not rebuilt, not re-notified. The card leaves
      // this queue entirely until a human/worker rebases and refreshes it.
      if (before !== undefined && before !== null && before.waitingReason === 'needs-rebase') {
        skipped.push({ id: id, code: 'needs-rebase' })
        continue
      }
      if (rebuiltThisSweep.has(id)) {
        skipped.push({ id: id, code: 'candidate-stale' })
        continue
      }
      if (before !== undefined && before !== null && before.merge !== null && before.merge !== undefined && typeof before.target === 'string') {
        const baseLooksReal = typeof before.merge.base === 'string' && /^[0-9a-f]{7,40}$/i.test(before.merge.base)
        const head = baseLooksReal ? await readTargetHead(projectPath, before.target) : { ok: false, unread: true }
        if (head.ok !== true && baseLooksReal) {
          // The target head could not be read: say so instead of leaving a
          // testing+passed+open card that nobody will ever advance.
          await markWaiting(projectPath, id, 'candidate-stale', 'target ' + String(before.target) + ' head is unreadable: ' + String(head.message || head.code || ''), systemContext)
          skipped.push({ id: id, code: 'candidate-stale' })
          continue
        }
        // Only real commits can be stale; synthetic/legacy labels ("base-sha")
        // and hand-written boards keep their historical behaviour.
        const headLooksReal = head.ok === true && /^[0-9a-f]{7,40}$/i.test(String(head.head))
        const stale = baseLooksReal && headLooksReal && before.merge.base !== head.head
        if (stale) {
          // the rebuild gate is a PASSED test round on an open request. A
          // pending round belongs to its tester: the candidate is not rebuilt and
          // the card is reported as such instead of being marked stale again.
          const test = before.test
          if (test === null || test === undefined || test.status !== 'passed') {
            skipped.push({ id: id, code: 'test-pending' })
            continue
          }
          // Fast path: rebuild against the new head and merge directly when the
          // verified branch head did not move (base-only drift).
          const fast = await rebuildAndMergeStale(projectPath, id, systemContext)
          skipped.push({ id: id, code: fast.ok === true ? 'candidate-fast-merged' : String(fast.code || 'candidate-stale'), conflict: fast.conflict })
          if (fast.ok === true) merged.push(id)
          continue
        }
      }
      let result = null
      try {
        const key = targetKey(projectPath, model.findTask(read.board, id))
        result = await serialised((token) => mergeOne(projectPath, id, 'system', systemContext, 'system', token), key)
      } catch (error) {
        result = failure('merge-error', messageOf(error))
      }
      if (result.ok === true && result.merged === false) {
        skipped.push({ id: id, code: result.retest === true ? 'retest' : 'merge-pending' })
        continue
      }
      if (result.ok === true) {
        merged.push(id)
        if (result.task !== null && result.task !== undefined) await notifyMergeOutcome(projectPath, result.task)
      } else {
        skipped.push({ id: id, code: result.code === undefined || result.code === null ? 'merge-refused' : String(result.code) })
      }
    }
    return ok({ merged, skipped })
  }

  return {
    mergeQueueKey, serialised, mergeOne, queueGuardedWriteTask, queueGuardedMarkWaiting,
    queueGuardedClearWaiting, mergeTestedCandidate, targetKey, branchBehind, rebaseDetail,
    setRebuildAttempts, queueTurnAbandoned, abandonedRefusal, rebuildAndMergeStale,
    mergeReady,
  }
}
