// Loaded only when the profile enables the task center.
import { mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createSessionLookup } from './session-lookup.mjs'
import { createState } from './state.mjs'
import { bootId, createActivity, createDispatcher, gitFor } from './dispatch.mjs'
import { createAgentRegistry } from './agent-registry.mjs'
import { createMerger } from './merge.mjs'
import { createMergeJournal } from './merge-journal.mjs'
import { createMergeReconciler } from './merge-reconcile.mjs'
import { createLeaseRegistry } from './lease-registry.mjs'
import { createDoctor } from './doctor.mjs'
import { createWorkspaceReconciler } from './workspace.mjs'
import { createGitProcessChecker } from './process-check.mjs'
import { createLeaseGate } from './lease-gate.mjs'
import { ACTIONS, AGENT_ACTIONS, READ_ACTIONS, USER_ONLY_ACTIONS, createApi } from './api.mjs'
import { registerTaskTool } from './tool.mjs'
import { registerTaskRoutes } from './routes.mjs'
import {
  SKILL_DESCRIPTION,
  SKILL_NAME,
  SKILL_WHEN_TO_USE,
  buildInitContent,
  SKILL_RESOURCE_DIR,
} from './skill.mjs'

const TICK_MS = 5000

/** Read one service from an injected context (property first, then get()). */
function serviceOf(injected, name) {
  if (injected === undefined || injected === null) return undefined
  // Cordis throws when a non-injected property is read; the service callback may
  // still be a strict context, so even this read stays guarded.
  try {
    const direct = injected[name]
    if (direct !== undefined && direct !== null) return direct
  } catch (error) {
    /* fall through to get() */
  }
  try {
    if (typeof injected.get === 'function') return injected.get(name)
  } catch (error) {
    return undefined
  }
  return undefined
}

/** A skipped optional registration is logged, never thrown at the host. */
function warnSkipped(ctx, what, error) {
  try {
    if (ctx !== undefined && ctx !== null && ctx.logger !== undefined && typeof ctx.logger.warn === 'function') {
      ctx.logger.warn('[godot-bridge] task center ' + what + ' skipped: ' + String((error && error.message) || error))
    }
  } catch (ignored) {}
}

/**
 * Run `use` once the named OPTIONAL service exists. A host without the service
 * — or without the inject seam itself — simply never calls back, so the task
 * center still loads its tool and its panel.
 */
function optionalService(ctx, name, use) {
  if (ctx === undefined || ctx === null || typeof ctx.inject !== 'function') return
  try {
    ctx.inject([name], function (injected) {
      try {
        const service = serviceOf(injected, name)
        if (service === undefined) return
        use(service)
      } catch (error) {
        warnSkipped(ctx, name, error)
      }
    })
  } catch (error) {
    warnSkipped(ctx, name, error)
  }
}

/** Keep a registration's disposer inside the row's effect scope. */
function holdDisposer(ctx, disposer, label) {
  const release = typeof disposer === 'function' ? disposer : function () {}
  if (ctx === undefined || ctx === null || typeof ctx.effect !== 'function') return release
  ctx.effect(function () {
    return release
  }, label)
  return release
}

export function activate(ctx) {
  let scheduler = null
  // The fs facade never creates parent directories, so the row supplies the one
  // creator for every nested write it owns: the project registry and the
  // investigation reports under .agents/reports.
  const ensureDir = function (dir) {
    mkdirSync(dir, { recursive: true })
  }
  const state = createState(ctx, {
    afterWrite: function (event) {
      return scheduler === null ? undefined : scheduler.kick(event.projectPath)
    },
    // The registry lives outside the workspace (`~/.dsh/godot-bridge`), whose
    // parent directory may not exist yet: create it before the write.
    ensureDir: ensureDir,
    // A workspace-write policy denies the home path, so the writer falls back to
    // `<project>/.agents/projects.json`; the workspace candidate uses THIS policy.
    sandboxPolicyFor: function (projectRoot) {
      return { mode: 'workspace-write', workspaceRoot: projectRoot }
    },
    onRegistryError: function (status) {
      warnSkipped(ctx, 'project registry', new Error(String(status.error === null ? 'unwritable' : status.error)))
    },
    // T-102: reverse-look a session id up in the host's DSH sessions tree, so the
    // panel knows its project before any tool call has recorded one.
    sessionLookup: createSessionLookup({ homeDir: homedir() }),
  })
  // Git comes from the host's unconfined subprocess service. It is REQUIRED now:
  // tasks run in git worktrees, so without a facade start/approveStart refuse
  // with a readable worktree error instead of running tasks in the shared tree.
  // One facade is shared so the dispatcher (claim), the API (start preflight and
  // submit) and the merge-request record all use the same runner.
  const git = gitFor(ctx)
  // v3: the task center's execution edge is the root Agent's subagent tree.
  // The plugin row has no root at activation; every operation resolves the exact
  // root from the card's ownerSession (or the panel session for the tree view).
  const agentRegistry = createAgentRegistry(ctx)
  const taskAgents = {
    get available() { return agentRegistry.available },
    get error() { return agentRegistry.available ? null : 'the agent registry or subagent service is unavailable' },
    startWorker(task, prompt, extra) { return agentRegistry.requireForTask(task).startWorker(task, prompt, extra) },
    startReviewer(task, prompt, extra) { return agentRegistry.requireForTask(task).startReviewer(task, prompt, extra) },
    startTester(task, prompt, extra) { return agentRegistry.requireForTask(task).startTester(task, prompt, extra) },
    send(agentId, text, options) {
      const rootId = options !== undefined && options !== null && typeof options.rootId === 'string' ? options.rootId : null
      const agents = rootId === null ? null : agentRegistry.taskAgentsFor(rootId)
      if (agents === null) throw Object.assign(new Error('no root Agent for send target ' + String(agentId)), { code: 'agent-runtime-unavailable' })
      return agents.send(agentId, text, options)
    },
    release(agentId) { return agentRegistry.release(agentId) },
    /**
     * T-183: dispose every stage child of one card by role/name even after the
     * per-root handle map was lost (plugin reload, blocked card).
     */
    releaseTask(task, options) {
      if (task === null || task === undefined) {
        return Promise.resolve({ ok: false, code: 'no-task', taskId: null, roles: [], released: [], interrupted: [], unresolved: [], failed: [] })
      }
      const rootId = typeof task.ownerSession === 'string' ? task.ownerSession : null
      let agents = null
      try {
        agents = rootId === null ? null : agentRegistry.taskAgentsFor(rootId)
      } catch (error) {
        agents = null
      }
      if (agents === null || typeof agents.releaseTask !== 'function') {
        return Promise.resolve({ ok: false, code: 'agent-runtime-unavailable', taskId: String(task.id === undefined ? '' : task.id), roles: [], released: [], interrupted: [], unresolved: [], failed: [] })
      }
      return agents.releaseTask(task, options)
    },
    rootFor(rootId) { return agentRegistry.rootFor(rootId) },
    taskAgentsFor(rootId) { return agentRegistry.taskAgentsFor(rootId) },
    listFor(rootId) { return agentRegistry.listFor(rootId) },
  }
  // The in-memory activity ring the status snapshot shows. One ring is shared by
  // the dispatcher and the API; it is pure memory and never writes the board.
  const activity = createActivity({})
  // One durable leader lease per project, shared by every DSH process that
  // opens the same project. The dispatcher claims before a tick and releases on
  // dispose; a crash leaves the TTL to expire.
  const leaseOwner = bootId()
  const leaseFor = function (project) {
    return createLeaseRegistry({
      file: join(project, '.agents', 'leader-leases.json'),
      bootId: leaseOwner,
      pid: process.pid,
    })
  }
  const leaseGate = createLeaseGate({ leases: leaseFor, owner: leaseOwner })
  const journalFor = function (project) {
    return createMergeJournal({ file: join(project, '.agents', 'merge-journal.json') })
  }
  const mergeReconciler = createMergeReconciler({ journalFor: journalFor, git: git, state: state })
  scheduler = createDispatcher(ctx, {
    state: state,
    projectPath: function () {
      return state.memory.projectHint
    },
    git: git,
    taskAgents: taskAgents,
    activity: activity,
    leaseGate,
    reconcile: function (project) {
      return mergeReconciler.reconcileProject(project)
    },
  })
  // The merge queue only integrates a candidate the independent tester already
  // accepted; the host no longer runs a third full verify of its own.
  // Read-only reconciliation plan for the workspace (stale index.lock, merge
  // state). The process checker is injected; an unknown answer means manual-check,
  // never an automatic rename.
  const workspace = createWorkspaceReconciler({ git: git, processChecker: createGitProcessChecker() })
  const merger = createMerger({ git: git, journalFor: journalFor, workspace: workspace })
  // Read-only workspace doctor for /diagnostics: stale index.lock, merge state,
  // worktrees, and the merge queue's in-memory last unit. It never repairs.
  const doctor = createDoctor({ git: git, merger: merger })
  // autoMerge turns on the host-driven merge sweep below: a task that passed its
  // review and test phases must not wait for a merger model.
  const api = createApi(ctx, {
    state: state,
    scheduler: scheduler,
    git: git,
    merger: merger,
    taskAgents: taskAgents,
    leaseGate,
    activity: activity,
    autoMerge: true,
    // T-131: report files live in .agents/reports/<id>.md and need the directory.
    ensureDir: ensureDir,
  })

  // T-185: a verdict action queues its caller instead of disposing the turn it
  // is still running in. This reconciler retires those queued self-releases once
  // the caller's turn is over, so a reviewer/tester can never stay running as a
  // zombie after its board stage already ended.
  function reapStageReleases() {
    try {
      const pending = api.reapStageReleases()
      if (pending !== undefined && pending !== null && typeof pending.catch === 'function') pending.catch(function () {})
    } catch (error) {}
  }

  // The project registry is what makes restarts seamless: load it once, before
  // the timers below can ask which projects to drive.
  void state.loadRegistry()

  function driveProjects() {
    for (const { root } of state.activeProjects()) {
      api.maintainProject(root).catch(error => warnSkipped(ctx, 'project maintenance', error))
    }
  }

  // An idle WorkAgent is a chance to hand out more work. A reload must not
  // accumulate listeners, so the subscription is an effect.
  ctx.effect(function () {
    if (typeof ctx.on !== 'function') return function () {}
    const off = ctx.on('agent/status', function () {
      // A child that just went inactive is exactly the turn end a queued
      // self-release waits for (T-185).
      reapStageReleases()
      for (const entry of state.activeProjects()) {
        try {
          const pending = scheduler.kick(entry.root)
          if (pending !== undefined && pending !== null && typeof pending.catch === 'function') pending.catch(function () {})
        } catch (error) {}
      }
    })
    return function () {
      if (typeof off === 'function') off()
    }
  }, 'godot-bridge: dispatch on agent status')

  // The timer is what reaps expired leases while nothing is writing to the
  // board, and what restarts queued work after a host restart.
  ctx.effect(function () {
    const timer = setInterval(function () {
      reapStageReleases()
      for (const entry of state.activeProjects()) {
        try {
          const pending = scheduler.kick(entry.root)
          if (pending !== undefined && pending !== null && typeof pending.catch === 'function') pending.catch(function () {})
        } catch (error) {}
      }
      driveProjects()
    }, TICK_MS)
    if (timer !== null && typeof timer.unref === 'function') timer.unref()
    return function () {
      clearInterval(timer)
      return scheduler.dispose(api.stopMaintenance())
    }
  }, 'godot-bridge: task center tick + auto-merge sweep')

  // The merge queue is host-driven: every tick, a request whose review was
  // approved and whose test phase passed is merged through the same serial queue
  // the manual action uses. Nothing here depends on a model acting; a failure
  // leaves the request in its recorded state.
  // The write end: the model's tool. Guarded so a registration failure costs the
  // tool, not the whole row.
  ctx.effect(function () {
    try {
      return registerTaskTool(ctx, { api: api })
    } catch (error) {
      try {
        ctx.logger.warn('[godot-bridge] task_center tool registration skipped: ' + String((error && error.message) || error))
      } catch (error2) {}
      return function () {}
    }
  }, 'godot-bridge: task_center tool')

  // The GUI's routes. Same API, same state, human role.
  ctx.effect(function () {
    try {
      return registerTaskRoutes(ctx, { state: state, api: api, scheduler: scheduler, merger: merger, doctor: doctor, workspace: workspace })
    } catch (error) {
      try {
        ctx.logger.warn('[godot-bridge] task center routes skipped: ' + String((error && error.message) || error))
      } catch (error2) {}
      return function () {}
    }
  }, 'godot-bridge: task center routes')

  // ── the model-facing guide ────────────────────────────────────────────────
  // Keep the workflow and rules in the optional, on-demand guide.
  optionalService(ctx, 'skills', function (skills) {
    if (typeof skills.register !== 'function') return
    const registered = skills.register({
      name: SKILL_NAME,
      description: SKILL_DESCRIPTION,
      whenToUse: SKILL_WHEN_TO_USE,
      // `source` is REQUIRED by the registry's LOAD-time validation: register()
      // itself only checks name/description/invocation, but loading the skill
      // fails with 'loaded skill "<name>" source must be a string' without it.
      source: 'runtime',
      resourceBase: { kind: 'directory', path: SKILL_RESOURCE_DIR },
      content: buildInitContent({
        actions: ACTIONS,
        agentActions: AGENT_ACTIONS,
        readActions: READ_ACTIONS,
        userOnlyActions: USER_ONLY_ACTIONS,
      }),
      invocation: { modelInvocable: true, userInvocable: true },
    })
    // Held by an effect: unloading the row removes the skill from the catalog.
    holdDisposer(ctx, registered, 'godot-bridge: task-center skill')
  })
}
