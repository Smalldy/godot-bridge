/** The shared tool and panel API. Wire project services here and route actions through their common gates. */
import { join } from 'node:path'
import { markDeferredReleaseReturned, reapDeferredReleases, AGENT_LIST_TIMEOUT_MS } from './task-agents.mjs'
import { createStageService } from './stage-service.mjs'
import { createStageCoordinator, applyStageDelivery } from './stage-coordinator.mjs'
import { HOST_ACTION_TIMEOUT_MS, normaliseVerify, VERIFY_DEFAULT_TIMEOUT_MS } from './schema.mjs'
import { createReadActions } from './actions/read.mjs'
import * as locks from './locks.mjs'
import * as model from './service.mjs'
import { ok, failure, messageOf } from './api-result.mjs'
import { createCallerHelpers } from './kernel/caller-helpers.mjs'
import { createCallerLookup } from './kernel/caller-lookup.mjs'
import { createGates } from './kernel/gates.mjs'
import { createVerdictGate } from './kernel/verdict-gate.mjs'
import { createHarnessActions } from './actions/harness.mjs'
import { createControlActions } from './actions/control.mjs'
import { createLifecycleActions } from './actions/lifecycle.mjs'
import { createMergeActions } from './actions/merge.mjs'
import { recordMergeResult, refreshMergeRequest, recordCandidate, testCandidateFor } from './merge.mjs'
import { createSubmitAction } from './actions/submit.mjs'
import { createTestVerdictActions } from './actions/test-verdicts.mjs'
import { validateTestRecord, buildCandidateArtifact, renderTestRecordEvidence, validateReviewRecord, renderReviewReasons, summariseArtifact } from './stage-contract.mjs'
import { createReviewVerdictActions } from './actions/review-verdicts.mjs'
import { createProjectActions } from './actions/project.mjs'
import { resolveProjectRoot, projectIdOf, readRoleConfig, writeRoleConfig } from './board.mjs'
import { createOnboardAction } from './actions/onboard.mjs'
import { resolveOnboardRoot, renderOnboardBrief, renderProjectLine, ONBOARD_VERSION, needsUserFor, decideOnboardStage, selectOnboardNext, checkTextOf, summariseBoard, blockedSuffixOf } from './onboard.mjs'
import { renderTaskLine } from './skill.mjs'
import { createActionPreflight } from './kernel/action-preflight.mjs'
import { DEV_ONLY_ACTIONS, indexHandlers, ACTIONS, READ_ACTIONS, AGENT_ACTIONS, USER_ONLY_ACTIONS } from './actions/registry.mjs'
import { createProjectAdminActions } from './actions/project-admin.mjs'
import { createTaskAdminActions } from './actions/task-admin.mjs'
import { createReportAction } from './actions/report.mjs'
import { createRoleActions } from './actions/roles.mjs'
import { createDecisionStore, fallbackDecisionPolicyView, decisionPolicyView } from './decisions.mjs'
import { writePolicyFor } from './state.mjs'
import { createDecisionActions } from './actions/decisions.mjs'
import { buildTaskSummary, buildTaskDetail } from './read-model.mjs'
import { dispatchPort } from './dispatch-port.mjs'
import { createSnapshot } from './snapshot.mjs'
import { createRolePreview } from './role-preview.mjs'
import { createWorktrees } from './worktrees.mjs'
import { createProjectScope } from './project-scope.mjs'
import { createSubmission } from './submission.mjs'
import { createProjectActivity } from './project-activity.mjs'
import { createDecisionPolicy } from './decision-policy.mjs'
import { createMergeQueue } from './merge-queue.mjs'
import { createBoardWrites } from './board-writes.mjs'
import { createWaiting } from './waiting.mjs'
import { createArchiveService } from './archive-service.mjs'
import { createProjectReadiness } from './project-readiness.mjs'
import { createHandoffActions } from './handoff-actions.mjs'
import { createDecisionRequests } from './decision-requests.mjs'
import { createDecisionExecutor } from './decision-executor.mjs'
import { createStageDecisions } from './stage-decisions.mjs'
import { createRecovery } from './recovery.mjs'
import { createMaintenance } from './maintenance.mjs'

const {
  brief: { reviewBriefFor, reworkBriefFor, testFailureBriefFor, testerBriefFor },
  workspace: { sessionOwnsProject },
  task: { REVIEW_MAX_ROUNDS, hostCheckEvidence, runHostCheck, verifyFingerprintFor, recordPhaseActivity, recordStageSlot, stageSlotOf },
} = dispatchPort

/** Action metadata is defined once in actions/registry.mjs. Re-export the
 * derived names so the tool, skill and route keep their existing imports. */
export { ACTIONS, AGENT_ACTIONS, DEV_ONLY_ACTIONS, READ_ACTIONS, USER_ONLY_ACTIONS }

/**
 * keep one memo map bounded. Expired entries are dropped first, then the
 * NEWEST `limit` entries survive (the caches are keyed by project|session, and a
 * long-lived host that cycles projects must not grow them without bound).
 * Exported so the bound is unit-testable without reaching into the closure.
 */
export function pruneBoundedCache(cache, options) {
  const o = options === undefined || options === null ? {} : options
  const now = Number.isFinite(o.now) ? o.now : Date.now()
  const ttlMs = Number.isFinite(o.ttlMs) ? o.ttlMs : 0
  const limit = Number.isFinite(o.limit) && o.limit > 0 ? Math.floor(o.limit) : 0
  if (ttlMs > 0) {
    for (const [key, entry] of cache) {
      const at = entry !== null && entry !== undefined && Number.isFinite(entry.at) ? entry.at : 0
      if (now - at > ttlMs) cache.delete(key)
    }
  }
  if (limit > 0 && cache.size > limit) {
    const entries = Array.from(cache.entries()).sort((left, right) => {
      const leftAt = left[1] !== null && left[1] !== undefined && Number.isFinite(left[1].at) ? left[1].at : 0
      const rightAt = right[1] !== null && right[1] !== undefined && Number.isFinite(right[1].at) ? right[1].at : 0
      return leftAt - rightAt
    })
    for (const [key] of entries.slice(0, cache.size - limit)) cache.delete(key)
  }
  return cache.size
}

/**
 * Tell the live assignee that the rebuilt test candidate failed the host check.
 * This is a worker resumption notice, not a merge-outcome notice: merge.status
 * is still open at this point.
 */
export async function notifyRetestFailure(stageAgents, task, id, check) {
  if (stageAgents === null || stageAgents === undefined || typeof stageAgents.sendAssignee !== 'function') {
    return { ok: false, code: 'agent-runtime-unavailable', message: 'no stage agent runtime' }
  }
  try {
    return await stageAgents.sendAssignee(
      task,
      'Host mechanical verification FAILED for ' + String(id) + ' after the target moved and the test candidate was rebuilt.\n\n' +
        hostCheckEvidence(check) +
        '\n\nFix it in the SAME worktree/branch and submit again.',
    )
  } catch (error) {
    return { ok: false, code: 'send-failed', message: String((error && error.message) || error) }
  }
}

/**
 * The [application] run/main_scene value of a project.godot text, or null.
 *
 * Godot refuses to run a project without one ("Can not run project: no main
 * scene defined"), so the tester brief has to know this BEFORE it points Godot
 * at the project. The file is Godot's own fixed-key config format: ';' starts a
 * comment, [section] switches the section and key=value carries the data. A
 * run/main_scene value is normally a quoted "res://..." path or a uid://
 * reference; an absent, empty or "null" value means there is no main scene.
 */
function projectMainSceneOf(text) {
  const rows = String(text === undefined || text === null ? '' : text).split(/\r?\n/)
  let section = ''
  let mainScene = null
  for (const raw of rows) {
    const line = raw.trim()
    if (line === '' || line.startsWith(';')) continue
    if (line.startsWith('[') && line.endsWith(']')) {
      section = line.slice(1, -1).trim()
      continue
    }
    if (section !== 'application') continue
    const equals = line.indexOf('=')
    if (equals < 1 || line.slice(0, equals).trim() !== 'run/main_scene') continue
    let value = line.slice(equals + 1).trim()
    if (value.startsWith('"')) {
      const close = value.indexOf('"', 1)
      value = close > 0 ? value.slice(1, close) : value.slice(1)
    } else {
      const comment = value.indexOf(';')
      if (comment >= 0) value = value.slice(0, comment).trim()
    }
    value = value.trim()
    mainScene = value === '' || value === 'null' || value === 'nil' ? null : value
  }
  return mainScene
}

/**
 * Describe the Godot project a tester brief is about: which project.godot was
 * found (the candidate checkout first, the project root second) and whether it
 * declares a main scene. Module-level so the brief tests can exercise the real
 * file scan against a fake filesystem.
 */
export async function readGodotProjectInfo(fs, enginePath, projectPath, candidatePath) {
  if (fs === undefined || fs === null || typeof fs.resolve !== 'function' || typeof fs.stat !== 'function') return { project: false }
  const files = []
  if (typeof candidatePath === 'string' && candidatePath.length > 0) files.push(join(candidatePath, 'project.godot'))
  if (typeof projectPath === 'string' && projectPath.length > 0) files.push(join(projectPath, 'project.godot'))
  for (const file of files) {
    try {
      const target = await fs.resolve(file, { cwd: projectPath })
      const info = await fs.stat(target)
      if (info === undefined || info === null) continue
      let mainScene = null
      if (typeof fs.readText === 'function') {
        try {
          mainScene = projectMainSceneOf(await fs.readText(target))
        } catch (error) {
          // The file exists but cannot be read: report "no main scene" rather
          // than telling the tester to start the project blindly.
          mainScene = null
        }
      }
      return {
        project: true,
        projectFile: file,
        enginePath: enginePath === undefined ? null : enginePath,
        mainScene,
        hasMainScene: mainScene !== null,
      }
    } catch (error) {
      // Not there; try the next location.
    }
  }
  return { project: false }
}

/**
 * Build the API over one state + scheduler.
 *
 * @param ctx - the row context; needs fs for openProject.
 * @param options.state - the shared state.
 * @param options.scheduler - the dispatcher (optional; tick/start still work).
 * @param options.git - the createGit facade shared with the dispatcher. Worktrees
 *   are the execution model, so a null/omitted facade means dispatch cannot
 *   start (start/approveStart refuse readably), and submit refuses a task whose
 *   worktree cannot be committed.
 * @param options.merger - the merge queue (merge.mjs). Merge actions refuse
 *   readably when it is absent; nothing else depends on it.
 * @param options.taskAgents - the per-root subagent facade. Stage transitions
 *   start a reviewer/tester child and record its Session id on the card; absent
 *   refuses those transitions with the typed agent-runtime-unavailable code.
 * @param options.autoMerge - true enables the host-driven merge sweep
 *   (autoMergePending): a ready open request is merged without any model
 *   action. Off by default so direct API users stay explicit.
 * @param options.godotPath - engine path shown in the tester brief. Omitted means
 *   "the godot-bridge godotPath setting, or godot on PATH".
 * @param options.harness - the isolated DSH test instance manager (harness.mjs).
 *   When present, the tester (or the user) can start/stop/restart it and run the
 *   smoke checks; absent refuses readably.
 * @param options.activity - the host activity ring (createActivity). The snapshot
 *   exposes its recent entries; absent means the panel simply has no history.
 * @param options.now - clock, for tests.
 */
export function createApi(ctx, options) {
  const opts = options === undefined ? {} : options
  const state = opts.state
  const scheduler = opts.scheduler === undefined ? null : opts.scheduler
  const git = opts.git === undefined ? null : opts.git
  const merger = opts.merger === undefined ? null : opts.merger
  // The execution edge: the card root's subagent tree. Without it, stage actions
  // refuse with the typed code agent-runtime-unavailable instead of reaching for
  // a removed Agent Teams roster.
  const taskAgents = opts.taskAgents === undefined || opts.taskAgents === null ? null : opts.taskAgents
  // the stage service proves a disposed child is gone by reading the live
  // tree. That read is the same O(tree) host call the release path must never
  // wait on unbounded, so the stage service gets a facade whose ONLY change is
  // the bounded read: everything else is the same object, and a read that
  // overruns simply cannot prove anything.
  const stageTaskAgents =
    taskAgents === null
      ? null
      : {
          get available() {
            return taskAgents.available
          },
          startReviewer: function (task, brief, extra) {
            return taskAgents.startReviewer(task, brief, extra)
          },
          startTester: function (task, brief, extra) {
            return taskAgents.startTester(task, brief, extra)
          },
          send: function (agentId, text, options) {
            return taskAgents.send(agentId, text, options)
          },
          release: function (agentId, releaseOptions) {
            return taskAgents.release(agentId, releaseOptions)
          },
          releaseTask: function (task, releaseOptions) {
            return taskAgents.releaseTask(task, releaseOptions)
          },
          taskAgentsFor: function (rootId) {
            return typeof taskAgents.taskAgentsFor === 'function' ? taskAgents.taskAgentsFor(rootId) : null
          },
          listFor: function (rootId) {
            return boundedAgentRowsFor(rootId)
          },
          markCallerReturned: function (agentId) {
            return markDeferredReleaseReturned(agentId)
          },
          drainDeferredReleases: function (options) {
            return reapDeferredReleases(options).catch(function () {
              return []
            })
          },
        }
  const stageAgents = stageTaskAgents === null ? null : createStageService({ taskAgents: stageTaskAgents })
  /**
   * reviewer/tester starts have ONE authority. Every path below (submit,
   * approveReview's tester, refreshMerge, the host retest, recoverWaiting and
   * the takeover/stage replacement) goes through this coordinator; none of them
   * may call stageAgents.startReviewer/startTester directly. The coordinator
   * re-reads the board inside its per-card queue, reuses an already-delivered
   * child, and records deliveredTo itself before releasing the queue.
   */
  // the orphan repair may compress its liveness window and backoff in a
  // test rig; production uses the coordinator defaults.
  const stageReconcile = opts.stageReconcile === undefined || opts.stageReconcile === null ? {} : opts.stageReconcile
  const stageCoordinator =
    stageAgents === null
      ? null
      : createStageCoordinator({
          stageService: stageAgents,
          // remove a delivery whose child PROVED terminated (guarded by the
          // id it was read with), so the round can be delivered again.
          clearDelivery: function (projectPath, taskId, kind, expectedId) {
            return clearDeadStageDelivery(projectPath, taskId, kind, expectedId)
          },
          liveConfirmMs: Number.isFinite(stageReconcile.liveConfirmMs) ? stageReconcile.liveConfirmMs : undefined,
          retryBaseMs: Number.isFinite(stageReconcile.retryBaseMs) ? stageReconcile.retryBaseMs : undefined,
          retryMaxMs: Number.isFinite(stageReconcile.retryMaxMs) ? stageReconcile.retryMaxMs : undefined,
          retryMaxAttempts: Number.isFinite(stageReconcile.retryMaxAttempts) ? stageReconcile.retryMaxAttempts : undefined,
          readBoard: async function (projectPath) {
            const read = await readBoardOrFail(projectPath)
            return read.failed === undefined ? { board: read.board } : { failure: read.failed }
          },
          recordDelivery: function (projectPath, taskId, kind, delivery) {
            return recordDeliveredTo(projectPath, taskId, kind, delivery)
          },
          // a reset that kept the delivery of a live child re-briefs that
          // SAME child with the new candidate brief instead of starting a second.
          sendBrief: function (task, kind, agentId, brief) {
            return sendStageBrief(task, kind, agentId, brief)
          },
          // the round's "awaiting-tester" marker is written by the delivery
          // attempt itself, so a failed delivery leaves a readable wait instead
          // of a card that silently owns nothing.
          noteWaiting: function (projectPath, taskId, reason, detail) {
            return noteStageWaiting(projectPath, taskId, reason, detail)
          },
          // Liveness is ONLY a handle this process already owns. The per-root
          // task-agent set answers by exact id without any agent-tree read; when
          // it cannot answer (another process started the child, or the facade
          // keeps no handles) the coordinator refuses to spawn instead of racing.
          localHandle: function (rootId, agentId) {
            if (taskAgents === null || typeof taskAgents.taskAgentsFor !== 'function') return null
            try {
              const instance = taskAgents.taskAgentsFor(rootId)
              if (instance === null || instance === undefined || typeof instance.handleFor !== 'function') return null
              return instance.handleFor(agentId) !== null
            } catch (error) {
              return null
            }
          },
          // Deferred: the clock const is defined below this block.
          clock: function () {
            return clock()
          },
        })
  const autoMerge = opts.autoMerge === true
  // The independent tester workflow (candidate checkout + host auto-merge) is
  // active when the production row wires the merge queue.
  const candidateWorkflow = merger !== null && typeof merger.createCandidate === 'function'
  const godotPath = typeof opts.godotPath === 'string' && opts.godotPath.length > 0 ? opts.godotPath : null
  const harness = opts.harness === undefined ? null : opts.harness
  const activity = opts.activity === undefined || opts.activity === null ? null : opts.activity
  // The row's directory creator. The fs facade never creates parent directories
  // (state.mjs and board.mjs both do it explicitly), so any nested write the API
  // owns — today the investigation report under .agents/reports — must ask for it.
  const ensureDir = typeof opts.ensureDir === 'function' ? opts.ensureDir : null
  // Host bounds: one async host action (candidate build/merge, queue turn, role
  // ensure, notification) must not hold the action or the serialised queue.
  const actionTimeoutMs = Number.isFinite(opts.actionTimeoutMs) ? Math.max(1, Math.floor(opts.actionTimeoutMs)) : HOST_ACTION_TIMEOUT_MS
  // the live agent tree is a host call whose cost is O(tree) — one read
  // took minutes on a large host and held the release/refresh waiting on it. Every
  // tree read this API makes is bounded by this, and a read that overruns answers
  // "unknown" instead of blocking the action that only wanted to confirm a child
  // it can no longer prove. The release itself never depends on this read.
  const agentListTimeoutMs = Number.isFinite(opts.agentListTimeoutMs) ? Math.max(1, Math.floor(opts.agentListTimeoutMs)) : AGENT_LIST_TIMEOUT_MS
  const clock = typeof opts.now === 'function' ? opts.now : () => state.clock()
  // the STABLE event keys of the requirement packet (§3.10). The API names
  // them; the scheduler owns their policy, labels and auto actions, and /state
  // reports the decision it wrote, so the two sides share the key, not the rules.
  const STAGE_EVENT_KEYS = Object.freeze({
    hostVerifyFail: 'host-verify-fail',
    mergeConflict: 'merge-conflict',
    workerLost: 'worker-lost',
    targetDrift: 'target-drift',
    reviewRounds: 'review-rounds-exhausted',
  })

  const {
    boundedAgentRowsFor, roleKindOfAgentName, notifyMergeOutcome, emitActivity, liveChildIdsOf,
    boundedAwait, actionTimeoutFailure, notifyAgent,
  } = createProjectActivity({
    taskAgents, agentListTimeoutMs, activity, actionTimeoutMs,
  })

  const callerHelpers = createCallerHelpers({ roleKindOfAgentName: roleKindOfAgentName })
  const callerIdentifiers = callerHelpers.callerIdentifiers
  const isAssignee = callerHelpers.isAssignee
  const callerLookupState = createCallerLookup({
    callerIdentifiers,
    roleKindOfAgentName,
  })
  const callerMemberOf = callerLookupState.callerMemberOf
  const callerRole = callerLookupState.callerRole
  const ownerOf = callerLookupState.ownerOf
  const assigneeMatches = callerLookupState.assigneeMatches
  const gates = createGates({
    callerRole,
    failure,
  })
  const roleAdminRefusal = gates.roleAdminRefusal
  const mergeRefusal = gates.mergeRefusal
  const harnessRefusal = gates.harnessRefusal
  const verdictGate = createVerdictGate({
    callerIdentifiers,
    isAssignee,
    failure,
  })
  const verdictRefusal = verdictGate.verdictRefusal
  const harnessActions = opts.harness === undefined ? {} : createHarnessActions({ harnessRefusal: harnessRefusal, harness: harness, ok: ok, failure: failure })

  // host decision requests persist beside the board. The store is the
  // primitive the create/timeout/lifecycle paths call; decisionList and
  // decisionAnswer are only its two transport actions. The panel role reaches
  // the same actions through the route (role 'user').
  const decisionStore = createDecisionStore({ fs: ctx.fs }, {
    now: clock,
    ensureDir,
    sandboxPolicyFor: writePolicyFor,
    // the global default lives beside the project registry (user-wide),
    // with the workspace copy as the sandbox-denied fallback.
    homeDir: opts.homeDir,
  })

  const {
    preflightProject, onboardWorkspaceOf, onboardProjectSummary, onboardDispatchSummary,
    preflightRefusal, worktreeRefusal,
  } = createProjectReadiness({
    git, ctx, state, readBoardOrFail, taskAgents, clock,
  })

  const {
    mutate, writeTask, heartbeat, stoppedTaskRefusal, attachActionEnvelope,
  } = createBoardWrites({
    state, readBoardOrFail, clock, callerMemberOf, isAssignee, scheduler, sessionIdOf, detailOf,
  })

  const {
    handoffOf, sessionGateFor, hostReads, agentRowsFor, pagedProjectScopeOf, projectScopeOf,
    agentTreeTimeoutMs, nextStepForScope, scopeRequestOf, META_CACHE_TTL_MS,
  } = createProjectScope({
    opts, taskAgents, pruneBoundedCache, boundedAwait, state, clock, readBoardOrFail,
  })

  const {
    skillsCatalog, rolePreviewFor, rolePreviewsFor,
  } = createRolePreview({
    readBoardOrFail, ctx,
  })

  const {
    worktreesCleanup, invalidateWorktreeCaches, worktreesProbe, worktreeSnapshot,
  } = createWorktrees({
    opts, git, readBoardOrFail,
  })

  const {
    cleanupInvestigation, readTargetHead, readBranchHead, prepareMergeRequest, buildArtifactFor,
    probeCommitsOf, writeReportFile,
  } = createSubmission({
    git, ensureDir, ctx,
  })

  const {
    withDecisionPolicy, effectiveDecisionEvents, recoverStageEvent, notifyStageRecovery,
    currentDecisionPolicyView, effectiveDecisionEvent,
  } = createDecisionPolicy({
    decisionStore, scheduler, emitActivity, readBoardOrFail,
  })

  const {
    markWaiting, clearWaiting,
  } = createWaiting({
    state, emitActivity, stageAgents, notifyAgent, notifyStageRecovery, STAGE_EVENT_KEYS, clock,
    effectiveDecisionEvent, decisionStore,
  })

  const {
    archivedTask, maybeArchive, settingsAction, archiveInfo, readArchivedCards,
  } = createArchiveService({
    clock, ctx, readBoardOrFail, ensureDir, state, detailOf, mutate,
  })

  const {
    clearDeadStageDelivery, redeliverStage, performTakeoverDecision, recordJoinDecision,
  } = createHandoffActions({
    state, stageCoordinator, candidateOf, godotInfoFor, stageAgents, liveChildIdsOf, stageCwdFor,
    readBoardOrFail, handoffOf, projectScopeOf, nextStepForScope, clock, scheduler, emitActivity,
  })

  const {
    actionDecisionGate, decisionDownstreamOf, sameDecisionIds, requestDeleteTreeDecision,
    decisionInputOf, decisionOutcomeCode, decisionOutcomeMessage, deliverDecisionResult,
  } = createDecisionRequests({
    sessionIdOf, ensureDir, ctx, taskInput, checkTarget, preflightRefusal, decisionStore,
    withDecisionPolicy, emitActivity, readBoardOrFail, effectiveDecisionEvent, notifyAgent,
  })

  const {
    mergeQueueKey, serialised, mergeOne, queueGuardedWriteTask, queueGuardedMarkWaiting,
    queueGuardedClearWaiting, mergeTestedCandidate, targetKey, branchBehind, rebaseDetail,
    setRebuildAttempts, queueTurnAbandoned, abandonedRefusal, rebuildAndMergeStale,
    mergeReady,
  } = createMergeQueue({
    readTargetHead, merger, writeTask, markWaiting, clearWaiting, readBoardOrFail, stageCoordinator, emitActivity,
    stageAgents, boundedAwait, actionTimeoutFailure, actionTimeoutMs, worktreeRootOf, clock,
    writeByName, notifyMergeOutcome, notifyStageRecovery, STAGE_EVENT_KEYS, buildArtifactFor, ctx,
    candidateWorkflow, notifyRetestFailure, stageCwdFor, godotInfoFor, readBranchHead, git,
  })

  const {
    reconcileOrphanTestRounds, recoverWaiting,
  } = createRecovery({
    stageCoordinator, candidateOf, godotInfoFor, stageCwdFor, clearWaiting, readBoardOrFail,
    rebuildAndMergeStale, performResolved, emitActivity,
  })

  const { maintainProject, stopMaintenance } = createMaintenance({
    leaseGate: opts.leaseGate, maybeArchive, reconcileOrphanTestRounds, readBoardOrFail,
    recoverWaiting, mergeReady: autoMerge && merger ? mergeReady : null, state, clock,
  })

  const {
    snapshot, taskList, boardPage, boardSizeOf, environmentSnapshot, metadata, activityTimeline,
    taskDetail,
  } = createSnapshot({
    ctx, hostReads, activity, state, scheduler, git, merger, taskAgents, agentRowsFor, boundedAwait,
    pagedProjectScopeOf, projectScopeOf, agentTreeTimeoutMs, worktreeSnapshot, archiveInfo,
    currentDecisionPolicyView, rolePreviewsFor, nextStepForScope, readBoardOrFail, clock,
    scopeRequestOf, META_CACHE_TTL_MS, pruneBoundedCache, readViewOf, decisionStore,
    withDecisionPolicy, archivedTask, readArchivedCards, summaryOf, worktreeRootOf,
  })

  // Read-side handlers live in actions/read.mjs; this factory receives the API
  // helpers so board/list/get/locks keep their exact semantics.
  const readActions = createReadActions({
    snapshot,
    readBoardOrFail,
    state,
    locks,
    model,
    archivedTask,
    detailOf,
    candidateOf,
    callerSessionId,
    // the tool list IS /list. One handler, one page shape, one cursor —
    // the tool and the panel cannot answer two different lists again.
    taskList,
    // the agent-facing board read. One summary page + the board facts a
    // reader needs (counts/dispatch/locks/seq), never the 4.85 MB full snapshot.
    boardPage,
    ok,
    failure,
  })

  const controlActions = createControlActions({
    mutate,
    model,
    clock,
    scheduler,
    maybeArchive,
    ok,
    failure,
  })
  const lifecycleActions = createLifecycleActions({
    readBoardOrFail,
    model,
    writeTask,
    clock,
    writeByName,
    state,
    ctx,
    cleanupInvestigation,
    failure,
    // cancel/block/reopen/retry dispose the card's stage children, not
    // only interrupt its worker.
    stageAgents,
    // unblocking a reviewing/testing card restores the paused round; the
    // same provisioning a takeover uses starts a live reviewer/tester for it.
    redeliverStage,
  })
  const mergeActions = createMergeActions({
    mergeRefusal,
    mergeQueueKey,
    serialised,
    mergeOne,
    notifyMergeOutcome,
    readBoardOrFail,
    model,
    // every board write handed to the merge actions is guarded by the
    // queue turn's cancellation token, so an abandoned turn cannot land a late
    // refresh/outcome (the caller already got 'queue-timeout').
    writeTask: queueGuardedWriteTask,
    recordMergeResult,
    clock,
    writeByName,
    emitActivity,
    refreshMergeRequest,
    ownerOf,
    assigneeMatches,
    callerMemberOf,
    readTargetHead,
    readBranchHead,
    git,
    messageOf,
    stageAgents,
    stageCoordinator,
    // refreshMerge must prove the previous reviewer/tester is gone before
    // it starts the next one. T-221: that tree read is bounded and answers "cannot
    // tell" when it overruns, so a hung catalog cannot hold the merge queue.
    liveStageIds: liveChildIdsOf,
    markWaiting: queueGuardedMarkWaiting,
    clearWaiting: queueGuardedClearWaiting,
    reviewBriefFor,
    ok,
    failure,
  })
  const submitActions = createSubmitAction({
    readBoardOrFail,
    taskForContext,
    model,
    clock,
    prepareMergeRequest,
    REVIEW_MAX_ROUNDS,
    stageCoordinator,
    markWaiting,
    writeTask,
    writeByName,
    clearWaiting,
    recordStageSlot,
    ctx,
    locks,
    state,
    enforceReviewRoundLimit,
    releaseTaskLocks,
    emitActivity,
    reviewBriefFor,
    ok,
    failure,
  })
  const testVerdictActions = createTestVerdictActions({
    verdictRefusal,
    stageAgents,
    readBoardOrFail,
    model,
    writeTask,
    clock,
    writeByName,
    state,
    testerBriefFor,
    godotInfoFor,
    recordDeliveredTo,
    emitActivity,
    recordStageSlot,
    ctx,
    candidateWorkflow,
    normaliseVerify,
    VERIFY_DEFAULT_TIMEOUT_MS,
    boundedAwait,
    mergeTestedCandidate,
    actionTimeoutMs,
    actionTimeoutFailure,
    merger,
    worktreeRootOf,
    serialised,
    targetKey,
    testFailureBriefFor,
    validateTestRecord,
    buildCandidateArtifact,
    renderTestRecordEvidence,
    ok,
    failure,
  })
  const reviewVerdictActions = createReviewVerdictActions({
    verdictRefusal,
    readBoardOrFail,
    model,
    writeTask,
    clock,
    writeByName,
    candidateWorkflow,
    boundedAwait,
    serialised,
    targetKey,
    merger,
    worktreeRootOf,
    actionTimeoutMs,
    actionTimeoutFailure,
    branchBehind,
    rebaseDetail,
    markWaiting,
    setRebuildAttempts,
    normaliseVerify,
    runHostCheck,
    verifyFingerprintFor,
    ctx,
    hostCheckEvidence,
    recordCandidate,
    emitActivity,
    clearStageSlots,
    reworkBriefFor,
    stageAgents,
    stageCoordinator,
    state,
    testerBriefFor,
    godotInfoFor,
    reviewBriefFor,
    validateReviewRecord,
    renderReviewReasons,
    buildCandidateArtifact,
    summariseArtifact,
    buildArtifactFor,
    ok,
    failure,
  })
  const projectActions = createProjectActions({
    state,
    fs: ctx.fs,
    sessionIdOf,
    preflightProject,
    remember,
    snapshot,
    // the TOOL's openProject answer is a TaskSummary page + the binding
    // facts (preflight/registry), not the full detail + host inventory snapshot.
    boardPage,
    resolveProjectRoot,
    messageOf,
    failure,
  })
  const onboardActions = createOnboardAction({
    callerSessionId,
    clock,
    onboardWorkspaceOf,
    state,
    resolveOnboardRoot,
    ctx,
    renderOnboardBrief,
    renderProjectLine,
    ONBOARD_VERSION,
    onboardProjectSummary,
    onboardDispatchSummary,
    needsUserFor,
    decideOnboardStage,
    selectOnboardNext,
    preflightProject,
    checkTextOf,
    resolveProjectRoot,
    projectIdOf,
    sessionOwnsProject,
    remember,
    git,
    summariseBoard,
    boardSizeOf,
    environmentSnapshot,
    messageOf,
    renderTaskLine,
    blockedSuffixOf,
    // handoff inventory + the two decisions the user can make.
    handoffFor: handoffOf,
    performTakeover: performTakeoverDecision,
    recordJoin: recordJoinDecision,
    ok,
    failure,
  })
  const actionPreflight = createActionPreflight({
    ownerOf,
    heartbeat,
    stoppedTaskRefusal,
    recordPhaseActivity,
    ctx,
    DEV_ONLY_ACTIONS,
    readBoardOrFail,
    model,
    failure,
  })
  const projectAdminActions = createProjectAdminActions({
    roleAdminRefusal,
    skillsCatalog,
    readBoardOrFail,
    worktreesCleanup,
    callerSessionId,
    ok,
  })
  const taskAdminActions = createTaskAdminActions({
    callerSessionId,
    taskInput,
    checkTarget,
    sessionIdOf,
    mutate,
    model,
    clock,
    detailOf,
    writeTask,
    locks,
    state,
    preflightRefusal,
    // create/start share the snapshot's session/handoff gate.
    sessionGate: sessionGateFor,
    readBoardOrFail,
    worktreeRefusal,
    scheduler,
    stageAgents,
    ctx,
    ok,
    failure,
  })
  const reportActions = createReportAction({
    readBoardOrFail,
    taskForContext,
    probeCommitsOf,
    writeTask,
    model,
    clock,
    writeByName,
    locks,
    state,
    writeReportFile,
    cleanupInvestigation,
    emitActivity,
    ok,
    failure,
  })
  const roleActions = createRoleActions({
    roleAdminRefusal,
    readRoleConfig,
    fs: ctx.fs,
    callerSessionId,
    rolePreviewFor,
    persistRoles,
    emitActivity,
    sessionIdOf,
    clock,
    ok,
    failure,
  })

  const {
    applyStagePolicyOption, executeStageTimeoutAction,
  } = createStageDecisions({
    readBoardOrFail, decisionOutcomeCode, stageAgents, liveChildIdsOf, clock, writeTask, scheduler,
    stageCoordinator, candidateOf, godotInfoFor, stageCwdFor, emitActivity, lifecycleActions,
    decisionOutcomeMessage, decisionDownstreamOf, requestDeleteTreeDecision, effectiveDecisionEvent,
  })

  const {
    executeDecisionAction, applyExpiredDecisions,
  } = createDecisionExecutor({
    readBoardOrFail, decisionDownstreamOf, sameDecisionIds, requestDeleteTreeDecision, stageAgents,
    state, mutate, clock, decisionInputOf, taskAdminActions, decisionOutcomeCode,
    decisionOutcomeMessage, lifecycleActions, effectiveDecisionEvent, executeStageTimeoutAction,
    deliverDecisionResult, withDecisionPolicy,
  })

  const decisionActions = createDecisionActions({
    decisions: decisionStore,
    ok,
    failure,
    // the answer carries the freshly resolved policy view, so the panel
    // re-renders the saved values without a second round trip.
    policyView: function (read) {
      return read === null || read === undefined
        ? fallbackDecisionPolicyView('unreadable', 'the decision policy could not be read')
        : decisionPolicyView(read)
    },
    // the panel must be told the server's timeout policy (a protected
    // danger default never auto-runs), and an answered/expired ACTION decision
    // is executed here, once, before the answer is returned.
    decorate: withDecisionPolicy,
    applyAnswered: executeDecisionAction,
    byOf: function (context) {
      return context !== null && context !== undefined && typeof context.by === 'string' && context.by !== '' ? context.by : '@unknown'
    },
  })
  const handlers = indexHandlers([
    { openProject: projectActions.openProject, onboard: onboardActions.onboard },
    projectAdminActions, roleActions, readActions, decisionActions, taskAdminActions,
    controlActions, mergeActions, submitActions, reportActions, reviewVerdictActions,
    testVerdictActions, lifecycleActions,
  ])
  for (const [action, handle] of Object.entries(harnessActions)) handlers.set(action, handle)
  // Only the dispatch leader can consume deadlines. A poll cannot run a decision.
  scheduler?.attachStageHost?.({
    request: (projectPath, input) => decisionStore.request(projectPath, input, { by: 'host' }),
    async sweep(projectPath) {
      const swept = await decisionStore.sweep(projectPath)
      if (!swept.ok) return swept
      const applied = await applyExpiredDecisions(projectPath, swept.expired)
      return { ok: true, expired: swept.expired, applied }
    },
    policyFor: effectiveDecisionEvents,
    applyOption: applyStagePolicyOption,
    recover: recoverStageEvent,
  })

  function writeByName(context) {
    if (context === undefined || context === null) return null
    const by = typeof context.by === 'string' ? context.by : ''
    // Host automation keeps its literal word even when the call is routed with a
    // user-shaped context (the automatic merge sweep does exactly that).
    if (by === 'system' || by === 'host' || by === 'scheduler') return by
    if (context.role === 'user') return '你'
    const member = callerMemberOf(context)
    if (member !== null && member !== undefined && typeof member.name === 'string' && member.name !== '') return member.name
    return null
  }
  /** The caller's Team membership and role kind, when the registry is active. */
  function worktreeRootOf(board) {
    const settings = board === undefined || board === null || board.dispatch === undefined || board.dispatch === null ? null : board.dispatch.worktree
    return settings !== null && settings !== undefined && typeof settings.root === 'string' && settings.root.length > 0 ? settings.root : '.worktrees'
  }
  /** The candidate checkout of a task in testing, for the panel and the brief. */
  function candidateOf(projectPath, board, task) {
    if (task === null || task === undefined || task.status !== 'testing') return null
    const merge = task.merge
    if (merge === null || merge === undefined || typeof merge !== 'object' || typeof merge.mergeCommit !== 'string' || merge.mergeCommit.length === 0) return null
    const candidate = testCandidateFor(projectPath, worktreeRootOf(board), task.id)
    return { path: candidate.path, branch: candidate.branch, base: typeof task.base === 'string' ? task.base : null, head: merge.mergeCommit }
  }
  /**
   * the directory a tester's shell must start in.
   *
   * The tester belongs to the CANDIDATE checkout built from the target head,
   * never to the task worktree and never to the main checkout. A candidate with
   * no path yields null: no cwd is passed at all instead of guessing one.
   */
  function stageCwdFor(candidate) {
    return candidate !== null && candidate !== undefined && typeof candidate.path === 'string' && candidate.path.trim() !== '' ? { cwd: candidate.path.trim() } : null
  }
  /**
   * Is the project (or its candidate checkout) a Godot project, and does it
   * declare a main scene? Used by the tester brief: a project WITHOUT
   * [application] run/main_scene must never be launched as a project.
   */
  async function godotInfoFor(projectPath, candidatePath) {
    return readGodotProjectInfo(ctx === undefined || ctx === null ? null : ctx.fs, godotPath, projectPath, candidatePath)
  }
  /**
   * remember WHO a stage brief was handed to, with the delivery
   * generation, on the card itself.
   *
   * This is the coordinator's write seam, so it returns a typed result instead of
   * swallowing errors: the coordinator has just started a child and MUST dispose
   * it when the delivery cannot land. The CAS transaction refuses a delivery when
   * the round it was decided on already moved (a verdict landed, the round was
   * replaced) or a newer generation owns the round — a late child can never
   * overwrite the current one.
   */
  async function recordDeliveredTo(projectPath, taskId, kind, delivery) {
    if (delivery === null || delivery === undefined || typeof delivery !== 'object') {
      return { ok: false, code: 'invalid-delivery', message: 'a stage delivery needs the child it records' }
    }
    const id = delivery.id === undefined || delivery.id === null ? '' : String(delivery.id)
    if (id === '') return { ok: false, code: 'invalid-delivery', message: 'a stage delivery needs a child id' }
    const name = typeof delivery.name === 'string' && delivery.name !== '' ? delivery.name : null
    // an abandoned merge-queue turn may not land a late delivery either.
    if (queueTurnAbandoned()) return abandonedRefusal('stage delivery', String(taskId))
    const record = {
      id,
      name,
      at: typeof delivery.at === 'string' && delivery.at !== '' ? delivery.at : new Date(clock()).toISOString(),
      generation: Number.isFinite(delivery.generation) ? Math.floor(delivery.generation) : null,
      roundAt: typeof delivery.roundAt === 'string' && delivery.roundAt !== '' ? delivery.roundAt : null,
    }
    try {
      const applied = await state.apply(projectPath, (board) => applyStageDelivery(board, taskId, kind, record), writePolicyFor(projectPath))
      if (applied.failed !== null) {
        return { ok: false, code: applied.failed.code, message: applied.failed.message }
      }
      return { ok: true }
    } catch (error) {
      return { ok: false, code: 'delivery-write-failed', message: messageOf(error) }
    }
  }
  /** Drop a task's stage-queue residue when it leaves a stage (rework, verdict,
   * a new review round). A position from round N must never render in round N+1. */
  function clearStageSlots(taskId) {
    recordStageSlot(ctx, taskId, 'reviewer', null, null)
    recordStageSlot(ctx, taskId, 'tester', null, null)
  }
  /**
   * Best-effort message to one Team member by name. Every failure — no team
   * service, no lead, no such member, a refused mailbox — is swallowed: a
   * notification must never fail a submit or a merge.

  /**
   * Host policy: a task that keeps coming back from review is blocked for
   * triage instead of looping forever. Returns the blocked task detail or null
   * when the task is within the round budget.
   */
  async function enforceReviewRoundLimit(projectPath, task) {
    if (task === null || task === undefined || task.review === null || task.review === undefined) return null
    if (!(task.review.attempt > REVIEW_MAX_ROUNDS)) return null
    const systemContext = { projectPath: projectPath, by: 'system', role: 'user', agent: null }
    const blocked = await writeTask(
      projectPath,
      task.id,
      (board) =>
        model.blockTask(board, task.id, clock(), 'system', 'review round limit reached (' + String(REVIEW_MAX_ROUNDS) + '); blocked for triage', null, {
          reason: { code: 'review-round-limit', detail: 'review round limit reached (' + String(REVIEW_MAX_ROUNDS) + '); only reopen escapes this block' },
          actor: 'host',
        }),
      systemContext,
    )
    if (blocked.ok !== true) return null
    // the card is leaving its active phases for triage, so its spawned
    // worker/reviewer/tester must be disposed instead of silently staying alive.
    if (stageAgents !== null && typeof stageAgents.releaseTask === 'function') {
      try {
        await stageAgents.releaseTask(task, { roles: ['worker', 'reviewer', 'tester'], reason: 'review round limit' })
      } catch (error) {}
    }
    emitActivity(null, 'error', 'review round limit reached; task blocked', task.id, 'system')
    const ownerId = task.assignee === null || task.assignee === undefined ? null : task.assignee.session
    if (typeof ownerId === 'string' && ownerId !== '') {
      await notifyAgent(task.ownerSession, ownerId, 'Task ' + task.id + ' was blocked after ' + String(REVIEW_MAX_ROUNDS) + ' review rounds without approval. Read the review reasons on the board and ask the Lead for triage.')
    }
    // T-197 event 10: review rounds exhausted is notify + block (never an
    // automatic approval). Recorded on the activity stream and the card history.
    await notifyStageRecovery(projectPath, blocked.task === null || blocked.task === undefined ? task : blocked.task, STAGE_EVENT_KEYS.reviewRounds, String(REVIEW_MAX_ROUNDS) + ' review rounds without approval; blocked for triage')
    return blocked
  }
  /** Release the locks of a submitted task; called after any stage change. */
  function releaseTaskLocks(projectPath, taskId) {
    const released = locks.releaseTask(state.locksFor(projectPath).locks, taskId)
    if (released.ok === true) state.locksFor(projectPath).locks = released.locks
  }
  async function persistRoles(projectPath, config) {
    const written = await writeRoleConfig(
      { fs: ctx.fs },
      { projectPath: projectPath, config: config, sandboxPolicy: writePolicyFor(projectPath), signal: undefined },
    )
    return written
  }
  /** The scheduler follows the project whose board was last touched. T-152: the
   * caller's session is recorded on that project's participating-session SET, so
   * a project accumulates EVERY session that worked on it instead of one "last"
   * session. The session is passed explicitly (null when unknown). */
  function remember(projectPath, sessionId) {
    state.noteProject(projectPath, typeof sessionId === 'string' && sessionId !== '' ? sessionId : null)
  }
  async function readBoardOrFail(projectPath) {
    // the board read is stat-validated and cache-backed, so `cached` here
    // says this request did NOT decode the file. It travels with the board for the
    // diagnostic timings; no caller has to know how the read was answered.
    const read = await state.read(projectPath)
    if (read.failed !== null) return { failed: read.failed }
    return { board: read.board, version: read.version, size: read.size, cached: read.cached === true }
  }
  /**
   * re-brief a stage child that a reset KEPT.
   *
   * The child is the same activation the previous generation delivered to; the
   * new candidate brief asks it to test the rebuilt candidate. This is the only
   * path allowed to talk to a stage child WITHOUT starting a new one, which is
   * exactly why the coordinator owns the decision and this function only sends.
   */
  async function sendStageBrief(task, kind, agentId, brief) {
    if (stageTaskAgents === null || typeof stageTaskAgents.send !== 'function') {
      return { ok: false, code: 'agent-runtime-unavailable', message: 'no stage runtime to re-brief the live ' + String(kind) }
    }
    const rootId = task !== null && task !== undefined && typeof task.ownerSession === 'string' && task.ownerSession !== '' ? task.ownerSession : null
    try {
      await stageTaskAgents.send(agentId, brief, rootId === null ? {} : { rootId: rootId })
      return { ok: true, agentId: agentId }
    } catch (error) {
      return { ok: false, code: 'send-failed', message: messageOf(error) }
    }
  }
  /**
   * the coordinator's waiting marker. It is written when a delivery could
   * not land, and cleared ONLY by a later successful delivery — never by the
   * board's other gates (candidate-stale/tester-unavailable belong to them).
   */
  async function noteStageWaiting(projectPath, taskId, reason, detail) {
    if (reason === null || reason === undefined || reason === '') return clearAwaitingTester(projectPath, taskId)
    return markWaiting(projectPath, taskId, reason, detail, { projectPath: projectPath, by: 'host', role: 'user', agent: null })
  }
  /**
   * Drop the coordinator's own delivery markers ('awaiting-tester',
   * 'delivery-failed'); any other wait stays. T-261: a later successful delivery
   * must clear the delivery-failed marker too, or a repaired round would keep
   * showing the failure forever.
   */
  async function clearAwaitingTester(projectPath, taskId) {
    try {
      return await state.apply(
        projectPath,
        (board) => {
          const task = model.findTask(board, taskId)
          if (task === undefined || task === null) return null
          if (task.waitingReason !== 'awaiting-tester' && task.waitingReason !== 'delivery-failed') return null
          const tasks = board.tasks.map((entry) =>
            String(entry.id) === String(taskId) ? Object.assign({}, entry, { waitingReason: null, waitingDetail: null }) : entry,
          )
          return { ok: true, board: Object.assign({}, board, { tasks: tasks }), events: [] }
        },
        writePolicyFor(projectPath),
      )
    } catch (error) {
      return { failed: { code: 'waiting-clear-failed', message: messageOf(error) } }
    }
  }
  /**
   * the per-request READ VIEW — the process facts a pure projection
   * cannot know. Every surface builds it HERE, once, and hands it to the same
   * read model (read-model.mjs), so the same card cannot be projected two ways:
   *
   *   locks      the in-memory lock table (waitingReason 'file-lock')
   *   stageSlot  the stage slot this process recorded (queuePosition, deliveredAt)
   *   candidate  the testing candidate checkout (a small {path,branch,base,head})
   */
  function readViewOf(projectPath, board) {
    return {
      locks: state.visibleLocks(projectPath, board, clock()),
      stageSlot: function (task, kind) {
        return stageSlotOf(ctx, task === null || task === undefined ? null : task.id, kind)
      },
      candidate:
        typeof projectPath === 'string' && projectPath !== ''
          ? function (task) {
              return candidateOf(projectPath, board, task)
            }
          : null,
    }
  }
  /** One card as the frozen TaskSummary (the only shape /state/list/tool list sends). */
  function summaryOf(board, task, now, view) {
    return buildTaskSummary(board, task, now, view === undefined ? readViewOf(null, board) : view)
  }
  /** One card as the frozen TaskDetail (the summary plus the detail-class fields). */
  function detailOf(board, task, now, view) {
    return buildTaskDetail(board, task, now, view === undefined ? readViewOf(null, board) : view)
  }
  function canonicalFiles(projectPath, input) {
    if (input === undefined || input === null || !Array.isArray(input)) return { ok: true, files: undefined }
    try {
      return { ok: true, files: locks.canonicalList(projectPath, input) }
    } catch (error) {
      return failure('invalid-path', messageOf(error))
    }
  }
  /** Build the input for create/update with canonical file paths. */
  function taskInput(projectPath, input) {
    const source = input === undefined ? {} : input
    const files = canonicalFiles(projectPath, source.writeFiles)
    if (files.ok !== true) return files
    const result = {}
    for (const key of ['title', 'spec', 'acceptance', 'priority', 'maxAttempts', 'dependsOn', 'note', 'verify', 'verification', 'target', 'kind']) {
      if (source[key] !== undefined) result[key] = source[key]
    }
    if (files.files !== undefined) result.writeFiles = files.files
    return { ok: true, input: result }
  }
  /** Validate a requested target branch: legal name, exists locally. */
  async function checkTarget(projectPath, value) {
    if (value === undefined) return { ok: true, target: undefined }
    if (value === null || String(value).trim() === '') return { ok: true, target: null }
    const target = String(value).trim()
    if (target.length > 200 || /[\s~^:?*\[\\]/.test(target) || target.indexOf('..') >= 0 || target.charAt(0) === '/' || target.charAt(0) === '.' || target.slice(-1) === '/' || target.slice(-5) === '.lock') {
      return failure('invalid-target', 'target ' + JSON.stringify(target) + ' is not a legal branch name')
    }
    if (git === null) return { ok: true, target: target }
    let exists = false
    try {
      const checked = await git.branchExists(projectPath, target)
      exists = checked.ok === true && checked.exists === true
    } catch (error) {
      exists = false
    }
    if (exists === true) return { ok: true, target: target }
    const read = await readBoardOrFail(projectPath)
    const available = new Set(['main'])
    if (read.failed === undefined) {
      const current = await git.currentBranch(projectPath)
      if (current.ok === true && typeof current.branch === 'string' && current.branch !== '') available.add(current.branch)
      for (const task of read.board.tasks) if (typeof task.target === 'string' && task.target !== '') available.add(task.target)
    }
    return failure('unknown-target', 'target branch ' + target + ' does not exist in this repository; available branches: ' + Array.from(available).join(', '))
  }
  function taskForContext(board, id, context) {
    const task = model.findTask(board, id)
    if (task === undefined) return failure('unknown-task', 'no task with id ' + String(id))
    const owner = ownerOf(context)
    if (!assigneeMatches(task, owner)) {
      return failure('not-assignee', task.id + ' is assigned to ' + String(task.assignee === null ? 'someone else' : task.assignee.name))
    }
    return { ok: true, task: task }
  }
  // ── actions ──────────────────────────────────────────────────────────────

  /**
   * The one project-resolution rule for the tool and the API: an explicit
   * `project` argument wins, otherwise the session workspace is walked up to the
   * nearest git project, otherwise a readable no-project-bound refusal. There is
   * no process.cwd() or global-hint fallback.
   */
  /** The session this tool call belongs to (agent id/session), or null. */
  function sessionIdOf(context) {
    if (context === undefined || context === null) return null
    const agent = context.agent
    const id = agent !== null && agent !== undefined && typeof agent.id === 'string' && agent.id.length > 0 ? agent.id : agent !== null && agent !== undefined && typeof agent.session === 'string' ? agent.session : typeof context.sessionId === 'string' ? context.sessionId : null
    return id !== null && id.length > 0 ? id : null
  }
  /**
   * The session a call belongs to (T-110): the tool path carries it on the agent,
   * the panel path carries it in the body/query (routes forward it as `session`).
   * Null means "no identity" — the legacy single-lead fallback then applies to the
   * team lookup, exactly like dispatch.
   */
  function callerSessionId(source, context) {
    const fromContext = sessionIdOf(context)
    if (fromContext !== null) return fromContext
    const raw = source === undefined || source === null ? null : source.session
    return typeof raw === 'string' && raw.trim().length > 0 ? raw.trim() : null
  }
  async function perform(action, input, context) {
    const source = input === undefined || input === null ? {} : input
    if (action === 'openProject') {
      return handlers.get(action)(source, context)
    }
    if (action === 'onboard') {
      // onboarding answers BEFORE project resolution — "this session has
      // no project bound yet" is exactly the state it exists to resolve.
      return handlers.get(action)(source, context)
    }
    const incoming = await projectActions.resolveIncoming(source, context)
    if (incoming.ok !== true) return incoming
    const projectPath = incoming.root
    // every action knows which Agent called it, so a release can tell a
    // stage child apart from the caller that is still waiting for the result.
    const actionContext = Object.assign({}, context, {
      resolvedFrom: incoming.resolvedFrom,
      callerAgentId: sessionIdOf(context),
      // the per-call write tracker the success envelope reads.
      writeTracker: { seq: null, ids: [] },
    })
    const result = await performResolved(action, source, actionContext, projectPath)
    // a merge can change merged/clean state without moving the worktree
    // HEAD, so the probe cache must be dropped for this project.
    if (result !== null && result !== undefined && result.ok === true && ['mergeRequest', 'refreshMerge', 'passTest'].indexOf(action) >= 0) invalidateWorktreeCaches(projectPath)
    // a successful WRITE answers what changed (seq/affected/changed) and
    // never the board itself; a read keeps its own payload untouched.
    return attachActionEnvelope(action, result, actionContext.writeTracker, projectPath)
  }
  async function performResolved(action, source, context, projectPath) {
    remember(projectPath, sessionIdOf(context))
    const now = clock()
    // Panel polling must never renew a worker lease or mark stage activity.
    if (action === 'decisionList') return handlers.get(action)(source, context, projectPath, now)
    const preflightRefusal = await actionPreflight.run(action, source, context, projectPath, now)
    if (preflightRefusal !== null) return preflightRefusal
    // an Agent's create/start/reopen/delete/cancel is a QUESTION to the
    // human first. The panel (role 'user') is the human, so its own calls run.
    const decisionRefusal = await actionDecisionGate(action, source, context, projectPath, now)
    if (decisionRefusal !== null) return decisionRefusal
    const handle = handlers.get(action)
    if (!handle) return failure('unknown-action', 'unknown action ' + String(action))
    if (action === 'settings') return settingsAction(source, context, projectPath, handle)
    return handle(source, context, projectPath, now)
  }
  /**
   * retire queued self-releases whose turn has ended. The verdict action
   * queues its caller; the host tick (and the agent/status event) drains it, so
   * a reviewer/tester is never disposed while its tool result is in flight and
   * never stays running as a zombie afterwards.
   */
  async function reapStageReleases(options) {
    if (stageAgents === null || typeof stageAgents.drainDeferredReleases !== 'function') return []
    try {
      return await stageAgents.drainDeferredReleases(options)
    } catch (error) {
      return []
    }
  }
  return {
    perform,
    snapshot,
    // the deferred half of the snapshot, served independently so the
    // first paint and the header never wait for a host inventory.
    metadata,
    // the activity timeline is its own read (its cursor is per caller, so
    // it can never be part of the cached /meta build). Named apart from the
    // in-memory host activity ring, which is a different thing.
    activity: activityTimeline,
    worktrees: worktreesProbe,
    taskDetail,
    taskList,
    maintainProject,
    stopMaintenance,
    autoMergePending: maintainProject,
    // the orphan test-round reconciler. autoMergePending calls it at boot
    // and on every tick; it is also exposed so a host can run it on its own.
    reconcileStageRounds: reconcileOrphanTestRounds,
    reapStageReleases,
    actions: ACTIONS,
    readActions: READ_ACTIONS,
    // the decision primitives other cards call from create/timeout/
    // lifecycle paths. They are not actions; decisionList/decisionAnswer are.
    decisions: decisionStore,
    requestDecision: function (projectPath, input, context) {
      return decisionStore.request(projectPath, input, context)
    },
    answerDecision: function (projectPath, input, context) {
      return decisionStore.answer(projectPath, input, context)
    },
    expireDecisions: function (projectPath) {
      return decisionStore.sweep(projectPath)
    },
  }
}
