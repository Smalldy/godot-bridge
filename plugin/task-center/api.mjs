/**
 * The action API — one registry, three surfaces.
 *
 * Every action the tool, the HTTP route and the panel can perform is a handler
 * in this module. The surfaces differ only in who is calling and where the
 * project comes from; the actions themselves, their validation and their
 * responses are the same. That is what stops the tool and the panel from
 * drifting into two vocabularies again.
 *
 * A success is { ok: true, ... }. A refusal is { ok: false, code, message } and
 * never throws; the caller turns it into a tool error or an HTTP body.
 */

import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash } from 'node:crypto'
import { dirname, join, resolve } from 'node:path'
import {
  CLOSED_STATUSES,
  HOST_ACTION_TIMEOUT_MS,
  ROLE_KINDS,
  defaultDecisionEventPolicy,
  resolveDecisionPolicy,
  ROLE_STAGE,
  ROLE_TEMPLATE_VARIABLES,
  TASK_LEASE_MS,
  VERSION_STATES,
  WORKFLOW_STAGES,
  defaultRoleConfig,
  legacyRoleFields,
  nextTestGeneration,
  normaliseRoleConfig,
  normaliseVerify,
  VERIFY_DEFAULT_TIMEOUT_MS,
  profileForKind,
  validateRoleBinding,
  validateRoleProfile,
  waitsForHuman,
} from './schema.mjs'
import * as model from './service.mjs'
// T-230: the ONE card read model. Every read surface (/state.tasks, /state.queue,
// /list, the tool list, /task, the tool board/get) projects a card through these
// builders with ONE per-request view, so a card cannot have two shapes again.
import { buildBoardSummary, buildTaskDetail, buildTaskSummary } from './read-model.mjs'
// T-201: the sole card-status write entry (base-only drift is a transition too).
import { blockedReasonOf, enterState, isMergeReason } from './state-machine.mjs'
import * as locks from './locks.mjs'
import { ACTIONS, AGENT_ACTIONS, DEV_ONLY_ACTIONS, READ_ACTIONS, USER_ONLY_ACTIONS } from './actions/registry.mjs'
import { createReadActions } from './actions/read.mjs'
import { createDecisionActions } from './actions/decisions.mjs'
import { createDecisionStore, decisionPolicyView, fallbackDecisionPolicyView } from './decisions.mjs'
import { createHarnessActions } from './actions/harness.mjs'
import { createControlActions } from './actions/control.mjs'
import { createLifecycleActions } from './actions/lifecycle.mjs'
import { createRoleActions } from './actions/roles.mjs'
import { createMergeActions } from './actions/merge.mjs'
import { createStageService } from './stage-service.mjs'
// T-223: the ONE authority that starts a reviewer/tester child. No action or
// API path may call stageAgents.startReviewer/startTester directly.
import { applyStageDelivery, createStageCoordinator, orphanTestRoundOf, stageRecordKeyOf } from './stage-coordinator.mjs'
// T-221: the bound of a host agent-tree read lives next to the fallback reader,
// and the stage facade delegates the deferred self-release reconciler to it.
import { AGENT_LIST_TIMEOUT_MS, forgetDeferredRelease, markDeferredReleaseReturned, reapDeferredReleases } from './task-agents.mjs'
import { createReportAction } from './actions/report.mjs'
import { createSubmitAction } from './actions/submit.mjs'
import { createTestVerdictActions } from './actions/test-verdicts.mjs'
import { createReviewVerdictActions } from './actions/review-verdicts.mjs'
import { createProjectActions } from './actions/project.mjs'
import { createOnboardAction } from './actions/onboard.mjs'
import { createTaskAdminActions } from './actions/task-admin.mjs'
import { createProjectAdminActions } from './actions/project-admin.mjs'
import { createActionPreflight } from './kernel/action-preflight.mjs'
import { createGates } from './kernel/gates.mjs'
import { createVerdictGate } from './kernel/verdict-gate.mjs'
import { createCallerHelpers } from './kernel/caller-helpers.mjs'
import { createCallerLookup } from './kernel/caller-lookup.mjs'
import { dispatchPort } from './dispatch-port.mjs'
const {
  brief: {
    briefFor,
    briefPartsFor,
    reviewBriefFor,
    reworkBriefFor,
    roleBriefFor,
    roleBriefPartsFor,
    roleContextPreview,
    roleTemplateValuesFor,
    testFailureBriefFor,
    testerBriefFor,
  },
  lead: {
    agentSessionOf,
    sessionLastActiveAt,
  },
  roster: {
    ROLE_SAMPLE_TASK,
  },
  workspace: {
    isTransientEnvironmentCode,
    cleanupInvestigationCheckouts,
    probeWorktree,
    sessionOwnsProject,
    sessionWorkspaceOf,
  },
  task: {
    REVIEW_MAX_ROUNDS,
    hostCheckEvidence,
    runHostCheck,
    verifyFingerprintFor,
    recordPhaseActivity,
    recordStageSlot,
    stageSlotOf,
  },
} = dispatchPort
import {
  archiveYears,
  boardCacheStats,
  boardPath,
  boardSizeReport,
  projectIdOf,
  projectRefOf,
  readArchive,
  resolveProjectRoot,
  readRoleConfig,
  writeRoleConfig,
} from './board.mjs'
// T-242: the cold done-card archive. The sweep, the archived reads (/task and
// /list?archived=1) and the settings save all go through this ONE module.
import {
  applyArchiveSettings,
  archivePlanOf,
  archivedIndexRows,
  appendToTaskArchive,
  cardContentSignature,
  mergeArchivedIndex,
  normaliseArchiveSettings,
  readTaskArchive,
  removeFromTaskArchive,
  validateArchiveSettingsPatch,
} from './archive.mjs'
// T-300: the project VERSION ledger (<project>/.agents/versions.json). The store
// module owns every rule about the file; this API is its ONE wire surface.
import { readVersionStore } from './versions.mjs'
import { mergeEligible, recordCandidate, recordMergeResult, refreshMergeRequest, testCandidateFor } from './merge.mjs'
// T-153: the handoff inventory/decision rules (pure) — one definition shared by
// onboard, /state and the create/start gates.
import { HANDOFF_ACTIVE_STATUSES, applyTakeover, buildHandoff, handoffNextCode, recordHandoffDecision } from './handoff.mjs'
import { renderTaskLine } from './skill.mjs'
import {
  ONBOARD_VERSION,
  blockedSuffixOf,
  checkTextOf,
  decideOnboardStage,
  needsUserFor,
  projectNameOf,
  renderOnboardBrief,
  renderProjectLine,
  resolveOnboardRoot,
  selectOnboardNext,
  summariseBoard,
} from './onboard.mjs'
import { compareSessionRecency, writePolicyFor } from './state.mjs'
import {
  buildCandidateArtifact,
  parseKeyHunks,
  parseNumstat,
  renderReviewReasons,
  renderTestRecordEvidence,
  summariseArtifact,
  validateReviewRecord,
  validateTestRecord,
} from './stage-contract.mjs'

/** How long one main-checkout cleanliness read is trusted by the panel payload. */
const ENVIRONMENT_CACHE_MS = 4000

/** Action metadata is defined once in actions/registry.mjs. Re-export the
 * derived names so the tool, skill and route keep their existing imports. */
export { ACTIONS, AGENT_ACTIONS, DEV_ONLY_ACTIONS, READ_ACTIONS, USER_ONLY_ACTIONS }

const STATUS_RANK = { pending: 0, running: 1, reviewing: 2, testing: 3, blocked: 4, done: 5, cancelled: 6 }

/** The statuses a prompt preview prefers: the work the Team is doing right now. */
const ACTIVE_PREVIEW_STATUSES = ['running', 'reviewing', 'testing']

function failure(code, message, extra) {
  return Object.assign({ ok: false, code: code, message: message }, extra === undefined ? {} : extra)
}

/**
 * T-210: keep one memo map bounded. Expired entries are dropped first, then the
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
function ok(payload) {
  return Object.assign({ ok: true }, payload === undefined ? {} : payload)
}

function messageOf(error) {
  return String((error && error.message) || error)
}

/** Normalise a filesystem path for comparing worktree entries. */
function normalizePath(path) {
  return String(path === undefined || path === null ? '' : path).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
}

/** The task whose id is encoded in a worktree directory name, or undefined. */
function taskByWorktreeSuffix(base, board) {
  const name = String(base)
  const candidates = []
  if (name.startsWith('merge-')) candidates.push(name.slice('merge-'.length))
  if (name.startsWith('verify-')) candidates.push(name.slice('verify-'.length))
  if (name.startsWith('test-')) candidates.push(name.slice('test-'.length))
  const taskMatch = /^(T-\d+)/.exec(name)
  if (taskMatch !== null) candidates.push(taskMatch[1])
  for (const id of candidates) {
    const task = board.tasks.filter((entry) => entry.id === id)[0]
    if (task !== undefined) return task
  }
  return undefined
}

/**
 * T-142: the task id encoded in the DIRECTORY or BRANCH name, independent of
 * whether the card is still on the board (a stale worktree outlives its card).
 */
function taskIdFromNames(base, branch) {
  const fromBase = /T-\d+/.exec(String(base === undefined || base === null ? '' : base))
  if (fromBase !== null) return fromBase[0]
  const fromBranch = /T-\d+/.exec(String(branch === undefined || branch === null ? '' : branch))
  return fromBranch === null ? null : fromBranch[0]
}

/** The integration branch every card in this board targets (shared in practice). */
function projectTargetOf(board) {
  const tasks = Array.isArray(board.tasks) ? board.tasks : []
  for (const task of tasks) {
    if (typeof task.target === 'string' && task.target.trim() !== '') return task.target.trim()
  }
  return null
}

/** True when a task currently occupies its worktree. */
function worktreeTaskActive(task) {
  return task !== undefined && task !== null && (task.status === 'running' || task.status === 'reviewing' || task.status === 'testing')
}

function emptyWorktrees(error) {
  return {
    available: false,
    error: error === undefined ? null : error,
    total: 0,
    active: 0,
    counts: { main: 0, task: 0, verify: 0, test: 0, merge: 0, other: 0 },
    worktrees: [],
  }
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
 * @param options.sleep - wait function, for tests.
 * @param options.now - clock, for tests.
 */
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
        mainScene: mainScene,
        hasMainScene: mainScene !== null,
      }
    } catch (error) {
      // Not there; try the next location.
    }
  }
  return { project: false }
}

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
  // T-221: the stage service proves a disposed child is gone by reading the live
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
          listAgentsFor: function (rootId) {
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
   * T-223: reviewer/tester starts have ONE authority. Every path below (submit,
   * approveReview's tester, refreshMerge, the host retest, recoverWaiting and
   * the takeover/stage replacement) goes through this coordinator; none of them
   * may call stageAgents.startReviewer/startTester directly. The coordinator
   * re-reads the board inside its per-card queue, reuses an already-delivered
   * child, and records deliveredTo itself before releasing the queue.
   */
  // T-261: the orphan repair may compress its liveness window and backoff in a
  // test rig; production uses the coordinator defaults.
  const stageReconcile = opts.stageReconcile === undefined || opts.stageReconcile === null ? {} : opts.stageReconcile
  const stageCoordinator =
    stageAgents === null
      ? null
      : createStageCoordinator({
          stageService: stageAgents,
          // T-261: remove a delivery whose child PROVED terminated (guarded by the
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
          // T-259: a reset that kept the delivery of a live child re-briefs that
          // SAME child with the new candidate brief instead of starting a second.
          sendBrief: function (task, kind, agentId, brief) {
            return sendStageBrief(task, kind, agentId, brief)
          },
          // T-259: the round's "awaiting-tester" marker is written by the delivery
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
  const notifyTimeoutMs = Number.isFinite(opts.notifyTimeoutMs) ? Math.max(1, Math.floor(opts.notifyTimeoutMs)) : 15 * 1000
  // T-221: the live agent tree is a host call whose cost is O(tree) — one read
  // took minutes on a large host and held the release/refresh waiting on it. Every
  // tree read this API makes is bounded by this, and a read that overruns answers
  // "unknown" instead of blocking the action that only wanted to confirm a child
  // it can no longer prove. The release itself never depends on this read.
  const agentListTimeoutMs = Number.isFinite(opts.agentListTimeoutMs) ? Math.max(1, Math.floor(opts.agentListTimeoutMs)) : AGENT_LIST_TIMEOUT_MS
  const sleep = typeof opts.sleep === 'function' ? opts.sleep : (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms))
  const clock = typeof opts.now === 'function' ? opts.now : () => state.clock()

  // T-210: host-read caches, so one panel poll is not one host inventory.
  // The full snapshot used to rebuild the SAME host state on every poll: one
  // subagent listing per session the board mentions (twice when the panel
  // session was also a card owner) and a DSH sessions-directory scan per
  // participating session. Both reads are memoised for a short window and
  // single-flighted, so:
  //   - a poll inside the window reuses the answer (warm),
  //   - concurrent requests share ONE host call instead of stacking,
  //   - /meta can serve a warm answer in well under the 2 s budget.
  //
  // T-289: the window is a DISPLAY window, not evidence, and the catalog read it
  // hides is O(tree) on the host (T-287: 404 rows ≈ 17-20 s on every cold read;
  // 44 ms PER CATALOG ROW, independent of the project's session count). A 2.5 s
  // window meant a 10 s panel poll paid that read on almost every poll. The
  // window is therefore long enough to cover a poll period, and only DISPLAY /
  // advisory reads use it: a takeover still reads fresh (see aliveIdsByRoot's
  // { fresh: true } and handoffOf), so the shorter staleness window is not a
  // safety property that was traded away here.
  const AGENT_ROWS_TTL_MS = 45 * 1000
  // A read that FAILED is not evidence: retry it on the old short cadence
  // instead of hiding a transient failure for 45 s.
  const AGENT_ROWS_ERROR_TTL_MS = 2500
  // 30 s: the DSH directory scan is per participating session, so it is the
  // one read that must not repeat on every metadata rebuild (the panel's own
  // /state poll is 2.5 s and the metadata window is 10 s). Liveness for a
  // TAKEOVER never rests on this cache: executor liveness is read fresh.
  const SESSION_ACTIVE_TTL_MS = 30 * 1000
  /** How long one /meta answer is reused (all heavy segments at once). */
  const META_CACHE_TTL_MS = (() => {
    const raw = Number(process.env.GODOT_BRIDGE_META_TTL_MS)
    return Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : 10 * 1000
  })()
  // T-289: the ONE host-tree read a /meta request may still wait for. It is the
  // same bound T-221 gave the last-resort agent-tree read, so a hung catalog can
  // never hold a poll past it: past the bound the answer degrades (handoff
  // partial, agent tree unavailable) instead of failing. A test / an operator can
  // tighten it with GODOT_BRIDGE_AGENT_TREE_TIMEOUT_MS.
  const agentTreeTimeoutMs = (() => {
    const raw = Number(process.env.GODOT_BRIDGE_AGENT_TREE_TIMEOUT_MS)
    if (Number.isFinite(raw) && raw > 0) return Math.floor(raw)
    return Number.isFinite(opts.agentTreeTimeoutMs) ? Math.max(1, Math.floor(opts.agentTreeTimeoutMs)) : AGENT_LIST_TIMEOUT_MS
  })()
  // T-239: the /meta scope is the expensive half of the answer, so it is cached
  // and single-flighted PER PROJECT (not per project|session): two panels on one
  // project must pay for ONE hot-set read sequence. The window is short enough
  // that a new session or a liveness change is never hidden for long.
  //
  // T-289: the base is cached when ITS build completes, but the answer that used
  // it also pays one BOUNDED host-tree read after that; the window must therefore
  // outlive that tail, or two consecutive polls would always rebuild the base
  // (T-287: a 17 s tail against a 10 s window made every sequential request a
  // miss). Never shorter than one bounded tail plus a poll interval.
  const SCOPE_TTL_MS = (() => {
    const raw = Number(process.env.GODOT_BRIDGE_SCOPE_TTL_MS)
    if (Number.isFinite(raw) && raw >= 0) return Math.floor(raw)
    return Math.max(META_CACHE_TTL_MS, agentTreeTimeoutMs + 5000)
  })()
  /** The default /meta working set: the current session plus the newest N. */
  const SCOPE_HOT_LIMIT = 20
  /** A bigger page is an explicit ask; the cap keeps one such ask bounded. */
  const SCOPE_HOT_LIMIT_MAX = 200
  const agentRowsCache = new Map()
  const agentRowsFlights = new Map()
  const sessionActiveCache = new Map()
  const metaCache = new Map()
  const metaFlights = new Map()
  const scopeCache = new Map()
  const scopeFlights = new Map()
  /** Counters for the timing evidence: a cached read is not a host call. */
  const hostReads = {
    agentList: 0,
    agentListCached: 0,
    sessionActivity: 0,
    sessionActivityCached: 0,
    scopeBuild: 0,
    scopeBuildCached: 0,
    scopeBuildShared: 0,
    scopeSessions: 0,
  }

  /**
   * The subagent rows of ONE root session. One host call per root per window;
   * a concurrent caller awaits the in-flight read instead of starting another.
   * A failed read is NOT cached (a later poll may succeed).
   */
  async function agentRowsFor(rootId, options) {
    const o = options === undefined || options === null ? {} : options
    if (taskAgents === null || taskAgents === undefined) return []
    const viaListFor = typeof taskAgents.listFor === 'function'
    const viaRuntime = taskAgents.runtime !== null && taskAgents.runtime !== undefined && typeof taskAgents.runtime.list === 'function'
    if (viaListFor !== true && viaRuntime !== true) return []
    if (viaListFor === true && (typeof rootId !== 'string' || rootId === '')) return []
    const key = typeof rootId === 'string' && rootId !== '' ? rootId : '*'
    const at = Date.now()
    const cached = agentRowsCache.get(key)
    // T-210: a LIVENESS decision (handoff/takeover) reads fresh: a cached
    // "alive" row must never outlive the child it describes. Display-only
    // callers (the agent tree pill, the advisory /meta handoff) use the window.
    //
    // T-289: the window is separate for a FAILED read (it is not evidence, so it
    // is retried on the old short cadence).
    const cachedTtlMs = cached !== undefined && cached.failed === true ? AGENT_ROWS_ERROR_TTL_MS : AGENT_ROWS_TTL_MS
    if (o.fresh !== true && cached !== undefined && at - cached.at < cachedTtlMs) {
      hostReads.agentListCached += 1
      return cached.rows
    }
    const flight = agentRowsFlights.get(key)
    if (flight !== undefined) {
      hostReads.agentListCached += 1
      return flight
    }
    hostReads.agentList += 1
    const promise = (async function () {
      let list
      try {
        const rows = viaListFor === true ? await taskAgents.listFor(key) : await taskAgents.runtime.list()
        list = Array.isArray(rows) ? rows : []
      } catch (error) {
        // T-289: a FAILED read is remembered for the short window only. It is not
        // evidence (and it is not a 45 s truth about the tree either): a later
        // poll must be allowed to retry it.
        agentRowsCache.set(key, { at: Date.now(), rows: [], failed: true })
        pruneBoundedCache(agentRowsCache, { ttlMs: AGENT_ROWS_TTL_MS, limit: 256 })
        return []
      }
      agentRowsCache.set(key, { at: Date.now(), rows: list })
      pruneBoundedCache(agentRowsCache, { ttlMs: AGENT_ROWS_TTL_MS, limit: 256 })
      return list
    })()
    agentRowsFlights.set(key, promise)
    try {
      return await promise
    } finally {
      if (agentRowsFlights.get(key) === promise) agentRowsFlights.delete(key)
    }
  }

  /** The DSH last-activity of ONE session, memoised (the directory scan is O(dirs)). */
  function sessionActiveCached(sessionId) {
    if (typeof sessionId !== 'string' || sessionId === '') return null
    const at = Date.now()
    const cached = sessionActiveCache.get(sessionId)
    if (cached !== undefined && at - cached.at < SESSION_ACTIVE_TTL_MS) {
      hostReads.sessionActivityCached += 1
      return cached.value
    }
    hostReads.sessionActivity += 1
    let value = null
    try {
      value = typeof sessionLastActiveAt === 'function' ? sessionLastActiveAt(sessionId) : null
    } catch (error) {
      value = null
    }
    sessionActiveCache.set(sessionId, { at: Date.now(), value: value })
    pruneBoundedCache(sessionActiveCache, { ttlMs: SESSION_ACTIVE_TTL_MS, limit: 512 })
    return value
  }

  /** The board read-through counters of this host's fs (zeroes when it has none). */
  function boardCounters() {
    try {
      return boardCacheStats(ctx === null || ctx === undefined ? null : ctx.fs)
    } catch (error) {
      return { parses: 0, hits: 0, flights: 0, evictions: 0 }
    }
  }

  /**
   * Per-request timing collector. `segments` is filled by guardedSegment() and
   * measure(); finish() adds the host-call counters of THIS request, which is
   * what tells a serial host call apart from a cache hit.
   */
  function createTiming() {
    const segments = {}
    const baseline = Object.assign({}, hostReads)
    // T-232: the board memo counters are measured like the host reads, so
    // `timings=1` proves "this poll decoded zero boards" instead of implying it.
    const boardBaseline = boardCounters()
    const startedAt = Date.now()
    return {
      segments: segments,
      async measure(name, work) {
        const started = Date.now()
        try {
          return await work()
        } finally {
          segments[name] = (segments[name] === undefined ? 0 : segments[name]) + (Date.now() - started)
        }
      },

      finish() {
        const board = boardCounters()
        return {
          segments: Object.assign({}, segments),
          counts: {
            agentList: hostReads.agentList - baseline.agentList,
            agentListCached: hostReads.agentListCached - baseline.agentListCached,
            sessionActivity: hostReads.sessionActivity - baseline.sessionActivity,
            sessionActivityCached: hostReads.sessionActivityCached - baseline.sessionActivityCached,
            // T-239: how the scope was answered — built here (and how many
            // sessions that build read), reused inside the TTL, or joined to a
            // build another request had already started.
            scopeBuild: hostReads.scopeBuild - baseline.scopeBuild,
            scopeBuildCached: hostReads.scopeBuildCached - baseline.scopeBuildCached,
            scopeBuildShared: hostReads.scopeBuildShared - baseline.scopeBuildShared,
            scopeSessions: hostReads.scopeSessions - baseline.scopeSessions,
            // T-232: board decodes this request paid for, and reads answered by the
            // parsed-board memo (or a shared in-flight read) instead.
            boardParse: board.parses - boardBaseline.parses,
            boardCached: board.hits - boardBaseline.hits,
            boardShared: board.flights - boardBaseline.flights,
          },
          totalMs: Date.now() - startedAt,
        }
      },
    }
  }

  /**
   * One independent metadata segment. A failure is NAMED in errors and answered
   * with its deferred/unavailable fallback, so a broken host read can never take
   * the other segments (or the board) down with it.
   */
  async function guardedSegment(errors, segments, name, fallback, work) {
    const started = Date.now()
    try {
      const value = await work()
      return value === undefined ? fallback : value
    } catch (error) {
      errors[name] = messageOf(error)
      return fallback
    } finally {
      if (segments !== null && segments !== undefined) segments[name] = (segments[name] === undefined ? 0 : segments[name]) + (Date.now() - started)
    }
  }

  /** The deferred shapes every answer uses (they are part of the wire contract). */
  const DEFERRED_AGENT_TREE = { available: false, root: null, members: [], count: 0, agentTotal: 0, agentTruncated: false, activeOnly: true, error: 'deferred' }
  const DEFERRED_WORKTREES = { available: false, error: 'deferred', total: null, active: null, counts: null, worktrees: [] }
  const DEFERRED_ARCHIVE = { archivedCount: null, archiveRange: null, archiveYears: [] }
  // T-239: a cursored scope page answers the page and nothing else — every host
  // inventory segment is deferred, exactly like the light first paint.
  const DEFERRED_ACTIVITY = { available: false, error: 'deferred', source: 'board', limit: 0, count: 0, total: 0, truncated: false, cursor: null, entries: [] }
  const METADATA_FIELDS = ['scope', 'agentTree', 'agentHistory', 'worktrees', 'environment', 'activityEvents', 'roles', 'rolePreviews', 'decisionPolicy', 'archive', 'nextStep']

  // T-197: the STABLE event keys of the requirement packet (§3.10). The API names
  // them; the scheduler owns their policy, labels and auto actions, and /state
  // reports the decision it wrote, so the two sides share the key, not the rules.
  const STAGE_EVENT_KEYS = Object.freeze({
    hostVerifyFail: 'host-verify-fail',
    mergeConflict: 'merge-conflict',
    workerLost: 'worker-lost',
    targetDrift: 'target-drift',
    reviewRounds: 'review-rounds-exhausted',
  })

  /**
   * T-191: the git facts of one candidate range (diffstat + first hunk per
   * file). Best effort on purpose: a diff that cannot be read degrades the
   * artifact, it never refuses a stage transition.
   */
  async function diffFactsFor(cwd, from, to) {
    const facts = { diffstat: null, keyHunks: [] }
    if (git === null || typeof git.raw !== 'function') return facts
    if (typeof cwd !== 'string' || cwd === '' || typeof from !== 'string' || from === '' || typeof to !== 'string' || to === '') return facts
    try {
      const numstat = await git.raw(cwd, ['diff', '--numstat', from, to])
      if (numstat !== null && numstat !== undefined && numstat.ok === true) facts.diffstat = parseNumstat(numstat.stdout)
    } catch (error) {}
    try {
      const diff = await git.raw(cwd, ['diff', '-U1', '--no-color', from, to])
      if (diff !== null && diff !== undefined && diff.ok === true) facts.keyHunks = parseKeyHunks(diff.stdout)
    } catch (error) {}
    return facts
  }

  /** T-191: build one CandidateArtifact from git for a task candidate. */
  async function buildArtifactFor(task, candidate, hostCheck) {
    const source = task === null || task === undefined ? {} : task
    const target = candidate === null || candidate === undefined ? {} : candidate
    const base = typeof target.base === 'string' && target.base !== '' ? target.base : typeof source.base === 'string' ? source.base : null
    const head =
      typeof target.head === 'string' && target.head !== ''
        ? target.head
        : typeof target.commit === 'string' && target.commit !== ''
          ? target.commit
          : typeof source.commit === 'string'
            ? source.commit
            : null
    const cwd = typeof target.path === 'string' && target.path !== '' ? target.path : typeof source.worktree === 'string' ? source.worktree : ''
    const facts = await diffFactsFor(cwd, base, head)
    const changedFiles = Array.isArray(target.actualFiles) ? target.actualFiles : Array.isArray(source.actualFiles) ? source.actualFiles : []
    return buildCandidateArtifact(source, { base: base, head: head, changedFiles: changedFiles, diffstat: facts.diffstat, keyHunks: facts.keyHunks }, hostCheck)
  }
  // Read-side handlers live in actions/read.mjs; this factory receives the API
  // helpers so board/list/get/locks keep their exact semantics.
  const readActions = createReadActions({
    snapshot: snapshot,
    readBoardOrFail: readBoardOrFail,
    state: state,
    locks: locks,
    model: model,
    archivedTask: archivedTask,
    detailOf: detailOf,
    candidateOf: candidateOf,
    callerSessionId: callerSessionId,
    // T-231: the tool list IS /list. One handler, one page shape, one cursor —
    // the tool and the panel cannot answer two different lists again.
    taskList: taskList,
    // T-231: the agent-facing board read. One summary page + the board facts a
    // reader needs (counts/dispatch/locks/seq), never the 4.85 MB full snapshot.
    boardPage: boardPage,
    ok: ok,
    failure: failure,
  })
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
    // T-201: a merge-* block clears the claim (INV-blocked) and keeps the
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
  const callerHelpers = createCallerHelpers({ roleKindOfAgentName: roleKindOfAgentName })
  const callerIdentifiers = callerHelpers.callerIdentifiers
  const callerRoleKindOf = callerHelpers.callerRoleKindOf
  const isAssignee = callerHelpers.isAssignee
  const callerLookupState = createCallerLookup({
    callerIdentifiers: callerIdentifiers,
    roleKindOfAgentName: roleKindOfAgentName,
  })
  const callerLookup = callerLookupState.callerLookup
  const callerMemberOf = callerLookupState.callerMemberOf
  const callerRole = callerLookupState.callerRole
  const ownerOf = callerLookupState.ownerOf
  const assigneeMatches = callerLookupState.assigneeMatches
  const gates = createGates({
    callerRole: callerRole,
    failure: failure,
  })
  const roleAdminRefusal = gates.roleAdminRefusal
  const mergeRefusal = gates.mergeRefusal
  const harnessRefusal = gates.harnessRefusal
  const verdictGate = createVerdictGate({
    callerIdentifiers: callerIdentifiers,
    isAssignee: isAssignee,
    failure: failure,
  })
  const verdictRefusal = verdictGate.verdictRefusal
  const harnessActions = createHarnessActions({ harnessRefusal: harnessRefusal, harness: harness, ok: ok, failure: failure })
  const controlActions = createControlActions({
    mutate: mutate,
    model: model,
    clock: clock,
    scheduler: scheduler,
    maybeArchive: maybeArchive,
    ok: ok,
    failure: failure,
  })
  const lifecycleActions = createLifecycleActions({
    readBoardOrFail: readBoardOrFail,
    model: model,
    writeTask: writeTask,
    clock: clock,
    writeByName: writeByName,
    state: state,
    ctx: ctx,
    cleanupInvestigation: cleanupInvestigation,
    failure: failure,
    // T-183: cancel/block/reopen/retry dispose the card's stage children, not
    // only interrupt its worker.
    stageAgents: stageAgents,
    // T-201: unblocking a reviewing/testing card restores the paused round; the
    // same provisioning a takeover uses starts a live reviewer/tester for it.
    redeliverStage: redeliverStage,
  })
  const mergeActions = createMergeActions({
    mergeRefusal: mergeRefusal,
    mergeQueueKey: mergeQueueKey,
    serialised: serialised,
    mergeOne: mergeOne,
    notifyMergeOutcome: notifyMergeOutcome,
    readBoardOrFail: readBoardOrFail,
    model: model,
    // T-221: every board write handed to the merge actions is guarded by the
    // queue turn's cancellation token, so an abandoned turn cannot land a late
    // refresh/outcome (the caller already got 'queue-timeout').
    writeTask: queueGuardedWriteTask,
    recordMergeResult: recordMergeResult,
    clock: clock,
    writeByName: writeByName,
    emitActivity: emitActivity,
    refreshMergeRequest: refreshMergeRequest,
    ownerOf: ownerOf,
    assigneeMatches: assigneeMatches,
    callerMemberOf: callerMemberOf,
    readTargetHead: readTargetHead,
    readBranchHead: readBranchHead,
    git: git,
    messageOf: messageOf,
    stageAgents: stageAgents,
    stageCoordinator: stageCoordinator,
    // T-204: refreshMerge must prove the previous reviewer/tester is gone before
    // it starts the next one. T-221: that tree read is bounded and answers "cannot
    // tell" when it overruns, so a hung catalog cannot hold the merge queue.
    liveStageIds: liveChildIdsOf,
    markWaiting: queueGuardedMarkWaiting,
    clearWaiting: queueGuardedClearWaiting,
    reviewBriefFor: reviewBriefFor,
    ok: ok,
    failure: failure,
  })
  const submitActions = createSubmitAction({
    readBoardOrFail: readBoardOrFail,
    taskForContext: taskForContext,
    model: model,
    clock: clock,
    prepareMergeRequest: prepareMergeRequest,
    REVIEW_MAX_ROUNDS: REVIEW_MAX_ROUNDS,
    stageCoordinator: stageCoordinator,
    markWaiting: markWaiting,
    writeTask: writeTask,
    writeByName: writeByName,
    clearWaiting: clearWaiting,
    recordStageSlot: recordStageSlot,
    ctx: ctx,
    locks: locks,
    state: state,
    enforceReviewRoundLimit: enforceReviewRoundLimit,
    releaseTaskLocks: releaseTaskLocks,
    emitActivity: emitActivity,
    reviewBriefFor: reviewBriefFor,
    ok: ok,
    failure: failure,
  })
  const testVerdictActions = createTestVerdictActions({
    verdictRefusal: verdictRefusal,
    stageAgents: stageAgents,
    readBoardOrFail: readBoardOrFail,
    model: model,
    writeTask: writeTask,
    clock: clock,
    writeByName: writeByName,
    state: state,
    testerBriefFor: testerBriefFor,
    godotInfoFor: godotInfoFor,
    recordDeliveredTo: recordDeliveredTo,
    emitActivity: emitActivity,
    recordStageSlot: recordStageSlot,
    ctx: ctx,
    candidateWorkflow: candidateWorkflow,
    normaliseVerify: normaliseVerify,
    VERIFY_DEFAULT_TIMEOUT_MS: VERIFY_DEFAULT_TIMEOUT_MS,
    boundedAwait: boundedAwait,
    mergeTestedCandidate: mergeTestedCandidate,
    actionTimeoutMs: actionTimeoutMs,
    actionTimeoutFailure: actionTimeoutFailure,
    merger: merger,
    worktreeRootOf: worktreeRootOf,
    serialised: serialised,
    testFailureBriefFor: testFailureBriefFor,
    validateTestRecord: validateTestRecord,
    buildCandidateArtifact: buildCandidateArtifact,
    renderTestRecordEvidence: renderTestRecordEvidence,
    ok: ok,
    failure: failure,
  })
  const reviewVerdictActions = createReviewVerdictActions({
    verdictRefusal: verdictRefusal,
    readBoardOrFail: readBoardOrFail,
    model: model,
    writeTask: writeTask,
    clock: clock,
    writeByName: writeByName,
    candidateWorkflow: candidateWorkflow,
    boundedAwait: boundedAwait,
    serialised: serialised,
    merger: merger,
    worktreeRootOf: worktreeRootOf,
    actionTimeoutMs: actionTimeoutMs,
    actionTimeoutFailure: actionTimeoutFailure,
    branchBehind: branchBehind,
    rebaseDetail: rebaseDetail,
    markWaiting: markWaiting,
    setRebuildAttempts: setRebuildAttempts,
    normaliseVerify: normaliseVerify,
    runHostCheck: runHostCheck,
    verifyFingerprintFor: verifyFingerprintFor,
    ctx: ctx,
    hostCheckEvidence: hostCheckEvidence,
    recordCandidate: recordCandidate,
    emitActivity: emitActivity,
    clearStageSlots: clearStageSlots,
    reworkBriefFor: reworkBriefFor,
    stageAgents: stageAgents,
    stageCoordinator: stageCoordinator,
    state: state,
    testerBriefFor: testerBriefFor,
    godotInfoFor: godotInfoFor,
    reviewBriefFor: reviewBriefFor,
    validateReviewRecord: validateReviewRecord,
    renderReviewReasons: renderReviewReasons,
    buildCandidateArtifact: buildCandidateArtifact,
    summariseArtifact: summariseArtifact,
    buildArtifactFor: buildArtifactFor,
    ok: ok,
    failure: failure,
  })
  const projectActions = createProjectActions({
    state: state,
    fs: ctx.fs,
    sessionIdOf: sessionIdOf,
    preflightProject: preflightProject,
    remember: remember,
    snapshot: snapshot,
    // T-231: the TOOL's openProject answer is a TaskSummary page + the binding
    // facts (preflight/registry), not the full detail + host inventory snapshot.
    boardPage: boardPage,
    resolveProjectRoot: resolveProjectRoot,
    messageOf: messageOf,
    failure: failure,
  })
  const onboardActions = createOnboardAction({
    callerSessionId: callerSessionId,
    clock: clock,
    onboardWorkspaceOf: onboardWorkspaceOf,
    state: state,
    resolveOnboardRoot: resolveOnboardRoot,
    ctx: ctx,
    renderOnboardBrief: renderOnboardBrief,
    renderProjectLine: renderProjectLine,
    ONBOARD_VERSION: ONBOARD_VERSION,
    onboardProjectSummary: onboardProjectSummary,
    onboardDispatchSummary: onboardDispatchSummary,
    needsUserFor: needsUserFor,
    decideOnboardStage: decideOnboardStage,
    selectOnboardNext: selectOnboardNext,
    preflightProject: preflightProject,
    checkTextOf: checkTextOf,
    resolveProjectRoot: resolveProjectRoot,
    projectIdOf: projectIdOf,
    sessionOwnsProject: sessionOwnsProject,
    remember: remember,
    git: git,
    summariseBoard: summariseBoard,
    boardSizeOf: boardSizeOf,
    environmentSnapshot: environmentSnapshot,
    messageOf: messageOf,
    renderTaskLine: renderTaskLine,
    blockedSuffixOf: blockedSuffixOf,
    // T-153: handoff inventory + the two decisions the user can make.
    handoffFor: handoffOf,
    performTakeover: performTakeoverDecision,
    recordJoin: recordJoinDecision,
    ok: ok,
    failure: failure,
  })
  const actionPreflight = createActionPreflight({
    ownerOf: ownerOf,
    heartbeat: heartbeat,
    stoppedTaskRefusal: stoppedTaskRefusal,
    recordPhaseActivity: recordPhaseActivity,
    ctx: ctx,
    DEV_ONLY_ACTIONS: DEV_ONLY_ACTIONS,
    readBoardOrFail: readBoardOrFail,
    model: model,
    failure: failure,
  })
  const projectAdminActions = createProjectAdminActions({
    roleAdminRefusal: roleAdminRefusal,
    skillsCatalog: skillsCatalog,
    readBoardOrFail: readBoardOrFail,
    worktreesCleanup: worktreesCleanup,
    callerSessionId: callerSessionId,
    ok: ok,
  })
  const taskAdminActions = createTaskAdminActions({
    callerSessionId: callerSessionId,
    taskInput: taskInput,
    checkTarget: checkTarget,
    sessionIdOf: sessionIdOf,
    mutate: mutate,
    model: model,
    clock: clock,
    detailOf: detailOf,
    writeTask: writeTask,
    locks: locks,
    state: state,
    preflightRefusal: preflightRefusal,
    // T-153: create/start share the snapshot's session/handoff gate.
    sessionGate: sessionGateFor,
    readBoardOrFail: readBoardOrFail,
    worktreeRefusal: worktreeRefusal,
    scheduler: scheduler,
    stageAgents: stageAgents,
    ctx: ctx,
    ok: ok,
    failure: failure,
  })
  const reportActions = createReportAction({
    readBoardOrFail: readBoardOrFail,
    taskForContext: taskForContext,
    probeCommitsOf: probeCommitsOf,
    writeTask: writeTask,
    model: model,
    clock: clock,
    writeByName: writeByName,
    locks: locks,
    state: state,
    writeReportFile: writeReportFile,
    cleanupInvestigation: cleanupInvestigation,
    emitActivity: emitActivity,
    ok: ok,
    failure: failure,
  })
  const roleActions = createRoleActions({
    roleAdminRefusal: roleAdminRefusal,
    readRoleConfig: readRoleConfig,
    fs: ctx.fs,
    callerSessionId: callerSessionId,
    rolePreviewFor: rolePreviewFor,
    persistRoles: persistRoles,
    emitActivity: emitActivity,
    sessionIdOf: sessionIdOf,
    clock: clock,
    ok: ok,
    failure: failure,
  })
  // T-195: host decision requests persist beside the board. The store is the
  // primitive the create/timeout/lifecycle paths call; decisionList and
  // decisionAnswer are only its two transport actions. The panel role reaches
  // the same actions through the route (role 'user').
  const decisionStore = createDecisionStore({ fs: ctx.fs }, {
    now: clock,
    ensureDir: ensureDir,
    sandboxPolicyFor: writePolicyFor,
    // T-198: the global default lives beside the project registry (user-wide),
    // with the workspace copy as the sandbox-denied fallback.
    homeDir: opts.homeDir,
  })
  const decisionActions = createDecisionActions({
    decisions: decisionStore,
    ok: ok,
    failure: failure,
    // T-198: the answer carries the freshly resolved policy view, so the panel
    // re-renders the saved values without a second round trip.
    policyView: function (read) {
      return read === null || read === undefined
        ? fallbackDecisionPolicyView('unreadable', 'the decision policy could not be read')
        : decisionPolicyView(read)
    },
    // T-196: the panel must be told the server's timeout policy (a protected
    // danger default never auto-runs), and an answered/expired ACTION decision
    // is executed here, once, before the answer is returned.
    decorate: withDecisionPolicy,
    applyAnswered: executeDecisionAction,
    applyExpired: applyExpiredDecisions,
    byOf: function (context) {
      return context !== null && context !== undefined && typeof context.by === 'string' && context.by !== '' ? context.by : '@unknown'
    },
  })
  // T-197: the scheduler detects stage timeouts and event-10 recoveries, but it
  // never owns a question. This is the ONLY bridge: a request is written here
  // (idempotent by id) and the tick sweeps the same store, so the 120s default
  // applies even when no panel is polling.
  if (scheduler !== null && scheduler !== undefined && typeof scheduler.attachStageHost === 'function') {
    try {
      scheduler.attachStageHost({
        request: function (projectPath, input) {
          // T-198: the caller (dispatch) already resolved the event policy into
          // this question; the store is the only place that writes it.
          return decisionStore.request(projectPath, input, { by: 'host' })
        },
        sweep: async function (projectPath) {
          const swept = await decisionStore.sweep(projectPath)
          if (swept.ok !== true) return swept
          const applied = Array.isArray(swept.expired) && swept.expired.length > 0 ? await applyExpiredDecisions(projectPath, swept.expired) : []
          return { ok: true, expired: swept.expired, applied: applied }
        },
        // T-198: the policy ('ask'/'notify'/'silent' + defaults) is resolved by the
        // API, which owns the files; the scheduler only consumes it.
        policyFor: async function (projectPath) {
          return await effectiveDecisionEvents(projectPath)
        },
        // T-198: a notify/silent stage timeout applies the configured default
        // option with the configured consecutive limit, without a modal.
        applyOption: async function (projectPath, input) {
          return await applyStagePolicyOption(projectPath, input)
        },
        // T-198: event-10 recoveries raised by the scheduler (worker lost) go
        // through the same policy as the ones the API raises itself.
        recover: async function (projectPath, input) {
          return await recoverStageEvent(projectPath, input)
        },
      })
    } catch (error) {
      // A host without the seam simply never asks; the card keeps its budget.
    }
  }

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

  // T-257: a task can be merged by the explicit mergeRequest action and by the
  // host sweep (passTest no longer merges). The second caller must not take the
  // stale branch and rebuild a candidate for a task that is already done; one
  // in-process claim per task makes merging idempotent.
  const mergingCandidates = new Set()
  const BOUNDED_TIMEOUT = Symbol('bounded-timeout')
  // T-146: worktree inventory (git worktree list) and the expensive dirty/merged
  // probes are cached separately. /state only needs the inventory; dirty/merged
  // are loaded on demand from GET /worktrees. Every cache timestamp is taken
  // AFTER the work finishes, so a slow snapshot can never invalidate its own
  // result before the next poll reads it.
  // 30 s: the list only changes when a checkout is created/removed (cleanup and
  // merge invalidate it explicitly), so the panel's 2.5 s poll is cache-only.
  const worktreeListTtlMs = Number.isFinite(opts.worktreeListTtlMs) ? Math.max(1, Math.floor(opts.worktreeListTtlMs)) : 30 * 1000
  const worktreeProbeTtlMs = Number.isFinite(opts.worktreeProbeTtlMs) ? Math.max(1, Math.floor(opts.worktreeProbeTtlMs)) : 45 * 1000
  const worktreeActiveProbeTtlMs = Number.isFinite(opts.worktreeActiveProbeTtlMs) ? Math.max(1, Math.floor(opts.worktreeActiveProbeTtlMs)) : 12 * 1000
  const worktreeFailureTtlMs = 5 * 1000
  let worktreeListCache = { at: -Infinity, project: null, value: null }
  let worktreeListFlight = { project: null, promise: null }
  const worktreeProbeCache = new Map()
  const worktreeProbeFlights = new Map()

  /**
   * T-221: the cancellation signal of the merge-queue unit this code runs in.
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
      // T-221: the unit's token rides along in the async context of the work, so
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
   * T-221: the board writes handed to the merge actions.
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
  async function mergeQueueKey(projectPath, id) {
    try {
      const read = await readBoardOrFail(projectPath)
      if (read.failed !== undefined) return '_global'
      const task = model.findTask(read.board, id)
      if (task === undefined || task === null) return '_global'
      return typeof task.target === 'string' && task.target !== '' ? task.target : '_default'
    } catch (error) {
      return '_global'
    }
  }

  /**
   * The Team member this call comes from, or null. Resolution starts from the
   * agent id the tool layer hands over, then falls back to the display label, so
   * an older caller that only sends a name still resolves.
   */
  /** The identifiers a call carries for its caller: agent session/id and display label. */
/** The logical role of an identifier: legacy tester-1, project slot tester-p<key>-1, or @label. */
/**
   * The Team member this call comes from, resolved inside the CALLER'S OWN Team.
   * Never "the first Lead": every live Lead's roster is searched, so a host with
   * several sessions matches the right one. A project slot (tester-p<key>-1) is
   * accepted as the logical role of a durable member named tester-1 and vice
   * versa, because T-88 renamed slots while member names stayed stable.
   */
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

  /**
   * T-221/T-261: the live rows of one root, bounded.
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

  /** The candidate checkout of a task in testing, for the panel and the brief. */
  function candidateOf(projectPath, board, task) {
    if (task === null || task === undefined || task.status !== 'testing') return null
    const merge = task.merge
    if (merge === null || merge === undefined || typeof merge !== 'object' || typeof merge.mergeCommit !== 'string' || merge.mergeCommit.length === 0) return null
    const candidate = testCandidateFor(projectPath, worktreeRootOf(board), task.id)
    return { path: candidate.path, branch: candidate.branch, base: typeof task.base === 'string' ? task.base : null, head: merge.mergeCommit }
  }

  /**
   * T-214: the directory a tester's shell must start in.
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
   * T-259: decide what the invalidated generation's tester becomes.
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
   * T-257/T-259: close the test generation a target drift invalidates.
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
    const viaQueue = mergeOptions.inQueue === true ? function (work) { return work() } : function (work) { return serialised(work, queueTarget) }
    const isAbandoned = function () {
      return mergeOptions.token !== undefined && mergeOptions.token !== null && mergeOptions.token.aborted === true
    }
    if (mergingCandidates.has(id)) return failure('merge-in-flight', id + ' is already being merged by the host')
    mergingCandidates.add(id)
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
      mergingCandidates.delete(id)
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
        mergingCandidates.delete(id)
        return actionTimeoutFailure('mergeTestedCandidate discard stale candidate', id, startedAt)
      }
      emitActivity(null, 'worktree-remove', 'stale test candidate discarded', id, 'system')
      const boundedRebuild = await boundedAwait(
        () => viaQueue(() => merger.createCandidate(latestTask, projectPath, { worktreeRoot: latestRoot })),
        Math.max(1, deadlineAt - Date.now()),
      )
      if (boundedRebuild.timedOut === true) {
        mergingCandidates.delete(id)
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
      // A declared command may legitimately run for verify.timeoutMs (10 min by
      // default), which is longer than one action bound. The check is bounded by
      // runHostCheck itself; the surrounding action only has to outwait it.
      const retestBudgetMs = declaredRetestVerify !== null && Number.isFinite(declaredRetestVerify.timeoutMs) ? declaredRetestVerify.timeoutMs : VERIFY_DEFAULT_TIMEOUT_MS
      // T-191: the rebuilt candidate's artifact is the retest round's hand-off.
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
          () => serialised(() => merger.discardCandidate({ id: id, branch: rebuilt.branch, base: rebuilt.base, head: rebuilt.head, path: rebuilt.path }, projectPath, { worktreeRoot: worktreeRootOf(read.board) })),
          actionTimeoutMs,
        )
      }
      if (isAbandoned()) {
        await discardRebuilt()
        return failure('action-abandoned', 'the merge queue turn for ' + id + ' was abandoned after the retest host check; nothing was recorded')
      }
      // T-259: settle the invalidated generation's tester BEFORE the reset write.
      // A child this process can prove live KEEPS its delivery and is re-briefed
      // by the coordinator after the reset; one that is gone is released and
      // proven gone, so the new generation never starts behind it. A retest
      // host-check failure retires the kept child too: its round is dead.
      const settledTester = await settleInvalidatedTester(latestTask, id, deadlineAt, startedAt, { reuse: retestFailed !== true })
      if (settledTester.ok !== true) return settledTester
      const keepDeliveryId =
        settledTester.keepId === undefined || settledTester.keepId === null || String(settledTester.keepId) === '' ? null : String(settledTester.keepId)
      // T-156: the retest path records the SAME audit signals as a first build:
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
            // T-259: a live tester's delivery survives the reset so the SAME child
            // can be re-briefed; a released one is cleared here.
            keepDeliveryId: keepDeliveryId,
            by: by,
            verifyFingerprint: retestVerifyPrint,
          })
          if (candidateRecorded.ok !== true) return candidateRecorded
          // T-191: the rebuilt candidate replaces the board's artifact summary.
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
      // T-259: a tester that is gone was replaced by a never-before-delivered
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
      // T-223: the retest tester goes through the ONE authority. It re-reads the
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
      mergingCandidates.delete(id)
    }
  }

  /**
   * Which task a role preview injects. The named task wins; otherwise the most
   * recently updated ACTIVE task (running/reviewing/testing), then the most
   * recently updated task of any status, and only when the board is empty the
   * built-in sample. A task id the board does not hold is a readable refusal —
   * never a silent fall back to the sample, which would look like a real task.
   */
  async function previewTaskFor(projectPath, taskId) {
    const requested = typeof taskId === 'string' && taskId !== '' ? taskId : null
    const read = await readBoardOrFail(projectPath)
    if (read.failed !== undefined) return { failed: read.failed }
    const tasks = Array.isArray(read.board.tasks) ? read.board.tasks : []
    if (requested !== null) {
      const found = model.findTask(read.board, requested)
      if (found === undefined) return { failed: failure('unknown-task', 'no task with id ' + requested) }
      return { task: found, real: true }
    }
    const updatedAtOf = (task) => {
      const ms = Date.parse(task === null || task === undefined ? '' : task.updatedAt)
      return Number.isFinite(ms) ? ms : 0
    }
    const newestFirst = (left, right) => updatedAtOf(right) - updatedAtOf(left) || String(right.id).localeCompare(String(left.id))
    const active = tasks.filter((task) => ACTIVE_PREVIEW_STATUSES.indexOf(task.status) >= 0).sort(newestFirst)[0]
    if (active !== undefined) return { task: active, real: true }
    const latest = tasks.slice().sort(newestFirst)[0]
    if (latest !== undefined) return { task: latest, real: true }
    return { task: ROLE_SAMPLE_TASK, real: false }
  }

  /**
   * The injected text the host really sends a role teammate, for the panel's
   * read-only preview. It NEVER composes copy of its own: text and sections come
   * straight from the same builders the dispatch path uses (roleBriefFor /
   * briefFor), so the panel cannot drift from what an agent wakes with.
   *
   * Implementing (worker) previews the per-task brief the WorkAgent actually
   * receives, because the implement stage is carried per task, not by a role
   * profile; the other kinds preview the role brief for the named/bound profile.
   */
  async function rolePreviewFor(projectPath, config, input) {
    const profileName = typeof input.profile === 'string' && input.profile !== '' ? input.profile : null
    const profiles = config !== null && config !== undefined && config.profiles !== null && config.profiles !== undefined ? config.profiles : {}
    const named = profileName === null ? null : profiles[profileName]
    if (profileName !== null && (named === undefined || named === null)) {
      return failure('unknown-role-profile', 'no role profile named ' + profileName)
    }
    const requestedKind = typeof input.kind === 'string' && input.kind !== '' ? input.kind : null
    const kind = requestedKind !== null ? requestedKind : named !== null && typeof named.role === 'string' ? named.role : 'worker'
    // T-149: the Lead is not a provisioned role kind, but its Skills boundary
    // (the host runtime skill) must be previewable from the same builder.
    const previewKinds = ROLE_KINDS.concat(['lead'])
    if (previewKinds.indexOf(kind) < 0) {
      return failure('invalid-role-kind', 'a role kind must be one of ' + previewKinds.join(', ') + ' (got ' + String(kind) + ')')
    }
    const stage = named !== null && typeof named.stage === 'string' ? named.stage : kind === 'lead' ? 'lead' : ROLE_STAGE[kind]
    // Bind the named profile to its own stage in a scoped copy: the builders
    // resolve a profile through the stage binding, and the preview must show
    // THIS profile's text even when another one owns the stage.
    const scoped =
      named === null
        ? config
        : Object.assign({}, config, { stages: Object.assign({}, config.stages, { [stage]: profileName }) })
    const picked = await previewTaskFor(projectPath, input.taskId)
    if (picked.failed !== undefined) return picked.failed
    const task = picked.task
    // v3: the preview speaks as the card's root Agent, which is the dispatcher's
    // only "lead" name; a role profile is configuration, not a Team slot.
    const leadName = typeof input.session === 'string' && input.session !== '' ? input.session : null
    const briefOptions = { projectPath: projectPath, leadName: leadName }
    const worker = kind === 'worker'
    // One generation path per kind: the exact function the dispatch path calls.
    // The worker preview passes the role config too, so the panel shows precisely
    // what a per-task implementer receives (prompt and skills included).
    const text = worker ? briefFor(task, projectPath, leadName, scoped) : roleBriefFor(kind, task, scoped, briefOptions)
    const parts = worker ? briefPartsFor(task, projectPath, leadName, scoped) : roleBriefPartsFor(kind, task, scoped, briefOptions)
    const values = roleTemplateValuesFor(kind, task, scoped, briefOptions)
    const tokens = ROLE_TEMPLATE_VARIABLES.map((entry) => ({
      name: entry.name,
      value: values[entry.name] === undefined || values[entry.name] === null ? '' : String(values[entry.name]),
    }))
    const bound = scoped !== null && scoped !== undefined ? profileForKind(scoped, kind) : null
    return ok({
      kind: kind,
      stage: stage,
      profile: named !== null ? String(profileName) : bound !== null && bound !== undefined && typeof bound.name === 'string' ? bound.name : String(kind),
      task: { id: task.id, title: task.title, real: picked.real === true, sample: picked.real !== true },
      text: text,
      tokens: tokens,
      sections: parts.map((part) => ({ key: part.key, group: part.group, text: part.text })),
    })
  }

  /** Read-only brief previews for every configured role profile. */
  function rolePreviewsFor(projectPath, config) {
    if (config === null || config === undefined || config.profiles === null || config.profiles === undefined || typeof config.profiles !== 'object') return []
    return Object.keys(config.profiles).map(function (name) {
      const profile = config.profiles[name]
      const kind = profile !== null && profile !== undefined && typeof profile.role === 'string' ? profile.role : 'worker'
      try {
        return roleContextPreview(config, kind, { projectPath: projectPath, profileName: name })
      } catch (error) {
        return { name: name, kind: kind, stage: null, error: messageOf(error), placeholder: true, entries: [] }
      }
    })
  }

  /**
   * The host skill registry, read-only. A profile's skills are chosen from the
   * real catalog instead of typed blind, so this returns the same summaries the
   * skill tool advertises: name, description and the invocation policy. A
   * missing or failing service is a readable 'skills-unavailable', never a throw.
   */
  async function skillsCatalog(projectPath) {
    let service = null
    try {
      service = typeof ctx.get === 'function' ? ctx.get('skills') : null
    } catch (error) {
      service = null
    }
    if (service === null || service === undefined || typeof service.list !== 'function') {
      return failure('skills-unavailable', 'the host skill registry is not available in this profile')
    }
    try {
      const listed = await service.list({ cwd: projectPath })
      const skills = (Array.isArray(listed) ? listed : [])
        .filter((skill) => skill !== null && typeof skill === 'object' && typeof skill.name === 'string' && skill.name !== '')
        .map((skill) => {
          const invocation = skill.invocation !== null && typeof skill.invocation === 'object' ? skill.invocation : {}
          return {
            name: skill.name,
            description: typeof skill.description === 'string' ? skill.description : '',
            whenToUse: typeof skill.whenToUse === 'string' ? skill.whenToUse : null,
            invocation: { modelInvocable: invocation.modelInvocable === true, userInvocable: invocation.userInvocable === true },
          }
        })
        .sort((left, right) => left.name.localeCompare(right.name))
      return ok({ skills: skills, count: skills.length, project: projectPath })
    } catch (error) {
      return failure('skills-unavailable', 'the host skill registry could not list skills: ' + messageOf(error))
    }
  }

  /** Read the project role config (defaults if absent/broken). */
  async function roleConfigFor(projectPath) {
    try {
      const read = await readRoleConfig({ fs: ctx.fs }, { projectPath: projectPath })
      return read.config
    } catch (error) {
      return null
    }
  }



  /**
   * T-116/T-223: remember WHO a stage brief was handed to, with the delivery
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
    // T-221: an abandoned merge-queue turn may not land a late delivery either.
    if (queueTurnAbandoned()) return abandonedRefusal('stage delivery', String(taskId))
    const record = {
      id: id,
      name: name,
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
   * Merge actions belong to the user, or to the Team member named exactly
   * "merger" — a fixed role the Lead spawns, not a permission switch. Every
   * other agent is refused before the queue is touched.
   */
/**
   * The isolated DSH harness belongs to the tester (or the user). No other agent
   * can start, stop or probe it; without a role registry only the user may.
   */
/**
   * The task branch's CURRENT head, independent of what the merge request
   * recorded. The task worktree is authoritative when it still exists (that is
   * where the agent committed); otherwise the branch is resolved in the main
   * checkout. Never throws; a missing branch or git is a readable failure.
   */
  async function readBranchHead(projectPath, task) {
    if (git === null) {
      return failure('no-git-service', 'this profile has no git service, so the branch head of ' + task.id + ' cannot be read')
    }
    const worktree = typeof task.worktree === 'string' && task.worktree.length > 0 ? task.worktree : ''
    if (worktree !== '') {
      try {
        const viaWorktree = await git.head(worktree)
        if (viaWorktree !== null && viaWorktree !== undefined && viaWorktree.ok === true && typeof viaWorktree.hash === 'string' && viaWorktree.hash.length > 0) {
          return ok({ head: String(viaWorktree.hash) })
        }
      } catch (error) {
        // The worktree may already be gone; fall through to the branch.
      }
    }
    if (typeof task.branch !== 'string' || task.branch.length === 0) {
      return failure('missing-branch', task.id + ' has no branch, so its head cannot be read')
    }
    try {
      const viaBranch = await git.revParse(projectPath, task.branch)
      if (viaBranch !== null && viaBranch !== undefined && viaBranch.ok === true && typeof viaBranch.hash === 'string' && viaBranch.hash.length > 0) {
        return ok({ head: String(viaBranch.hash) })
      }
      const detail = viaBranch !== null && viaBranch !== undefined && typeof viaBranch.message === 'string' ? viaBranch.message : 'git returned no hash'
      return failure('head-unreadable', 'could not read the head of ' + task.branch + ': ' + detail)
    } catch (error) {
      return failure('head-unreadable', 'could not read the head of ' + task.branch + ': ' + messageOf(error))
    }
  }

  /**
   * The head of the merge TARGET branch, resolved in the main checkout. A
   * refresh re-bases a request on this commit, so its failure is a readable
   * refusal (never a silent no-op). Never throws.
   */
  async function readTargetHead(projectPath, ref) {
    if (git === null) {
      return failure('no-git-service', 'this profile has no git service, so the target branch ' + ref + ' cannot be read')
    }
    try {
      // Fully-qualified ref: a short target name can be ambiguous (git reports
      // "refname is ambiguous" for e.g. fix/eval-debugger-trap), which made a
      // merge look successful while the branch never moved.
      const qualified = String(ref).startsWith('refs/heads/') ? String(ref) : 'refs/heads/' + String(ref)
      const resolved = await git.revParse(projectPath, qualified)
      if (resolved !== null && resolved !== undefined && resolved.ok === true && typeof resolved.hash === 'string' && resolved.hash.length > 0) {
        return ok({ head: String(resolved.hash) })
      }
      const detail = resolved !== null && resolved !== undefined && typeof resolved.message === 'string' ? resolved.message : 'git returned no hash'
      return failure('target-unreadable', 'could not read the head of the target branch ' + ref + ': ' + detail)
    } catch (error) {
      return failure('target-unreadable', 'could not read the head of the target branch ' + ref + ': ' + messageOf(error))
    }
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
    // T-183: the card is leaving its active phases for triage, so its spawned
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
  function releaseTaskLocks(taskId) {
    const released = locks.releaseTask(state.memory.locks, taskId)
    if (released.ok === true) state.memory.locks = released.locks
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
   * A worker may only submit to the board of the project it was dispatched for.
   * The member's project is the one the host recorded when it handed out the
   * brief, or the project baked into its role slot name. A member with no record
   * (a restart, a hand-spawned teammate) is not refused: there is nothing to
   * compare, and the project-scoped slot names still keep projects apart.
   */

  /**
   * The git worktree inventory for the status panel, classified as
   * main/task/verify/test/merge/other with branch/head and whether a task is
   * currently occupying it. T-146: this is INVENTORY ONLY — it never runs
   * status/merge-base. Cached probe results ride along when fresh (probed:true),
   * otherwise the entry is probed:false and the client lazy-loads GET /worktrees.
   */
  function worktreeProbeKey(projectPath, path, head, target) {
    return normalizePath(projectPath) + '|' + normalizePath(path) + '|' + String(head === undefined || head === null ? '' : head) + '|' + String(target === undefined || target === null ? '' : target)
  }
  function cachedWorktreeProbe(projectPath, entry, target, now) {
    const cached = worktreeProbeCache.get(worktreeProbeKey(projectPath, entry.path, entry.head, target))
    if (cached === undefined) return null
    const ttl = cached.failed === true ? worktreeFailureTtlMs : entry.active === true ? worktreeActiveProbeTtlMs : worktreeProbeTtlMs
    return now - cached.at > ttl ? null : cached
  }
  function rememberWorktreeProbe(projectPath, entry, target, probe) {
    const key = worktreeProbeKey(projectPath, entry.path, entry.head, target)
    worktreeProbeCache.set(key, Object.assign({ at: Date.now() }, probe))
    if (worktreeProbeCache.size > 256) {
      const oldest = Array.from(worktreeProbeCache.entries()).sort((left, right) => left[1].at - right[1].at).slice(0, 64)
      for (const pair of oldest) worktreeProbeCache.delete(pair[0])
    }
  }
  function invalidateWorktreeCaches(projectPath) {
    const normalized = normalizePath(projectPath)
    if (worktreeListCache.project === normalized) worktreeListCache = { at: -Infinity, project: null, value: null }
    for (const key of Array.from(worktreeProbeCache.keys())) {
      if (key.indexOf(normalized + '|') === 0) worktreeProbeCache.delete(key)
    }
  }
  /** Raw `git worktree list` output, cached briefly and single-flighted. */
  async function worktreeListEntries(projectPath) {
    if (git === null || typeof git.worktreeList !== 'function') return { ok: false, error: 'no-git-service' }
    const normalized = normalizePath(projectPath)
    const now = Date.now()
    if (worktreeListCache.project === normalized && worktreeListCache.value !== null && now - worktreeListCache.at <= worktreeListTtlMs) return { ok: true, entries: worktreeListCache.value }
    if (worktreeListFlight.project === normalized && worktreeListFlight.promise !== null) return worktreeListFlight.promise
    const promise = (async function () {
      let result = null
      try {
        result = await git.worktreeList(projectPath)
      } catch (error) {
        return { ok: false, error: 'git-failed' }
      }
      if (result === null || result === undefined || result.ok !== true) return { ok: false, error: result !== null && result !== undefined && typeof result.code === 'string' ? result.code : 'worktree-list-failed' }
      const entries = Array.isArray(result.worktrees) ? result.worktrees : []
      worktreeListCache = { at: Date.now(), project: normalized, value: entries }
      return { ok: true, entries: entries }
    })()
    worktreeListFlight = { project: normalized, promise: promise }
    try { return await promise } finally { if (worktreeListFlight.promise === promise) worktreeListFlight = { project: null, promise: null } }
  }
  async function worktreeSnapshot(projectPath, board) {
    const listed = await worktreeListEntries(projectPath)
    if (listed.ok !== true) return emptyWorktrees(listed.error === undefined ? null : listed.error)
    const entries = listed.entries
    const main = normalizePath(projectPath)
    const byPath = new Map()
    for (const task of board.tasks) {
      if (typeof task.worktree === 'string' && task.worktree !== '') byPath.set(normalizePath(task.worktree), task)
    }
    const targetBranch = projectTargetOf(board)
    const worktrees = entries.map((entry) => {
      const raw = typeof entry.path === 'string' ? entry.path : ''
      const normalized = normalizePath(raw)
      const base = String(raw).replace(/\\/g, '/').replace(/\/+$/, '').split('/').pop() || ''
      const lowerBase = base.toLowerCase()
      const byWorktree = byPath.get(normalized)
      const task = byWorktree === undefined ? taskByWorktreeSuffix(base, board) : byWorktree
      let type = 'other'
      if (normalized === main) type = 'main'
      else if (byWorktree !== undefined) type = 'task'
      else if (lowerBase.startsWith('merge-')) type = 'merge'
      else if (lowerBase.startsWith('verify-')) type = 'verify'
      else if (lowerBase.startsWith('test-')) type = 'test'
      else if (/^T-\d+(-\d+)?$/.test(base)) type = 'task'
      const active = type === 'main' ? true : worktreeTaskActive(task)
      const taskId = task === undefined ? null : task.id
      const owner = taskId === null || taskId === undefined ? undefined : board.tasks.filter((candidate) => String(candidate.id) === String(taskId))[0]
      const target = owner !== undefined && typeof owner.target === 'string' && owner.target.trim() !== '' ? owner.target.trim() : targetBranch
      const worktree = {
        path: raw,
        type: type,
        branch: typeof entry.branch === 'string' && entry.branch !== '' ? entry.branch : null,
        head: typeof entry.head === 'string' && entry.head !== '' ? entry.head : null,
        taskId: taskId,
        active: active,
        target: type === 'main' ? null : target,
      }
      if (type === 'main') {
        Object.assign(worktree, { probed: true, dirty: false, merged: true, safe: false, reason: 'active', probedAt: null })
        return worktree
      }
      if (worktree.taskId === null || worktree.taskId === undefined) worktree.taskId = taskIdFromNames(base, worktree.branch)
      const cached = cachedWorktreeProbe(projectPath, worktree, target, Date.now())
      if (cached === null) {
        Object.assign(worktree, { probed: false, dirty: null, merged: null, safe: false, reason: 'unprobed', probedAt: null })
        return worktree
      }
      Object.assign(worktree, { probed: true, dirty: cached.dirty, merged: cached.merged, safe: cached.safe, reason: cached.reason, probedAt: new Date(cached.at).toISOString() })
      return worktree
    })
    const counts = { main: 0, task: 0, verify: 0, test: 0, merge: 0, other: 0 }
    let active = 0
    for (const worktree of worktrees) {
      counts[worktree.type] = (counts[worktree.type] === undefined ? 1 : counts[worktree.type] + 1)
      if (worktree.active === true) active += 1
    }
    return { available: true, error: null, total: worktrees.length, active: active, counts: counts, worktrees: worktrees }
  }
  async function probeOneWorktree(projectPath, worktree) {
    let dirty = null
    let merged = null
    let failed = false
    if (typeof git.worktreeDirty === 'function') {
      try {
      const probe = await git.worktreeDirty(projectPath, worktree.path)
      if (probe !== null && probe !== undefined && probe.ok === true && typeof probe.dirty === 'boolean') dirty = probe.dirty
      else failed = true
      } catch (error) { failed = true }
    } else failed = true
    if (worktree.target !== null && typeof git.worktreeMerged === 'function') {
      try {
      const probe = await git.worktreeMerged(projectPath, worktree.path, worktree.target)
      if (probe !== null && probe !== undefined && probe.ok === true && typeof probe.merged === 'boolean') merged = probe.merged
      else failed = true
      } catch (error) { failed = true }
    } else if (worktree.target !== null) failed = true
    const safe = worktree.active !== true && dirty === false && merged === true
    const reason = worktree.active === true ? 'active' : dirty === true ? 'dirty' : merged === false ? 'unmerged' : safe ? 'safe' : 'unverified'
    rememberWorktreeProbe(projectPath, worktree, worktree.target, { dirty: dirty, merged: merged, safe: safe, reason: reason, failed: failed })
    return { probed: true, dirty: dirty, merged: merged, safe: safe, reason: reason, probedAt: new Date().toISOString() }
  }
  async function worktreesWithProbes(projectPath, board, input) {
    const source = input === undefined || input === null ? {} : input
    const inventory = await worktreeSnapshot(projectPath, board)
    if (inventory.available !== true) return { ok: false, code: inventory.error === null ? 'worktree-list-failed' : inventory.error, message: 'the worktree inventory is unavailable' }
    const requestedRaw = Array.isArray(source.paths) ? source.paths.filter((entry) => typeof entry === 'string' && entry !== '') : null
    const requested = requestedRaw === null ? null : new Set(requestedRaw.map((entry) => normalizePath(entry)))
    const force = source.force === true
    const targets = inventory.worktrees.filter((worktree) => worktree.type !== 'main' && (requested === null || requested.has(normalizePath(worktree.path))))
    const projectKey = normalizePath(projectPath)
    const running = worktreeProbeFlights.get(projectKey)
    if (running !== undefined) { try { await running } catch (error) {} }
    const now = Date.now()
    const needed = targets.filter((worktree) => force === true || cachedWorktreeProbe(projectPath, worktree, worktree.target, now) === null)
    if (needed.length > 0) {
      const promise = (async function () {
        for (const worktree of needed) await probeOneWorktree(projectPath, worktree)
      })()
      worktreeProbeFlights.set(projectKey, promise)
      try { await promise } finally { if (worktreeProbeFlights.get(projectKey) === promise) worktreeProbeFlights.delete(projectKey) }
    }
    const nowAfter = Date.now()
    const worktrees = inventory.worktrees.map((worktree) => {
      if (worktree.type === 'main') return worktree
      const cached = cachedWorktreeProbe(projectPath, worktree, worktree.target, nowAfter)
      if (cached === null) return Object.assign({}, worktree, { probed: false, dirty: null, merged: null, safe: false, reason: 'unprobed', probedAt: null })
      return Object.assign({}, worktree, { probed: true, dirty: cached.dirty, merged: cached.merged, safe: cached.safe, reason: cached.reason, probedAt: new Date(cached.at).toISOString() })
    })
    // T-236: the probe answer carries the inventory numbers too. The status card
    // then reads ONE block (this one) instead of combining /meta's inventory with
    // this route's probes — two answers with different freshness describing the
    // same checkouts.
    return {
      ok: true,
      project: projectPath,
      available: true,
      error: null,
      probedAt: new Date(nowAfter).toISOString(),
      requested: requested === null ? null : Array.from(requested),
      total: inventory.total,
      active: inventory.active,
      counts: inventory.counts,
      worktrees: worktrees,
    }
  }
  async function worktreesProbe(projectPath, input) {
    const read = await readBoardOrFail(projectPath)
    if (read.failed !== undefined) return read.failed
    return worktreesWithProbes(projectPath, read.board, input)
  }

  /**
   * T-142: preview or execute the removal of stale worktrees. Only NON-main,
   * NON-active checkouts under the project root are candidates; a dirty or
   * unmerged checkout needs an explicit `force: true`, and an unmerged branch is
   * always kept (only the checkout goes). Defaults to a dry run, is idempotent,
   * and reports candidates/removed/kept/failed so the panel can preview.
   */
  async function worktreesCleanup(projectPath, board, input) {
    const source = input === undefined || input === null ? {} : input
    const dryRun = source.dryRun !== false
    const force = source.force === true
    const requestedRaw = Array.isArray(source.paths) ? source.paths.filter((entry) => typeof entry === 'string' && entry !== '') : null
    const requested = requestedRaw === null ? null : new Set(requestedRaw.map((entry) => normalizePath(entry)))
    const inventory = await worktreeSnapshot(projectPath, board)
    if (inventory.available !== true) return failure(inventory.error === null ? 'worktree-list-failed' : inventory.error, 'the worktree inventory is unavailable')
    const cleanupTargets = inventory.worktrees.filter((worktree) => worktree.type !== 'main' && (requested === null || requested.has(normalizePath(worktree.path))))
    let probedByPath = null
    if (cleanupTargets.length > 0) {
      const probed = await worktreesWithProbes(projectPath, board, { paths: cleanupTargets.map((worktree) => worktree.path), force: dryRun !== true })
      if (probed.ok !== true) return failure(probed.code, probed.message)
      probedByPath = new Map()
      for (const entry of probed.worktrees) probedByPath.set(normalizePath(entry.path), entry)
    }
    const root = normalizePath(projectPath)
    const rootPrefix = root + '/'
    const candidates = []
    const removed = []
    const kept = []
    const failed = []
    const removable = []
    for (const inventoryWorktree of inventory.worktrees) {
      const normalized = normalizePath(inventoryWorktree.path)
      if (requested !== null && requested.has(normalized) !== true) continue
      const worktree = probedByPath !== null && probedByPath.has(normalized) ? probedByPath.get(normalized) : inventoryWorktree
      const candidate = {
        path: worktree.path,
        type: worktree.type,
        taskId: worktree.taskId,
        branch: worktree.branch,
        target: worktree.target,
        dirty: worktree.dirty,
        merged: worktree.merged,
        safe: worktree.safe,
        reason: worktree.reason,
        wouldRemove: false,
        why: null,
      }
      candidates.push(candidate)
      if (worktree.type === 'main') {
        candidate.why = 'main'
        kept.push({ path: worktree.path, reason: 'main' })
        continue
      }
      if (normalized !== root && normalized.indexOf(rootPrefix) !== 0) {
        candidate.why = 'outside-root'
        failed.push({ path: worktree.path, code: 'outside-root', message: 'the worktree is not under the project root' })
        continue
      }
      if (worktree.active === true) {
        candidate.why = 'active'
        kept.push({ path: worktree.path, reason: 'active' })
        continue
      }
      if (worktree.safe === true) {
        candidate.wouldRemove = true
        candidate.why = 'safe'
        removable.push({ worktree: worktree, force: false })
        continue
      }
      if (worktree.dirty === true || worktree.merged === false) {
        const why = worktree.dirty === true ? 'dirty' : 'unmerged'
        if (force !== true) {
          candidate.why = why
          kept.push({ path: worktree.path, reason: why })
          continue
        }
        candidate.wouldRemove = true
        candidate.why = why + ':forced'
        // A dirty checkout needs --force on the remove itself; an unmerged but
        // clean checkout does not (its branch is kept either way).
        removable.push({ worktree: worktree, force: worktree.dirty === true })
        continue
      }
      candidate.why = 'unverified'
      kept.push({ path: worktree.path, reason: 'unverified' })
    }
    if (requestedRaw !== null) {
      for (const raw of requestedRaw) {
        const known = inventory.worktrees.some((worktree) => normalizePath(worktree.path) === normalizePath(raw))
        if (known !== true) kept.push({ path: raw, reason: 'not-a-worktree' })
      }
    }
    if (dryRun !== true) {
      for (const entry of removable) {
        const worktree = entry.worktree
        if (typeof git.worktreeRemove !== 'function') {
          failed.push({ path: worktree.path, code: 'no-git-service', message: 'the git facade cannot remove worktrees' })
          continue
        }
        let outcome = null
        try {
          outcome = await git.worktreeRemove(projectPath, worktree.path, { force: entry.force })
        } catch (error) {
          outcome = { ok: false, code: 'worktree-remove-failed', message: String((error && error.message) || error) }
        }
        if (outcome === null || outcome === undefined || outcome.ok !== true) {
          failed.push({
            path: worktree.path,
            code: outcome !== null && outcome !== undefined && typeof outcome.code === 'string' ? outcome.code : 'worktree-remove-failed',
            message: outcome !== null && outcome !== undefined && typeof outcome.message === 'string' ? outcome.message : 'git worktree remove failed',
          })
          continue
        }
        // A merged branch is dead weight after its checkout is gone; an unmerged
        // branch is the only remaining copy of that work and is never deleted.
        let branchDeleted = false
        if (worktree.merged === true && typeof worktree.branch === 'string' && worktree.branch !== '' && typeof git.deleteBranch === 'function') {
          try {
            const branch = await git.deleteBranch(projectPath, worktree.branch)
            branchDeleted = branch !== null && branch !== undefined && branch.ok === true
          } catch (error) {
            branchDeleted = false
          }
        }
        removed.push({ path: worktree.path, branch: worktree.branch, taskId: worktree.taskId, branchDeleted: branchDeleted, force: entry.force })
      }
      if (typeof git.worktreePrune === 'function') {
        try {
          await git.worktreePrune(projectPath)
        } catch (error) {}
      }
    }
    if (dryRun !== true) invalidateWorktreeCaches(projectPath)
    return ok({ dryRun: dryRun, force: force, candidates: candidates, removed: removed, kept: kept, failed: failed })
  }
  /**
   * T-111: what ONE board transition MEANS. The note is load-bearing: the
   * scheduler writes same-status rows twice per round (testing -> testing for the
   * built candidate, then for the tester's verdict), and a card only becomes
   * `done` through the merge. Reading from/to alone fabricated a review-pass for
   * every candidate build and a test-pass for every merge.
   */
  function timelineMeaning(from, to, note) {
    const merged = /^(?:merge request )?merged(?: as ([0-9a-fA-F]{7,40}))?/.exec(note)
    if (merged !== null) return { kind: 'merge', sha: merged[1] === undefined ? null : merged[1] }
    if (to === 'pending') {
      if (from === null) return { kind: 'create', sha: null }
      // pending -> pending is an edit ("updated"); only a return to the pool retries.
      if (from === 'running' || from === 'blocked' || from === 'cancelled' || from === 'done') return { kind: 'retry', sha: null }
      return null
    }
    if (to === 'running') {
      if (from === 'reviewing') return { kind: 'review-reject', sha: null }
      if (from === 'testing') return { kind: 'test-fail', sha: null }
      if (from === 'pending' || from === null) return { kind: 'dispatch', sha: null }
      // running -> running is an edit ("files: ..."), never a dispatch.
      return null
    }
    if (to === 'reviewing') {
      // Every non-noop return to review is a submission (a refreshed merge request
      // goes testing -> reviewing) and opens a review round.
      return from === 'reviewing' ? null : { kind: 'submit', sha: null }
    }
    if (to === 'testing') {
      if (from === 'reviewing') return { kind: 'review-pass', sha: null }
      // The real verdict row; the candidate-built row before it stays plumbing.
      if (from === 'testing') return /^tests passed/.test(note) ? { kind: 'test-pass', sha: null } : null
      return null
    }
    if (to === 'blocked') return { kind: 'blocked', sha: null }
    if (to === 'cancelled') return { kind: 'cancel', sha: null }
    return null
  }

  /**
   * T-111: the status timeline is DERIVED from the board at request time — each
   * card's own history (already persisted in tasks.json) plus its merge record.
   * Nothing is stored: the board is the authoritative event log, so a restart
   * cannot lose it and a 5-second heartbeat cannot flush it. A `since` cursor
   * (the composite "<at>|<key>" of the last event the client saw) makes the
   * answer incremental, which is "send it as it happens" without a stream.
   *
   * Bounded by design: at most `perTask` events per card (the newest ones) and
   * `limit` events overall, newest first.
   */
  function boardTimeline(board, options) {
    const opts = options === undefined || options === null ? {} : options
    const limit = Number.isFinite(opts.limit) ? Math.max(1, Math.min(200, Math.floor(opts.limit))) : 50
    const perTask = Number.isFinite(opts.perTask) ? Math.max(1, Math.min(20, Math.floor(opts.perTask))) : 3
    const since = typeof opts.since === 'string' && opts.since !== '' ? opts.since : null
    const tasks = Array.isArray(board.tasks) ? board.tasks : []
    const all = []
    for (const task of tasks) {
      const history = Array.isArray(task.history) ? task.history : []
      const merge = task.merge !== null && typeof task.merge === 'object' && !Array.isArray(task.merge) ? task.merge : null
      const mergeAt = merge !== null && typeof merge.at === 'string' && merge.at !== '' ? merge.at : null
      const mergeTarget = merge !== null && typeof merge.target === 'string' && merge.target !== '' ? merge.target : null
      let round = 0
      const events = []
      const seen = new Set()
      for (const entry of history) {
        if (entry === null || typeof entry !== 'object') continue
        const at = typeof entry.at === 'string' && entry.at !== '' ? entry.at : null
        if (at === null) continue
        const from = typeof entry.from === 'string' ? entry.from : null
        const to = typeof entry.to === 'string' ? entry.to : ''
        const note = typeof entry.note === 'string' ? entry.note : ''
        const meaning = timelineMeaning(from, to, note)
        if (meaning === null) continue
        // Every return to review opens a round: the first approval is round 1.
        if (meaning.kind === 'submit') round += 1
        const key = String(task.id) + '@' + at + '@' + meaning.kind
        if (seen.has(key)) continue
        seen.add(key)
        const isMerge = meaning.kind === 'merge' || meaning.kind === 'merge-rejected'
        const noteSha = meaning.sha === null ? /@([0-9a-fA-F]{7,40})/.exec(note) : null
        events.push({
          key: key,
          at: at,
          kind: meaning.kind,
          taskId: String(task.id),
          from: from,
          to: to,
          by: typeof entry.by === 'string' ? entry.by : null,
          byName: typeof entry.byName === 'string' ? entry.byName : null,
          // The panel localizes merge rows from these two fields; the raw English
          // note never reaches the visible row.
          target: isMerge ? mergeTarget : null,
          // Purely a tooltip; capped so a chatty host note cannot grow the payload
          // (T-82's budget). Merge rows are localized from target/sha instead.
          detail: isMerge || note === '' ? null : note.length > 240 ? note.slice(0, 239) + '\u2026' : note,
          eventRound: round,
          sha: meaning.sha !== null ? meaning.sha : noteSha === null ? null : noteSha[1],
        })
      }
      const mergeStatus = merge !== null && mergeAt !== null && (merge.status === 'merged' || merge.status === 'rejected') ? merge.status : null
      if (mergeStatus !== null) {
        const kind = mergeStatus === 'merged' ? 'merge' : 'merge-rejected'
        const sha = typeof merge.mergeCommit === 'string' && merge.mergeCommit !== '' ? merge.mergeCommit.slice(0, 7) : null
        // The merge record is the authority for the target and the merge commit;
        // the history row that recorded it keeps the actor.
        const existing = events.filter((event) => event.at === mergeAt && (event.kind === 'merge' || event.kind === 'merge-rejected'))[0]
        if (existing !== undefined) {
          existing.key = String(task.id) + '@' + mergeAt + '@' + kind
          existing.kind = kind
          existing.target = mergeTarget
          existing.detail = null
          if (sha !== null) existing.sha = sha
        } else {
          events.push({
            key: String(task.id) + '@' + mergeAt + '@' + kind,
            at: mergeAt,
            kind: kind,
            taskId: String(task.id),
            from: null,
            to: mergeStatus,
            by: null,
            byName: typeof merge.reviewer === 'string' && merge.reviewer !== '' ? merge.reviewer : null,
            target: mergeTarget,
            detail: null,
            eventRound: round,
            sha: sha,
          })
        }
      }
      // Newest per card only: a card with 40 rounds must not push every other card
      // out of the panel.
      events.sort((left, right) => String(left.at).localeCompare(String(right.at)) || String(left.key).localeCompare(String(right.key)))
      for (const event of events.slice(-perTask)) all.push(event)
    }
    all.sort((left, right) => String(left.at).localeCompare(String(right.at)) || String(left.key).localeCompare(String(right.key)))
    const cursorOf = (event) => event.at + '|' + event.key
    const fresh = since === null ? all : all.filter((event) => cursorOf(event) > since)
    // The newest page is what an unfiltered request shows. A CURSORED request
    // takes the OLDEST new events instead, so a burst larger than one page is
    // delivered across polls instead of losing its middle.
    const page = fresh.length > limit ? (since === null ? fresh.slice(-limit) : fresh.slice(0, limit)) : fresh
    const newest = page[page.length - 1]
    return {
      available: true,
      source: 'board',
      limit: limit,
      perTask: perTask,
      since: since,
      count: page.length,
      total: all.length,
      // True when there were MORE new events than this page could carry.
      truncated: fresh.length > page.length,
      cursor: newest === undefined ? since : cursorOf(newest),
      entries: page.slice().reverse(),
    }
  }

  /** The in-memory activity ring for the snapshot (newest first). */
  function activitySnapshot() {
    if (activity === null || typeof activity.snapshot !== 'function') {
      return { available: false, limit: 0, count: 0, pushed: 0, actors: { system: 0, host: 0, agent: 0 }, entries: [] }
    }
    return Object.assign({ available: true }, activity.snapshot())
  }

  async function persistRoles(projectPath, config) {
    const written = await writeRoleConfig(
      { fs: ctx.fs },
      { projectPath: projectPath, config: config, sandboxPolicy: writePolicyFor(projectPath), signal: undefined },
    )
    return written
  }

  function projectFrom(input, context) {
    const candidate =
      input !== undefined && input !== null && typeof input.project === 'string' && input.project.length > 0
        ? input.project
        : context !== undefined && typeof context.projectPath === 'string' && context.projectPath.length > 0
          ? context.projectPath
          : state.memory.projectHint
    if (typeof candidate !== 'string' || candidate.length === 0) return null
    // T-130 audit: projectHint is a PATH BASE for turning a relative path into an
    // absolute one. It is never session ownership and never team resolution.
    return resolve(state.memory.projectHint === null ? process.cwd() : state.memory.projectHint, candidate)
  }

  /** The scheduler follows the project whose board was last touched. T-152: the
   * caller's session is recorded on that project's participating-session SET, so
   * a project accumulates EVERY session that worked on it instead of one "last"
   * session. The session is passed explicitly (null when unknown). */
  function remember(projectPath, sessionId) {
    state.noteProject(projectPath, typeof sessionId === 'string' && sessionId !== '' ? sessionId : null)
  }

  async function readBoardOrFail(projectPath) {
    // T-232: the board read is stat-validated and cache-backed, so `cached` here
    // says this request did NOT decode the file. It travels with the board for the
    // diagnostic timings; no caller has to know how the read was answered.
    const read = await state.read(projectPath)
    if (read.failed !== null) return { failed: read.failed }
    return { board: read.board, version: read.version, size: read.size, cached: read.cached === true }
  }

  /** How full the board FILE is (bytes vs the cap) for the panel's warning. The
   * load path already refuses over the limit; this only describes the approach to
   * it. T-232: the read that produced `board` already knows its byte size, so the
   * snapshot does not stat the 5 MB file a second time for a warning; the stat
   * stays as the fallback for a caller that has no size. */
  async function boardSizeOf(projectPath, board, size) {
    let bytes = Number.isFinite(size) ? size : null
    if (bytes === null) {
      try {
        const target = await ctx.fs.resolve(boardPath(projectPath), { cwd: projectPath })
        const info = await ctx.fs.stat(target)
        if (info !== undefined && info !== null && Number.isFinite(info.size)) bytes = info.size
      } catch (error) {}
    }
    return boardSizeReport(bytes, Array.isArray(board.tasks) ? board.tasks.length : 0)
  }

  /** Release locks whose task is gone or no longer running. */
  function reconcileLocks(board) {
    let next = state.memory.locks
    let changed = false
    for (const path of Object.keys(next)) {
      const taskId = next[path].taskId
      if (taskId === null || taskId === undefined) continue
      const task = model.findTask(board, taskId)
      if (task !== undefined && task.status === 'running') continue
      delete next[path]
      changed = true
    }
    if (changed) state.memory.locks = next
  }

  /**
   * Why a pending task has not been dispatched yet. This is a REPORT: it mirrors
   * the checks the scheduler makes (dispatch paused, dependency not ready, a
   * file another owner holds, a full concurrency budget). Dispatch never reads
   * it back, so it cannot change what runs — only explain what did not.
   */

  /** Record that a phase is waiting for an executor (no advance happened). */
  async function markWaiting(projectPath, id, reason, detail, context) {
    const text = detail === undefined || detail === null ? null : String(detail)
    let changed = false
    // state.apply, not writeTask: recording a waiting reason must not kick the
    // scheduler (which could requeue the still-running card and lose its lease).
    const written = await state.apply(
      projectPath,
      (board) => {
        const task = model.findTask(board, id)
        if (task === undefined) return null
        // T-202: only a REASON/INFO change is announced. A retry of the same
        // action must not page the same person with the same sentence again.
        changed = task.waitingReason !== reason || (task.waitingDetail === null ? text !== null : task.waitingDetail !== text)
        const tasks = board.tasks.map((entry) =>
          String(entry.id) === String(id) ? Object.assign({}, entry, { waitingReason: reason, waitingDetail: text }) : entry,
        )
        return { ok: true, board: Object.assign({}, board, { tasks: tasks }), events: [] }
      },
      writePolicyFor(projectPath),
    )
    if (written === null || written === undefined || written.failed !== null && written.failed !== undefined) return written
    // T-202: a wait no sweep can clear must be ANNOUNCED, never silently
    // persisted. This is the ONE place the rule lives, so the approveReview
    // candidate-conflict path and the auto-merge rebuild path cannot diverge.
    if (waitsForHuman(reason) && changed === true) await announceWaitingHuman(projectPath, id, reason, text, context)
    return written
  }

  /** The short notice a needs-human wait carries: task id, reason, detail, next. */
  function waitingHumanNotice(task, reason, detail) {
    const id = String(task.id)
    const title = typeof task.title === 'string' && task.title !== '' ? ' (' + task.title + ')' : ''
    const branch = typeof task.branch === 'string' && task.branch !== '' ? task.branch : '(no branch)'
    const target = typeof task.target === 'string' && task.target !== '' ? task.target : 'the target'
    const next =
      reason === 'needs-rebase'
        ? '下一步：在任务 worktree 里把 ' + branch + ' rebase 到 ' + target + ' 的最新 head，解决冲突后提交并推送；然后 task_center { action: "refreshMerge", id: "' + id + '" } 重开评审。'
        : '下一步：处理后在任务中心刷新该卡。'
    return 'Task ' + id + title + ' 需要人工处理：' + String(reason) + '\n' + String(detail) + '\n' + next
  }

  /**
   * T-202: announce ONE waiting reason that only a person can clear.
   *
   * The card was already written by markWaiting; this helper makes the wait
   * visible on three channels:
   *   1. an activity entry for the panel (always);
   *   2. a short notice — task id, reason, detail, next step — to the card's
   *      implementer and to its owning root Session / Lead (best effort: a
   *      delivery failure never turns the wait into an exception);
   *   3. the T-198 merge-conflict event, whose policy decides the rest: notify
   *      by default, 'ask' opens a real DecisionRequest, 'silent' writes only
   *      the card history row.
   * The rebase itself is NEVER performed here; only its visibility is guaranteed.
   */
  async function announceWaitingHuman(projectPath, id, reason, detail, context) {
    let task = null
    try {
      const read = await state.read(projectPath)
      task = read.failed === null ? model.findTask(read.board, id) : null
    } catch (error) {
      task = null
    }
    if (task === null || task === undefined) return null
    emitActivity(context, 'needs-human', String(reason) + ': ' + String(detail), String(task.id))
    const notice = waitingHumanNotice(task, reason, detail)
    // The implementer owns the branch and IS a deliverable target (a child of the
    // owner's tree); sendAssignee supplies the owning root scope the facade needs.
    if (stageAgents !== null && typeof stageAgents.sendAssignee === 'function') {
      try {
        await stageAgents.sendAssignee(task, notice)
      } catch (error) {}
    }
    // The owning root Session itself is NOT a deliverable target: the plugin
    // facade refuses a send without options.rootId, and the DSH subagent service
    // refuses a message whose target is the sender (the plugin always sends AS
    // that root). Try it with the owning root scope (a non-root owner can be a
    // real target) and remember whether it actually landed.
    const ownerRoot = typeof task.ownerSession === 'string' && task.ownerSession !== '' ? task.ownerSession : null
    let ownerDelivered = false
    if (ownerRoot !== null) ownerDelivered = await notifyAgent(ownerRoot, ownerRoot, notice)
    // The T-198 policy event still records the incident (and may ask on its own).
    await notifyStageRecovery(projectPath, task, STAGE_EVENT_KEYS.mergeConflict, detail)
    // When the direct Session notice cannot land — the normal case for a
    // root-owned card — the owner channel is a real DecisionRequest. It is the
    // documented host->human channel: persisted beside the board, shown in the
    // panel queue, readable with decisionList, and it never auto-resolves.
    if (ownerDelivered !== true && ownerRoot !== null) await ensureWaitingHumanDecision(projectPath, task, reason, detail)
    return task
  }

  /** A distinct id per incident: the clock keeps a NEW rebase wait from colliding
   * with an already-answered question. ensureWaitingHumanDecision additionally
   * dedupes against any OPEN question for the same card. */
  function waitingHumanDecisionId(task, reason) {
    return 'waiting-' + String(task.id) + '-' + String(reason) + '-' + String(Math.floor(clock()))
  }

  /**
   * T-202: the owner notice that works in production.
   *
   * The panel/decision queue is the only host->owner push channel that does not
   * go through the subagent tree (which cannot message its own root). The
   * question carries the same id/reason/detail/next-step text as the implementer
   * notice, has NO deadline (a human wait never auto-resolves), and is answered
   * by the user in the panel: 'ack' keeps the card parked exactly as it is,
   * 'block' parks it for triage. When the event policy is 'silent' the project
   * has asked for audit-only, so no question is opened (activity + onboard
   * attention still record the wait).
   */
  async function ensureWaitingHumanDecision(projectPath, task, reason, detail) {
    try {
      const policy = await effectiveDecisionEvent(projectPath, STAGE_EVENT_KEYS.mergeConflict)
      if (policy !== undefined && policy.mode === 'silent') return null
      const pending = await decisionStore.pending(projectPath)
      if (pending.ok === true) {
        const sameCard = pending.pending.filter((decision) => String(decision.taskId) === String(task.id))[0]
        // One open owner question per card is enough: an earlier needs-rebase
        // question or the policy's own merge-conflict ask already puts it in the
        // owner queue; a second one would be noise on the same incident.
        if (sameCard !== undefined && (sameCard.eventKey === 'needs-rebase' || sameCard.eventKey === STAGE_EVENT_KEYS.mergeConflict)) return sameCard
      }
      const requested = await decisionStore.request(
        projectPath,
        {
          id: waitingHumanDecisionId(task, reason),
          eventKey: 'needs-rebase',
          taskId: String(task.id),
          eventLabel: '需要人工 rebase',
          title: String(task.id) + ' 等待人工 rebase',
          body: waitingHumanNotice(task, reason, detail),
          options: [
            { id: 'ack', label: '继续等待', description: '保持卡片现状；rebase 后执行 refreshMerge 重开评审', default: true },
            { id: 'block', label: '阻塞任务', description: '保留现场，等待人工处理' },
          ],
          defaultOption: 'ack',
          // No deadline: a card parked on a human must never auto-resolve.
          timeoutMs: 0,
          payload: { action: 'needs-rebase', taskId: String(task.id), reason: String(reason) },
        },
        { by: 'host' },
      )
      if (requested === null || requested === undefined || requested.ok !== true) return null
      const decision = requested.decision === undefined || requested.decision === null ? null : requested.decision
      if (decision !== null) emitActivity(null, 'needs-human', String(reason) + ': decision ' + String(decision.id) + ' asks the owner', String(task.id), 'host')
      return decision
    } catch (error) {
      return null
    }
  }

  /** The executor showed up: forget the waiting marker. */
  async function clearWaiting(projectPath, id, context) {
    return state.apply(
      projectPath,
      (board) => {
        const task = model.findTask(board, id)
        if (task === undefined || (task.waitingReason === null && task.waitingDetail === null)) return null
        const tasks = board.tasks.map((entry) =>
          String(entry.id) === String(id) ? Object.assign({}, entry, { waitingReason: null, waitingDetail: null }) : entry,
        )
        return { ok: true, board: Object.assign({}, board, { tasks: tasks }), events: [] }
      },
      writePolicyFor(projectPath),
    )
  }

  /**
   * T-259: re-brief a stage child that a reset KEPT.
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
   * T-259: the coordinator's waiting marker. It is written when a delivery could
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
   * T-230: the per-request READ VIEW — the process facts a pure projection
   * cannot know. Every surface builds it HERE, once, and hands it to the same
   * read model (read-model.mjs), so the same card cannot be projected two ways:
   *
   *   locks      the in-memory lock table (waitingReason 'file-lock')
   *   stageSlot  the stage slot this process recorded (queuePosition, deliveredAt)
   *   candidate  the testing candidate checkout (a small {path,branch,base,head})
   */
  function readViewOf(projectPath, board) {
    return {
      locks: state.memory.locks,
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

  /**
   * T-242: the cold-archive sweep.
   *
   * A done card leaves the hot board when it is no longer one of the newest
   * keepDone done cards AND (it is older than doneAfterDays OR the board file is
   * over maxBoardBytes). It is NEVER deleted: it moves to
   * .agents/tasks-archive.json first (staged, read back, backed up, CAS-promoted)
   * and only then does ONE board mutation drop it and record its index row.
   *
   * The sweep is NOT on the write path: the host tick (autoMergePending) and the
   * explicit tick action ask for it; a board write never does. It is single
   * flight per project, so two ticks can never duplicate the work.
   *
   * At most ARCHIVE_ROUNDS passes run in one call: the size trigger is a byte
   * ESTIMATE (cards differ in size), so one pass may not be enough; a second
   * pass finishes the job instead of waiting for the next 5 s host tick.
   */
  const ARCHIVE_ROUNDS = 3

  async function archiveColdDone(projectPath) {
    let archived = 0
    const ids = []
    const kept = []
    let reconcileError = null
    let seq = null
    let bytesBefore = null
    let rounds = 0
    for (let round = 0; round < ARCHIVE_ROUNDS; round++) {
      const result = await archiveColdRound(projectPath)
      if (result.ok !== true) {
        // A failed pass after a successful one must not hide the progress: the
        // cards already moved are safe in the archive.
        if (archived === 0) return result
        return ok({ archived: archived, ids: ids, kept: kept, reconcileError: reconcileError, seq: seq, bytesBefore: bytesBefore, rounds: rounds, error: result })
      }
      for (const id of Array.isArray(result.kept) ? result.kept : []) if (kept.indexOf(id) < 0) kept.push(id)
      if (result.reconcileError !== undefined && result.reconcileError !== null) reconcileError = result.reconcileError
      if (bytesBefore === null && Number.isFinite(result.bytesBefore)) bytesBefore = result.bytesBefore
      if (result.archived === 0) {
        if (rounds === 0) return result
        break
      }
      archived += result.archived
      for (const id of Array.isArray(result.ids) ? result.ids : []) {
        ids.push(id)
        // A card a PASS kept (its archive copy was stale) can still be archived by
        // the NEXT pass once that stale copy is out. 'kept' means "still hot", so
        // the later move takes it back off the diagnostic list.
        const index = kept.indexOf(id)
        if (index >= 0) kept.splice(index, 1)
      }
      if (Number.isFinite(result.seq)) seq = result.seq
      rounds += 1
    }
    return ok({ archived: archived, ids: ids, kept: kept, reconcileError: reconcileError, seq: seq, bytesBefore: bytesBefore, rounds: rounds })
  }

  /** One pass of the sweep: plan -> archive -> board CAS (see archiveColdDone). */
  async function archiveColdRound(projectPath) {
    const now = clock()
    const io = { fs: ctx.fs }
    const read = await readBoardOrFail(projectPath)
    if (read.failed !== undefined) return read.failed
    const board = read.board
    const settings = normaliseArchiveSettings(board.archive)
    if (settings.enabled !== true) return ok({ archived: 0, skipped: 'disabled', seq: board.seq })
    const plan = archivePlanOf(board, settings, now, read.size)
    if (plan.candidates.length === 0) {
      // T-242: the index is DERIVED, so a board can lose it without losing a
      // card — an older plugin row rewriting the board drops the additive fields,
      // or a hand repair strips them. Without the index every dependent of an
      // archived card reads 'broken' and the queue stalls, and no later sweep
      // would rebuild it (there is nothing left to move). Repair it ONCE, only in
      // exactly that state (empty index + cards on disk), so a healthy board pays
      // nothing for this check.
      const repaired = await repairArchivedIndex(projectPath, board, now)
      if (repaired !== null) return repaired
      // Nothing to move. NO write happens: a tick on a healthy board is one board
      // read (already cached) and nothing else.
      return ok({
        archived: 0,
        skipped: plan.doneCount === 0 ? 'no-done' : plan.overBytes ? 'nothing-left' : 'threshold',
        seq: board.seq,
        plan: {
          done: plan.doneCount,
          kept: plan.keptCount,
          beyond: plan.beyondCount,
          cold: plan.coldCount,
          overBytes: plan.overBytes,
          boardBytes: plan.boardBytes,
          maxBoardBytes: plan.maxBoardBytes,
        },
      })
    }
    // 1. the ARCHIVE first. A card is only removed from the board once it is
    //    proven present in the archive file (appendToTaskArchive retries a lost
    //    CAS against the fresh file, so a concurrent sweep cannot drop a card).
    const archived = await appendToTaskArchive(
      io,
      { projectPath: projectPath, now: now, sandboxPolicy: writePolicyFor(projectPath), ensureDir: ensureDir === null ? undefined : ensureDir },
      plan.candidates,
    )
    if (archived.ok !== true) return archived
    // The plan is a SNAPSHOT, not a lock. A user action (reopen/update/...) or
    // another host can rewrite a planned card between the plan and this write, and
    // that newer truth MUST win: the mutation below removes a candidate only while
    // the card is still the one the archive just holds. Everyone else stays hot
    // and its already-appended copy is taken back out (a hot card may never also
    // be archived). updateBoard re-runs the mutation on a fresh board after a lost
    // CAS, so a write landing mid-sweep is never discarded.
    //
    // The comparison is cardContentSignature, not raw JSON: both sides were
    // normalised by their OWN read, and normaliseTask fills missing createdAt /
    // updatedAt / history.at from the read clock (see the function's comment).
    const planned = new Map()
    for (const task of plan.candidates) planned.set(String(task.id), cardContentSignature(task))
    // What each planned id ACTUALLY holds in the archive after the append.
    // appendToTaskArchive SKIPS an id it already has, so a copy left behind by a
    // crash between this append and the board CAS (or by a reconcile that failed)
    // is still the OLD version. A card may only leave the hot board when the
    // archive holds exactly the card being removed — otherwise removing it would
    // throw the hot version away and leave the old one in the archive.
    const archivedSignatures = new Map()
    for (const task of archived.tasks) archivedSignatures.set(String(task.id), cardContentSignature(task))
    // Cards an EARLIER row archived (this plugin's archive or the old per-year
    // files) are folded into the index too, so a dependency on any archived card
    // still resolves to "done".
    const legacy = await legacyArchivedCards(projectPath, now)
    const at = new Date(now).toISOString()
    const applied = await state.apply(
      projectPath,
      (current) => {
        const remaining = []
        const removedNow = new Set()
        const keptNow = new Set()
        for (const task of current.tasks) {
          const id = String(task.id)
          const signature = planned.get(id)
          if (signature === undefined) {
            remaining.push(task)
            continue
          }
          if (cardContentSignature(task) !== signature) {
            // Edited after the plan: keep the user's version, and never index it.
            keptNow.add(id)
            remaining.push(task)
            continue
          }
          if (archivedSignatures.get(id) !== signature) {
            // The archive already holds a DIFFERENT version of this id (a copy a
            // crash left behind, or a reconcile that could not land). The hot card
            // is the newer truth: keep it, never index the old copy, and take that
            // copy back out below. The next sweep archives the fresh version.
            keptNow.add(id)
            remaining.push(task)
            continue
          }
          removedNow.add(id)
        }
        const archiveCards = archived.tasks.filter((task) => !keptNow.has(String(task.id)))
        const known = new Set(archiveCards.map((task) => String(task.id)))
        const rows = archivedIndexRows(archiveCards.concat(legacy.filter((task) => !known.has(String(task.id)))), now)
        const previousRows = (Array.isArray(current.archivedDone) ? current.archivedDone : []).filter((row) => {
          return row !== null && typeof row === 'object' && !keptNow.has(String(row.id))
        })
        const mergedRows = mergeArchivedIndex(previousRows, rows)
        const indexChanged = mergedRows.length !== previousRows.length
        if (removedNow.size === 0 && indexChanged !== true) return null
        const sweep = removedNow.size > 0 ? { lastSweepAt: at, lastSweep: { at: at, archived: removedNow.size, boardBytes: read.size } } : {}
        return {
          ok: true,
          board: Object.assign({}, current, {
            tasks: remaining,
            archivedDone: mergedRows,
            archive: Object.assign({}, current.archive, sweep),
            seq: (Number.isFinite(current.seq) ? current.seq : 1) + 1,
          }),
          events: [],
        }
      },
      writePolicyFor(projectPath),
    )
    // The truth AFTER the write: the board we wrote, or the file as it is now when
    // the CAS never landed. A planned id still present here is a card that was
    // edited mid-sweep (or never removed) — its archive copy is the stale one.
    let currentBoard = applied.failed === null ? applied.board : board
    if (applied.failed !== null) {
      const reread = await readBoardOrFail(projectPath)
      if (reread.failed === undefined) currentBoard = reread.board
    }
    const present = new Set(currentBoard.tasks.map((task) => String(task.id)))
    const archiveById = new Map(archived.tasks.map((task) => [String(task.id), task]))
    const stale = []
    for (const task of plan.candidates) {
      const id = String(task.id)
      if (present.has(id) !== true) continue
      const archivedCopy = archiveById.get(id)
      if (archivedCopy === undefined) continue
      // Take back out the copy the archive really holds. When it is the plan's own
      // copy this is the usual mid-sweep-edit reconcile; when it is an OLDER copy
      // the crash/guard above just kept the card for, only that exact old copy may
      // be removed (a newer copy another sweep archived is not ours to delete).
      stale.push(archivedCopy)
    }
    let reconcileError = null
    if (stale.length > 0) {
      const reconciled = await removeFromTaskArchive(
        io,
        { projectPath: projectPath, now: now, sandboxPolicy: writePolicyFor(projectPath), ensureDir: ensureDir === null ? undefined : ensureDir },
        stale,
      )
      if (reconciled.ok !== true) {
        // The board kept the cards (nothing is lost): the stale copies are
        // duplicates the next sweep retries, never a failed tick.
        reconcileError = { code: reconciled.code, message: reconciled.message }
      }
    }
    const keptIds = stale.map((task) => String(task.id))
    if (applied.failed !== null) {
      if (applied.failed.code !== 'aborted') return Object.assign({}, applied.failed, { kept: keptIds, reconcileError: reconcileError })
      // Nothing moved: either a previous pass already moved these cards, or every
      // candidate was edited while the sweep ran. Either way nothing is lost.
      return ok({
        archived: 0,
        skipped: stale.length === 0 ? 'already-moved' : 'candidates-changed',
        seq: currentBoard.seq,
        bytesBefore: read.size,
        kept: keptIds,
        reconcileError: reconcileError,
      })
    }
    const movedIds = plan.candidates.filter((task) => !present.has(String(task.id))).map((task) => String(task.id))
    // The board changed wholesale: the next panel answer must be a FULL rebuild,
    // not a delta over cards that no longer exist.
    state.memory.archiveEpoch = { project: projectPath, at: now }
    return ok({ archived: movedIds.length, ids: movedIds, kept: keptIds, reconcileError: reconcileError, seq: currentBoard.seq, bytesBefore: read.size })
  }

  /**
   * T-242: rebuild the derived archived-card index from the archive FILE.
   *
   * Runs only when the board has NO index at all and the archive has cards; a
   * successful repair makes the condition false forever, and a failure backs off
   * for ten minutes so a broken archive cannot turn every tick into a 4 MB read.
   * A repair can never lose a card: it only ADDS index rows.
   */
  async function repairArchivedIndex(projectPath, board, now) {
    if (Array.isArray(board.archivedDone) && board.archivedDone.length > 0) return null
    const lastAttempt = state.memory.archiveIndexRepair
    if (lastAttempt !== undefined && lastAttempt !== null && lastAttempt.project === projectPath && now - lastAttempt.at < 10 * 60 * 1000) return null
    const archived = await readArchivedCards(projectPath, now)
    if (archived.ok !== true || archived.tasks.length === 0) {
      state.memory.archiveIndexRepair = { project: projectPath, at: now }
      return null
    }
    const rows = archivedIndexRows(archived.tasks, now)
    if (rows.length === 0) {
      state.memory.archiveIndexRepair = { project: projectPath, at: now }
      return null
    }
    const applied = await state.apply(
      projectPath,
      (current) => {
        if (Array.isArray(current.archivedDone) && current.archivedDone.length > 0) return null
        return {
          ok: true,
          board: Object.assign({}, current, {
            archivedDone: mergeArchivedIndex(current.archivedDone, rows),
            seq: (Number.isFinite(current.seq) ? current.seq : 1) + 1,
          }),
          events: [],
        }
      },
      writePolicyFor(projectPath),
    )
    if (applied.failed !== null) {
      // A repair is best effort: never fail a tick for it, retry in ten minutes.
      state.memory.archiveIndexRepair = { project: projectPath, at: now }
      return null
    }
    state.memory.archiveIndexRepair = { project: projectPath, at: now }
    // Dependents may now resolve: force the next panel answer to rebuild.
    state.memory.archiveEpoch = { project: projectPath, at: now }
    return ok({ archived: 0, skipped: 'index-repaired', index: rows.length, seq: applied.board.seq })
  }

  /**
   * One sweep per project at a time. Two ticks (or a tick and the host's own
   * sweep) join the SAME run instead of staging two archive payloads for the
   * same cards.
   */
  function archiveInFlightOf() {
    const current = state.memory.archiveInFlight
    if (current === undefined || current === null || typeof current.get !== 'function') {
      state.memory.archiveInFlight = new Map()
    }
    return state.memory.archiveInFlight
  }

  async function maybeArchive(projectPath) {
    const key = resolve(projectPath)
    const inFlight = archiveInFlightOf()
    const running = inFlight.get(key)
    if (running !== undefined) return running
    const run = (async function () {
      try {
        return await archiveColdDone(key)
      } catch (error) {
        // A sweep failure is never a board failure: the cards stay where they
        // are and the next tick retries.
        return failure('archive-failed', 'the archive sweep failed: ' + messageOf(error))
      } finally {
        inFlight.delete(key)
      }
    })()
    inFlight.set(key, run)
    return run
  }

  /** Legacy per-year archives (the pre-T-242 sweep). Those cards are never
   * deleted and stay readable; the new sweep simply no longer writes there. */
  async function legacyArchivedCards(projectPath, now) {
    const io = { fs: ctx.fs }
    const years = await archiveYears(io, { projectPath: projectPath, now: now })
    const cards = []
    for (const year of years) {
      const read = await readArchive(io, { projectPath: projectPath, now: now }, year)
      if (read.ok !== true) continue
      for (const task of read.tasks) if (task !== null && task !== undefined && typeof task === 'object' && typeof task.id === 'string') cards.push(task)
    }
    return cards
  }

  /** Every archived card of this project: the T-242 file first, then any legacy
   * per-year archive (deduped by id). */
  async function readArchivedCards(projectPath, now) {
    const io = { fs: ctx.fs }
    const current = await readTaskArchive(io, { projectPath: projectPath, now: now })
    if (current.ok !== true) return current
    const tasks = current.tasks.slice()
    const seen = new Set(tasks.map((task) => String(task.id)))
    for (const task of await legacyArchivedCards(projectPath, now)) {
      const id = String(task.id)
      if (seen.has(id)) continue
      seen.add(id)
      tasks.push(task)
    }
    return { ok: true, tasks: tasks }
  }

  /** Archived cards' count and date range, cached briefly (the panel polls fast). */
  const archiveInfoCache = { project: null, at: 0, value: null }
  async function archiveInfo(projectPath, now) {
    if (archiveInfoCache.project === projectPath && archiveInfoCache.value !== null && now - archiveInfoCache.at < 5000) return archiveInfoCache.value
    const read = await readArchivedCards(projectPath, now)
    let value
    if (read.ok !== true) {
      // An unreadable archive is an UNKNOWN count, never "0 archived": the panel
      // must be able to tell "nothing finished" from "cannot read the file".
      value = { archivedCount: null, archiveRange: null, archiveYears: [] }
    } else {
      let oldest = null
      let newest = null
      for (const task of read.tasks) {
        const at = Date.parse(String(task.updatedAt === undefined || task.updatedAt === null ? '' : task.updatedAt))
        if (!Number.isFinite(at)) continue
        if (oldest === null || at < oldest) oldest = at
        if (newest === null || at > newest) newest = at
      }
      value = {
        archivedCount: read.tasks.length,
        archiveRange: oldest === null || newest === null ? null : { from: new Date(oldest).toISOString(), to: new Date(newest).toISOString() },
        archiveYears: [],
      }
    }
    archiveInfoCache.project = projectPath
    archiveInfoCache.at = now
    archiveInfoCache.value = value
    return value
  }

  /** Find an archived task by id (the board no longer has it). */
  async function archivedTask(projectPath, id, now) {
    const archived = await readArchivedCards(projectPath, now)
    if (archived.ok !== true) return null
    const task = archived.tasks.filter((entry) => String(entry.id) === String(id))[0]
    if (task === undefined) return null
    // Build the detail against a board that still knows the hot cards AND the
    // archived ones, so the card's own dependency graph reads correctly instead
    // of "every prerequisite is missing".
    const hot = await readBoardOrFail(projectPath)
    const context =
      hot.failed !== undefined
        ? { tasks: archived.tasks, archivedDone: [] }
        : { tasks: hot.board.tasks.concat(archived.tasks), archivedDone: hot.board.archivedDone }
    return Object.assign(detailOf(context, task, now), { archived: true, candidate: null })
  }

  /** In-memory delta log: fingerprints per task, a bounded log, one project at a time. */
  function deltaMemory() {
    if (state.memory.taskDelta === undefined || state.memory.taskDelta === null) {
      state.memory.taskDelta = { project: null, seq: 0, fingerprints: new Map(), log: [] }
    }
    return state.memory.taskDelta
  }

  function fingerprintOf(task) {
    return [task.status, task.updatedAt, task.attempts, task.target, task.commit,
      task.review === null || task.review === undefined ? null : task.review.status,
      task.test === null || task.test === undefined ? null : task.test.status,
      task.merge === null || task.merge === undefined ? null : task.merge.status].join('|')
  }

  /** Record the latest fingerprints and return the seq the client should send back. */
  function recordDelta(projectPath, board) {
    const mem = deltaMemory()
    if (mem.project !== projectPath) {
      mem.project = projectPath
      mem.seq = 0
      mem.log = []
      mem.fingerprints = new Map()
      for (const task of board.tasks) mem.fingerprints.set(task.id, fingerprintOf(task))
      mem.seq = 1
      return { changed: board.tasks.map((task) => task.id), removed: [], seq: mem.seq, reset: true }
    }
    const changed = []
    const seen = new Set()
    for (const task of board.tasks) {
      seen.add(task.id)
      const fingerprint = fingerprintOf(task)
      if (mem.fingerprints.get(task.id) !== fingerprint) {
        mem.fingerprints.set(task.id, fingerprint)
        changed.push(task.id)
      }
    }
    const removed = []
    for (const id of Array.from(mem.fingerprints.keys())) {
      if (!seen.has(id)) {
        mem.fingerprints.delete(id)
        removed.push(id)
      }
    }
    if (changed.length > 0 || removed.length > 0) {
      mem.seq += 1
      mem.log.push({ seq: mem.seq, changed: changed.slice(), removed: removed.slice() })
      if (mem.log.length > 300) mem.log = mem.log.slice(-300)
    }
    return { changed: changed, removed: removed, seq: mem.seq, reset: false }
  }

  /**
   * Which tasks would wait on one held file right now: pending, dependency
   * ready, declaring a conflicting path, and not the holder itself. The
   * scheduler has no FIFO lock queue, so this is a picture of contention, never
   * an ordered promise — nothing reads it back.
   */
  function lockWaiters(board, lock) {
    const out = []
    for (const task of board.tasks) {
      if (task.status !== 'pending') continue
      if (lock.taskId !== null && lock.taskId !== undefined && String(task.id) === String(lock.taskId)) continue
      const files = Array.isArray(task.writeFiles) ? task.writeFiles : []
      if (files.length === 0) continue
      if (model.dependencyInfo(board, task).state !== 'ready') continue
      if (!files.some((path) => locks.pathsConflict(path, lock.path))) continue
      out.push({ id: task.id, title: task.title })
    }
    out.sort((left, right) => left.id.localeCompare(right.id))
    return out
  }

  /**
   * Refuse to enter running dispatch when the worktree environment cannot host
   * it. Returns null when starting is allowed, or a readable refusal otherwise.
   * Worktrees are the execution model, so this is a precondition of starting —
   * not a per-task fallback.
   */
  async function worktreeRefusal(projectPath) {
    const probe = await probeWorktree(git, projectPath)
    if (probe.ok === true) return null
    // T-108: a dirty main tree (or an unreadable git status) is a TRANSIENT window —
    // the merge pipeline works in the main checkout while dispatch runs. Starting
    // is allowed: the affected card is skipped and retried, never paused for it.
    if (isTransientEnvironmentCode(probe.code)) return null
    return failure(
      'worktree-unavailable',
      'Cannot start dispatch: every task runs in its own git worktree, and this project cannot host one right now — ' +
        probe.message +
        '. Fix the git environment (install/enable the subprocess service, initialise the repository, commit or stash the working tree), then start dispatch again.',
      { worktree: probe.code },
    )
  }

  /**
   * The main-checkout environment the panel shows next to dispatch: is the tree
   * clean right now, when was that read, and are any cards waiting on it? The
   * read is cached for a few seconds (it is a git subprocess on a 2.5 s poll) and
   * the per-card streaks come from the dispatcher, which owns them (T-108).
   */
  const environmentCache = { project: null, at: 0, value: null }

  async function environmentSnapshot(projectPath, now, board) {
    const projectId = projectIdOf(projectPath)
    // T-130: ask the dispatcher for THIS project's reading. Its probe slot used to
    // be global (last tick wins), which showed another project's tree in here.
    const schedulerStatus = scheduler === null || scheduler === undefined || typeof scheduler.status !== 'function' ? null : scheduler.status(projectPath)
    const fromDispatcher = schedulerStatus !== null && schedulerStatus.environment !== undefined && schedulerStatus.environment !== null ? schedulerStatus.environment : null
    const retrying = fromDispatcher === null || !Array.isArray(fromDispatcher.retrying) ? [] : fromDispatcher.retrying
    const escalated = fromDispatcher === null || !Array.isArray(fromDispatcher.escalated) ? [] : fromDispatcher.escalated
    // The dispatcher probes once per running pass; its reading is the one to show —
    // but ONLY when that probe names this project. Streaks (retrying/escalated/
    // dirty) are already project-filtered by the dispatcher status.
    const sameProject = fromDispatcher !== null && typeof fromDispatcher.project === 'string' && fromDispatcher.project !== '' && fromDispatcher.project === projectId
    if (sameProject && typeof fromDispatcher.checkedAt === 'string') {
      return {
        project: projectId,
        clean: fromDispatcher.clean === true,
        code: fromDispatcher.clean === true || fromDispatcher.code === undefined ? null : fromDispatcher.code,
        message: fromDispatcher.clean === true || fromDispatcher.message === undefined ? null : fromDispatcher.message,
        checkedAt: fromDispatcher.checkedAt,
        transient: fromDispatcher.clean === true ? false : isTransientEnvironmentCode(fromDispatcher.code),
        retrying: retrying,
        escalated: escalated,
        dirty: fromDispatcher !== null && Array.isArray(fromDispatcher.dirty) ? fromDispatcher.dirty : [],
      }
    }
    const dispatch = board === undefined || board === null || board.dispatch === undefined || board.dispatch === null ? null : board.dispatch
    if (dispatch === null || dispatch.state !== 'running') {
      return { project: projectId, clean: null, code: null, message: null, checkedAt: null, transient: false, retrying: [], escalated: [], dirty: [] }
    }
    if (environmentCache.project === projectPath && environmentCache.value !== null && now - environmentCache.at < ENVIRONMENT_CACHE_MS) {
      return environmentCache.value
    }
    let probe = null
    try {
      probe = await probeWorktree(git, projectPath)
    } catch (error) {
      probe = { ok: false, code: 'git-unavailable', message: String((error && error.message) || error) }
    }
    const value = {
      project: projectId,
      clean: probe.ok === true,
      code: probe.ok === true ? null : String(probe.code === undefined || probe.code === null ? 'git-unavailable' : probe.code),
      message: probe.ok === true ? null : String(probe.message === undefined || probe.message === null ? '' : probe.message),
      checkedAt: new Date(now).toISOString(),
      // A transient window is expected to fix itself; a hard code is not.
      transient: probe.ok === true ? false : isTransientEnvironmentCode(probe.code),
      retrying: retrying,
      escalated: escalated,
      dirty: fromDispatcher !== null && Array.isArray(fromDispatcher.dirty) ? fromDispatcher.dirty : [],
    }
    environmentCache.project = projectPath
    environmentCache.at = now
    environmentCache.value = value
    return value
  }

  /** The session a card belongs to, or null for a legacy ownerless card. */
  function cardOwnerSessionOf(task) {
    return task !== null && task !== undefined && typeof task.ownerSession === 'string' && task.ownerSession !== '' ? task.ownerSession : null
  }

  /**
   * T-153: what the handoff inventory needs to know about ONE card's executors.
   *
   * The worker claim (executor ledger + a running card's assignee) and the stage
   * executor the brief was actually delivered to (review/test) are both listed.
   * This snapshot has no live agent-tree read, so liveness is UNKNOWN here; a
   * takeover that needs proof of death is judged by handoff's own rules (the
   * owner session's staleness) and the dispatcher's live-tree guard.
   */
  function executorStatesOf(task, aliveIds) {
    const rows = []
    if (task === null || task === undefined) return rows
    const known = aliveIds instanceof Set
    const livenessOf = (session) => {
      const id = typeof session === 'string' && session !== '' ? session : null
      if (id === null) return { alive: false, known: known, status: known ? 'gone' : null }
      if (!known) return { alive: false, known: false, status: null }
      return aliveIds.has(id) ? { alive: true, known: true, status: 'running' } : { alive: false, known: true, status: 'gone' }
    }
    for (const entry of model.liveExecutors(task)) {
      const live = livenessOf(entry.session)
      rows.push({
        name: typeof entry.name === 'string' ? entry.name : null,
        session: typeof entry.session === 'string' ? entry.session : null,
        phase: 'worker',
        alive: live.alive,
        known: live.known,
        status: live.status,
        at: entry.at === undefined ? null : entry.at,
      })
    }
    const stage = task.status === 'reviewing' ? { record: task.review, phase: 'review' } : task.status === 'testing' ? { record: task.test, phase: 'test' } : null
    const delivered =
      stage !== null && stage.record !== null && stage.record !== undefined && stage.record.deliveredTo !== null && stage.record.deliveredTo !== undefined
        ? stage.record.deliveredTo
        : null
    if (delivered !== null) {
      const live = livenessOf(delivered.id)
      rows.push({
        name: typeof delivered.name === 'string' ? delivered.name : null,
        session: typeof delivered.id === 'string' ? delivered.id : null,
        phase: stage.phase,
        alive: live.alive,
        known: live.known,
        status: live.status,
        at: typeof delivered.at === 'string' ? delivered.at : null,
      })
    }
    return rows
  }

  /**
   * T-153: the handoff inventory of one board, for one panel session.
   * 'sessions' defaults to the project's participating set (registry / board
   * owners); a caller that already read it passes it in so one snapshot reads it
   * once. Also feeds sessionSummaries, so liveness has ONE definition.
   */
  /**
   * Live child Session ids per root, for the cards on this board.
   *
   * T-210: the roots are read CONCURRENTLY. The old loop awaited one host
   * listing per owner session one after another, which on a board with many
   * owners turned the metadata build into a serial chain of host round-trips.
   * The listings themselves are shared with the agent tree (agentRowsFor), so
   * the panel session is not read twice in one answer.
   *
   * T-289: the read is a WAIT, so the caller decides how much of it it can
   * afford:
   *
   *   fresh      read the host NOW (the default) — takeover evidence must never
   *              act on an answer that outlived the child it describes. TAKEOVER
   *              still uses this: the actions re-read the handoff fresh before
   *              every write, so /meta can be cheap without weakening them.
   *   no fresh   reuse the display window (agentRowsFor's cache). /meta uses
   *              this: its handoff is advisory and degraded (partial) when it
   *              cannot prove executor liveness.
   *   timeoutMs  bound the whole round. On timeout the answer is
   *              { timedOut: true } with an EMPTY map — "unknown", not "dead" —
   *              and the caller must mark its answer partial. The underlying
   *              host read is not cancelled (it still fills the cache when it
   *              lands), so a slow host degrades the first poll, not every poll.
   */
  async function aliveIdsByRoot(board, options) {
    const o = options === undefined || options === null ? {} : options
    // T-239: only a card still IN PROGRESS can appear in the handoff inventory,
    // so only its owner needs a live tree. Reading a tree per card owner on the
    // whole board is what made a long history look like a hang.
    const activeOnly = o.activeOnly === true
    const fresh = o.fresh !== false
    const timeoutMs = Number.isFinite(o.timeoutMs) ? Math.max(1, Math.floor(o.timeoutMs)) : null
    const roots = []
    for (const task of board !== null && board !== undefined && Array.isArray(board.tasks) ? board.tasks : []) {
      if (activeOnly === true && (task === null || task === undefined || HANDOFF_ACTIVE_STATUSES.indexOf(task.status) < 0)) continue
      const rootId = typeof task.ownerSession === 'string' && task.ownerSession !== '' ? task.ownerSession : null
      if (rootId === null || roots.indexOf(rootId) >= 0) continue
      roots.push(rootId)
    }
    const byRoot = new Map()
    if (roots.length === 0) return { byRoot: byRoot, timedOut: false }
    const readAll = () => Promise.all(roots.map((rootId) => agentRowsFor(rootId, { fresh: fresh })))
    let lists = null
    if (timeoutMs === null) {
      lists = await readAll()
    } else {
      const bounded = await boundedAwait(readAll, timeoutMs)
      if (bounded.timedOut === true) return { byRoot: byRoot, timedOut: true }
      lists = Array.isArray(bounded.value) ? bounded.value : []
    }
    for (let index = 0; index < roots.length; index += 1) {
      const rows = lists[index]
      if (!Array.isArray(rows)) {
        byRoot.set(roots[index], null)
        continue
      }
      const ids = new Set()
      for (const row of rows) {
        if (row === null || row === undefined || row.kind !== 'child') continue
        ids.add(String(row.id))
      }
      byRoot.set(roots[index], ids)
    }
    return { byRoot: byRoot, timedOut: false }
  }

  async function handoffOf(projectPath, board, sessionId, sessions) {
    const read =
      sessions === undefined || sessions === null
        ? typeof state.projectSessionsFor === 'function'
          ? state.projectSessionsFor(projectPath, board)
          : { source: 'none', sessions: [] }
        : { source: 'given', sessions: sessions }
    const list = Array.isArray(read.sessions) ? read.sessions : []
    const decisions =
      board !== null && board !== undefined && board.handoff !== null && board.handoff !== undefined && board.handoff.sessions !== null && typeof board.handoff.sessions === 'object'
        ? board.handoff.sessions
        : {}
    // T-289: TAKEOVER evidence. This path is the one that may move another
    // session's cards, so it still reads the host tree FRESH and UNBOUNDED — the
    // /meta caching above must never be a way to decide a takeover from stale
    // rows. (The actions call this again before the write.)
    const alive = await aliveIdsByRoot(board, { fresh: true })
    return buildHandoff({
      board: board,
      sessions: list,
      sessionId: sessionId,
      decisions: decisions,
      now: clock(),
      // T-210: one memoised DSH activity read per session per window, not one
      // uncached directory scan per participating session on every poll.
      sessionActiveAtOf: (id) => sessionActiveCached(id),
      executorStatesOf: (task) => executorStatesOf(task, alive.byRoot.get(task !== null && task !== undefined ? task.ownerSession : null)),
    })
  }

  /**
   * T-152: the per-session view of ONE project.
   *
   * Every participating session gets its own row — its own team, its own card
   * count, its own liveness — so the panel never has to read the CURRENT
   * session's team as if it were the project's team.
   *
   * T-153: liveness comes from the handoff inventory (ONE definition), so a
   * session that is only idle is stale by the handoff window, not the 6h Lead
   * window; an id with no evidence at all stays 'unknown'.
   */
  async function sessionSummariesOf(projectPath, board, sessions, handoffRows, options) {
    const opts = options === undefined || options === null ? {} : options
    const resolveProject = opts.resolveProject !== false
    const rows = []
    if (!Array.isArray(sessions) || sessions.length === 0) return rows
    const liveness = new Map((Array.isArray(handoffRows) ? handoffRows : []).map((row) => [row.sessionId, row]))
    const tasks = board !== null && board !== undefined && Array.isArray(board.tasks) ? board.tasks : []
    for (const entry of sessions) {
      const sessionId = entry.sessionId
      let sessionProject = null
      if (resolveProject) {
        try {
          const workspace = await sessionWorkspaceOf(state, sessionId)
          sessionProject = typeof workspace === 'string' && workspace !== '' ? workspace : null
        } catch (error) {
          sessionProject = null
        }
      }
      const owned = tasks.filter((task) => task !== null && task !== undefined && task.ownerSession === sessionId)
      const active = owned.filter((task) => task.status === 'running' || task.status === 'reviewing' || task.status === 'testing').length
      const handoffRow = liveness.get(sessionId)
      rows.push({
        sessionId: sessionId,
        // live / stale / unknown (handoff window), never a ranking.
        status: handoffRow === undefined ? 'unknown' : handoffRow.status,
        firstSeenAt: entry.firstSeenAt === undefined ? null : entry.firstSeenAt,
        lastSeenAt: entry.lastSeenAt === undefined ? null : entry.lastSeenAt,
        lastActiveAt: handoffRow === undefined ? null : handoffRow.lastActiveAt,
        sessionProject: sessionProject,
        cards: { owned: owned.length, active: active },
      })
    }
    return rows
  }

  /**
   * T-154: the real merge-queue reading, or null when this host has no merger.
   *
   * The merge queue is owned by merger.mjs (active/queued/chains/last). It is NOT
   * the dispatch queue: a board full of ready cards says nothing about merges.
   * Never fabricate zero for a host that has no merger — "unknown" and "empty"
   * are different answers.
   */
  function mergerQueueStatus() {
    if (merger === null || merger === undefined || typeof merger.status !== 'function') return null
    let read = null
    try {
      read = merger.status()
    } catch (error) {
      return null
    }
    if (read === null || typeof read !== 'object' || Array.isArray(read)) return null
    return {
      active: Number.isFinite(read.active) ? Math.max(0, Math.floor(read.active)) : null,
      queued: Number.isFinite(read.queued) ? Math.max(0, Math.floor(read.queued)) : null,
      chains: Number.isFinite(read.chains) ? Math.max(0, Math.floor(read.chains)) : null,
      last: read.last === undefined ? null : read.last,
    }
  }

  /**
   * T-239: the paging request a /meta answer was asked for.
   *
   *   scope=history (or a cursor with no explicit scope)  a HISTORICAL page
   *   limit    page size, default 20, clamped to [1, 200]
   *   cursor   the opaque keyset cursor a previous answer's nextCursor carried
   *   includeArchived  T-240: FALSE hides the host-archived sessions from a
   *                    history page. Absent/true = include them (the default).
   *                    The hot working set always hides them (the asking
   *                    session itself is pinned in either case); the flag
   *                    exists for the history walk that WANTS the archive.
   *
   * The hot answer is the default, so an OLD client that sends none of these
   * keeps the working set it needs (and the truncated flag tells it there is
   * more).
   */
  function scopeRequestOf(options) {
    const o = options === undefined || options === null ? {} : options
    const requested = o.scopeMode === 'history' ? 'history' : o.scopeMode === 'hot' ? 'hot' : null
    // Absent (undefined / null / '') is the DEFAULT page, not zero: the route
    // forwards the raw query value, so "no limit asked" must not become limit 1.
    const asked = o.scopeLimit === undefined || o.scopeLimit === null || o.scopeLimit === ''
    const rawLimit = asked ? NaN : Number(o.scopeLimit)
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(SCOPE_HOT_LIMIT_MAX, Math.floor(rawLimit))) : SCOPE_HOT_LIMIT
    const cursor = typeof o.scopeCursor === 'string' && o.scopeCursor !== '' ? o.scopeCursor : null
    // null = the caller said nothing; history then keeps the archived sessions.
    const includeArchived = o.scopeIncludeArchived === true ? true : o.scopeIncludeArchived === false ? false : null
    return { mode: requested === null ? (cursor === null ? 'hot' : 'history') : requested, limit: limit, cursor: cursor, includeArchived: includeArchived }
  }

  /**
   * T-239: the hot ORDER. The session that ASKED is always first (a panel must
   * never have to hunt for itself), then every other session by recency. The
   * order is a pure function of the lightweight index, so a cursor cut on it
   * continues exactly where the previous page stopped.
   */
  function orderScopeSessions(sorted, panelSession) {
    const ordered = Array.isArray(sorted) ? sorted.slice() : []
    if (panelSession === null || panelSession === undefined) return ordered
    const at = ordered.findIndex((entry) => entry.sessionId === panelSession)
    if (at > 0) {
      const pinned = ordered.splice(at, 1)[0]
      ordered.unshift(pinned)
    }
    return ordered
  }

  /**
   * T-240: the ordering ONE scope walk uses.
   *
   *   hot      ACTIVE participants only (the host did not archive them), with
   *            the asking session pinned first even when the host archived it:
   *            a panel must always find ITSELF, and the current session stays
   *            on the hot first screen by requirement, not by recency.
   *   history  every participant the caller asked for — archived sessions are
   *            INCLUDED by default and `includeArchived=false` hides them — and
   *            the asking session is pinned exactly like the hot page.
   *
   * The pin is what makes a hot answer's nextCursor safe to continue: the
   * pinned row is delivered on that first page, so the history page that
   * follows it never returns it again.
   */
  function scopeOrderOf(sorted, panelSession, request) {
    const rows = Array.isArray(sorted) ? sorted : []
    const includeArchived = request.mode === 'hot' ? false : request.includeArchived !== false
    const visible = includeArchived === true ? rows : rows.filter((entry) => entry.archived !== true)
    const ordered = orderScopeSessions(visible, panelSession)
    if (request.mode !== 'hot' || panelSession === null || panelSession === undefined) return ordered
    if (ordered.length > 0 && ordered[0].sessionId === panelSession) return ordered
    // The asking session is archived (or is not in the active set): pin the row
    // the host recorded, so the hot page still opens on the current session.
    const pinned = rows.filter((entry) => entry.sessionId === panelSession)[0]
    return pinned === undefined ? ordered : [pinned].concat(ordered)
  }

  /** An opaque, URL-safe keyset cursor: the SORT KEY of the last row of a page. */
  function encodeScopeCursor(entry) {
    if (entry === null || entry === undefined) return null
    try {
      return Buffer.from(JSON.stringify({ v: 1, l: entry.lastSeenAt, f: entry.firstSeenAt, s: entry.sessionId }), 'utf8').toString('base64url')
    } catch (error) {
      return null
    }
  }

  /** An unreadable cursor is treated as "no cursor": paging restarts at page 1. */
  function decodeScopeCursor(text) {
    if (typeof text !== 'string' || text === '') return null
    try {
      const parsed = JSON.parse(Buffer.from(text, 'base64url').toString('utf8'))
      if (parsed === null || typeof parsed !== 'object' || typeof parsed.s !== 'string' || parsed.s === '') return null
      return {
        sessionId: parsed.s,
        lastSeenAt: typeof parsed.l === 'string' ? parsed.l : null,
        firstSeenAt: typeof parsed.f === 'string' ? parsed.f : null,
      }
    } catch (error) {
      return null
    }
  }

  /**
   * T-239: the PROJECT-level half of a paged scope — the hot working set.
   *
   * A project can carry hundreds of participating sessions, and a session's
   * evidence (its DSH directory, its workspace lookup) is the serial scan that
   * made a cold /meta cost 14 s at 66 sessions and grow linearly after that. So
   * the SHARED build is bounded:
   *
   *   - the order comes from the LIGHTWEIGHT index only (the registry's own
   *     columns — no DSH directory, no conversation log);
   *   - liveness is read for the hot page AND for the owners of cards still in
   *     progress (a takeover must never judge a live owner as dead), and for
   *     nothing else;
   *   - summaries (one workspace lookup each) are built for the hot page only.
   *
   * T-240: the hot working set is the ACTIVE (host-unarchived) sessions. The
   * archived ones stay in `sorted`/archivedTotal — the history page must still
   * reach them — but they are never summarised or probed here unless they own a
   * card still in progress (a takeover still needs that owner's liveness).
   *
   * The per-request overlay (pagedProjectScopeOf) merges the panel session onto
   * this answer, so two panels on one project pay for ONE read sequence.
   */
  async function scopeBaseOf(projectPath, board, limit) {
    const index =
      typeof state.projectSessionIndexFor === 'function'
        ? state.projectSessionIndexFor(projectPath, board)
        : { source: 'none', sessions: [], total: 0, archivedTotal: 0, archivedSource: 'none' }
    const sorted = Array.isArray(index.sessions) ? index.sessions : []
    const active = sorted.filter((entry) => entry.archived !== true)
    const hot = active.slice(0, limit)
    const archivedTotal = Number.isFinite(index.archivedTotal)
      ? index.archivedTotal
      : sorted.reduce((count, entry) => count + (entry.archived === true ? 1 : 0), 0)
    const evidence = hot.slice()
    for (const task of board !== null && board !== undefined && Array.isArray(board.tasks) ? board.tasks : []) {
      if (task === null || task === undefined || HANDOFF_ACTIVE_STATUSES.indexOf(task.status) < 0) continue
      const owner = cardOwnerSessionOf(task)
      if (owner === null || evidence.some((entry) => entry.sessionId === owner)) continue
      const entry = sorted.filter((row) => row.sessionId === owner)[0]
      if (entry !== undefined) evidence.push(entry)
    }
    const liveness = new Map()
    for (const entry of evidence) {
      let value = null
      try {
        value = sessionActiveCached(entry.sessionId)
      } catch (error) {
        value = null
      }
      liveness.set(entry.sessionId, value)
    }
    // The handoff ROWS are pure data over that evidence (a row carries the
    // session's status and card counts, never an executor probe), so building
    // them here means the overlay only has to filter cards.
    const rows = buildHandoff({
      board: board,
      sessions: evidence,
      sessionId: null,
      decisions: {},
      now: clock(),
      sessionActiveAtOf: (sessionId) => (liveness.has(sessionId) ? liveness.get(sessionId) : null),
      executorStatesOf: () => [],
    }).sessions
    const summaries = await sessionSummariesOf(projectPath, board, hot, rows, { resolveProject: true })
    return {
      at: Date.now(),
      forLimit: limit,
      source: index.source === undefined ? 'none' : index.source,
      total: sorted.length,
      // T-240: the whole project's archived count, not this page's.
      archivedTotal: archivedTotal,
      // 'host' when the archive store was consulted, 'none' when it is absent.
      archivedSource: typeof index.archivedSource === 'string' ? index.archivedSource : 'none',
      sorted: sorted,
      hotIds: hot.map((entry) => entry.sessionId),
      evidenceRows: rows,
      liveness: liveness,
      summaries: summaries,
      /** How many participating sessions this build actually READ. */
      processed: evidence.length,
    }
  }

  /**
   * T-239: the project base, cached for a short TTL and SINGLE-FLIGHTED per
   * project. A smaller page than the cached build is answered from it; a bigger
   * page is an explicit ask and rebuilds (bounded by the same page cap).
   */
  async function scopeBaseFor(projectPath, board, limit, refresh) {
    const key = projectRefOf(projectPath).id
    if (refresh === true) scopeCache.delete(key)
    const cached = scopeCache.get(key)
    if (cached !== undefined && Date.now() - cached.at < SCOPE_TTL_MS && cached.value.forLimit >= limit) {
      hostReads.scopeBuildCached += 1
      return { value: cached.value, cache: 'hit' }
    }
    const flight = scopeFlights.get(key)
    if (flight !== undefined) {
      const value = await flight
      if (value.forLimit >= limit) {
        hostReads.scopeBuildShared += 1
        return { value: value, cache: 'shared' }
      }
      // The in-flight build answered a SMALLER page than this request needs.
      return await scopeBaseFor(projectPath, board, limit, false)
    }
    hostReads.scopeBuild += 1
    const promise = scopeBaseOf(projectPath, board, limit)
    scopeFlights.set(key, promise)
    try {
      const value = await promise
      hostReads.scopeSessions += value.processed
      scopeCache.set(key, { at: Date.now(), value: value })
      pruneBoundedCache(scopeCache, { ttlMs: SCOPE_TTL_MS, limit: 64 })
      return { value: value, cache: 'miss' }
    } finally {
      if (scopeFlights.get(key) === promise) scopeFlights.delete(key)
    }
  }

  /**
   * T-239: one paged /meta scope answer — the shared project base with THIS
   * panel's session merged on top.
   *
   *   mode 'hot' (default)  the current session first, then the newest `limit`
   *                         participating sessions, WITH summaries;
   *   mode 'history'        the next `limit` sessions after `cursor`, read from
   *                         the lightweight index only (no liveness read, no
   *                         workspace lookup — the summaries are DEFERRED, which
   *                         is what keeps paging cheap at any history size).
   *
   * The old SESSION fields (projectSessions / sessionSummaries) keep their shapes
   * and cover exactly the page this answer returns, so a client that predates the
   * paging parameters renders a coherent (smaller) list instead of breaking.
   * `handoff` keeps its full inventory: it also carries the owners of cards still
   * in progress, because a takeover must never judge one without evidence.
   *
   * T-289: the inventory is unchanged, but the host tree that would prove a
   * CLEARANCE is read through a display window and bounded by one budget — a
   * history page does not read it at all. Past the bound, or off the hot page,
   * the handoff answers `partial` with its eligibility UNEVALUATED, and the
   * takeover action re-reads this fresh (unbounded) before it may write.
   *
   * T-240: the host's ARCHIVED sessions shape the page, not the project's size.
   *   hot      archived sessions are NOT on it; the asking session stays pinned
   *            first even when it is archived;
   *   history  archived sessions ARE on it unless `includeArchived=false`;
   *   both     `archivedTotal` counts the whole project and `archivedInPage`
   *            counts this page, so a panel can say "20 of 26 active · 4 archived"
   *            without a second request.
   */
  async function pagedProjectScopeOf(projectPath, board, panelSession, options) {
    const o = options === undefined || options === null ? {} : options
    const request = scopeRequestOf(o)
    const ref = projectRefOf(projectPath)
    const built = await scopeBaseFor(projectPath, board, request.limit, o.refresh === true)
    const base = built.value
    // T-240: the ordering is the VIEW's (active-only for hot, archive-aware for
    // history), with the asking session pinned first in both.
    const ordered = scopeOrderOf(base.sorted, panelSession, request)
    const archivedTotal = Number.isFinite(base.archivedTotal)
      ? base.archivedTotal
      : base.sorted.reduce((count, entry) => count + (entry.archived === true ? 1 : 0), 0)
    // The panel session's evidence is the ONLY per-request host read: when the
    // shared build already paid for it (it is on the page, or it owns a card in
    // flight) nothing is read again.
    const evidenceRows = base.evidenceRows.slice()
    let liveness = base.liveness
    let processed = base.processed
    if (panelSession !== null && liveness.has(panelSession) !== true) {
      const entry = ordered.filter((row) => row.sessionId === panelSession)[0]
      if (entry !== undefined) {
        liveness = new Map(base.liveness)
        let value = null
        try {
          value = sessionActiveCached(panelSession)
        } catch (error) {
          value = null
        }
        liveness.set(panelSession, value)
        evidenceRows.push(entry)
        processed += 1
      }
    }
    // Only cards still in progress can appear in the handoff inventory, so only
    // their owners are asked for a live executor tree (the pre-T-239 code read a
    // tree per CARD OWNER on the board, which is why a long history was slow).
    //
    // T-289: this is the read that made /meta 17-20 s (T-287). It is NOT on the
    // critical path any more:
    //
    //   history  no takeover decision lives on a history page, so it reads no
    //            host tree at all — the page is index rows plus board records.
    //   hot      the display window + ONE bounded round. A host that cannot
    //            answer inside the bound answers a PARTIAL handoff (eligibility
    //            unevaluated), never an error and never a guessed clearance: the
    //            takeover action re-reads this fresh before it writes anything.
    const historyView = request.mode === 'history'
    let alive = { byRoot: null, timedOut: false }
    if (historyView !== true) {
      alive = await aliveIdsByRoot(board, { activeOnly: true, fresh: false, timeoutMs: agentTreeTimeoutMs })
    }
    const decisions =
      board !== null && board !== undefined && board.handoff !== null && board.handoff !== undefined && board.handoff.sessions !== null && typeof board.handoff.sessions === 'object'
        ? board.handoff.sessions
        : {}
    const handoffBuilt = buildHandoff({
      board: board,
      sessions: evidenceRows,
      sessionId: panelSession,
      decisions: decisions,
      now: clock(),
      sessionActiveAtOf: (sessionId) => (liveness.has(sessionId) ? liveness.get(sessionId) : null),
      // A read that did not happen (history) or did not finish (timeout) is
      // UNKNOWN liveness, not dead executors: an empty/absent set only ever
      // downgrades the answer to partial, it never asserts a clearance.
      executorStatesOf:
        alive.byRoot instanceof Map
          ? (task) => executorStatesOf(task, alive.byRoot.get(cardOwnerSessionOf(task)))
          : () => [],
    })
    // Only an inventory WITH cards had a clearance to prove. A board with nothing
    // in flight is not degraded by a read it never needed.
    const unproven = (historyView === true || alive.timedOut === true) && handoffBuilt.required === true
    const handoff = unproven
      ? Object.assign({}, handoffBuilt, {
          // What this answer could NOT prove. Eligibility stays unevaluated —
          // the same contract the light first paint uses (T-210) — so a caller
          // never reads a takeover clearance out of an unproven inventory.
          partial: true,
          eligibility: null,
          degraded: historyView === true ? 'history-view' : 'agent-tree-timeout',
        })
      : handoffBuilt
    // The page is a pure slice of the ordering; the cursor is the sort KEY of the
    // last row (never an offset), so a session dropping out of the project can
    // never shift a page into repeating a row the caller already saw.
    const cursor = decodeScopeCursor(request.cursor)
    let rest = ordered
    if (request.mode === 'history' && cursor !== null) {
      const at = ordered.findIndex((entry) => entry.sessionId === cursor.sessionId)
      rest =
        at >= 0
          ? ordered.slice(at + 1)
          : // The cursor names a session that is no longer a participant: continue
            // by recency. The pinned current session is skipped — the caller that
            // pages always received it on its first page.
            ordered.filter((entry) => entry.sessionId !== panelSession && compareSessionRecency(entry, cursor) > 0)
    }
    const page = rest.slice(0, request.limit)
    const archivedInPage = page.reduce((count, entry) => count + (entry.archived === true ? 1 : 0), 0)
    // T-239's contract is unchanged: truncated/nextCursor describe THIS view — a
    // page is truncated only when rows remain AFTER it in the ordering it was cut
    // from, and a cursor always continues that same ordering. The archived rows
    // the hot view leaves out are NOT "more of the hot page": they are the history
    // view, advertised by archivedTotal and reached with a history request
    // (scope=history keeps them by default), never by a cursor that would then
    // return nothing.
    const moreInView = rest.length > page.length
    const nextCursor = page.length > 0 && moreInView ? encodeScopeCursor(page[page.length - 1]) : null
    // Summaries: the shared build owns the hot page. The one row this request may
    // still need is the panel session pinned in from OUTSIDE it.
    const summaryById = new Map()
    if (request.mode === 'hot') {
      for (const row of base.summaries) summaryById.set(row.sessionId, row)
      const missing = page.filter((entry) => summaryById.has(entry.sessionId) !== true)
      if (missing.length > 0) {
        const builtRows = await sessionSummariesOf(projectPath, board, missing, handoff.sessions, { resolveProject: true })
        for (const row of builtRows) summaryById.set(row.sessionId, row)
      }
    }
    const sessions = page.map((entry) => ({
      sessionId: entry.sessionId,
      firstSeenAt: entry.firstSeenAt,
      lastSeenAt: entry.lastSeenAt,
      // T-240: true only when the HOST archived this session.
      archived: entry.archived === true,
    }))
    const summaries =
      request.mode === 'hot'
        ? page
            .map((entry) => {
              const row = summaryById.get(entry.sessionId)
              return row === undefined ? undefined : Object.assign({}, row, { archived: entry.archived === true })
            })
            .filter((row) => row !== undefined)
        : []
    const panelSessionParticipates = panelSession === null || panelSession === undefined ? null : base.sorted.some((entry) => entry.sessionId === panelSession)
    let currentSessionProject = null
    if (panelSession !== null && panelSession !== undefined) {
      try {
        const workspace = await sessionWorkspaceOf(state, panelSession)
        currentSessionProject = typeof workspace === 'string' && workspace !== '' ? workspace : null
      } catch (error) {
        currentSessionProject = null
      }
    }
    return {
      boardProject: { id: ref.id, root: ref.root },
      panelSession: panelSession === undefined ? null : panelSession,
      // The old fields: the SAME page, so a client that predates the paging
      // parameters still renders a coherent (smaller) session list.
      projectSessions: sessions,
      projectSessionsSource: base.source,
      panelSessionParticipates: panelSessionParticipates,
      // T-210: liveness came from the host (DSH directory) for the page.
      livenessSource: 'host',
      light: false,
      sessionSummaries: summaries,
      currentSessionProject: currentSessionProject,
      handoff: handoff,
      // T-239: the page, its position, and the size of the project's recorded
      // participation set (never the size of this page).
      sessions: sessions,
      summaries: summaries,
      total: base.total,
      limit: request.limit,
      mode: request.mode,
      cursor: request.cursor,
      truncated: nextCursor !== null,
      nextCursor: nextCursor,
      // T-240: the archive's place in the project and in this page. `total`
      // still counts EVERY participant, archived included, so a client can say
      // "N participating · M archived" without another request — and it is how a
      // panel learns the archive exists at all (the hot cursor stays the ACTIVE
      // working set's).
      archivedTotal: archivedTotal,
      archivedInPage: archivedInPage,
      // 'host' when the host archive store was consulted, 'none' when absent.
      archivedSource: typeof base.archivedSource === 'string' ? base.archivedSource : 'none',
      // Whether THIS view carries the archived sessions (hot never does).
      includeArchived: request.mode === 'hot' ? false : request.includeArchived !== false,
      summariesDeferred: request.mode !== 'hot',
      // How many participating sessions THIS answer actually read.
      processed: processed,
      // 'miss' (built by this request) | 'hit' (inside the TTL) | 'shared'.
      cache: built.cache,
    }
  }

  /**
   * T-152: the project/session SCOPES of one snapshot.
   *
   *   boardProject          — the board this snapshot was read from (cards, locks,
   *                           dispatch, target: all project state);
   *   panelSession          — the session that asked (browser session or tool call);
   *   projectSessions       — EVERY session that participates in this project, a
   *                           SET with no primary/selected member;
   *   sessionSummaries      — one row per participating session (live/stale/unknown,
   *                           its own team, its own ownerSession card counts);
   *   currentSessionProject — the workspace the panel session itself resolves to;
   *   handoff               — other sessions' in-progress cards, per-session
   *                           liveness and what a takeover would require (T-153).
   */
  async function projectScopeOf(projectPath, board, panelSession, options) {
    const o = options === undefined || options === null ? {} : options
    const ref = projectRefOf(projectPath)
    const read = typeof state.projectSessionsFor === 'function' ? state.projectSessionsFor(projectPath, board) : { source: 'none', sessions: [] }
    const sessions = Array.isArray(read.sessions) ? read.sessions : []
    const panelSessionParticipates = panelSession === null ? null : sessions.some((entry) => entry.sessionId === panelSession)
    let currentSessionProject = null
    if (panelSession !== null) {
      try {
        const workspace = await sessionWorkspaceOf(state, panelSession)
        currentSessionProject = typeof workspace === 'string' && workspace !== '' ? workspace : null
      } catch (error) {
        currentSessionProject = null
      }
    }
    // One handoff pass for the whole answer: /state is polled every few seconds,
    // and the inventory is the only place liveness is derived.
    //
    // T-210 LIGHT scope: the first-paint answer never reads the host's agent tree
    // (one subagent listing per owner session) and never scans the DSH sessions
    // directory. Liveness falls back to the registry/lease evidence the polls
    // refresh anyway, and eligibility stays UNEVALUATED (null): a partial
    // inventory must never look like a takeover clearance. The full scope, with
    // executor liveness and eligibility, is what /meta answers.
    const light = o.light === true
    const handoff = light
      ? Object.assign(
          buildHandoff({
            board: board,
            sessions: sessions,
            sessionId: panelSession,
            decisions:
              board !== null && board !== undefined && board.handoff !== null && board.handoff !== undefined && board.handoff.sessions !== null && typeof board.handoff.sessions === 'object'
                ? board.handoff.sessions
                : {},
            now: clock(),
            sessionActiveAtOf: () => null,
            executorStatesOf: () => [],
          }),
          { eligibility: null, partial: true },
        )
      : await handoffOf(projectPath, board, panelSession, sessions)
    return {
      boardProject: { id: ref.id, root: ref.root },
      panelSession: panelSession,
      projectSessions: sessions.map((entry) => ({
        sessionId: entry.sessionId,
        firstSeenAt: entry.firstSeenAt === undefined ? null : entry.firstSeenAt,
        lastSeenAt: entry.lastSeenAt === undefined ? null : entry.lastSeenAt,
      })),
      // 'registry' | 'board-owners' | 'none' — where the participation set came from.
      projectSessionsSource: read.source,
      panelSessionParticipates: panelSessionParticipates,
      // T-210: 'registry' means the status is registry/lease evidence only;
      // 'host' means the DSH session directory was read too.
      livenessSource: light ? 'registry' : 'host',
      light: light,
      sessionSummaries: o.summaries === false ? [] : await sessionSummariesOf(projectPath, board, sessions, handoff.sessions, {
        // The panel renders each session's own project from the board root; the
        // per-session workspace lookup is only for direct API readers. On /state
        // it was 32 sequential host lookups on every poll.
        resolveProject: o.resolveSessionProjects !== false,
      }),
      currentSessionProject: currentSessionProject,
      // T-153: foreign in-progress cards + liveness + takeover eligibility.
      handoff: handoff,
    }
  }

  /**
   * T-153: the next step for an UNRESOLVED handoff (another session's cards are
   * still in progress). The user picks one: resume the owning session, take the
   * cards over (only when they are provably dead), or join read-only.
   */
  function handoffNextStepFor(scope, code) {
    const handoff = scope.handoff
    const participants = scope.projectSessions.map((entry) => entry.sessionId)
    const cards = Array.isArray(handoff.cards) ? handoff.cards : []
    const eligible = handoff.eligibility !== null && handoff.eligibility !== undefined && handoff.eligibility.takeover !== null && handoff.eligibility.takeover !== undefined ? handoff.eligibility.takeover : {}
    const liveSessions = (Array.isArray(handoff.sessions) ? handoff.sessions : [])
      .filter((row) => row.status === 'live' && row.cards !== undefined && Number(row.cards.active) > 0)
      .map((row) => row.sessionId)
    const ids = cards.map((card) => String(card.id))
    const instruction =
      code === 'resume-owning-session'
        ? 'In-progress cards belong to ' + (liveSessions.length === 0 ? 'another session' : 'live session(s) ' + liveSessions.join(', ')) + ' (' + ids.join(', ') + '). Continue in the owning session, or choose read-only join / takeover explicitly. A live executor is never displaced.'
        : code === 'takeover-active-tasks'
          ? 'The owning session is stale and its executors are gone: ' + ids.join(', ') + ' can be taken over after the user confirms. Takeover releases stale leases/locks, keeps worktree/commits, keeps review/test verdicts and never charges an attempt.'
          : 'Takeover is not safe: ' + (Array.isArray(eligible.blockedBy) && eligible.blockedBy.length > 0 ? eligible.blockedBy.slice(0, 3).map((entry) => String(entry.taskId) + ' ' + String(entry.reason)).join(', ') : 'the owning session or its executor cannot be confirmed dead') + '. Join read-only (the board stays readable, the old cards are not dispatched to this session), or continue in the owning session.'
    return {
      code: code,
      reason: 'foreign-active-tasks',
      scope: 'panel-session',
      boardProject: scope.boardProject.root,
      panelSession: scope.panelSession,
      currentSessionProject: scope.currentSessionProject,
      participatingSessions: participants,
      handoff: {
        required: handoff.required === true,
        reason: handoff.reason,
        decision: handoff.decision === undefined ? null : handoff.decision,
        cards: ids,
        sessions: (Array.isArray(handoff.sessions) ? handoff.sessions : []).map((row) => ({ sessionId: row.sessionId, status: row.status, lastSeenAt: row.lastSeenAt, cards: row.cards })),
        eligibility: handoff.eligibility,
      },
      instruction: instruction,
    }
  }

  /**
   * T-152: nextStep belongs to the PANEL SESSION, never to the project.
   *
   * A session that does not participate in the board's project gets an explicit
   * handoff (which board this is, where that session actually runs) instead of the
   * project's bootstrap-team instruction — that instruction was how another
   * session's team silently became "the project team".
   */
  function nextStepForScope(scope) {
    const participants = scope.projectSessions.map((entry) => entry.sessionId)
    if (scope.panelSession === null) {
      return {
        code: 'handoff',
        reason: 'no-session-context',
        scope: 'panel-session',
        boardProject: scope.boardProject.root,
        panelSession: null,
        currentSessionProject: scope.currentSessionProject,
        participatingSessions: participants,
        instruction:
          'This request carries no panel session, so there is no session next step for this board. Open the task center from the session that works on ' +
          scope.boardProject.root +
          '. Do not bootstrap a team for it from here.',
      }
    }
    const handoff = (reason, instruction) => ({
      code: 'handoff',
      reason: reason,
      scope: 'panel-session',
      boardProject: scope.boardProject.root,
      panelSession: scope.panelSession,
      currentSessionProject: scope.currentSessionProject,
      participatingSessions: participants,
      instruction: instruction,
    })
    if (scope.panelSessionParticipates !== true) {
      return handoff(
        'session-not-participating',
        'Session ' +
          scope.panelSession +
          ' has not participated in the board ' +
          scope.boardProject.root +
          (scope.currentSessionProject === null ? ' (its own workspace is unknown)' : ' (its own project is ' + scope.currentSessionProject + ')') +
          '. This is not the project team: open the board from a participating session, or open this project explicitly in your own session. Do not bootstrap a team for another project here.',
      )
    }
    // Participating, but the session's OWN workspace decides whether a project
    // next step is even executable for it: project actions belong to its own project.
    const ownsBoard = scope.currentSessionProject === null ? null : projectIdOf(scope.currentSessionProject) === scope.boardProject.id
    if (ownsBoard === null) {
      return handoff(
        'session-workspace-unknown',
        'Session ' +
          scope.panelSession +
          ' participates in the board ' +
          scope.boardProject.root +
          ', but its own workspace cannot be resolved, so a project action (like bootstrapping the Team) could not be proven to belong to this project. Open this project explicitly from that session first.',
      )
    }
    if (ownsBoard === true) {
      // T-153: another session's in-progress cards must be resolved FIRST. Until
      // the user picks resume/read-only/takeover this session may not bootstrap a
      // team, create a card or start dispatch.
      const code = handoffNextCode(scope.handoff)
      if (code !== null) return handoffNextStepFor(scope, code)
      return null
    }
    if (ownsBoard !== true) {
      return handoff(
        'session-project-mismatch',
        'Session ' +
          scope.panelSession +
          ' participates in the board ' +
          scope.boardProject.root +
          ', but its own project is ' +
          String(scope.currentSessionProject) +
          '. Its next step belongs to that project, not this one: act on this board from a session whose workspace is ' +
          scope.boardProject.root +
          ', and never bootstrap this project’s team from a foreign session.',
      )
    }
    return null
  }

  /**
   * T-153: the ONE session gate create/start share with the snapshot.
   *
   * It answers three things in one read: where this session really runs
   * (ownsBoard), which other sessions hold in-progress cards (handoff), and the
   * one next step that belongs to THIS session. A gate must never tell a foreign
   * session to bootstrap the project's team (T-152 follow-up §8/§9).
   */
  async function sessionGateFor(projectPath, sessionId) {
    const read = await readBoardOrFail(projectPath)
    if (read.failed !== undefined) return null
    const board = read.board
    const scope = await projectScopeOf(projectPath, board, sessionId, { summaries: false })
    const nextStep = nextStepForScope(scope)
    const handoff = scope.handoff
    const decision = handoff === null || handoff === undefined || handoff.decision === undefined ? null : handoff.decision
    return {
      scope: scope,
      handoff: handoff,
      nextStep: nextStep,
      decision: decision,
      // Unresolved foreign in-progress cards block create/start.
      blocked: sessionId !== null && handoff !== null && handoff !== undefined && handoff.required === true && decision === null,
      ownsBoard: scope.currentSessionProject === null ? null : projectIdOf(scope.currentSessionProject) === scope.boardProject.id,
    }
  }

  /**
   * Drop the deliveredTo of one OPEN round before the round is handed to a new
   * owner/child. Guarded by the id the caller saw: a delivery that landed while
   * the old child was being released is left alone, so nothing clobbers a newer
   * generation.
   */
  async function clearStageDeliveredTo(projectPath, taskId, kind, expectedId) {
    const key = stageRecordKeyOf(kind)
    if (key === null) return false
    // T-261: an unguarded clear (expectedId null) is the takeover's "the caller
    // already blanked the record" path. A delivery that LANDS between the caller's
    // read and this write must win: clearing (and bumping) it would leave a live,
    // unrecorded child behind the round and the next ensure would start a second
    // tester. Report the refusal so the caller re-reads instead of spawning.
    let moved = false
    try {
      const applied = await state.apply(
        projectPath,
        (board) => {
          const tasks = board.tasks.map((task) => {
            if (String(task.id) !== String(taskId)) return task
            const record = task[key]
            if (record === null || record === undefined || typeof record !== 'object') return task
            const delivered = record.deliveredTo
            const landed = delivered !== null && delivered !== undefined && typeof delivered.id === 'string' && delivered.id !== ''
            if (landed === true) {
              if (typeof expectedId !== 'string' || expectedId === '' || delivered.id !== expectedId) {
                // A delivery the caller did not expect (or a different child):
                // the landed state wins.
                moved = true
                return task
              }
            }
            // T-259: re-delivering the round to a new owner is a new delivery
            // generation, so a late write from the previous owner is refused.
            const cleared = Object.assign({}, record, { deliveredTo: null })
            if (key === 'test') cleared.generation = nextTestGeneration(record)
            return Object.assign({}, task, { [key]: cleared })
          })
          return { ok: true, board: Object.assign({}, board, { tasks: tasks }), events: [] }
        },
        writePolicyFor(projectPath),
      )
      if (moved === true) return false
      return applied.failed === null
    } catch (error) {
      return false
    }
  }

  /**
   * T-261: clear a delivery whose child PROVED terminated, keeping the round's
   * generation.
   *
   * clearStageDeliveredTo is the TAKEOVER seam: it bumps the generation because a
   * new owner is bound to a new delivery identity. A terminated child has no
   * write left to refuse, so the orphan repair keeps the round's generation and
   * only removes the stale record: the replacement child then takes the SAME
   * generation, which deliveryRefusal accepts because no record names it.
   *
   * Guarded twice: only a PENDING round is touched, and only while the record
   * still names the exact id the repair saw. A delivery that landed meanwhile
   * answers `delivery-moved` and is left alone — a second tester is never raced.
   */
  async function clearDeadStageDelivery(projectPath, taskId, kind, expectedId) {
    const key = stageRecordKeyOf(kind)
    if (key === null) return { ok: false, code: 'invalid-stage-kind', message: 'unknown stage kind ' + String(kind) }
    if (typeof expectedId !== 'string' || expectedId === '') {
      return { ok: false, code: 'invalid-delivery', message: 'clearing a terminated delivery needs the id it was read with' }
    }
    let moved = false
    try {
      const applied = await state.apply(
        projectPath,
        (board) => {
          const tasks = board.tasks.map((task) => {
            if (String(task.id) !== String(taskId)) return task
            const record = task[key]
            if (record === null || record === undefined || typeof record !== 'object') return task
            if (record.status !== 'pending') return task
            const delivered = record.deliveredTo
            if (delivered === null || delivered === undefined) return task
            if (typeof delivered.id !== 'string' || delivered.id === '') return task
            if (delivered.id !== expectedId) {
              moved = true
              return task
            }
            return Object.assign({}, task, { [key]: Object.assign({}, record, { deliveredTo: null }) })
          })
          return { ok: true, board: Object.assign({}, board, { tasks: tasks }), events: [] }
        },
        writePolicyFor(projectPath),
      )
      if (applied.failed !== null && applied.failed !== undefined) {
        return { ok: false, code: typeof applied.failed.code === 'string' ? applied.failed.code : 'delivery-clear-failed', message: applied.failed.message }
      }
      if (moved === true) return { ok: false, code: 'delivery-moved', message: 'a different child owns the round now' }
      return { ok: true }
    } catch (error) {
      return { ok: false, code: 'delivery-clear-failed', message: messageOf(error) }
    }
  }

  /**
   * T-153: provision + deliver the stage brief for a card that just changed
   * owner. The takeover session's reviewer/tester receives the same brief the
   * normal stage path sends; an approved or passed record is never recomputed.
   *
   * T-223: this path used to start the child itself. It now proves the old child
   * is gone, clears the stale delivery and lets the StageCoordinator be the one
   * authority that starts (and records) the new child.
   */
  async function redeliverStage(kind, projectPath, board, task) {
    const outcome = { kind: kind, taskId: String(task.id), provisioned: false, delivered: false, position: null, error: null }
    try {
      // Only an OPEN round gets a second brief. An approved review / passed test
      // is a verdict: the takeover keeps it and must not manufacture another turn.
      const record = kind === 'reviewer' ? task.review : task.test
      const open = record !== null && record !== undefined && record.status === 'pending'
      if (!open) return outcome
      if (stageCoordinator === null) {
        outcome.error = 'agent-runtime-unavailable'
        return outcome
      }
      const candidate = kind === 'tester' ? candidateOf(projectPath, board, task) : null
      const text =
        kind === 'reviewer'
          ? reviewBriefFor(task, projectPath)
          : testerBriefFor(task, projectPath, candidate, { godot: await godotInfoFor(projectPath, candidate === null ? null : candidate.path) })
      // The child the record names belongs to the previous owner or to the paused
      // round, so it is NOT reusable for the new owner. Dispose it and prove it is
      // gone BEFORE the record is cleared: a child that cannot be stopped must
      // refuse the hand-off, never run behind a second one (T-197/T-204).
      const delivered = record.deliveredTo
      if (delivered !== null && delivered !== undefined && typeof delivered.id === 'string' && delivered.id !== '') {
        let releaseThrew = false
        try {
          await stageAgents.releaseTask(task, { roles: [kind], reason: 're-delivering the open round to its new owner' })
        } catch (error) {
          releaseThrew = true
        }
        const live = await liveChildIdsOf(task.ownerSession)
        if (releaseThrew === true || (live !== null && live.has(delivered.id))) {
          outcome.error = 'stage-child-still-live'
          return outcome
        }
        const cleared = await clearStageDeliveredTo(projectPath, task.id, kind, delivered.id)
        if (cleared !== true) {
          outcome.error = 'stage-round-not-cleared'
          return outcome
        }
      } else if (kind === 'tester') {
        // T-259: the takeover already blanked this round's delivery (the T05
        // 'requeue-stage-delivered-to' effect). Re-delivering it is still a NEW
        // delivery generation for the new owner: without the bump a late write
        // from the previous owner's child would land on the same generation.
        const bumped = await clearStageDeliveredTo(projectPath, task.id, kind, null)
        if (bumped !== true) {
          outcome.error = 'stage-round-not-cleared'
          return outcome
        }
      }
      const cwd = stageCwdFor(candidate)
      const ensured = await stageCoordinator.ensure(kind, task, text, Object.assign({ projectPath: projectPath }, cwd === null ? {} : cwd))
      outcome.stage = ensured
      if (ensured.ok !== true) {
        outcome.error = String(ensured.code === undefined || ensured.code === null ? 'start-failed' : ensured.code)
        return outcome
      }
      if (ensured.action === 'spawned' || ensured.action === 'reused') {
        outcome.provisioned = ensured.action === 'spawned'
        outcome.delivered = true
        outcome.agentId = ensured.agentId
        outcome.name = ensured.name
      } else {
        outcome.error = String(ensured.code === undefined || ensured.code === null ? ensured.action : ensured.code)
      }
    } catch (error) {
      outcome.error = messageOf(error)
    }
    return outcome
  }


  /**
   * T-153: the takeover decision. Only cards whose owner is stale/unknown AND
   * whose executors are not alive may move; a live owner is never displaced, and
   * a live executor needs an explicit interrupt first. Every moved card gets an
   * audit row (fromSession/toSession/reason/executorAction/lockAction) and keeps
   * its attempts, worktree and verdict records.
   */
  async function performTakeoverDecision(projectPath, sessionId, input, context) {
    const source = input === undefined || input === null ? {} : input
    const by = context !== undefined && context !== null && typeof context.by === 'string' && context.by !== '' ? context.by : '@user'
    const agent = context === undefined || context === null ? null : context.agent
    const byName = agent !== null && agent !== undefined && typeof agent.name === 'string' && agent.name !== '' ? agent.name : null
    const reason = typeof source.reason === 'string' && source.reason !== '' ? source.reason : 'user confirmed takeover of stale in-progress cards'
    if (sessionId === null || sessionId === undefined || sessionId === '') {
      return failure('no-session-context', 'a takeover needs the session that will own the cards')
    }
    if (source.confirm !== true) {
      const read = await readBoardOrFail(projectPath)
      const handoff = read.failed === undefined ? await handoffOf(projectPath, read.board, sessionId) : null
      const scope = read.failed === undefined ? await projectScopeOf(projectPath, read.board, sessionId, { summaries: false }) : null
      return failure('handoff-confirmation-required', 'takeover changes card ownership; ask the user to confirm it explicitly (confirm: true)', {
        handoff: handoff,
        nextStep: scope === null ? null : nextStepForScope(scope),
      })
    }
    let interruptedOnce = false
    for (let attempt = 0; attempt < 3; attempt++) {
      const read = await readBoardOrFail(projectPath)
      if (read.failed !== undefined) return read.failed
      const handoff = await handoffOf(projectPath, read.board, sessionId)
      const scope = await projectScopeOf(projectPath, read.board, sessionId, { summaries: false })
      const refuse = (code, message) => failure(code, message, { handoff: handoff, nextStep: nextStepForScope(scope) })
      if (handoff.required !== true) return refuse('no-handoff-required', 'no in-progress card is owned by another session')
      // Candidates = the requested cards that are foreign and in progress. A
      // blocked card is still a CANDIDATE: it is why the takeover is refused, so
      // the refusal names the real blocker instead of 'nothing eligible'.
      const requested =
        Array.isArray(source.taskIds) && source.taskIds.length > 0
          ? source.taskIds.map((entry) => String(entry))
          : handoff.cards.map((card) => String(card.id))
      const candidates = handoff.cards.map((card) => String(card.id)).filter((id) => requested.indexOf(id) >= 0)
      if (candidates.length === 0) return refuse('no-takeover-targets', 'none of the requested cards is an in-progress card owned by another session')
      const blockerList = Array.isArray(handoff.eligibility.takeover.blockedBy) ? handoff.eligibility.takeover.blockedBy : []
      const blockedHere = blockerList.filter((entry) => candidates.indexOf(entry.taskId) >= 0)
      const liveOwners = blockedHere.filter((entry) => entry.reason === 'owning-session-live')
      if (liveOwners.length > 0) {
        return refuse('owning-session-live', 'the owning session of ' + liveOwners.map((entry) => entry.taskId).join(', ') + ' is still live; go back to it instead of taking its cards (a takeover only covers stale/unknown sessions)')
      }
      const targets = candidates.filter((id) => blockedHere.every((entry) => entry.taskId !== id))
      const alive = blockedHere.filter((entry) => entry.reason === 'executor-alive')
      if (alive.length > 0) {
        if (source.interrupt !== true) return refuse('executor-alive', 'an executor of ' + alive.map((entry) => entry.taskId).join(', ') + ' is still alive; refusing to steal its lock. Pass interrupt: true to stop it first.')
        if (interruptedOnce) return refuse('executor-still-alive', 'the executor is still alive after the interrupt request; takeover refused')
        interruptedOnce = true
        for (const entry of alive) {
          const task = model.findTask(read.board, entry.taskId)
          // The user asked to stop the executor: dispose the card's live stage
          // children, then re-read the handoff state on the next loop turn.
          if (task !== undefined && stageAgents !== null && typeof stageAgents.releaseTask === 'function') {
            try {
              await stageAgents.releaseTask(task, { roles: ['worker', 'reviewer', 'tester'], reason: 'handoff interrupt requested' })
            } catch (error) {}
          }
        }
        continue
      }
      // Re-read once more before the write: the user's interrupt pass may have
      // changed the eligibility, and a takeover must not proceed on a stale one.
      const freshRead = await readBoardOrFail(projectPath)
      if (freshRead.failed !== undefined) return freshRead.failed
      const fresh = await handoffOf(projectPath, freshRead.board, sessionId)
      const freshBlockers = (Array.isArray(fresh.eligibility.takeover.blockedBy) ? fresh.eligibility.takeover.blockedBy : []).filter((entry) => targets.indexOf(entry.taskId) >= 0)
      const applied = await state.apply(
        projectPath,
        (current) => {
          if (freshBlockers.length > 0) return { ok: false, code: 'handoff-changed', message: 'the handoff state changed while confirming; nothing was taken over' }
          const take = applyTakeover(current, { toSession: sessionId, taskIds: targets, by: by, byName: byName, now: clock(), reason: reason })
          if (take.ok !== true) return take
          return { ok: true, board: take.board, events: take.moved.map((entry) => ({ kind: 'handoff', id: entry.id, from: entry.fromSession, to: sessionId })) }
        },
        writePolicyFor(projectPath),
      )
      if (applied.failed !== null) return applied.failed
      const movedIds = new Set(applied.events.map((entry) => String(entry.id)))
      // Report the paths actually freed. A reviewing/testing card holds no write
      // lock, so "every moved card" would claim a lock action that never happened.
      const releasedLocks = []
      for (const id of movedIds) {
        const released = locks.releaseTask(state.memory.locks, id)
        if (released.ok === true) {
          state.memory.locks = released.locks
          for (const path of Array.isArray(released.released) ? released.released : []) releasedLocks.push(String(path))
        }
      }
      const taken = applied.board.tasks.filter((task) => movedIds.has(String(task.id)))
      const stages = []
      for (const task of taken) {
        if (task.status === 'reviewing') stages.push(await redeliverStage('reviewer', projectPath, applied.board, task))
        else if (task.status === 'testing') stages.push(await redeliverStage('tester', projectPath, applied.board, task))
      }
      if (scheduler !== null && scheduler !== undefined && typeof scheduler.kick === 'function') {
        try {
          await scheduler.kick(projectPath)
        } catch (error) {}
      }
      emitActivity(context, 'handoff', 'took over ' + String(movedIds.size) + ' card(s) from a stale session', movedIds.size === 1 ? Array.from(movedIds)[0] : null, 'host')
      return ok({
        board: applied.board,
        handoff: await handoffOf(projectPath, applied.board, sessionId),
        takeover: {
          taskIds: Array.from(movedIds),
          releasedLocks: releasedLocks.sort(),
          attemptsConsumed: 0,
          stages: stages,
          reason: reason,
        },
      })
    }
    return failure('executor-still-alive', 'takeover refused: the old executor could not be stopped')
  }

  /** T-153: the 'join read-only' decision — the old cards stay with their session. */
  async function recordJoinDecision(projectPath, sessionId, input, context) {
    const source = input === undefined || input === null ? {} : input
    if (sessionId === null || sessionId === undefined || sessionId === '') return failure('no-session-context', 'joining read-only needs the session identity')
    const read = await readBoardOrFail(projectPath)
    if (read.failed !== undefined) return read.failed
    const handoff = await handoffOf(projectPath, read.board, sessionId)
    if (handoff.required !== true) return ok({ board: read.board, handoff: handoff, recorded: false })
    const by = context !== undefined && context !== null && typeof context.by === 'string' && context.by !== '' ? context.by : '@user'
    const applied = await state.apply(
      projectPath,
      (current) => {
        const recorded = recordHandoffDecision(current, {
          sessionId: sessionId,
          mode: 'join-read-only',
          by: by,
          now: clock(),
          reason: typeof source.reason === 'string' && source.reason !== '' ? source.reason : 'the user chose to join read-only; the old cards stay with their owning session',
        })
        if (recorded.ok !== true) return recorded
        return { ok: true, board: recorded.board, events: [{ kind: 'handoff-join', id: null }] }
      },
      writePolicyFor(projectPath),
    )
    if (applied.failed !== null) return applied.failed
    emitActivity(context, 'handoff', 'joined the project read-only; the old cards stay with their owning session', null, 'user')
    return ok({ board: applied.board, handoff: await handoffOf(projectPath, applied.board, sessionId), recorded: true })
  }

  /**
   * The live execution tree for the panel: the exact root plus every ACTIVE
   * child. This is derived from the runtime on every snapshot; there is no
   * roster file.
   *
   * T-241: this listing is ACTIVE-ONLY. The DSH catalog is append-only (a
   * disposed reviewer/tester stays a row with activity:'inactive'), so a host
   * that has dispatched hundreds of cards keeps reporting every child it ever
   * started. Those rows are HISTORY, not members of the live tree: serving them
   * made the panel header and the status page grow with the project's age. A row
   * is a member when EITHER
   *
   *   - a LIVE card names it as a stage executor (the develop, review or test
   *     session of a running/reviewing/testing card), or
   *   - it is running AND no ENDED card records it as one of its stages. A child
   *     the host still reports running for a card that has finished is that
   *     card's history too — the catalog simply has not retired it yet.
   *
   * The rest are COUNTED, never listed: `agentTotal` is every child the host
   * reported and `agentTruncated` says this tree is a subset of it. Nothing is
   * deleted and no archive is invented: a historical agent stays resolvable from
   * the card's own review/test deliveredTo records (/task detail) and, in
   * aggregate, from /meta?scope=history's agentHistory summary.
   */
  async function agentTreeSnapshot(panelSession, board, options) {
    const o = options === undefined || options === null ? {} : options
    // T-289: /meta gives this segment a bound. A host catalog that cannot answer
    // inside it answers UNAVAILABLE (with a named error) instead of holding the
    // whole deferred half: the pill degrades, the cards never wait.
    const timeoutMs = Number.isFinite(o.timeoutMs) ? Math.max(1, Math.floor(o.timeoutMs)) : null
    if (taskAgents === null || taskAgents.available !== true) {
      return { available: false, root: null, members: [], count: 0, agentTotal: 0, agentTruncated: false, activeOnly: true, error: 'agent runtime unavailable' }
    }
    let rootAgent = null
    try {
      rootAgent = typeof taskAgents.rootFor === 'function' ? taskAgents.rootFor(panelSession) : null
    } catch (error) {
      rootAgent = null
    }
    // The root Session is live by definition: the panel is reading its tree.
    const root = typeof panelSession !== 'string' || panelSession === ''
      ? null
      : {
          id: panelSession,
          name: rootAgent !== null && typeof rootAgent.name === 'string' && rootAgent.name !== '' ? rootAgent.name : null,
          role: 'lead',
          status: 'running',
          taskId: null,
        }
    // T-241: the stage sessions the board OWNS right now, one entry per Session.
    // A row claimed here is a CURRENT executor even when the host reports it
    // inactive (the card handed that stage to it), so it stays on the tree.
    const liveAgents = model.liveStageAgentsOf(board)
    // The sessions only ENDED cards still record: history, even when the host
    // still reports the child running (a not-yet-retired catalog row).
    const historyAgents = model.recordedStageAgentIdsOf(board)
    try {
      // T-210: the SAME cached listing the handoff inventory reads; the panel
      // session's tree is therefore one host call per window, not one per answer.
      let rows = null
      if (timeoutMs === null) {
        rows = await agentRowsFor(panelSession)
      } else {
        const bounded = await boundedAwait(() => agentRowsFor(panelSession), timeoutMs)
        if (bounded.timedOut === true) {
          // Not "no agents": the tree could not be READ. The shape stays the
          // active-only contract and names why, so a panel never renders a fake
          // zero and a reader never mistakes it for an empty tree.
          return { available: false, root: root, members: [], count: 0, agentTotal: 0, agentTruncated: false, activeOnly: true, error: 'agent-tree-timeout', partial: true }
        }
        // A bounded read that failed (not timed out) answers no rows; the caller
        // still reports an available-but-empty tree exactly as before.
        rows = Array.isArray(bounded.value) ? bounded.value : []
      }
      const members = []
      // Every child the host reported. A diagnostic row describes an unreadable
      // subtree, not an agent, so it is neither a member nor counted.
      let agentTotal = 0
      for (const row of Array.isArray(rows) ? rows : []) {
        if (row === null || row === undefined) continue
        if (row.kind === 'diagnostic') continue
        const id = row.id !== undefined && row.id !== null
          ? String(row.id)
          : row.sessionId !== undefined && row.sessionId !== null
            ? String(row.sessionId)
            : ''
        if (id === '') continue
        agentTotal += 1
        const claimed = liveAgents.get(id) || null
        const name = typeof row.name === 'string' && row.name !== ''
          ? row.name
          : typeof row.path === 'string' && row.path !== ''
            ? row.path.split('/').pop()
            : claimed !== null && typeof claimed.name === 'string' && claimed.name !== ''
              ? claimed.name
              : id
        const reportedRole = typeof row.role === 'string' && row.role !== ''
          ? row.role
          : /^worker-/.test(name) ? 'worker' : /^reviewer-/.test(name) ? 'reviewer' : /^tester-/.test(name) ? 'tester' : null
        const role = reportedRole !== null ? reportedRole : claimed !== null ? claimed.role : null
        const status = typeof row.status === 'string' && row.status !== ''
          ? row.status
          : typeof row.activity === 'string' && row.activity !== ''
            ? row.activity
            : row.mode === 'continuable' && row.hasChildren === true
              ? 'running'
              : 'unknown'
        // T-241: ACTIVE-ONLY membership. A history row — inactive, or running
        // for a card that already ended — is counted in agentTotal above, never
        // appended.
        if (claimed === null) {
          if (status !== 'running') continue
          if (historyAgents.has(id)) continue
        }
        members.push({
          id: id,
          name: name,
          role: role,
          status: status,
          taskId: typeof row.taskId === 'string' && row.taskId !== '' ? row.taskId : claimed !== null ? claimed.taskId : null,
        })
      }
      members.sort((left, right) => (left.status === 'running' ? 0 : 1) - (right.status === 'running' ? 0 : 1))
      return {
        available: true,
        root: root,
        members: members,
        count: members.length,
        agentTotal: agentTotal,
        agentTruncated: agentTotal > members.length,
        activeOnly: true,
        error: null,
      }
    } catch (error) {
      return { available: true, root: root, members: [], count: 0, agentTotal: 0, agentTruncated: false, activeOnly: true, error: String((error && error.message) || error) }
    }
  }

  /**
   * T-210: the dispatcher's panel block, or null when it cannot answer. The
   * board's first paint must not depend on the scheduler being healthy.
   */
  function schedulerStatusOf(projectPath) {
    if (scheduler === null || scheduler === undefined || typeof scheduler.status !== 'function') return null
    try {
      return scheduler.status(projectPath)
    } catch (error) {
      return null
    }
  }

  /**
   * T-210: the DEFERRED half of one snapshot — every block a first paint does
   * not need. The segments are independent and read CONCURRENTLY; each failure
   * is NAMED in `errors` and answered with its deferred fallback, so a broken
   * host/fs/git read can never take the board (or another segment) down.
   */
  async function heavyMetadataOf(projectPath, board, now, options) {
    const o = options === undefined || options === null ? {} : options
    const panelSession = typeof o.sessionId === 'string' && o.sessionId !== '' ? o.sessionId : null
    const segments = o.segments === undefined ? null : o.segments
    const errors = o.errors === undefined || o.errors === null ? {} : o.errors
    const resolveSessionProjects = o.resolveSessionProjects !== false
    // T-239: the /meta answer reads the PAGED (hot working set) scope; every
    // other caller of this builder (/state's full snapshot) keeps the complete
    // one, because the tool and the panel's full answer still describe the whole
    // project.
    const pagedScope = o.pagedScope === true
    const outcomes = await Promise.all([
      guardedSegment(errors, segments, 'scope', null, () =>
        pagedScope === true
          ? pagedProjectScopeOf(projectPath, board, panelSession, { scopeLimit: o.scopeLimit, refresh: o.refresh === true })
          : projectScopeOf(projectPath, board, panelSession, { resolveSessionProjects: resolveSessionProjects }),
      ),
      // T-289: the /meta answer bounds the host tree it waits for (the same
      // grammar as the /meta scope read); the FULL snapshot keeps the unbounded
      // read, because /state is the takeover evidence path.
      guardedSegment(errors, segments, 'agentTree', DEFERRED_AGENT_TREE, () =>
        agentTreeSnapshot(panelSession, board, { timeoutMs: pagedScope === true ? agentTreeTimeoutMs : null }),
      ),
      guardedSegment(errors, segments, 'worktreeSnapshot', DEFERRED_WORKTREES, () => worktreeSnapshot(projectPath, board)),
      guardedSegment(errors, segments, 'environmentSnapshot', null, () => environmentSnapshot(projectPath, now, board)),
      guardedSegment(errors, segments, 'roles', { config: null }, () => readRoleConfig({ fs: ctx.fs }, { projectPath: projectPath })),
      guardedSegment(errors, segments, 'archive', DEFERRED_ARCHIVE, () => archiveInfo(projectPath, now)),
      guardedSegment(errors, segments, 'decisionPolicy', null, () => currentDecisionPolicyView(projectPath)),
    ])
    const scope = outcomes[0]
    const roleRead = outcomes[4]
    let rolePreviews = null
    try {
      rolePreviews = roleRead === null || roleRead === undefined ? null : rolePreviewsFor(projectPath, roleRead.config)
    } catch (error) {
      errors.rolePreviews = messageOf(error)
    }
    let nextStep = null
    try {
      nextStep = scope === null ? null : nextStepForScope(scope, null)
    } catch (error) {
      errors.nextStep = messageOf(error)
    }
    return {
      scope: scope,
      agentTree: outcomes[1],
      // T-241: only /meta?scope=history fills this; the hot answer names the
      // field and answers null, so the two answers keep ONE shape.
      agentHistory: null,
      worktrees: outcomes[2],
      environment: outcomes[3],
      roles: roleRead === null || roleRead === undefined ? null : roleRead.config,
      rolePreviews: rolePreviews,
      archive: outcomes[5],
      decisionPolicy: outcomes[6],
      nextStep: nextStep,
      errors: errors,
    }
  }

  /**
   * T-236: the activity timeline as its OWN read.
   *
   * The timeline is DERIVED from the board at request time (T-111) and carries a
   * cursor, so it can never be folded into a cached metadata build: the answer
   * depends on what THIS caller already saw. That is why it has its own entry
   * point now — the client's activity domain asks exactly one question ("what is
   * new after this cursor, at most `limit` events?") and /meta keeps its
   * activityEvents field only as a compatibility window for older panels.
   *
   *   cursor        the composite "<at>|<key>" of the last event the caller saw
   *   limit         page size (1..200, default 50) — the OLDEST new events first,
   *                 so a burst larger than one page is delivered across polls
   *   revision      the board seq the answer was derived from: a monotonic
   *                 project revision, so a slow answer describing an older board
   *                 can be discarded instead of moving the cursor backwards
   *
   * T-279: the OPTIONS take cursor only. `opts.since` was the old request name
   * for the same thing; keeping it here would let the retired alias filter the
   * page without the route ever parsing it.
   */
  async function activityTimeline(projectPath, options) {
    const opts = options === undefined || options === null ? {} : options
    projectPath = resolve(projectPath)
    const read = await readBoardOrFail(projectPath)
    if (read.failed !== undefined) return read.failed
    const board = read.board
    const projectRef = projectRefOf(projectPath)
    const cursorRaw = typeof opts.cursor === 'string' && opts.cursor !== '' ? opts.cursor : null
    const timeline = boardTimeline(board, {
      since: cursorRaw,
      limit: Number.isFinite(opts.limit) ? opts.limit : undefined,
    })
    return ok({
      project: projectPath,
      projectId: projectRef.id,
      projectRoot: projectRef.root,
      source: 'board',
      available: timeline.available,
      revision: Number.isFinite(board.seq) ? board.seq : null,
      since: timeline.since,
      cursor: timeline.cursor,
      // The cursor to send on the NEXT request. It equals the cursor of the
      // newest event in this page (or the request's own cursor when the page was
      // empty), so a client never has to re-derive it from the entries.
      nextCursor: timeline.cursor,
      limit: timeline.limit,
      perTask: timeline.perTask,
      count: timeline.count,
      total: timeline.total,
      truncated: timeline.truncated,
      entries: timeline.entries,
      serverTime: new Date(clock()).toISOString(),
    })
  }

  /**
   * T-210: the /meta answer — the deferred half of the snapshot on its own.
   *
   *   - the heavy inventory never blocks the board or the header any more;
   *   - a short TTL cache + ONE in-flight build per project+session: the 2.5 s
   *     poll reads a warm answer instead of rebuilding a host inventory, and
   *     two overlapping polls share a single build (`cache: 'shared'`);
   *   - `timings=1` attributes the build per segment and counts host calls, so
   *     a serial host read is visible instead of guessed at;
   *   - a failing segment degrades only itself (`errors`), never the board.
   * The activity timeline stays request-scoped because it carries a cursor.
   *
   * T-239: the SCOPE inside it is PAGED. The default answer carries the hot
   * working set (the asking session + the newest `limit` sessions) and a
   * nextCursor for the rest; `scope=history`/a cursor reads a lightweight page
   * instead of rebuilding anything. The scope itself is cached per PROJECT (see
   * scopeBaseFor), so two sessions on one project share one build.
   *
   * T-289: the host agent tree is never allowed to hold this answer. The one
   * round a request may still wait for is bounded (agentTreeTimeoutMs); past it
   * the segment degrades — handoff partial, agent tree unavailable — instead of
   * blocking the poll, which is what T-287 measured at 17-20 s per request.
   */
  async function metadata(projectPath, options) {
    const opts = options === undefined || options === null ? {} : options
    projectPath = resolve(projectPath)
    const panelSession = typeof opts.sessionId === 'string' && opts.sessionId !== '' ? opts.sessionId : null
    const timer = opts.timings === true ? createTiming() : null
    const segments = timer === null ? null : timer.segments
    // T-239: what page the caller asked for. History mode is a READ of the
    // lightweight session index, so it is neither served from nor written to the
    // shared metadata cache (a cached answer always describes the page it was
    // built for).
    const scopeRequest = scopeRequestOf(opts)
    const historyMode = scopeRequest.mode === 'history'
    // T-232: the TTL check runs BEFORE the board is read. It used to run after, so
    // a warm /meta decoded the whole 5 MB board only to discover the answer was
    // already known. The board is still read below (the activity timeline carries
    // this request's cursor and cannot be served from the build), but on a warm
    // answer that read is a stat-validated cache hit — a lookup, not a decode.
    const projectRef = projectRefOf(projectPath)
    // T-239: the page size is part of the key — the cached answer carries the
    // page it was built for, so a different limit is a different answer.
    // T-240: the archive flag does NOT need to be part of the key: it only shapes
    // a HISTORY page, and history is never served from (or written to) this
    // cache — the hot answer it could otherwise split is the same either way.
    const key = projectRef.id + '|' + (panelSession === null ? '' : panelSession) + '|' + String(scopeRequest.limit)
    const fresh = opts.refresh === true
    let cache = historyMode === true ? 'bypass' : 'miss'
    let value = null
    if (historyMode !== true) {
      // T-210 review: an explicit refresh INVALIDATES the entry first, so a later
      // poll cannot be served the pre-action build even if this request joins an
      // in-flight build.
      if (fresh === true) metaCache.delete(key)
      const cached = metaCache.get(key)
      if (fresh !== true && cached !== undefined && Date.now() - cached.at < META_CACHE_TTL_MS) {
        value = cached.value
        cache = 'hit'
      }
    }
    const readStarted = Date.now()
    const read = await readBoardOrFail(projectPath)
    if (read.failed !== undefined) return read.failed
    const board = read.board
    const now = clock()
    if (segments !== null) segments.board = Date.now() - readStarted
    // T-239: a HISTORY page answers the page (and the session next step) only.
    // Every host inventory segment is DEFERRED — rebuilding the agent tree,
    // worktrees, environment, roles and archive for a paging request would defeat
    // the lightweight index the cursor reads.
    if (historyMode === true) {
      const errors = {}
      const scope = await guardedSegment(errors, segments, 'scope', null, () =>
        pagedProjectScopeOf(projectPath, board, panelSession, {
          scopeMode: 'history',
          scopeLimit: scopeRequest.limit,
          scopeCursor: scopeRequest.cursor,
          // T-240: history keeps the archived sessions unless the caller asked
          // for the active history only.
          scopeIncludeArchived: scopeRequest.includeArchived,
        }),
      )
      let nextStep = null
      try {
        nextStep = scope === null ? null : nextStepForScope(scope)
      } catch (error) {
        errors.nextStep = messageOf(error)
      }
      // T-241: the agent HISTORY entry point. The hot tree is active-only, so
      // this is where the rest of the catalog is summarized — from the board's
      // own stage deliveries (there is no host archive API to fake) and NOT
      // from a host-tree read, so a history page stays as light as T-239 made
      // it. One card's exact historical reviewer/tester is still /task detail's
      // review/test deliveredTo.
      const agentHistory = await guardedSegment(errors, segments, 'agentHistory', null, () => model.recordedStageAgentsOf(board))
      const payload = {
        project: projectPath,
        projectId: projectRef.id,
        projectRoot: projectRef.root,
        resolvedFrom: opts.resolvedFrom === undefined ? 'explicit' : opts.resolvedFrom,
        cache: 'bypass',
        meta: {
          scope: scope,
          agentTree: DEFERRED_AGENT_TREE,
          agentHistory: agentHistory,
          worktrees: DEFERRED_WORKTREES,
          environment: null,
          roles: null,
          rolePreviews: null,
          archivedCount: null,
          archiveRange: null,
          decisionPolicy: null,
          activityEvents: DEFERRED_ACTIVITY,
          nextStep: nextStep,
        },
        errors: errors,
        metadata: { split: true, deferred: METADATA_FIELDS.filter((name) => name !== 'scope' && name !== 'agentHistory'), errors: errors },
        serverTime: new Date(now).toISOString(),
      }
      if (timer !== null) payload.timings = timer.finish()
      return ok(payload)
    }
    if (value === null) {
      const flight = metaFlights.get(key)
      if (flight !== undefined) {
        // Two polls overlap: the second waits for the SAME build instead of
        // starting a second host inventory.
        value = await flight
        cache = 'shared'
      } else {
        const promise = heavyMetadataOf(projectPath, board, now, {
          sessionId: panelSession,
          resolveSessionProjects: opts.resolveSessionProjects !== false,
          segments: segments,
          errors: {},
          // T-239: the /meta scope answers the hot working set, paged.
          pagedScope: true,
          scopeLimit: scopeRequest.limit,
          refresh: fresh,
        })
        metaFlights.set(key, promise)
        try {
          value = await promise
          metaCache.set(key, { at: Date.now(), value: value })
          pruneBoundedCache(metaCache, { ttlMs: META_CACHE_TTL_MS, limit: 64 })
        } finally {
          if (metaFlights.get(key) === promise) metaFlights.delete(key)
        }
      }
    }
    // A per-request copy: the cached build's errors must never absorb this
    // request's activity failure.
    const errors = Object.assign({}, value.errors)
    const activity = await guardedSegment(
      errors,
      segments,
      'activity',
      { available: false, error: 'failed', source: 'board', limit: 0, count: 0, total: 0, truncated: false, cursor: null, entries: [] },
      () =>
        boardTimeline(board, {
          since: typeof opts.activitySince === 'string' ? opts.activitySince : null,
          limit: Number.isFinite(opts.activityLimit) ? opts.activityLimit : undefined,
        }),
    )
    const archive = value.archive === null || value.archive === undefined ? DEFERRED_ARCHIVE : value.archive
    const payload = {
      project: projectPath,
      projectId: projectRef.id,
      projectRoot: projectRef.root,
      resolvedFrom: opts.resolvedFrom === undefined ? 'explicit' : opts.resolvedFrom,
      cache: cache,
      meta: {
        scope: value.scope,
        agentTree: value.agentTree,
        agentHistory: value.agentHistory === undefined ? null : value.agentHistory,
        worktrees: value.worktrees,
        environment: value.environment,
        roles: value.roles,
        rolePreviews: value.rolePreviews,
        archivedCount: archive.archivedCount,
        archiveRange: archive.archiveRange,
        decisionPolicy: value.decisionPolicy,
        activityEvents: activity,
        nextStep: value.nextStep,
      },
      errors: errors,
      metadata: { split: true, deferred: [], errors: errors },
      serverTime: new Date(now).toISOString(),
    }
    if (timer !== null) payload.timings = timer.finish()
    return ok(payload)
  }

  async function snapshot(projectPath, options) {
    const opts = options === undefined || options === null ? {} : options
    // T-152: the panel session is resolved ONCE. Every block below either speaks
    // for it explicitly or names the project it belongs to — nothing is inferred.
    const panelSession = typeof opts.sessionId === 'string' && opts.sessionId !== '' ? opts.sessionId : null
    const summaryOnly = opts.full === false
    // T-210 LIGHT first paint: the board + counts + dispatch AND the light
    // project/session scope, so the header is ready the moment the cards are.
    // Everything that is a host inventory (agent tree, worktrees, environment,
    // activity timeline, roles, decision policy, archive) is deferred to the
    // /meta endpoint, which the panel loads independently and which cannot
    // block the board.
    const light = opts.light === true
    const deferred = light === true
    // T-210: opt-in per-segment timings (`/state?...&timings=1`), so a slow
    // answer can be ATTRIBUTED instead of guessed at.
    const timer = opts.timings === true ? createTiming() : null
    const segments = timer === null ? null : timer.segments
    projectPath = resolve(projectPath)
    const readStarted = Date.now()
    const read = await readBoardOrFail(projectPath)
    if (read.failed !== undefined) return read.failed
    if (segments !== null) segments.board = Date.now() - readStarted
    const board = read.board
    const now = clock()
    // Reconcile the in-memory locks against THIS board read before doing any
    // further await: a long git/fs read in between could let the dispatcher claim
    // a pending task, and the stale board would then drop its locks.
    state.sweepLocks()
    reconcileLocks(board)
    // T-230: ONE view per request. /state.tasks, /state.queue, /list and the tool
    // list all project a card through the same read model with this view, so the
    // queue slot, the stage delivery time and the candidate cannot differ per
    // surface. The summary answer is the panel's poll; the full answer is the
    // tool board and the older detail-shaped /state read.
    const readView = readViewOf(projectPath, board)
    const buildTask = (task) => (summaryOnly ? buildTaskSummary(board, task, now, readView) : buildTaskDetail(board, task, now, readView))
    const tasksStarted = Date.now()
    const allTasks = board.tasks
      .slice()
      .sort((left, right) => {
        const rank = STATUS_RANK[left.status] - STATUS_RANK[right.status]
        return rank !== 0 ? rank : left.id.localeCompare(right.id)
      })
      .map(buildTask)
    if (segments !== null) segments.tasks = Date.now() - tasksStarted
    // T-210: the decision sweep is a server deadline, so it stays on the light
    // answer; its cost is measured apart from the board.
    let tasks = allTasks
    let removed = []
    let full = true
    let seq = board.seq
    if (summaryOnly) {
      const delta = recordDelta(projectPath, board)
      seq = delta.seq
      const since = Number.isFinite(opts.since) ? Math.floor(opts.since) : null
      const mem = deltaMemory()
      const epoch = state.memory.archiveEpoch
      if (epoch !== undefined && epoch !== null && epoch.project === projectPath) {
        // An archive sweep changed the board's content wholesale: rebuild.
        delete state.memory.archiveEpoch
        full = true
      } else if (since === null || delta.reset === true) {
        full = true
      } else if (since > delta.seq) {
        // A cursor from the future (or a stale host) forces a full rebuild.
        full = true
      } else if (since === delta.seq) {
        tasks = []
        removed = []
        full = false
      } else {
        const oldest = mem.log.length === 0 ? delta.seq : mem.log[0].seq
        if (since < oldest - 1) {
          full = true
        } else {
          const changed = new Set()
          const gone = new Set()
          for (const entry of mem.log) {
            if (entry.seq <= since) continue
            for (const id of entry.changed) changed.add(id)
            for (const id of entry.removed) gone.add(id)
          }
          const byId = new Map(allTasks.map((task) => [task.id, task]))
          tasks = Array.from(changed).filter((id) => byId.has(id)).map((id) => byId.get(id))
          removed = Array.from(gone).filter((id) => !byId.has(id))
          full = false
        }
      }
    }
    // The board lane only renders a done preview; done-all is served by /list.
    // Keep the hot /state payload to the recent tail instead of shipping every
    // historical done card on first paint.
    if (full && summaryOnly && Number.isFinite(opts.doneLimit)) {
      const limit = Math.max(1, Math.min(200, Math.floor(opts.doneLimit)))
      const keepDone = new Set(
        allTasks
          .filter((task) => task.status === 'done')
          .slice()
          .sort((left, right) => String(right.updatedAt).localeCompare(String(left.updatedAt)))
          .slice(0, limit)
          .map((task) => String(task.id)),
      )
      // Drop old done cards without moving the survivors: STATUS_RANK order is
      // part of the panel contract (done before cancelled).
      tasks = allTasks.filter((task) => task.status !== 'done' || keepDone.has(String(task.id)))
    }
    const boardSizeStarted = Date.now()
    const boardSize = await boardSizeOf(projectPath, board, read.size)
    if (segments !== null) segments.boardSize = Date.now() - boardSizeStarted
    // T-195: the modal queue. The sweep runs on every snapshot so a SERVER
    // deadline is real even when no panel is polling; it only writes when a
    // deadline actually passed, so a 2.5s poll does not churn the file.
    let pendingDecisions = []
    let decisionsError = null
    // T-235: the sweep/queue generation. The client treats this snapshot's
    // `decisions` as a BOOTSTRAP (and drops an answer whose revision is older
    // than the queue it already shows); decisionList answers the same number.
    let decisionRevision = null
    const decisionsStarted = Date.now()
    try {
      const swept = await decisionStore.sweep(projectPath)
      if (swept.ok === true) {
        pendingDecisions = swept.pending.map(withDecisionPolicy)
        decisionRevision = Number.isFinite(swept.revision) ? swept.revision : null
        // T-196: a deadline that passed applies the SAFE default (create/reopen);
        // protected danger defaults were expired unresolved by the store and are
        // never executed here.
        if (Array.isArray(swept.expired) && swept.expired.length > 0) await applyExpiredDecisions(projectPath, swept.expired)
      } else {
        decisionsError = swept.code === undefined ? 'unreadable' : swept.code
      }
    } catch (error) {
      decisionsError = 'unreadable'
    }
    if (segments !== null) segments.decisions = Date.now() - decisionsStarted
    const registryStatus = typeof state.registryStatus === 'function' ? state.registryStatus() : null
    const projectRef = projectRefOf(projectPath)
    // T-210: the deferred half of the snapshot, built ONCE for both callers and
    // — for a full snapshot — CONCURRENTLY (the segments share no state; the old
    // serial chain only added their latencies together).
    const heavyErrors = {}
    let heavy = null
    if (deferred !== true) {
      heavy = await heavyMetadataOf(projectPath, board, now, {
        sessionId: panelSession,
        resolveSessionProjects: opts.resolveSessionProjects !== false,
        segments: segments,
        errors: heavyErrors,
      })
    }
    // T-152: the project/session scopes are an EXPLICIT source, not something the
    // panel has to infer from "the current team". The board belongs to the
    // project; each participating session owns its own team and its own cards.
    //
    // T-210: the light answer reads the LIGHT scope (registry evidence, no host
    // inventory); a failure degrades to null without taking the board down.
    let scope = null
    if (heavy !== null) scope = heavy.scope
    else if (light === true) {
      scope = await guardedSegment(heavyErrors, segments, 'scope', null, () =>
        projectScopeOf(projectPath, board, panelSession, { light: true, resolveSessionProjects: opts.resolveSessionProjects !== false }),
      )
    }
    // T-152: consistency is about THIS board vs THIS panel session — never about
    // which project the host happened to drive last. activeProjects[0] is gone
    // from this decision: a host that recently drove another project is not a
    // warning; a panel session whose own project is a different one is.
    const boardIsPanelProject =
      scope === null || scope.currentSessionProject === null
        ? null
        : projectIdOf(scope.currentSessionProject) === projectRef.id
    const projectWarning =
      boardIsPanelProject === false
        ? 'this board (' +
          projectRef.root +
          ') is not the project the panel session ' +
          String(panelSession) +
          ' resolves to (' +
          String(scope.currentSessionProject) +
          '); the panel and that session point at different projects — open the board from the session that works on it'
        : null
    const registryConsistent = projectWarning === null
    return ok({
      project: projectPath,
      projectId: projectRef.id,
      projectRoot: projectRef.root,
      worktreeRoot:
        typeof opts.worktreeRoot === 'string' && opts.worktreeRoot.length > 0
          ? opts.worktreeRoot
          : (state.memory.registry.projects.filter((entry) => entry.id === projectRef.id)[0] || {}).worktreeRoot || projectRef.worktreeRoot,
      preflight: (state.memory.registry.projects.filter((entry) => entry.id === projectRef.id)[0] || {}).preflight || null,
      resolvedFrom: opts.resolvedFrom === undefined ? 'explicit' : opts.resolvedFrom,
      registryConsistent: registryConsistent,
      projectWarning: projectWarning,
      // T-152: the explicit project/session source (see projectScopeOf).
      scope: scope,
      version: board.version,
      seq: seq,
      full: full,
      removed: removed,
      // T-210: the archive index is part of the deferred metadata (the cards do
      // not need it). T-242: the LIGHT answer still names the count it already
      // knows for free — the board's own archived-card index — so the status line
      // and the settings page never show "0 archived" while /meta is in flight;
      // /meta then replaces it with the FILE count (legacy archives included).
      archivedCount: heavy === null ? (Array.isArray(board.archivedDone) ? board.archivedDone.length : 0) : heavy.archive.archivedCount,
      archiveRange: heavy === null ? DEFERRED_ARCHIVE.archiveRange : heavy.archive.archiveRange,
      updatedAt: board.updatedAt,
      dispatch: board.dispatch,
      // T-242: the archive settings the settings page edits, plus the size of the
      // archived-card index. Both live on the board, so this costs no extra read;
      // the AUTHORITATIVE archived count stays the deferred /meta field above
      // (it counts the archive FILE, legacy files included).
      archiveSettings: normaliseArchiveSettings(board.archive),
      archivedIndexCount: Array.isArray(board.archivedDone) ? board.archivedDone.length : 0,
      roles: heavy === null ? null : heavy.roles,
      rolePreviews: heavy === null ? null : heavy.rolePreviews,
      worktrees: heavy === null ? DEFERRED_WORKTREES : heavy.worktrees,
      // T-279: the host action ring stays (the status page renders its host-check
      // and error rows); the board-derived TIMELINE moved to GET /activity?cursor=
      // (T-236) and is no longer attached to /state.
      activity: activitySnapshot(),
      // Sweep telemetry (merged/skipped counts) — deliberately NOT an event.
      lastSweep: state !== null && state !== undefined && state.memory !== undefined && state.memory.lastSweep !== undefined ? state.memory.lastSweep : null,
      counts: model.counts(board),
      // Where the project registry landed, or why it did not: restart recovery and
      // multi-project driving depend on that file, so "not persisted" is visible.
      registry: registryStatus,
      registryError: registryStatus !== null && registryStatus.ok !== true ? String(registryStatus.error) : null,
      // Board file size vs its cap: bytes, limit, percent, level (ok/half/
      // three-quarters), cards, bytesPerCard, headroomCards and a readable
      // warning. The status page shows it from 50% on.
      boardSize: boardSize,
      // The DISPATCH queue: cards ready to be dispatched. This is NOT the merge
      // queue (T-154: the status page used to misread it as one).
      queue: model.readyTasks(board).map((task) => buildTaskSummary(board, task, now, readView)),
      // T-154: the REAL merge queue, read from the merger that owns it. A host
      // without a merger answers null — never a fabricated zero.
      mergeQueue: timer === null ? mergerQueueStatus() : await timer.measure('mergeQueue', () => mergerQueueStatus()),
      // T-195: pending host decisions (one-shot, server deadline). Resolved
      // history is served by decisionList, not by the polling snapshot.
      // T-235: `decisions` + `decisionRevision` are the BOOTSTRAP pair. The client
      // seeds its decisions domain from the first answer and then keeps the queue
      // fresh through decisionList (same revision numbering), so an older /state
      // answer can never repaint a newer queue.
      decisions: pendingDecisions,
      decisionRevision: decisionRevision,
      decisionsError: decisionsError,
      // T-198: the resolved decision policy (global default + project override)
      // the settings page edits. Deferred from the light first paint like roles.
      decisionPolicy: heavy === null ? null : heavy.decisionPolicy,
      tasks: tasks,
      locks: locks.view(state.memory.locks, board, now).map((lock) =>
        Object.assign({}, lock, { waiters: lockWaiters(board, lock) }),
      ),
      // T-130: the panel's scheduler block (including its environment) is scoped
      // to the project this snapshot is for.
      // T-210: a dispatcher that throws is a MISSING block, never a dead board.
      scheduler: schedulerStatusOf(projectPath),
      // T-108: "is the main tree clean, and when was that checked" — the panel uses
      // it to tell a merge-window blip from a really dirty checkout.
      environment: heavy === null ? null : heavy.environment,
      // v3: the live execution tree is the root Agent plus every live descendant.
      // It is the only membership view the new panel uses; `team` below remains
      // for the old direct API surface until that surface is deleted.
      agentTree: heavy === null ? DEFERRED_AGENT_TREE : heavy.agentTree,
      nextStep: heavy === null ? null : heavy.nextStep,
      // T-210: what this answer DEFERRED, and which deferred segment failed.
      // `split` is the host capability the panel keys the /meta request on.
      metadata: {
        split: true,
        light: light === true,
        deferred: deferred === true ? METADATA_FIELDS.slice() : [],
        errors: heavyErrors,
      },
      // Present only when the caller asked for timings (`&timings=1`); the
      // unrequested payload must not grow.
      timings: timer === null ? undefined : timer.finish(),
      serverTime: new Date(now).toISOString(),
    })
  }

  /** One task's full detail, fetched by the panel only when a drawer opens. */
  async function taskDetail(projectPath, id) {
    projectPath = resolve(projectPath)
    const read = await readBoardOrFail(projectPath)
    if (read.failed !== undefined) return read.failed
    const task = model.findTask(read.board, String(id))
    if (task === undefined) {
      const archived = await archivedTask(projectPath, String(id), clock())
      if (archived !== null) return ok({ task: archived, archived: true })
      return failure('unknown-task', 'no task with id ' + String(id))
    }
    const now = clock()
    const readView = readViewOf(projectPath, read.board)
    return ok({ task: buildTaskDetail(read.board, task, now, readView) })
  }

  /**
   * Paged/summarized task list for the panel: server-side filter + search, summary
   * fields only, cursor = "<updatedAt>|<id>" (descending). The client no longer
   * needs the whole board to search.
   */
  async function taskList(projectPath, query) {
    projectPath = resolve(projectPath)
    const q = query === undefined || query === null ? {} : query
    const now = clock()
    if (q.archived === true || q.archived === '1' || q.archived === 1) {
      // The archive view: the same paging/search shape as the board list, over
      // the archived cards only (they are all done). T-242: the archive file is
      // the source; a legacy per-year archive is still read, never written.
      const archivedRead = await readArchivedCards(projectPath, now)
      if (archivedRead.ok !== true) return archivedRead
      const all = archivedRead.tasks.map((task) => Object.assign({}, task, { archived: true }))
      // The archived set is its own dependency graph: two archived cards can
      // depend on each other, so the page's cards must not read as 'broken'.
      const archivedBoard = { tasks: all, archivedDone: archivedIndexRows(all, now) }
      const needle = typeof q.q === 'string' ? q.q.trim().toLowerCase() : ''
      const status = typeof q.status === 'string' && q.status !== '' ? q.status : null
      const limit = Number.isFinite(q.limit) ? Math.max(1, Math.min(200, Math.floor(q.limit))) : 50
      let rows = all
        .filter((task) => (status === null ? true : task.status === status))
        .filter((task) => {
          if (needle === '') return true
          return [task.id, task.title, task.spec, task.acceptance].join('\n').toLowerCase().indexOf(needle) >= 0
        })
        .sort((left, right) => {
          const byTime = String(right.updatedAt).localeCompare(String(left.updatedAt))
          return byTime !== 0 ? byTime : String(right.id).localeCompare(String(left.id))
        })
      const cursor = typeof q.cursor === 'string' && q.cursor !== '' ? q.cursor : null
      if (cursor !== null) {
        const at = cursor.indexOf('|')
        const cursorTime = at < 0 ? cursor : cursor.slice(0, at)
        const cursorId = at < 0 ? '' : cursor.slice(at + 1)
        rows = rows.filter((task) => String(task.updatedAt) < cursorTime || (String(task.updatedAt) === cursorTime && String(task.id) < cursorId))
      }
      const page = rows.slice(0, limit)
      const last = page.length === 0 ? null : page[page.length - 1]
      return ok({
        tasks: page.map((task) => summaryOf(archivedBoard, task, now)),
        nextCursor: rows.length > limit && last !== null ? String(last.updatedAt) + '|' + String(last.id) : null,
        count: page.length,
        archived: true,
      })
    }
    const read = await readBoardOrFail(projectPath)
    if (read.failed !== undefined) return read.failed
    const status = typeof q.status === 'string' && q.status !== '' ? q.status : null
    const needle = typeof q.q === 'string' ? q.q.trim().toLowerCase() : ''
    const limit = Number.isFinite(q.limit) ? Math.max(1, Math.min(200, Math.floor(q.limit))) : 50
    let rows = read.board.tasks
      .filter((task) => (status === null ? true : task.status === status))
      .filter((task) => {
        if (needle === '') return true
        const haystack = [task.id, task.title, task.spec, task.acceptance].join('\n').toLowerCase()
        return haystack.indexOf(needle) >= 0
      })
      .sort((left, right) => {
        const byTime = String(right.updatedAt).localeCompare(String(left.updatedAt))
        return byTime !== 0 ? byTime : String(right.id).localeCompare(String(left.id))
      })
    const cursor = typeof q.cursor === 'string' && q.cursor !== '' ? q.cursor : null
    if (cursor !== null) {
      const at = cursor.indexOf('|')
      const cursorTime = at < 0 ? cursor : cursor.slice(0, at)
      const cursorId = at < 0 ? '' : cursor.slice(at + 1)
      rows = rows.filter((task) => {
        const time = String(task.updatedAt)
        return time < cursorTime || (time === cursorTime && String(task.id) < cursorId)
      })
    }
    const page = rows.slice(0, limit)
    const last = page.length === 0 ? null : page[page.length - 1]
    const nextCursor = rows.length > limit && last !== null ? String(last.updatedAt) + '|' + String(last.id) : null
    const readView = readViewOf(projectPath, read.board)
    return ok({ tasks: page.map((task) => buildTaskSummary(read.board, task, now, readView)), nextCursor: nextCursor, count: page.length })
  }

  /**
   * T-300: the project's VERSION ledger as its own read-only answer.
   *
   * One request describes ONE project: versions are project working state, never
   * session state, so the route resolves the project with the same rules as
   * /state, /meta and /list and this function only reads it.
   *
   * NAMING: the file's top-level `version` is the FILE schema version, so a
   * version record's own number stays `number` on the wire (T-300's contract) — one
   * answer never uses the word "version" for two different things.
   *
   * NOTHING here writes. readVersionStore refuses a corrupt, oversized or
   * future-schema file as a typed code and leaves every byte alone; the board is
   * only READ, to cross-check scopeTaskIds. `unknownTaskIds` is derived per
   * answer and never stored; when the board itself cannot be read it is null
   * ("not judged") rather than claiming every scoped card is gone — versions.json
   * and tasks.json fail independently, and a broken board must not blank the
   * version page.
   */
  async function versions(projectPath, options) {
    const opts = options === undefined || options === null ? {} : options
    projectPath = resolve(projectPath)
    const read = await readVersionStore({ fs: ctx.fs }, { projectPath: projectPath, now: clock() })
    if (read.ok !== true) return read
    const projectRef = projectRefOf(projectPath)
    const boardRead = await readBoardOrFail(projectPath)
    const knownTaskIds = boardRead.failed === undefined ? new Set(boardRead.board.tasks.map((task) => task.id)) : null
    // The page's four columns are counted HERE so the client computes nothing:
    // planned / frozen / released versions, then the dev column's branches.
    const counts = {}
    for (const state of VERSION_STATES) counts[state] = 0
    counts.branchesActive = 0
    counts.branchesMerged = 0
    const versionRows = read.versions.map((record) => {
      counts[record.status] += 1
      return {
        number: record.number,
        status: record.status,
        // A planned version binds scope, never code: the normaliser already
        // refuses a planned row that carries a commit.
        commit: record.commit,
        targetDate: record.targetDate,
        scope: record.scope,
        scopeTaskIds: record.scopeTaskIds,
        unknownTaskIds: knownTaskIds === null ? null : record.scopeTaskIds.filter((id) => knownTaskIds.has(id) !== true),
        tag: record.tag,
        releasedAt: record.releasedAt,
        createdAt: record.createdAt,
        updatedAt: record.updatedAt,
        createdBy: record.createdBy,
      }
    })
    const branchRows = read.branches.map((record) => {
      if (record.status === 'merged') counts.branchesMerged += 1
      else counts.branchesActive += 1
      return {
        name: record.name,
        fromCommit: record.fromCommit,
        targetVersion: record.targetVersion,
        status: record.status,
        mergedInto: record.mergedInto,
        mergedAt: record.mergedAt,
        createdAt: record.createdAt,
        updatedAt: record.updatedAt,
      }
    })
    return ok({
      project: projectPath,
      projectId: projectRef.id,
      projectRoot: projectRef.root,
      resolvedFrom: typeof opts.resolvedFrom === 'string' ? opts.resolvedFrom : null,
      // The FILE schema version. (readVersionStore's own `version` is the fs CAS
      // token; the schema version lives on the store.)
      version: read.store.version,
      revision: read.revision,
      existed: read.existed === true,
      counts: counts,
      versions: versionRows,
      branches: branchRows,
      // A skipped row is a READ repair reported per request; structural damage is
      // the typed failure above instead.
      skipped: read.skipped,
      serverTime: new Date(clock()).toISOString(),
    })
  }

  /** How many cards one board page carries, and the hard cap a caller may ask for. */
  const BOARD_PAGE_DEFAULT = 50
  const BOARD_PAGE_MAX = 200

  function boardPageLimitOf(value) {
    const number = Number(value)
    if (!Number.isFinite(number)) return BOARD_PAGE_DEFAULT
    return Math.max(1, Math.min(BOARD_PAGE_MAX, Math.floor(number)))
  }

  function boardRankOf(task) {
    const rank = STATUS_RANK[task === null || task === undefined ? undefined : task.status]
    return Number.isFinite(rank) ? rank : Object.keys(STATUS_RANK).length
  }

  /** The board lane's own order: status rank, then id. */
  function boardOrderOf(board) {
    return board.tasks
      .slice()
      .sort((left, right) => {
        const rank = boardRankOf(left) - boardRankOf(right)
        return rank !== 0 ? rank : String(left.id).localeCompare(String(right.id))
      })
  }

  /** One opaque cursor is "<statusRank>|<id>"; anything unreadable restarts the page. */
  function boardPageCursorOf(value) {
    if (typeof value !== 'string' || value.trim() === '') return null
    const at = value.indexOf('|')
    if (at < 0) return null
    const rank = Number(value.slice(0, at))
    const id = value.slice(at + 1)
    if (!Number.isFinite(rank) || id === '') return null
    return { rank: rank, id: id }
  }

  /**
   * T-231: ONE board read for an agent caller — the first page of TaskSummary
   * cards plus the board facts a reader needs to page and to route.
   *
   * The tool board used to answer the FULL snapshot (detail cards + host
   * inventory): 4.85 MB for a 221-card project (T-229), 43x the light first paint.
   * A reader that pages the board asks for this instead; `view:'full'` on the
   * action stays as the explicit diagnostic escape hatch.
   *
   * The cards are the SAME TaskSummary the panel, /list and the tool list get
   * (read-model.mjs), projected with the SAME per-request view this read builds,
   * so a card cannot have two shapes again. The page order is the board lane's
   * (status rank, then id) and the cursor names the last card of the page.
   */
  async function boardPage(projectPath, options) {
    const o = options === undefined || options === null ? {} : options
    projectPath = resolve(projectPath)
    const read = await readBoardOrFail(projectPath)
    if (read.failed !== undefined) return read.failed
    const board = read.board
    const now = clock()
    // Same hygiene as the snapshot read: a lock whose card moved on is dropped
    // before the view can report it as a wait reason.
    state.sweepLocks()
    reconcileLocks(board)
    const readView = readViewOf(projectPath, board)
    const limit = boardPageLimitOf(o.limit)
    const cursor = boardPageCursorOf(o.cursor)
    const ordered = boardOrderOf(board)
    const after =
      cursor === null
        ? ordered
        : ordered.filter((task) => {
            const rank = boardRankOf(task)
            // Same comparator the page order uses, so a cursor can never split
            // an ordering the sort would produce differently.
            return rank > cursor.rank || (rank === cursor.rank && String(task.id).localeCompare(cursor.id) > 0)
          })
    const page = after.slice(0, limit)
    const last = page.length === 0 ? null : page[page.length - 1]
    const nextCursor = after.length > limit && last !== null ? String(boardRankOf(last)) + '|' + String(last.id) : null
    // The cards and the counters come from the SAME board-summary projection the
    // frozen read model defines (one builder; this page is just a slice of it).
    const summaryPage = buildBoardSummary(board, now, readView, page)
    const ref = projectRefOf(projectPath)
    return ok({
      project: projectPath,
      projectId: ref.id,
      projectRoot: ref.root,
      worktreeRoot: worktreeRootOf(board),
      // The view is NAMED: a reader that expected detail can tell it got a page.
      view: 'summary',
      version: board.version,
      seq: board.seq,
      updatedAt: board.updatedAt,
      counts: summaryPage.counts,
      total: board.tasks.length,
      count: page.length,
      limit: limit,
      nextCursor: nextCursor,
      tasks: summaryPage.tasks,
      // The board-level facts the queue/header render; all small and bounded.
      dispatch: board.dispatch,
      locks: locks.view(state.memory.locks, board, now),
    })
  }

  /**
   * T-238: when a heartbeat is worth a board write.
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

  // T-238: one renewal per (project, owner) at a time. A second call that arrives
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
      const renewed = locks.renewTask(state.memory.locks, task.id, now, TASK_LEASE_MS)
      if (renewed.ok === true) state.memory.locks = renewed.locks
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
    // T-201: a merge-* block is repaired by its implementer through refreshMerge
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
   * T-231: remember what one action call wrote, for the success envelope.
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
   * T-231: one WRITE answer carries what changed, not the board.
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
    reconcileLocks(applied.board)
    // T-231: the envelope's seq/affected come from the write that just landed.
    recordWrite(context, applied.board, applied.events)
    if (scheduler !== null) void scheduler.kick(projectPath)
    return ok({ board: applied.board, events: applied.events })
  }

  async function writeTask(projectPath, id, mutator, context) {
    const adoptedBy = sessionIdOf(context)
    const adopting = function (board) {
      const outcome = mutator(board)
      if (outcome === null || outcome === undefined || outcome.ok !== true || adoptedBy === null) return outcome
      // T-107: a pre-T-97 card has no ownerSession. The first session that writes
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

  // ── T-196: action preflight decisions ─────────────────────────────────────
  // Every Agent-initiated create/start/reopen/delete/cancel asks the human first
  // through the durable DecisionRequest store (T-195). The panel (role 'user') IS
  // the human, so its own calls run straight through; an Agent's call writes the
  // pending question and answers immediately with the decision view. When the
  // human answers — or the deadline passes and the default is safe — the host
  // executes the STORED action in one step and sends the outcome back to the
  // asking Agent as a message.
  const ACTION_DECISION_GATED = ['create', 'start', 'reopen', 'delete', 'cancel']
  const ACTION_DECISION_TIMEOUT_MS = { create: 120000, start: 300000, reopen: 120000, delete: 120000, cancel: 120000 }
  // T-198: which policy event each gated action belongs to, and which option
  // means "let the action run". In notify/silent mode the host applies the
  // configured default: the proceed option runs the action, anything else
  // declines it — a policy is never allowed to turn a decline into a deletion.
  const ACTION_DECISION_EVENTS = { create: 'create', start: 'dispatch', reopen: 'reopen', delete: 'delete', cancel: 'cancel' }
  const ACTION_DECISION_PROCEED = { create: 'create', start: 'approve', reopen: 'reopen', delete: 'delete', cancel: 'confirm' }
  const ACTION_DECISION_LABELS = { create: '创建任务', start: '派发批准', reopen: '重新打开', delete: '删除任务', cancel: '取消任务' }
  const ACTION_DECISION_TREE_LIMIT = 40

  /**
   * Every LIVE card that (transitively) depends on `id`, in DFS order.
   *
   * Closed (done/cancelled) dependents are excluded: they are not "affected" by
   * a cancel, and listing them in a purge would suggest deleting history. Note
   * that model.deleteTask still unlinks them; that pre-existing behaviour is
   * outside this panel's impact count on purpose.
   */
  function decisionDownstreamOf(board, id) {
    const rows = []
    const seen = new Set([String(id)])
    const childrenOf = (parentId) =>
      board.tasks.filter((task) => {
        if (CLOSED_STATUSES.indexOf(task.status) >= 0) return false
        if (!Array.isArray(task.dependsOn)) return false
        if (seen.has(String(task.id))) return false
        return task.dependsOn.map((dependency) => String(dependency)).indexOf(String(parentId)) >= 0
      })
    const walk = (parentId, prefix, depth) => {
      const children = childrenOf(parentId)
      children.forEach((task, index) => {
        const last = index === children.length - 1
        seen.add(String(task.id))
        rows.push({
          id: String(task.id),
          title: typeof task.title === 'string' ? task.title : '',
          status: typeof task.status === 'string' ? task.status : '',
          depth: depth,
          line: prefix + (last ? '└─ ' : '├─ ') + String(task.id),
        })
        walk(task.id, prefix + (last ? '   ' : '│  '), depth + 1)
      })
    }
    walk(String(id), '', 0)
    return rows
  }

  /** The packet's dependency tree, or "无". */
  function decisionTreeText(id, rows) {
    if (rows.length === 0) return '无'
    const lines = [String(id)]
    for (const row of rows.slice(0, ACTION_DECISION_TREE_LIMIT)) lines.push(row.line)
    if (rows.length > ACTION_DECISION_TREE_LIMIT) lines.push('…（还有 ' + String(rows.length - ACTION_DECISION_TREE_LIMIT) + ' 张）')
    return lines.join('\n')
  }

  /** Do two id lists name exactly the same card set? (order-insensitive) */
  function sameDecisionIds(left, right) {
    const a = (Array.isArray(left) ? left : []).map(String).sort()
    const b = (Array.isArray(right) ? right : []).map(String).sort()
    if (a.length !== b.length) return false
    for (let index = 0; index < a.length; index += 1) if (a[index] !== b[index]) return false
    return true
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

  /** Who asked, so the answer can be delivered back to that Session. */
  function decisionRequester(context) {
    const sessionId = sessionIdOf(context)
    const agent = context !== undefined && context !== null && typeof context.agent === 'object' && context.agent !== null ? context.agent : null
    return {
      by: context !== undefined && context !== null && typeof context.by === 'string' && context.by !== '' ? context.by : '@unknown',
      sessionId: sessionId,
      name: agent !== null && typeof agent.name === 'string' && agent.name !== '' ? agent.name : null,
    }
  }

  function decisionNoteOf(source) {
    return source !== undefined && source !== null && typeof source.note === 'string' && source.note.trim() !== '' ? source.note.trim() : null
  }

  /**
   * T-196 review: the decision PAYLOAD is capped at 8 KB, but a card's spec and
   * acceptance are legitimately much larger. The gated action's input therefore
   * lives in a content-addressed file beside the board
   * (.agents/decision-inputs/<sha256>.json) and the decision payload carries the
   * compact reference. Content addressing makes retries reuse one file.
   */
  const DECISION_INPUT_DIR = '.agents/decision-inputs'
  const DECISION_INPUT_REF = /^\.agents\/decision-inputs\/[a-f0-9]{32}\.json$/

  function decisionInputHash(text) {
    return createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 32)
  }

  /** Clip one DISPLAY field so a huge card cannot overflow the 4000-char body. */
  function decisionClip(value, limit) {
    const text = typeof value === 'string' ? value.trim() : ''
    if (text === '') return ''
    return text.length <= limit ? text : text.slice(0, limit) + '…'
  }

  /** Persist an action input and return its project-relative reference. */
  async function writeDecisionInput(projectPath, input) {
    const text = JSON.stringify(input === undefined || input === null ? {} : input)
    const hash = decisionInputHash(text)
    const ref = DECISION_INPUT_DIR + '/' + hash + '.json'
    const targetPath = join(projectPath, '.agents', 'decision-inputs', hash + '.json')
    try {
      if (ensureDir !== null) await Promise.resolve(ensureDir(join(projectPath, '.agents', 'decision-inputs')))
      const target = await ctx.fs.resolve(targetPath, { cwd: projectPath })
      const existing = await ctx.fs.stat(target)
      if (existing !== undefined) return { ok: true, ref: ref, hash: hash, bytes: Buffer.byteLength(text, 'utf8') }
      try {
        await ctx.fs.writeText(target, text + '\n', { kind: 'createIfAbsent' }, undefined, writePolicyFor(projectPath))
      } catch (error) {
        // A concurrent identical write (same content-addressed name) is a win.
        const raced = await ctx.fs.stat(target)
        if (raced === undefined) return failure('decision-input-unwritable', 'could not store the decision input: ' + messageOf(error))
      }
      return { ok: true, ref: ref, hash: hash, bytes: Buffer.byteLength(text, 'utf8') }
    } catch (error) {
      return failure('decision-input-unwritable', 'could not store the decision input: ' + messageOf(error))
    }
  }

  /** Read one stored action input back by reference (validated, no traversal). */
  async function readDecisionInput(projectPath, ref) {
    if (typeof ref !== 'string' || DECISION_INPUT_REF.test(ref) !== true) {
      return failure('decision-input-invalid', 'the decision input reference ' + JSON.stringify(ref) + ' is not a stored decision input')
    }
    try {
      const target = await ctx.fs.resolve(join(projectPath, ref), { cwd: projectPath })
      const info = await ctx.fs.stat(target)
      if (info === undefined) return failure('decision-input-missing', 'the stored decision input ' + ref + ' is gone; ask again')
      const text = await ctx.fs.readText(target)
      const parsed = JSON.parse(text)
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return failure('decision-input-invalid', 'the stored decision input is not an object')
      return { ok: true, input: parsed }
    } catch (error) {
      return failure('decision-input-unreadable', 'the stored decision input ' + ref + ' could not be read: ' + messageOf(error))
    }
  }

  /** The input a stored ACTION decision executes with (legacy inline or ref). */
  async function decisionInputOf(projectPath, payload) {
    if (payload === null || payload === undefined) return failure('decision-input-missing', 'the decision carries no action input')
    if (payload.input !== undefined && payload.input !== null) return { ok: true, input: payload.input }
    if (typeof payload.inputRef === 'string' && payload.inputRef !== '') return await readDecisionInput(projectPath, payload.inputRef)
    return failure('decision-input-missing', 'the decision carries no action input')
  }

  /**
   * Validate the action against the live board and build its question. A null
   * plan means "nothing to ask" (a running dispatcher). A refusal is returned
   * BEFORE the question, so the human is never asked to confirm the impossible.
   */
  async function planActionDecision(action, source, context, projectPath, board, now) {
    if (action === 'create') {
      const built = taskInput(projectPath, source)
      if (built.ok !== true) return built
      if (built.input.target !== undefined) {
        const checked = await checkTarget(projectPath, built.input.target)
        if (checked.ok !== true) return checked
        built.input.target = checked.target
      }
      // Preview on the live board WITHOUT writing it: the copy shows the id the
      // create would allocate, and an invalid create refuses before asking.
      const preview = model.createTask(board, built.input, now, context.by)
      if (preview.ok !== true) return preview
      const task = preview.task
      const inputText = JSON.stringify(built.input)
      const deps = decisionClip((Array.isArray(task.dependsOn) ? task.dependsOn : []).join(', '), 300)
      const files = decisionClip((Array.isArray(task.writeFiles) ? task.writeFiles : []).join(', '), 300)
      const acceptance = decisionClip(typeof task.acceptance === 'string' ? task.acceptance : '', 600)
      // The body is DISPLAY, so a huge card is clipped here; the full input lives
      // in the content-addressed file (see writeDecisionInput) and is what the
      // answer executes.
      const body = [
        '任务：' + decisionClip(task.title, 160),
        '类型：' + String(task.kind),
        '目标：' + (task.target === null || task.target === undefined ? '默认' : String(task.target)),
        '依赖：' + (deps === '' ? '无' : deps),
        '写入文件：' + (files === '' ? '无' : files),
        '验收：' + (acceptance === '' ? '未填写' : acceptance),
      ].join('\n')
      return {
        ok: true,
        action: action,
        key: 'create:' + decisionInputHash(inputText),
        title: '创建任务 ' + String(task.id) + '？',
        body: body.length > 3900 ? body.slice(0, 3900) + '…' : body,
        options: [
          { id: 'create', label: '创建任务', description: '写入任务板并加入待办队列', default: true },
          { id: 'cancel', label: '取消创建', description: '不写入任务板，向 Agent 返回修改建议' },
        ],
        defaultOption: 'create',
        highRisk: false,
        taskId: null,
        previewId: String(task.id),
        payload: { input: built.input, previewId: String(task.id) },
      }
    }

    if (action === 'start') {
      // A running dispatcher answers alreadyRunning; there is nothing to ask.
      if (board.dispatch.state === 'running') return null
      // Do not ask the human to approve a dispatch the readiness gate would
      // refuse: the same preflight runs here, BEFORE the question exists.
      const unavailable = await preflightRefusal(projectPath, { sessionId: sessionIdOf(context) })
      if (unavailable !== null) return unavailable
      const running = board.tasks.filter((task) => task.status === 'running').length
      const max = Number.isFinite(board.dispatch.maxConcurrent) ? board.dispatch.maxConcurrent : 0
      const ready = model.readyTasks(board)
      const readyIds = ready.slice(0, 20).map((task) => String(task.id))
      const scope = ready.length === 1 ? String(ready[0].id) : ready.length === 0 ? '待办队列' : String(ready.length) + ' 张卡'
      return {
        ok: true,
        action: action,
        key: 'start',
        title: '派发 ' + scope + '？',
        body: '任务已就绪，等待批准。\n当前并发：' + String(running) + '/' + String(max) + '\n待执行：' + (readyIds.length === 0 ? '无' : readyIds.join(', ')),
        options: [
          { id: 'approve', label: '批准派发', description: '按当前并发立刻开始派发' },
          { id: 'hold', label: '暂不派发', description: '保持待办，稍后决定', default: true },
          { id: 'withdraw', label: '取消申请', description: '撤回这次派发申请' },
        ],
        defaultOption: 'hold',
        highRisk: false,
        taskId: null,
        payload: {},
      }
    }

    const id = String(source === undefined || source === null || source.id === undefined || source.id === null ? '' : source.id).trim()
    if (id === '') return failure('missing-id', action + ' needs a task id')
    const task = model.findTask(board, id)
    if (task === undefined) return failure('unknown-task', 'no task with id ' + id)
    const note = decisionNoteOf(source)

    if (action === 'reopen') {
      // Pure validation on the live board: only done/cancelled/blocked cards are
      // reopened, so an impossible reopen never becomes a question.
      const validated = model.reopenTask(board, id, now, context.by, note === null ? undefined : note)
      if (validated.ok !== true) return validated
      return {
        ok: true,
        action: action,
        key: 'reopen:' + id,
        title: '重新打开 ' + id + '？',
        body: '当前状态：' + String(task.status) + '。重新打开会回到待办、清空 review/test 现场并由 scheduler 重新派发',
        // Default: 重新打开 — packet §3.6 is the ruling; the §5 summary table's
        // 保持关闭 entry was stale and is being corrected. The decision policy
        // can still override this default per event.
        options: [
          { id: 'reopen', label: '重新打开', description: '回到待办，清空 review/test 后重新派发', default: true },
          { id: 'keep', label: '保持关闭', description: '不改动这张卡' },
        ],
        defaultOption: 'reopen',
        highRisk: false,
        taskId: id,
        payload: { input: note === null ? {} : { note: note } },
      }
    }

    if (action === 'delete') {
      // force:true is the "the card exists and is not running" proof; the
      // dependency question is what the panel is FOR, not a refusal.
      const validated = model.deleteTask(board, id, now, context.by, { force: true })
      if (validated.ok !== true) return validated
      const rows = decisionDownstreamOf(board, id)
      return {
        ok: true,
        action: action,
        key: 'delete:' + id,
        title: '删除 ' + id + '？',
        body: ['任务：' + String(task.title), '状态：' + String(task.status), '被依赖：' + String(rows.length) + ' 张卡', '下游：', decisionTreeText(id, rows)].join('\n'),
        options: [
          { id: 'keep', label: '保留', description: '不做任何改动', default: true },
          // T-198 fixed guard: a timeout NEVER deletes. `auto:false` is independent
          // of `danger` (which also asks for the DELETE word when downstream
          // cards exist), so even a policy default could not auto-delete.
          { id: 'delete', label: '删除', description: '从任务板移除；下游卡的依赖会被解除', danger: rows.length > 0, auto: false },
        ],
        defaultOption: 'keep',
        highRisk: rows.length > 0,
        taskId: id,
        payload: {
          input: { force: true },
          downstream: rows.map((row) => ({ id: row.id, title: row.title, status: row.status })),
        },
      }
    }

    if (action === 'cancel') {
      const validated = model.cancelTask(board, id, now, context.by, note === null ? undefined : note)
      if (validated.ok !== true) return validated
      const rows = decisionDownstreamOf(board, id)
      const body =
        '当前状态：' + String(task.status) + '。取消后终止当前 worker/reviewer/tester，下游 ' + String(rows.length) + ' 张卡进入阻塞/需重新评估' +
        (rows.length === 0 ? '' : '\n下游：\n' + decisionTreeText(id, rows))
      return {
        ok: true,
        action: action,
        key: 'cancel:' + id,
        title: '取消 ' + id + '？',
        body: body,
        options: [
          { id: 'return', label: '返回', description: '保留这张卡继续工作', default: true },
          { id: 'confirm', label: '确认取消', description: '任务进入取消终态' },
        ],
        defaultOption: 'return',
        highRisk: false,
        taskId: id,
        payload: {
          input: note === null ? {} : { note: note },
          downstream: rows.map((row) => ({ id: row.id, title: row.title, status: row.status })),
        },
      }
    }

    return null
  }

  /** One pending question per (action, target): a retry returns the same request. */
  async function requestActionDecision(projectPath, plan, context, board) {
    const pending = await decisionStore.pending(projectPath)
    if (pending.ok !== true) return pending
    const existing = pending.pending.filter((decision) => {
      const payload = decision.payload
      return payload !== null && payload !== undefined && payload.action === plan.action && payload.key === plan.key
    })[0]
    if (existing !== undefined) return { ok: true, decision: withDecisionPolicy(existing), created: false }
    // A create preview cannot write the board, so two pending creates would both
    // predict T-<seq>. Count the ones already queued so the panel shows two
    // distinct ids; the real id is still allocated at execution time.
    if (plan.action === 'create' && plan.previewId !== undefined && pending.pending.length > 0) {
      const queued = pending.pending.filter((decision) => decision.payload !== null && decision.payload !== undefined && decision.payload.action === 'create').length
      if (queued > 0 && board !== undefined && board !== null && Number.isFinite(board.seq)) {
        plan.title = '创建任务 T-' + String(board.seq + queued) + '？'
      }
    }
    const payload = Object.assign(
      {
        action: plan.action,
        key: plan.key,
        // The executor addresses the card through the payload; the request's
        // own taskId is only the panel's subtitle/shortcut.
        taskId: plan.taskId === null || plan.taskId === undefined ? null : String(plan.taskId),
        requester: decisionRequester(context),
      },
      plan.payload,
    )
    // The create input (spec/acceptance/verify/...) is far larger than a payload
    // may be; store it beside the board and keep a compact reference instead.
    if (plan.action === 'create') {
      const stored = await writeDecisionInput(projectPath, payload.input)
      if (stored.ok !== true) return stored
      delete payload.input
      payload.inputRef = stored.ref
      payload.inputBytes = stored.bytes
    }
    const requested = await decisionStore.request(
      projectPath,
      {
        eventKey: plan.action === 'start' ? 'dispatch' : plan.action,
        taskId: plan.taskId === null || plan.taskId === undefined ? null : String(plan.taskId),
        eventLabel: ACTION_DECISION_LABELS[plan.action] || plan.action,
        title: plan.title,
        body: plan.body,
        options: plan.options,
        defaultOption: plan.defaultOption,
        highRisk: plan.highRisk === true,
        timeoutMs: Number.isFinite(plan.timeoutMs) ? plan.timeoutMs : ACTION_DECISION_TIMEOUT_MS[plan.action],
        payload: payload,
      },
      { by: context.by },
    )
    if (requested.ok !== true) return requested
    return { ok: true, decision: withDecisionPolicy(requested.decision), created: requested.created === true }
  }

  /**
   * The gate. Returns null when the action may run (panel calls, or a start with
   * a running dispatcher), the plan's validation refusal, or the answer that
   * carries the pending DecisionRequest. start keeps its historical
   * 'needs-consent' code so existing sessions keep handling it as "wait".
   */
  /**
   * T-198: apply the configured default WITHOUT a modal (notify/silent).
   * Returns null when the action may run, or a typed \`policy-default\` refusal
   * when the configured default declines it. A destructive option is never a
   * policy default (the schema refuses it) and a fixed-ask event never gets here.
   */
  async function policyActionDefault(action, plan, policy, eventKey) {
    const options = Array.isArray(plan.options) ? plan.options : []
    const configured = options.filter((option) => option.id === policy.defaultOption)[0]
    const fallback = options.filter((option) => option.id === plan.defaultOption)[0]
    const chosen = configured !== undefined && configured.danger !== true && configured.auto !== false ? configured : fallback
    const optionId = chosen === undefined ? String(policy.defaultOption) : chosen.id
    const label = chosen === undefined ? String(policy.defaultOption) : chosen.label
    const proceed = ACTION_DECISION_PROCEED[action] === optionId
    const taskId = plan.taskId === null || plan.taskId === undefined ? null : String(plan.taskId)
    // notify writes a policy notice; silent writes the AUDIT row only. Both are
    // truthful records of what the host did without asking.
    if (policy.mode === 'notify' || policy.mode === 'silent') {
      emitActivity(
        null,
        policy.mode === 'notify' ? 'decision-policy' : 'decision-audit',
        '按策略自动处置（' + eventKey + ' / ' + policy.mode + '）：' + label + (proceed === true ? '；已执行' : '；未执行'),
        taskId,
        'host',
      )
    }
    if (proceed === true) return null
    const refusal = failure(
      'policy-default',
      '决策策略（' + eventKey + '）按默认选项「' + label + '」自动处置，本次 ' + action + ' 未执行。Ask the user to change it in 关键决策设置 if it should run.',
    )
    refusal.policy = { event: eventKey, mode: policy.mode, option: optionId }
    return refusal
  }

  /**
   * T-207: the ONE explicit "this action is waiting for the user" contract.
   *
   * create/start/reopen/delete/cancel are questions first. The asking Agent must
   * never have to guess from an opaque error or an empty object: the answer names
   * the pending decision, says the caller must STOP and wait, and marks itself
   * not-retryable. `start` keeps its historical `needs-consent` code (existing
   * sessions already handle it as "wait"), while `status` is the same
   * `needs-decision` for all five actions.
   */
  function decisionWaitFailure(action, decision, extra) {
    const view = withDecisionPolicy(decision)
    const decisionId = view !== null && view !== undefined && view.id !== undefined && view.id !== null ? String(view.id) : null
    const code = action === 'start' ? 'needs-consent' : 'needs-decision'
    const label = view !== null && view !== undefined && typeof view.title === 'string' && view.title !== '' ? view.title : String(action)
    const message =
      'Waiting for the user: decision ' + String(decisionId) + ' "' + label + '" is pending in the task center panel. ' +
      'Do not retry this ' + String(action) + '; a repeat returns this SAME pending decision and never creates a second card or decision. ' +
      'The host executes the answer and sends you the result as a message.'
    const next = {
      code: 'await-decision',
      action: action,
      decisionId: decisionId,
      waitForUser: true,
      retryable: false,
      message: 'Stop and wait for the user to answer decision ' + String(decisionId) + ' in the task center panel.',
    }
    return failure(
      code,
      message,
      Object.assign(
        {
          status: 'needs-decision',
          waitForUser: true,
          retryable: false,
          decisionId: decisionId,
          decision: view,
          decisions: view === null || view === undefined ? [] : [view],
          next: next,
        },
        extra === undefined ? {} : extra,
      ),
    )
  }

  async function actionDecisionGate(action, source, context, projectPath, now) {
    if (ACTION_DECISION_GATED.indexOf(action) < 0) return null
    if (context === undefined || context === null || context.role !== 'agent') return null
    const read = await readBoardOrFail(projectPath)
    if (read.failed !== undefined) return read.failed
    const plan = await planActionDecision(action, source, context, projectPath, read.board, now)
    if (plan === null) return null
    if (plan.ok !== true) return plan
    // T-198: the event policy decides whether this action asks at all, and which
    // default/timeout the question carries.
    const eventKey = ACTION_DECISION_EVENTS[action]
    const policy = eventKey === undefined ? undefined : await effectiveDecisionEvent(projectPath, eventKey)
    if (policy !== undefined && policy.mode !== 'ask') {
      return await policyActionDefault(action, plan, policy, eventKey)
    }
    if (policy !== undefined) {
      if (Array.isArray(plan.options) && plan.options.some((option) => option.id === policy.defaultOption)) plan.defaultOption = policy.defaultOption
      if (Number.isFinite(policy.timeoutSeconds)) plan.timeoutMs = policy.timeoutSeconds * 1000
    }
    const requested = await requestActionDecision(projectPath, plan, context, read.board)
    if (requested.ok !== true) return requested
    const extra = {}
    if (action === 'start') {
      const decision = requested.decision
      extra.request = { id: decision.id, by: decision.createdBy, at: decision.createdAt, note: 'start needs the approval of the user' }
    }
    return decisionWaitFailure(action, requested.decision, extra)
  }

  function decisionOutcomeCode(outcome) {
    if (outcome === null || outcome === undefined) return null
    if (outcome.ok === true) return null
    return typeof outcome.code === 'string' ? outcome.code : 'failed'
  }

  function decisionOutcomeMessage(outcome) {
    if (outcome === null || outcome === undefined || outcome.ok === true) return null
    return typeof outcome.message === 'string' ? outcome.message : null
  }

  /** Deliver one execution outcome to the Agent that asked, in its own Session. */
  async function deliverDecisionResult(decision, payload, text) {
    if (typeof text !== 'string' || text === '') return false
    const requester = payload !== null && payload !== undefined && payload.requester !== null && payload.requester !== undefined ? payload.requester : null
    const sessionId = requester !== null && typeof requester.sessionId === 'string' && requester.sessionId !== '' ? requester.sessionId : null
    if (sessionId === null) return false
    return await notifyAgent(null, sessionId, text)
  }

  /**
   * The second stage: the destructive dependency-tree confirmation.
   *
   * The question is recomputed from the LIVE board every time. A pending
   * question is reused ONLY while it still names exactly this tree; a stale one
   * is cancelled (host-side) so a human can never confirm a tree that no longer
   * exists — the purge re-checks the id set anyway, but two competing bodies in
   * the queue would be its own hazard.
   */
  async function requestDeleteTreeDecision(projectPath, payload, by) {
    const id = typeof payload.taskId === 'string' && payload.taskId !== '' ? payload.taskId : ''
    const read = await readBoardOrFail(projectPath)
    if (read.failed !== undefined) return read.failed
    if (id !== '' && model.findTask(read.board, id) === undefined) return failure('unknown-task', 'no task with id ' + id)
    const rows = id === '' ? [] : decisionDownstreamOf(read.board, id)
    const ids = id === '' ? [] : [id].concat(rows.map((row) => row.id))
    const total = ids.length
    const requester = payload.requester === null || payload.requester === undefined ? null : payload.requester
    const pending = await decisionStore.pending(projectPath)
    if (pending.ok !== true) return pending
    for (const decision of pending.pending) {
      const body = decision.payload
      if (body === null || body === undefined || body.action !== 'delete-tree' || String(body.taskId) !== String(id)) continue
      if (sameDecisionIds(body.ids, ids) && body.total === total) return { ok: true, decision: withDecisionPolicy(decision), created: false }
      await decisionStore.cancel(projectPath, { id: decision.id, note: 'the dependency tree changed; superseded by a fresh confirmation' }, { by: by })
    }
    const requested = await decisionStore.request(
      projectPath,
      {
        eventKey: 'delete-tree',
        taskId: id === '' ? null : id,
        eventLabel: '删除依赖树',
        title: '确认删除依赖树？',
        body: '将永久删除本卡及所有链式下游，共 ' + String(total) + ' 张：\n\n' + decisionTreeText(id, rows) + '\n\n该操作不可恢复。',
        options: [
          { id: 'return', label: '返回', description: '不做任何删除', default: true },
          { id: 'purge', label: '永久删除 ' + String(total) + ' 张卡', description: '本卡与全部链式下游，不可恢复', danger: true },
        ],
        defaultOption: 'return',
        highRisk: true,
        timeoutMs: ACTION_DECISION_TIMEOUT_MS.delete,
        payload: {
          action: 'delete-tree',
          key: 'delete-tree:' + id,
          taskId: id,
          total: total,
          ids: ids,
          requester: requester,
        },
      },
      { by: by },
    )
    if (requested.ok !== true) return requested
    return { ok: true, decision: withDecisionPolicy(requested.decision), created: requested.created === true }
  }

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
      const released = locks.releaseTask(state.memory.locks, id)
      if (released.ok === true) state.memory.locks = released.locks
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
      const released = locks.releaseTask(state.memory.locks, id)
      if (released.ok === true) state.memory.locks = released.locks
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
      // T-197: a dev/review/test timeout answer. The scheduler owns the budget;
      // the API owns the host actions (replace/cancel/block/retry).
      // T-198: the question carries the event policy it was asked under. An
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
      // T-202: the owner-facing "you must rebase" ticket. Acknowledging keeps the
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
    // T-221: bounded. This read is O(tree) and a hung catalog used to hold the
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
          // T-259: replacing the tester is a NEW delivery generation; a late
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
    // T-223: the round was just reset (deliveredTo null, new round stamp), so the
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
    // T-198: a notify/silent policy applies the default WITHOUT a decision; the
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
   * T-197 event 10: record a recovery and escalate to an ask once the SAME event
   * has failed its auto-recovery limit.
   *
   * T-198: the limit, the escalation and whether the user is told at all come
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
   * T-198: the scheduler's event-10 recovery (worker lost / host restart), routed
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

  /**
   * T-198: apply one stage timeout's default option for a notify/silent policy —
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

  function taskForContext(board, id, context) {
    const task = model.findTask(board, id)
    if (task === undefined) return failure('unknown-task', 'no task with id ' + String(id))
    const owner = ownerOf(context)
    if (!assigneeMatches(task, owner)) {
      return failure('not-assignee', task.id + ' is assigned to ' + String(task.assignee === null ? 'someone else' : task.assignee.name))
    }
    return { ok: true, task: task }
  }

  // ── investigations (T-131) ────────────────────────────────────────────────

  /** The path of one investigation's full report (the board keeps a bounded copy). */
  function reportPathFor(projectPath, id) {
    return join(projectPath, '.agents', 'reports', String(id) + '.md')
  }

  /**
   * Hashes committed in the scratch checkout that were NOT the base it was created
   * from. A detached scratch cannot reach the target, but an accidental commit is
   * worth recording before the checkout is force-removed.
   */
  async function probeCommitsOf(task) {
    const out = []
    if (task === null || task === undefined) return out
    if (typeof task.worktree !== 'string' || task.worktree === '') return out
    if (typeof task.base !== 'string' || task.base === '') return out
    if (git === null || git === undefined || typeof git.head !== 'function') return out
    try {
      const read = await git.head(task.worktree)
      if (read !== null && read !== undefined && read.ok === true && typeof read.hash === 'string' && read.hash !== '' && read.hash !== task.base) out.push(read.hash)
    } catch (error) {
      // A scratch checkout that is already gone is normal; nothing to record.
    }
    return out
  }

  /**
   * The one cleanup path (shared with the dispatcher's pre-clean): remove the
   * card's current scratch, every earlier <id>-<attempt> and every probe-<id>-*.
   * Best effort: a refusal is a warning, never fatal — the card has already left
   * running.
   */
  async function cleanupInvestigation(projectPath, task) {
    return cleanupInvestigationCheckouts(git, projectPath, task)
  }

  /** Write the FULL report next to the board. The board copy is bounded (64 KB);
   * the file keeps what the investigator sent. A failure is a warning: the report
   * itself is already recorded on the board. */
  async function writeReportFile(projectPath, task, source) {
    const target = reportPathFor(projectPath, task.id)
    // The fs facade does NOT create parent directories. A real host passes
    // ensureDir explicitly (index.mjs), so .agents/reports exists before the first
    // report; without it a nested write fails and the report would silently stay
    // board-only. The directory is created eagerly, before the write.
    const parent = dirname(target)
    if (ensureDir !== null) {
      try {
        await ensureDir(parent)
      } catch (error) {
        return { ok: false, path: target, warning: 'the report is on the board, but creating ' + parent + ' failed: ' + messageOf(error) }
      }
    }
    const lines = []
    lines.push('# ' + String(task.id) + ' — ' + String(task.title))
    lines.push('')
    lines.push('- kind: investigate')
    lines.push('- status: done')
    lines.push('- reported: ' + String(source.reportedAt))
    lines.push('- by: ' + String(source.by) + (source.byName === null || source.byName === undefined ? '' : ' (' + String(source.byName) + ')'))
    lines.push('- project: ' + String(projectPath))
    lines.push('- base: ' + (typeof task.base === 'string' ? task.base : '(unknown)') + ' · target: ' + (typeof task.target === 'string' ? task.target : '(default)'))
    if (typeof task.worktree === 'string' && task.worktree !== '') lines.push('- scratch: ' + task.worktree + ' (removed after this report)')
    lines.push('')
    lines.push('## Summary')
    lines.push('')
    lines.push(String(source.summary))
    lines.push('')
    lines.push('## Body')
    lines.push('')
    lines.push(String(source.body === undefined || source.body === null ? '' : source.body))
    if (Array.isArray(source.evidence) && source.evidence.length > 0) {
      lines.push('')
      lines.push('## Evidence')
      for (const row of source.evidence) {
        lines.push('')
        lines.push('### `' + String(row.command) + '` → exit ' + (row.exitCode === null ? 'n/a' : String(row.exitCode)))
        lines.push('')
        lines.push('~~~~')
        lines.push(String(row.outputTail === undefined || row.outputTail === null ? '' : row.outputTail))
        lines.push('~~~~')
      }
    }
    if (Array.isArray(source.artifacts) && source.artifacts.length > 0) {
      lines.push('')
      lines.push('## Artifacts')
      for (const entry of source.artifacts) lines.push('- ' + String(entry))
    }
    if (Array.isArray(source.probeCommits) && source.probeCommits.length > 0) {
      lines.push('')
      lines.push('## Warning: commits in the scratch checkout')
      lines.push('')
      lines.push('The scratch checkout was detached; these commits were discarded, not merged: ' + source.probeCommits.join(', '))
    }
    const text = lines.join('\n') + '\n'
    try {
      const resolved = await ctx.fs.resolve(target, { cwd: projectPath })
      await ctx.fs.writeText(resolved, text, undefined, undefined, writePolicyFor(projectPath))
      return { ok: true, path: target, warning: null }
    } catch (error) {
      return { ok: false, path: target, warning: 'the report is on the board, but writing ' + target + ' failed: ' + messageOf(error) }
    }
  }


  /**
   * Commit a task's worktree and describe its merge request.
   *
   * A task without a worktree returns `{ ok: true, mr: null }`, which keeps the
   * old submit behavior byte for byte. A task WITH one must commit first; any git
   * refusal is returned as-is and nothing is written, so the task stays running,
   * keeps its lease and keeps its file locks for a retry.
   */
  /**
   * Scoped auto-commit for submit (T-101). Stages ONLY:
   *   - modifications to already-tracked files (git add -u), and
   *   - the card's declared writeFiles.
   * Untracked files outside that set are never added, gitlinks (mode 160000)
   * are unstaged and reported, and declared directories/unsafe roots are
   * skipped. The caller gets the skipped and uncommitted paths so it can tell
   * the worker instead of silently polluting the branch.
   */
  async function commitScoped(worktree, message, declared) {
    if (git === null) {
      return failure('no-git-service', 'this profile has no git service that can scope a commit')
    }
    if (typeof git.raw !== 'function') {
      // Legacy/bespoke facades have no raw runner; keep the historical commit so
      // a non-standard host still works. Real hosts (the production facade) always
      // provide raw and therefore always take the scoped path.
      return git.commitAll(worktree, message)
    }
    const raw = async function () {
      return git.raw(worktree, Array.prototype.slice.call(arguments))
    }
    const UNSAFE = ['.tmp-run', 'node_modules', '.cache', '.investigate', '.worktrees']
    const declaredList = Array.isArray(declared) ? declared.map((entry) => String(entry)).filter((entry) => entry !== '') : []
    const skipped = []
    const notCommitted = []
    const clean = (value) => String(value).replace(/\\/g, '/').replace(/^\.\//, '')
    // 1. Tracked modifications only; no -A, no untracked files.
    const stagedTracked = await raw('add', '-u')
    if (stagedTracked.ok !== true) return failure('add-failed', 'git add -u failed: ' + String(stagedTracked.stderr || stagedTracked.message || ''))
    // 2. Declared files, one by one, refusing directories and unsafe roots.
    for (const entry of declaredList) {
      const rel = clean(entry)
      const rootSegment = rel.split('/')[0]
      if (UNSAFE.indexOf(rootSegment) >= 0) {
        skipped.push({ path: rel, reason: 'unsafe-directory (untracked build/temp content is never committed)' })
        continue
      }
      let info = undefined
      try {
        info = await ctx.fs.stat(await ctx.fs.resolve(join(worktree, rel), { cwd: worktree }))
      } catch (error) {
        info = undefined
      }
      if (info !== undefined && info.type === 'directory') {
        skipped.push({ path: rel, reason: 'declared path is a directory, not a file' })
        continue
      }
      const added = await raw('add', '--', rel)
      if (added.ok !== true) {
        skipped.push({ path: rel, reason: 'git add failed: ' + String(added.stderr || added.message || '') })
      }
    }
    // 3. Never commit a gitlink (mode 160000): unstage it and report.
    const indexed = await raw('ls-files', '--stage', '-z')
    if (indexed.ok === true && typeof indexed.stdout === 'string') {
      for (const record of indexed.stdout.split('\0')) {
        const match = /^(\d{6}) ([0-9a-f]+) (\d)\t(.+)$/.exec(record)
        if (match === null || match[3] !== '0') continue
        if (match[1] !== '160000') continue
        const path = match[4]
        await raw('reset', '--', path)
        skipped.push({ path: path, reason: 'gitlink (mode 160000); submodule pointers are never committed' })
      }
    }
    // 4. Untracked content left behind is reported, not staged.
    const status = await raw('status', '--porcelain', '-z')
    if (status.ok === true && typeof status.stdout === 'string') {
      const parts = status.stdout.split('\0')
      for (let index = 0; index < parts.length; index++) {
        const record = parts[index]
        if (record.length < 4) continue
        const code = record.slice(0, 2)
        if (code.charAt(0) === 'R' || code.charAt(0) === 'C' || code.charAt(1) === 'R' || code.charAt(1) === 'C') index += 1
        if (code !== '??') continue
        const path = clean(record.slice(3))
        const declaredAlready = declaredList.some((entry) => clean(entry) === path)
        if (!declaredAlready) notCommitted.push({ path: path, reason: 'untracked and not declared in writeFiles' })
      }
    }
    // 5. Commit only what is staged.
    const staged = await raw('diff', '--cached', '--name-only')
    if (staged.ok !== true) return failure('diff-failed', 'could not inspect the staged changes: ' + String(staged.stderr || staged.message || ''))
    if (String(staged.stdout).trim() === '') {
      return {
        ok: false,
        code: 'nothing-to-commit',
        message: 'there were no declared or tracked changes to commit',
        commitScope: { skipped: skipped, notCommitted: notCommitted },
      }
    }
    const committed = await raw('commit', '-m', message)
    if (committed.ok !== true) {
      if (/nothing to commit|no changes added|working tree clean/i.test(String(committed.stdout || '') + String(committed.stderr || ''))) {
        return { ok: false, code: 'nothing-to-commit', message: 'there were no changes to commit', commitScope: { skipped: skipped, notCommitted: notCommitted } }
      }
      return failure('commit-failed', 'git commit failed: ' + String(committed.stderr || committed.message || ''))
    }
    const resolved = await raw('rev-parse', 'HEAD')
    if (resolved.ok !== true || String(resolved.stdout).trim() === '') return failure('rev-parse-failed', 'the new commit hash could not be read')
    return {
      ok: true,
      hash: String(resolved.stdout).trim(),
      commitScope: { skipped: skipped, notCommitted: notCommitted, hint: skipped.length + notCommitted.length === 0 ? null : 'these paths were NOT committed; add the intended ones to writeFiles and re-submit' },
    }
  }

  async function prepareMergeRequest(task, source, now, projectPath) {
    // T-156: the project path is needed to read the target ref and the verify
    // script contents for the submit-time audit baseline.
    const baseProject = typeof projectPath === 'string' && projectPath !== '' ? projectPath : typeof task.worktree === 'string' && task.worktree !== '' ? task.worktree : null
    if (typeof task.worktree !== 'string' || task.worktree.length === 0) return { ok: true, mr: null }
    if (git === null) {
      return failure('no-git-service', task.id + ' has a worktree at ' + task.worktree + ' but this profile has no git service; submit it where git is available')
    }
    const base = typeof task.base === 'string' && task.base.length > 0 ? task.base : null
    if (base === null) {
      return failure('missing-base', task.id + ' has a worktree but no base commit, so its changes cannot be described')
    }
    let committed
    try {
      committed = await commitScoped(task.worktree, 'task-center: ' + task.id + ' ' + task.title, Array.isArray(task.writeFiles) ? task.writeFiles : [])
    } catch (error) {
      return failure('commit-failed', 'could not commit ' + task.id + ' in ' + task.worktree + ': ' + messageOf(error))
    }
    let head
    if (committed !== null && committed !== undefined && committed.ok === true) {
      head = String(committed.hash)
    } else if (committed !== null && committed !== undefined && committed.code === 'nothing-to-commit') {
      // A previous submit may have committed and then failed to write the board
      // (CAS/lost race) or the process died. The worktree branch already carries
      // the work; reuse its HEAD instead of dead-locking every later submit on
      // "nothing to commit".
      let current = null
      try {
        current = typeof git.head === 'function' ? await git.head(task.worktree) : null
      } catch (error) {
        current = null
      }
      if (current === null || current === undefined || current.ok !== true || String(current.hash) === base) {
        const refused = failure('nothing-to-commit', 'there were no changes to commit for ' + task.id)
        if (committed.commitScope !== undefined) refused.commitScope = committed.commitScope
        return refused
      }
      head = String(current.hash)
    } else {
      const code = String(committed === null || committed === undefined || committed.code === undefined || committed.code === null ? 'commit-failed' : committed.code)
      const detail = committed === null || committed === undefined ? 'git returned no result' : String(committed.message)
      return failure(code, 'could not commit ' + task.id + ' in ' + task.worktree + ': ' + detail)
    }
    let diff
    try {
      diff = await git.diffNameOnly(task.worktree, base, head)
    } catch (error) {
      return failure('diff-failed', 'could not list the files ' + task.id + ' changed: ' + messageOf(error))
    }
    if (diff === null || diff === undefined || diff.ok !== true) {
      const code = String(diff === null || diff === undefined || diff.code === undefined || diff.code === null ? 'diff-failed' : diff.code)
      const detail = diff === null || diff === undefined ? 'git returned no result' : String(diff.message)
      return failure(code, 'could not list the files ' + task.id + ' changed: ' + detail)
    }
    const actualFiles = Array.isArray(diff.files) ? diff.files : []
    const evidence = source.evidence === undefined || source.evidence === null ? '' : String(source.evidence)
    const note = source.note === undefined || source.note === null ? '' : String(source.note)
    // T-156 audit baseline at SUBMIT: the target head the request is being opened
    // against (it may already have moved since dispatch) and the verify fingerprint
    // the submission saw. Never fail the submit when the ref is unreadable — the
    // base recorded by dispatch stays the fallback.
    let targetBase = base
    if (baseProject !== null && typeof task.target === 'string' && task.target !== '') {
      const targetRead = await readTargetHead(baseProject, task.target)
      if (targetRead.ok === true) targetBase = targetRead.head
    }
    const verifyFingerprint = baseProject === null ? null : await verifyFingerprintFor(ctx, baseProject, task.verify)
    // T-191: the host derives the CandidateArtifact from git. The reviewer brief
    // carries it; the board keeps only the summary (merge.artifact).
    const diffFacts = await diffFactsFor(task.worktree, base, head)
    const artifact = buildCandidateArtifact(task, { base: base, head: head, changedFiles: actualFiles, diffstat: diffFacts.diffstat, keyHunks: diffFacts.keyHunks }, null)
    return {
      ok: true,
      mr: {
        commit: head,
        targetBase: targetBase,
        verifyFingerprint: verifyFingerprint,
        actualFiles: actualFiles,
        artifact: artifact,
        commitScope: committed !== null && committed !== undefined && committed.commitScope !== undefined ? committed.commitScope : { skipped: [], notCommitted: [] },
        merge: {
          status: 'open',
          base: base,
          target: typeof task.target === 'string' ? task.target : null,
          head: head,
          declaredFiles: Array.isArray(task.writeFiles) ? task.writeFiles.slice() : [],
          actualFiles: actualFiles,
          artifact: summariseArtifact(artifact),
          tests: evidence !== '' ? evidence : note !== '' ? note : null,
          reviewer: null,
          conflict: null,
          at: new Date(now).toISOString(),
        },
      },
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
    // T-217: the rebuild belongs to a PASSED test round on an OPEN request. While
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
          // T-202: markWaiting owns the "needs a person" announcement (activity +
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
    // T-105: a clean rebuild is only merged after the verification command has
    // actually run in the rebuilt candidate. The card's declared command wins;
    // without one the project's standard gate is used.
    const declaredVerify = normaliseVerify(task.verify)
    const verifySpec = declaredVerify !== null ? declaredVerify : { command: 'npm run verify', timeoutMs: VERIFY_DEFAULT_TIMEOUT_MS }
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
    // T-156: the auto-rebuild path is still a target move — record the same audit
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

  /**
   * The executor may have become available after a gate wrote waitingReason.
   * Every host sweep retries provisioning and clears the marker on success, so a
   * waiting task resumes without a human reopen.
   */
  async function recoverWaiting(projectPath, board, context, attempted, startedThisSweep) {
    const recovered = []
    const tried = attempted === undefined || attempted === null ? new Set() : attempted
    // T-217: ONE action per card per sweep. autoMergePending calls this helper
    // twice in one sweep, and one start must never be followed by a rebuild of
    // the same card from the pre-start snapshot: that rebuilt the candidate
    // under the tester it had just started, the merge refused (no-open-merge)
    // and the card returned to candidate-stale, so the next sweep replaced the
    // tester again — forever. 'served' records the cards this sweep touched (or
    // deliberately kept); 'starting' is shared by both calls, so a card is
    // attempted at most once per sweep even when its start fails.
    const served = new Set()
    const starting = startedThisSweep === undefined || startedThisSweep === null ? new Set() : startedThisSweep
    for (const task of board.tasks) {
      if (typeof task.waitingReason !== 'string' || task.waitingReason === '') continue
      // A needs-rebase card waits for a HUMAN: provisioning must not clear that
      // marker (which would hand it straight back to the rebuild loop).
      if (task.waitingReason === 'needs-rebase') continue
      // T-217: a reviewing card waiting for its candidate rebuild is owned by the
      // refresh pass below — refreshMerge releases this round's children and
      // starts the reviewer itself, so a reviewer started here would be replaced
      // immediately (and the refresh skipped for a card this pass served).
      if (task.waitingReason === 'candidate-stale' && task.status === 'reviewing') continue
      // v3: only an OPEN stage round can be retried.
      const kind = task.status === 'reviewing' ? 'reviewer' : task.status === 'testing' ? 'tester' : null
      if (kind === null || stageCoordinator === null) continue
      const record = kind === 'reviewer' ? task.review : task.test
      if (record === null || record === undefined || record.status !== 'pending') continue
      const key = String(task.id)
      if (served.has(key) || starting.has(key)) continue
      starting.add(key)
      served.add(key)
      const candidate = kind === 'tester' ? candidateOf(projectPath, board, task) : null
      const text =
        kind === 'reviewer'
          ? reviewBriefFor(task, projectPath)
          : testerBriefFor(task, projectPath, candidate, {
              godot: await godotInfoFor(projectPath, candidate === null || candidate === undefined ? null : candidate.path),
            })
      const cwd = stageCwdFor(candidate)
      // T-223: the ONE authority decides. A pending round with a delivery this
      // process can still confirm is kept (T-217: that child owns the round); a
      // delivery it cannot confirm (plugin reload) is NOT raced with a second
      // child — the card waits for reconciliation instead. Only a round with no
      // delivered child is started here.
      const ensured = await stageCoordinator.ensure(kind, task, text, Object.assign({ projectPath: projectPath }, cwd === null ? {} : cwd))
      // T-259: a round whose live child was re-briefed for the new generation is
      // just as recovered as a freshly spawned one: the wait is over.
      if (ensured.ok === true && (ensured.action === 'spawned' || ensured.resent === true)) {
        await clearWaiting(projectPath, task.id, context)
        recovered.push(task.id)
      }
    }
    // The pass above may have written (a started child, a cleared wait), so the
    // snapshot this function was handed is already out of date. Re-read before
    // acting on any card it touched: acting on the old snapshot is exactly the
    // T-217 double action (start a tester, then rebuild under it).
    let current = board
    if (served.size > 0) {
      const reread = await readBoardOrFail(projectPath)
      if (reread.failed === undefined) current = reread.board
    }
    // A stale candidate is rebuilt here, before the merge queue runs. A testing
    // card takes the base-only fast path (direct merge, no new review round); a
    // reviewing card (build-time conflict) re-opens its merge request so the
    // candidate is built again. needs-rebase waits for a human/worker rebase.
    for (const task of current.tasks) {
      if (task.waitingReason === 'needs-rebase') continue
      if (task.waitingReason !== 'candidate-stale') continue
      if (served.has(String(task.id))) continue
      if (task.status === 'testing') {
        // T-217: a PENDING test round is not a stale candidate. The tester is
        // still finishing; the rebuild (and the merge) belongs to the sweep that
        // sees the passed verdict — never to the one that started the tester.
        const test = task.test
        if (test === null || test === undefined || test.status !== 'passed') continue
        tried.add(task.id)
        const fast = await rebuildAndMergeStale(projectPath, task.id, context)
        if (fast.ok === true) {
          recovered.push(task.id)
          continue
        }
        // The branch moved past the tested commit: content changed, so the card
        // must go back through review + test rather than merge silently.
        if (fast.code === 'diff-changed') {
          const refreshed = await performResolved('refreshMerge', { id: task.id }, context, projectPath)
          if (refreshed.ok === true) recovered.push(task.id)
        }
        continue
      }
      if (task.status === 'reviewing') {
        tried.add(task.id)
        const refreshed = await performResolved('refreshMerge', { id: task.id }, context, projectPath)
        if (refreshed.ok === true) recovered.push(task.id)
      }
    }
    return recovered
  }

  /**
   * T-261: the ORPHAN test-round reconciler — the recovery half of T-259.
   *
   * A card can be left in the T-259 shape the lifecycle assumes never happens:
   * `test.status=pending`, no `deliveredTo`, no `waitingReason` (a crash between
   * a reset and its delivery, or a board written by an older plugin), or it can
   * name a child that terminated. The UI could only say "未分配" for all of them.
   *
   * This pass runs at boot and on every host tick (index.mjs drives
   * autoMergePending at both). For every card orphanTestRoundOf() reports:
   *
   *   - adopt a live child the board lost, or re-brief the recorded one the round
   *     generation moved past — never a second child;
   *   - release a child of an older generation instead of adopting it;
   *   - clear a delivery whose child proved terminated and deliver again;
   *   - leave an unprovable delivery alone with a readable `awaiting-tester`;
   *   - write `delivery-failed` + its typed code on a failure and retry with the
   *     coordinator's capped backoff (the card keeps that state if it gives up).
   *
   * Idempotent and non-competing by construction: a card this pass touched is in
   * `startedThisSweep`, so the recoverWaiting pass of the SAME sweep cannot start
   * a second child; concurrent sweeps share ONE flight; and only a pending TEST
   * round is looked at, so the merge worker's passed-round path is never touched.
   */
  const orphanReconcileFlights = new Map()
  async function reconcileOrphanTestRounds(projectPath, startedThisSweep) {
    if (stageCoordinator === null || typeof stageCoordinator.reconcile !== 'function') {
      return { ok: true, recovered: [], failed: [], superseded: [], touched: [], skipped: true, code: 'agent-runtime-unavailable' }
    }
    if (typeof projectPath !== 'string' || projectPath === '') {
      return { ok: false, code: 'missing-project', message: 'the orphan reconciler needs a project', recovered: [], failed: [], superseded: [], touched: [] }
    }
    const flightKey = String(projectPath)
    // Every card this pass EXAMINED — not only the healed/failed ones — is marked
    // in the caller's sweep set. A sweep that merely JOINED the flight must skip
    // those cards in its own recoverWaiting pass as well: the leader may have left
    // a card pending with no delivery and a live child it refused to race
    // (needs-reconciliation), and that is exactly the card a second ensure() would
    // double-spawn behind (T-261 review round 2).
    function seedSweep(shared, target) {
      if (target === undefined || target === null || shared === null || shared === undefined) return
      for (const entry of Array.isArray(shared.recovered) ? shared.recovered : []) target.add(String(entry.id))
      for (const entry of Array.isArray(shared.failed) ? shared.failed : []) target.add(String(entry.id))
      for (const id of Array.isArray(shared.touched) ? shared.touched : []) target.add(String(id))
    }
    const inFlight = orphanReconcileFlights.get(flightKey)
    if (inFlight !== undefined) {
      const shared = await inFlight
      seedSweep(shared, startedThisSweep)
      return shared
    }
    const run = (async function () {
      const read = await readBoardOrFail(projectPath)
      if (read.failed !== undefined) {
        return { ok: false, code: read.failed.code, message: read.failed.message, recovered: [], failed: [], superseded: [], touched: [] }
      }
      const board = read.board
      const running = startedThisSweep === undefined || startedThisSweep === null ? null : startedThisSweep
      const recovered = []
      const failed = []
      const superseded = []
      const touched = []
      for (const task of board.tasks) {
        const orphan = orphanTestRoundOf(task)
        if (orphan === null) continue
        const id = String(task.id)
        if (running !== null) {
          // ONE attempt per card per sweep, shared with recoverWaiting.
          if (running.has(id)) continue
          running.add(id)
        }
        // Record the card even when the reconcile answers live / backoff /
        // needs-reconciliation / skipped: a sweep joining this flight must not let
        // its own recoverWaiting start a child for a round this pass examined.
        touched.push(id)
        const candidate = candidateOf(projectPath, board, task)
        const cwd = stageCwdFor(candidate)
        const extra = Object.assign({ projectPath: projectPath }, cwd === null ? {} : cwd)
        // A round with no candidate checkout cannot be handed to a tester: the
        // repair (adopt/release/clear) still runs, but no child is started for a
        // tree that does not exist.
        if (candidate === null) extra.repairOnly = true
        let result = null
        try {
          if (candidate === null) {
            result = await stageCoordinator.reconcile('tester', task, null, extra)
          } else {
            const brief = testerBriefFor(task, projectPath, candidate, {
              godot: await godotInfoFor(projectPath, candidate.path),
            })
            result = await stageCoordinator.reconcile('tester', task, brief, extra)
          }
        } catch (error) {
          result = { ok: false, code: 'reconcile-failed', message: messageOf(error) }
        }
        if (result === null || result === undefined) continue
        if (Array.isArray(result.superseded) && result.superseded.length > 0) {
          for (const entry of result.superseded) {
            // released:true/false/null — false means the child is STILL running and
            // blocked the delivery, so the sweep report never looks healed.
            const released = entry.released === undefined || entry.released === null ? null : entry.released === true
            superseded.push({ id: id, agentId: entry.agentId, reason: entry.reason, released: released })
            emitActivity(
              null,
              'host-action',
              'superseded the ' + String(entry.reason) + ' ' + String(entry.agentId) + ' of ' + id + (released === false ? ' (could NOT be released)' : ''),
              id,
              'system',
            )
          }
        }
        const healed =
          result.ok === true &&
          (result.action === 'adopted' || result.action === 'spawned' || result.action === 'reused' || result.action === 'rebind' || result.resent === true)
        if (healed) {
          recovered.push({ id: id, action: result.action, agentId: result.agentId === undefined ? null : result.agentId, generation: result.generation === undefined ? null : result.generation })
          continue
        }
        if (result.ok !== true || result.action === 'awaiting-candidate') {
          failed.push({ id: id, code: result.code, message: result.message, attempt: result.attempt === undefined ? null : result.attempt })
        }
      }
      return { ok: true, recovered: recovered, failed: failed, superseded: superseded, touched: touched }
    })()
    orphanReconcileFlights.set(flightKey, run)
    let result = null
    try {
      result = await run
    } finally {
      if (orphanReconcileFlights.get(flightKey) === run) orphanReconcileFlights.delete(flightKey)
    }
    seedSweep(result, startedThisSweep)
    return result
  }

  async function autoMergePending(projectPath) {
    // The host calls this every few seconds (index.mjs:372-381), so this is the
    // archive sweep's real trigger — at boot and on every tick after it. There is
    // NO time gate any more (T-242): the sweep decides for itself whether anything
    // is due and is a pure no-op (one cached board read) when nothing is. A
    // failure here never blocks merging.
    let archiveResult = null
    try {
      archiveResult = await maybeArchive(projectPath)
    } catch (error) {
      archiveResult = null
    }
    // Recovery runs even when merging is disabled: a waiting card must resume as
    // soon as its executor exists.
    // One rebuild attempt per card per sweep: recoverWaiting may already have
    // retried a candidate-stale card, and the merge loop must not retry it again
    // (which would double-count the cross-round counter and rebuild twice).
    const rebuiltThisSweep = new Set()
    // T-217: the same rule for stage starts. recoverWaiting runs twice below; a
    // second start in the same sweep must not dispose the tester the first call
    // just started (the stage service replaces a card's child, it does not reuse
    // it), so one attempt per card per sweep is kept in a shared set.
    const startedThisSweep = new Set()
    // T-261: orphan test rounds are recovered FIRST — before the waiting-marker
    // pass can look at them — and the cards this pass touched are marked in
    // startedThisSweep, so no later pass of the same sweep can start a second
    // child for the same card.
    let orphanResult = null
    try {
      orphanResult = await reconcileOrphanTestRounds(projectPath, startedThisSweep)
    } catch (error) {
      orphanResult = { ok: false, code: 'reconcile-failed', message: messageOf(error), recovered: [], failed: [], superseded: [] }
    }
    {
      const waiting = await readBoardOrFail(projectPath)
      if (waiting.failed === undefined && waiting.board.tasks.some((task) => typeof task.waitingReason === 'string' && task.waitingReason !== '')) {
        await recoverWaiting(projectPath, waiting.board, { projectPath: projectPath, by: 'system', role: 'user', agent: null }, rebuiltThisSweep, startedThisSweep)
      }
    }
    if (autoMerge !== true) return ok({ merged: [], skipped: [], disabled: true, archive: archiveResult, orphans: orphanResult })
    if (merger === null) return ok({ merged: [], skipped: [], disabled: true, orphans: orphanResult })
    let read = await readBoardOrFail(projectPath)
    if (read.failed !== undefined) return read.failed
    const systemContext = { projectPath: projectPath, by: 'system', role: 'user', agent: null }
    await recoverWaiting(projectPath, read.board, systemContext, rebuiltThisSweep, startedThisSweep)
    read = await readBoardOrFail(projectPath)
    if (read.failed !== undefined) return read.failed
    const candidates = read.board.tasks
      .filter((task) => mergeEligible(task))
      .map((task) => task.id)
      .sort()
    const merged = []
    const skipped = []
    for (const id of candidates) {
      if (mergingCandidates.has(id)) {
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
          // T-217: the rebuild gate is a PASSED test round on an open request. A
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
        const key = (() => { const entry = read.board.tasks.filter((task) => task.id === id)[0]; return entry === undefined || entry.target === null || entry.target === undefined ? '_default' : entry.target })()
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
    // T-111: the merge sweep is a HEARTBEAT, not an event. Writing it into the
    // activity ring every 5 seconds flushed every real event out of the 100-slot
    // buffer (the panel then looked like "only merges"). The sweep only records
    // telemetry now, which the panel shows separately.
    if (state !== null && state !== undefined && state.memory !== undefined) {
      state.memory.lastSweep = { at: new Date(clock()).toISOString(), merged: merged.length, skipped: skipped.length }
    }
    return ok({ merged: merged, skipped: skipped, orphans: orphanResult })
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
      return projectActions.openProject(source, context)
    }
    if (action === 'onboard') {
      // T-129: onboarding answers BEFORE project resolution — "this session has
      // no project bound yet" is exactly the state it exists to resolve.
      return onboardActions.onboard(source, context)
    }
    const incoming = await projectActions.resolveIncoming(source, context)
    if (incoming.ok !== true) return incoming
    const projectPath = incoming.root
    // T-185: every action knows which Agent called it, so a release can tell a
    // stage child apart from the caller that is still waiting for the result.
    const actionContext = Object.assign({}, context, {
      resolvedFrom: incoming.resolvedFrom,
      callerAgentId: sessionIdOf(context),
      // T-231: the per-call write tracker the success envelope reads.
      writeTracker: { seq: null, ids: [] },
    })
    const result = await performResolved(action, source, actionContext, projectPath)
    // T-146: a merge can change merged/clean state without moving the worktree
    // HEAD, so the probe cache must be dropped for this project.
    if (result !== null && result !== undefined && result.ok === true && ['mergeRequest', 'refreshMerge', 'passTest'].indexOf(action) >= 0) invalidateWorktreeCaches(projectPath)
    // T-231: a successful WRITE answers what changed (seq/affected/changed) and
    // never the board itself; a read keeps its own payload untouched.
    return attachActionEnvelope(action, result, actionContext.writeTracker, projectPath)
  }

  /** The archive keys a settings save carries: nested under 'archive', or the
   * four flat archive* spellings. Null when the save touched no archive knob. */
  function archivePatchOf(source) {
    const input = source === undefined || source === null ? {} : source
    if (input.archive !== undefined && input.archive !== null) return input.archive
    const flat = { archiveEnabled: 'enabled', archiveDoneAfterDays: 'doneAfterDays', archiveKeepDone: 'keepDone', archiveMaxBoardBytes: 'maxBoardBytes' }
    const patch = {}
    for (const key of Object.keys(flat)) {
      if (input[key] !== undefined) patch[flat[key]] = input[key]
    }
    return Object.keys(patch).length === 0 ? null : patch
  }

  /** Does this save also carry a dispatch setting the control action owns? */
  function hasDispatchSettings(source) {
    const input = source === undefined || source === null ? {} : source
    return ['maxConcurrent', 'allowSpawn', 'maxAttempts', 'defaultTarget'].some((key) => input[key] !== undefined)
  }

  /** Validate + store the archive part of one settings save (one board CAS). */
  async function saveArchiveSettings(source, context, projectPath) {
    const patch = archivePatchOf(source)
    if (patch === null) return null
    const validated = validateArchiveSettingsPatch(patch)
    if (validated.ok !== true) return validated
    const applied = await mutate(
      projectPath,
      (board) => {
        const next = applyArchiveSettings(board.archive, validated.patch)
        return {
          ok: true,
          board: Object.assign({}, board, { archive: next, seq: (Number.isFinite(board.seq) ? board.seq : 1) + 1 }),
          events: [],
        }
      },
      context,
    )
    if (applied.ok !== true) return applied
    return ok({ archive: applied.board.archive })
  }

  /**
   * T-242: the panel's settings save. The settings page owns the archive knobs
   * (enabled / doneAfterDays / keepDone / maxBoardBytes) AND the dispatch ones;
   * both are ONE user action here. No new action name was added: the archive
   * knobs are an extension of the settings the panel already saves.
   */
  async function settingsAction(source, context, projectPath, dispatchHandler) {
    if (context === undefined || context === null || context.role !== 'user') {
      return failure('user-only', 'Dispatch and archive settings belong to the user; ask them to change it in the task center panel.')
    }
    const patch = archivePatchOf(source)
    if (patch === null) return dispatchHandler(source, context, projectPath)
    const saved = await saveArchiveSettings(source, context, projectPath)
    if (saved === null || saved.ok !== true) return saved
    if (!hasDispatchSettings(source)) return ok({ archive: saved.archive })
    const dispatched = await dispatchHandler(source, context, projectPath)
    if (dispatched.ok !== true) return dispatched
    return ok({ archive: saved.archive, dispatch: dispatched.dispatch, events: dispatched.events })
  }

  async function performResolved(action, source, context, projectPath) {
    remember(projectPath, sessionIdOf(context))
    const now = clock()
    // Any activity by the assignee renews its lease and file locks, so the
    // heartbeat runs ONCE here, before the action, for every action an agent can
    // call. Routing it through one place is what keeps 'lock' and 'unlock' (which
    // never write the board and used to bypass mutate()) from silently drifting
    // into expiry, and it stops an action from renewing twice.
    const preflightRefusal = await actionPreflight.run(action, source, context, projectPath, now)
    if (preflightRefusal !== null) return preflightRefusal
    // T-196: an Agent's create/start/reopen/delete/cancel is a QUESTION to the
    // human first. The panel (role 'user') is the human, so its own calls run.
    const decisionRefusal = await actionDecisionGate(action, source, context, projectPath, now)
    if (decisionRefusal !== null) return decisionRefusal
    const projectAdminHandler = projectAdminActions[action]
    if (projectAdminHandler !== undefined) return projectAdminHandler(source, context, projectPath)
    const roleHandler = roleActions[action]
    if (roleHandler !== undefined) return roleHandler(source, context, projectPath)

    const readHandler = readActions[action]
    if (readHandler !== undefined) return readHandler(source, context, projectPath, now)
    const decisionHandler = decisionActions[action]
    if (decisionHandler !== undefined) return decisionHandler(source, context, projectPath, now)
    const taskAdminHandler = taskAdminActions[action]
    if (taskAdminHandler !== undefined) return taskAdminHandler(source, context, projectPath)
    const controlHandler = controlActions[action]
    if (controlHandler !== undefined) {
      // T-242: the panel's settings page edits the cold-archive knobs through
      // the SAME user action. Archive keys go to the archive writer, dispatch
      // keys keep going to the dispatch handler; a refused archive value writes
      // nothing at all (the stored value is kept) and answers its typed code.
      if (action === 'settings') return settingsAction(source, context, projectPath, controlHandler)
      return controlHandler(source, context, projectPath)
    }
    const mergeHandler = mergeActions[action]
    if (mergeHandler !== undefined) return mergeHandler(source, context, projectPath)

    const submitHandler = submitActions[action]
    if (submitHandler !== undefined) return submitHandler(source, context, projectPath)
    const reportHandler = reportActions[action]
    if (reportHandler !== undefined) return reportHandler(source, context, projectPath)
    const reviewVerdictHandler = reviewVerdictActions[action]
    if (reviewVerdictHandler !== undefined) return reviewVerdictHandler(source, context, projectPath)
    const testVerdictHandler = testVerdictActions[action]
    if (testVerdictHandler !== undefined) return testVerdictHandler(source, context, projectPath)
    const harnessHandler = harnessActions[action]
    if (harnessHandler !== undefined) return harnessHandler(source, context, projectPath)
    const lifecycleHandler = lifecycleActions[action]
    if (lifecycleHandler !== undefined) return lifecycleHandler(source, context, projectPath)

    return failure('unknown-action', 'unknown action ' + String(action))
  }

  /** Set the project the panel and scheduler follow, after proving it is a
   * directory. This is the only place a caller can point the task center at a
   * new tree, and it is a user action on the route. */
  /**
   * Workspace hygiene: the task center creates .agents/ and .worktrees/ inside
   * the project, so they must be ignored by git or the working tree goes dirty
   * and worktree creation is refused. Only .git/info/exclude is touched - never
   * .gitignore, so nothing enters a commit. Idempotent.
   */
  async function ensureLocalExclusions(projectPath) {
    const located = await git.gitPath(projectPath, 'info/exclude')
    if (located.ok !== true) return failure('cannot-exclude', 'could not locate .git/info/exclude: ' + String(located.message || ''))
    const absolute = String(located.path)
    let text = ''
    try {
      const target = await ctx.fs.resolve(absolute, { cwd: projectPath })
      const info = await ctx.fs.stat(target)
      if (info !== undefined) text = await ctx.fs.readText(target)
    } catch (error) {
      text = ''
    }
    const lines = text.split(/\r?\n/)
    const wanted = ['/.agents/', '/.worktrees/']
    const added = []
    for (const entry of wanted) {
      if (lines.some((line) => line.trim() === entry)) continue
      lines.push(entry)
      added.push(entry)
    }
    const next = lines.join('\n').replace(/\n+$/, '') + '\n'
    if (added.length > 0) {
      try {
        const target = await ctx.fs.resolve(absolute, { cwd: projectPath })
        const info = await ctx.fs.stat(target)
        const expected = info === undefined ? { kind: 'createIfAbsent' } : { kind: 'replaceIfVersion', version: info.version }
        await ctx.fs.writeText(target, next, expected, undefined, writePolicyFor(projectPath))
      } catch (error) {
        return failure('cannot-exclude', 'could not write .git/info/exclude: ' + messageOf(error))
      }
    }
    return ok({ path: absolute, added: added })
  }

  /** Where this project's task checkouts live: registry override or .worktrees/. */
  function worktreeRootFor(projectPath) {
    const ref = projectRefOf(projectPath)
    const entry = state.memory.registry.projects.filter((candidate) => candidate.id === ref.id)[0]
    if (entry !== undefined && entry !== null && typeof entry.worktreeRoot === 'string' && entry.worktreeRoot.length > 0) return entry.worktreeRoot
    return join(ref.root, '.worktrees')
  }

  /**
   * The readiness gate openProject returns and dispatch enforces. Every check is
   * reported, so a refusal says exactly what is missing instead of a bare
   * "cannot start".
   */
  async function preflightProject(projectPath, options) {
    const opts = options === undefined || options === null ? {} : options
    const checks = []
    // `openBlocking: false` marks a check that tells the truth about readiness but
    // must not slam the project shut: the Team belongs to a session (T-110), and the
    // panel has to be able to OPEN the project to show "no team yet, do this".
    const record = (id, label, verdict, detail, extra) =>
      checks.push({
        id: id,
        label: label,
        ok: verdict === true,
        detail: detail === undefined || detail === null ? null : String(detail),
        openBlocking: !(extra !== undefined && extra !== null && extra.openBlocking === false),
      })

    const repo = git === null ? { ok: false, repo: false } : await git.isRepo(projectPath)
    const isRepo = repo.ok === true && repo.repo === true
    record('repository', 'git repository', isRepo, isRepo ? null : 'not a git working tree')

    let exclusions = null
    if (isRepo && git !== null) {
      exclusions = await ensureLocalExclusions(projectPath)
      record('exclude', '.agents/ and .worktrees/ excluded locally', exclusions.ok === true, exclusions.ok === true ? (exclusions.added.length === 0 ? 'already ignored' : 'added ' + exclusions.added.join(', ')) : exclusions.message)
      const ignored = await git.checkIgnore(projectPath, ['.agents', '.worktrees'])
      let excludeText = ''
      if (exclusions.ok === true) {
        try {
          const target = await ctx.fs.resolve(exclusions.path, { cwd: projectPath })
          excludeText = await ctx.fs.readText(target)
        } catch (error) {
          excludeText = ''
        }
      }
      const wanted = ['.agents', '.worktrees']
      const effective = wanted.filter((path) => ignored.ignored.indexOf(path) >= 0 || excludeText.indexOf('/' + path + '/') >= 0)
      const both = ignored.ok === true && effective.length === 2
      record('ignored', '.agents/ and .worktrees/ resolve as ignored', both, both ? null : JSON.stringify(ignored.notIgnored || ignored.message))
    } else {
      record('exclude', '.agents/ and .worktrees/ excluded locally', false, 'no repository to exclude in')
      record('ignored', '.agents/ and .worktrees/ resolve as ignored', false, 'no repository to check')
    }

    const worktreeRoot = typeof opts.worktreeRoot === 'string' && opts.worktreeRoot.trim().length > 0 ? resolve(opts.worktreeRoot.trim()) : worktreeRootFor(projectPath)
    let worktreeOk = false
    let worktreeDetail = worktreeRoot
    try {
      const target = await ctx.fs.resolve(worktreeRoot, { cwd: projectPath })
      const info = await ctx.fs.stat(target)
      if (info !== undefined && info.type === 'directory') {
        worktreeOk = true
      } else {
        const parent = await ctx.fs.stat(await ctx.fs.resolve(dirname(worktreeRoot), { cwd: projectPath }))
        worktreeOk = parent !== undefined && parent.type === 'directory'
        worktreeDetail = worktreeRoot + (worktreeOk ? ' (parent writable, will be created)' : ' (parent missing)')
      }
    } catch (error) {
      worktreeDetail = worktreeRoot + ' (' + messageOf(error) + ')'
    }
    record('worktree', 'worktree root can be created', worktreeOk, worktreeDetail)

    let rolesOk = false
    let rolesDetail = 'no role manager'
    try {
      const roleRead = await readRoleConfig({ fs: ctx.fs }, { projectPath: projectPath })
      const reviewer = roleRead.config.profiles[roleRead.config.stages.review]
      const tester = roleRead.config.profiles[roleRead.config.stages.test]
      rolesOk = reviewer !== undefined && tester !== undefined
      rolesDetail = rolesOk ? 'reviewer and tester profiles are bound (provision dry-run)' : 'missing reviewer/tester profile'
    } catch (error) {
      rolesDetail = messageOf(error)
    }
    record('roles', 'reviewer/tester can be provisioned', rolesOk, rolesDetail)

    // v3: the only execution prerequisite is the root Agent's subagent runtime.
    // Board-only direct callers may omit it; dispatch then reports its own error.
    if (taskAgents !== null && taskAgents.available === true) {
      record('agents', 'the root Agent can start subagents', true, 'root ' + String(taskAgents.rootId), { openBlocking: true })
    }

    const boardRead = await readBoardOrFail(projectPath)
    record('board', 'board is readable', boardRead.failed === undefined, boardRead.failed === undefined ? null : boardRead.failed.message)

    const failed = checks.filter((check) => check.ok !== true)
    const openFailed = failed.filter((check) => check.openBlocking !== false)
    return {
      ok: failed.length === 0,
      // openProject's gate: a missing Team is reported but never closes the project.
      openOk: openFailed.length === 0,
      openFailed: openFailed,
      checkedAt: new Date(clock()).toISOString(),
      worktreeRoot: worktreeRoot,
      checks: checks,
      failed: failed,
    }
  }

  /** Refuse to start dispatch when any readiness check fails; keep the reason. */
  async function preflightRefusal(projectPath, options) {
    const opts = options === undefined || options === null ? {} : options
    // A host without a git facade keeps its dedicated worktree-unavailable path.
    if (git === null) return null
    const preflight = await preflightProject(projectPath, { sessionId: opts.sessionId })
    if (preflight.ok === true) {
      // A ready project clears an old refusal so the panel stops showing it.
      const current = await readBoardOrFail(projectPath)
      if (current.failed === undefined) {
        const dispatch = current.board.dispatch
        const pausedByPreflight = dispatch.state !== 'running' && dispatch.pauseSource === 'preflight'
        if (dispatch.error !== null || pausedByPreflight) {
          const patch = { error: null }
          // T-169: only a preflight-owned pause may rewrite by/pauseSource/
          // pauseReason here. For a user/scheduler/worktree pause this is an
          // error-only cleanup; service.setDispatch deliberately ignores error
          // alone as a pause-audit write, so the original attribution survives.
          // T-165: preflight recovery must not leave a paused dispatch with no
          // readable reason. Keep the pause, but say why it is still paused and
          // that a resume is the next step.
          if (pausedByPreflight) {
            patch.pauseSource = 'preflight'
            patch.pauseReason = 'Preflight checks now pass; resume dispatch to continue.'
          }
          try {
            await state.apply(
              projectPath,
              (board) => {
                const next = model.setDispatch(board, patch, clock(), 'preflight')
                return next.ok === true ? { ok: true, board: next.board, events: next.events } : next
              },
              writePolicyFor(projectPath),
            )
          } catch (error) {}
        }
      }
      return null
    }
    const missing = preflight.failed.map((check) => check.label + (check.detail === null ? '' : ' (' + check.detail + ')')).join('; ')
    const code = 'not-ready'
    const message = 'Cannot start dispatch: ' + missing
    try {
      await state.apply(
        projectPath,
        (board) => {
          // T-165: a failed preflight must never demote a running dispatch, and
          // when it pauses a paused/legacy board it must name itself instead of
          // silently keeping the previous @user identity.
          if (board.dispatch.state === 'running') return { ok: true, board: board, events: [] }
          const next = model.setDispatch(
            board,
            { state: 'paused', error: missing, pauseSource: 'preflight', pauseReason: missing },
            clock(),
            'preflight',
          )
          return next.ok === true ? { ok: true, board: next.board, events: next.events } : next
        },
        writePolicyFor(projectPath),
      )
    } catch (error) {}
    const refused = failure(code, message)
    refused.preflight = preflight
    if (opts.nextStep !== undefined) refused.nextStep = opts.nextStep
    return refused
  }

/**
   * T-129: the ONE-call onboarding.
   *
   * Resolves the project root (explicit path, then the session workspace walked
   * up), checks the git/Godot markers, binds the project through the same
   * preflight openProject uses, reads the board, bootstraps a missing Team, and
   * answers a SHORT brief plus ONE machine-readable next step.
   *
   * It never creates cards, never starts dispatch, never runs git init and never
   * writes .agents/tasks.json. It is idempotent: a second call on a healthy board
   * refreshes the binding and provisions nothing.
   */
  async function onboardWorkspaceOf(context, sessionId) {
    const fromContext =
      context !== undefined && context !== null && typeof context.projectPath === 'string' && context.projectPath.trim() !== '' ? context.projectPath.trim() : ''
    if (fromContext !== '') return fromContext
    if (sessionId !== null && state !== null && typeof state.lookupSessionRoot === 'function') {
      try {
        const looked = await state.lookupSessionRoot(sessionId)
        if (looked !== null && looked !== undefined && looked.ok === true && typeof looked.path === 'string' && looked.path !== '') return looked.path
      } catch (error) {}
    }
    return null
  }

  /** The public project summary: paths/markers/counts, no board internals. */
  function onboardProjectSummary(f) {
    const path = typeof f.root === 'string' && f.root !== '' ? f.root : typeof f.workspace === 'string' && f.workspace !== '' ? f.workspace : null
    const counts = f.counts === null || f.counts === undefined ? null : f.counts
    return {
      path: path,
      root: typeof f.root === 'string' && f.root !== '' ? projectRefOf(f.root).root : null,
      name: typeof f.root === 'string' && f.root !== '' ? projectNameOf(f.root) : null,
      branch: typeof f.branch === 'string' ? f.branch : null,
      head: typeof f.head === 'string' ? f.head : null,
      git: f.git === true,
      godot: f.godot === true,
      boardExisted: f.boardExisted === true,
      counts: counts,
      ready: Number.isFinite(f.readyCount) ? f.readyCount : 0,
      blocked: Array.isArray(f.blocked) ? f.blocked : [],
      active: Array.isArray(f.active) ? f.active : [],
      queue: Number.isFinite(f.readyCount) ? f.readyCount : 0,
    }
  }


  /** The public dispatch summary: state plus the request the user must decide. */
  function onboardDispatchSummary(dispatch) {
    const d = dispatch === null || dispatch === undefined ? {} : dispatch
    const raw = d.request === undefined || d.request === null ? null : d.request
    return {
      state: typeof d.state === 'string' ? d.state : null,
      request:
        raw === null
          ? null
          : {
              id: typeof raw.id === 'string' ? raw.id : null,
              by: typeof raw.by === 'string' ? raw.by : null,
              at: typeof raw.at === 'string' ? raw.at : null,
              note: typeof raw.note === 'string' ? raw.note : null,
            },
      since: typeof d.since === 'string' ? d.since : null,
      maxConcurrent: Number.isFinite(d.maxConcurrent) ? d.maxConcurrent : null,
    }
  }


  /**
   * T-185: retire queued self-releases whose turn has ended. The verdict action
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
    perform: perform,
    snapshot: snapshot,
    // T-210: the deferred half of the snapshot, served independently so the
    // first paint and the header never wait for a host inventory.
    metadata: metadata,
    // T-236: the activity timeline is its own read (its cursor is per caller, so
    // it can never be part of the cached /meta build). Named apart from the
    // in-memory host activity ring, which is a different thing.
    activity: activityTimeline,
    worktrees: worktreesProbe,
    taskDetail: taskDetail,
    taskList: taskList,
    // T-300: the version ledger read. Its own route, because the version page is
    // opened rather than polled: /state and /meta stay untouched.
    versions: versions,
    autoMergePending: autoMergePending,
    // T-261: the orphan test-round reconciler. autoMergePending calls it at boot
    // and on every tick; it is also exposed so a host can run it on its own.
    reconcileStageRounds: reconcileOrphanTestRounds,
    reapStageReleases: reapStageReleases,
    actions: ACTIONS,
    readActions: READ_ACTIONS,
    // T-195: the decision primitives other cards call from create/timeout/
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
