/**
 * Stage delivery for the v3 workflow: reviewer/tester are temporary children
 * of the root, not persistent Team slots. This service only starts/sends; the
 * action layer owns the board records and the brief text.
 *
 * T-183: release is not memory-only anymore. A stage end must be able to dispose
 * the child from the task/role/name recorded on the board and in the live agent
 * tree even when this process lost the handle (plugin reload, block, retry).
 */

import { agentNameFor, deferReleaseAgent, markDeferredReleaseReturned, reapDeferredReleases, releaseAgent } from './task-agents.mjs'

const ALL_ROLES = Object.freeze(['worker', 'reviewer', 'tester'])

function callerAgentIdOf(options) {
  const requested = options === undefined || options === null ? {} : options
  return typeof requested.callerAgentId === 'string' && requested.callerAgentId !== '' ? requested.callerAgentId : null
}

function rolesOf(options) {
  const requested = options !== undefined && options !== null && Array.isArray(options.roles) ? options.roles : ALL_ROLES
  const roles = []
  for (const role of requested) {
    if (ALL_ROLES.indexOf(role) >= 0 && roles.indexOf(role) < 0) roles.push(role)
  }
  return roles.length === 0 ? ALL_ROLES.slice() : roles
}

/** The task-id slug `agentNameFor` builds a child name from (task-agents' slug). */
function taskSlugOf(taskId) {
  const slugged = String(taskId === undefined || taskId === null ? '' : taskId)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 18)
  return slugged === '' ? 'task' : slugged
}

/**
 * T-261: does an agent NAME belong to this card in this role?
 *
 * A stage child is named `<role>-<task slug>-<token>`, and the slug inside a
 * generated name is TRIMMED to that name's token length — so the only safe test
 * is to rebuild the name from the token parsed out of it (the same rule
 * task-agents use when a release scans the tree). Comparing raw prefixes would
 * let T-1 claim the children of T-1-extra. Names are compared case-insensitively:
 * a host catalog row may keep a Session's original casing.
 */
export function stageChildNameMatches(role, taskId, name) {
  if (typeof name !== 'string' || name === '') return false
  const lowered = name.toLowerCase()
  if (lowered.indexOf(role + '-') !== 0) return false
  const rest = lowered.slice(role.length + 1)
  if (rest === taskSlugOf(taskId)) return true
  const cut = rest.lastIndexOf('-')
  if (cut <= 0) return false
  const token = rest.slice(cut + 1)
  if (token === '') return false
  return agentNameFor(role, taskId, token).toLowerCase() === lowered
}

function recordedIdsOf(task, roles) {
  const ids = []
  const push = function (id) {
    if (typeof id === 'string' && id !== '' && ids.indexOf(id) < 0) ids.push(id)
  }
  if (task !== null && task !== undefined) {
    if (roles.indexOf('worker') >= 0) push(task.assignee === null || task.assignee === undefined ? null : task.assignee.session)
    if (roles.indexOf('reviewer') >= 0) {
      push(task.review === null || task.review === undefined || task.review.deliveredTo === null || task.review.deliveredTo === undefined ? null : task.review.deliveredTo.id)
    }
    if (roles.indexOf('tester') >= 0) {
      push(task.test === null || task.test === undefined || task.test.deliveredTo === null || task.test.deliveredTo === undefined ? null : task.test.deliveredTo.id)
    }
  }
  return ids
}

export function createStageService(options) {
  const opts = options === undefined || options === null ? {} : options
  const agents = opts.taskAgents
  if (agents === null || agents === undefined) {
    const unavailable = async function () {
      return { ok: false, code: 'agent-runtime-unavailable', message: 'no task-agent runtime' }
    }
    return {
      available: false,
      async startReviewer() { return unavailable() },
      async startTester() { return unavailable() },
      async sendAssignee() { return unavailable() },
      async release() { return false },
      async releaseTask(task) {
        return Object.assign(await unavailable(), { taskId: task === null || task === undefined ? null : task.id, released: [], interrupted: [], unresolved: [], failed: [], deferred: [] })
      },
      async drainDeferredReleases() { return [] },
      markCallerReturned() { return false },
      async liveStageChildren() {
        return { ok: false, code: 'agent-runtime-unavailable', message: 'no task-agent runtime', rows: null }
      },
    }
  }
  /** The stage child a card's round recorded, or null. */
  function deliveredChildOf(task, kind) {
    if (task === null || task === undefined) return null
    const record = kind === 'reviewer' ? task.review : task.test
    const delivered = record === null || record === undefined ? null : record.deliveredTo
    if (delivered === null || delivered === undefined) return null
    if (typeof delivered.id !== 'string' || delivered.id === '') return null
    return { id: delivered.id, name: typeof delivered.name === 'string' ? delivered.name : null }
  }

  /**
   * RUNNING children of a card's root, or null when the facade cannot tell.
   *
   * T-204 review: DSH's subagent catalog is append-only — a disposed child stays
   * a row with activity:'inactive' (the same note api.mjs / task-agents carry).
   * Catalog membership is therefore NOT proof that a child is still executing;
   * counting it made every replacement refuse after a successful dispose. A row
   * whose activity is missing is kept (a facade that cannot tell is treated as
   * "still running", never as proof of a release).
   */
  async function liveChildIds(task) {
    if (agents === null || agents === undefined) return null
    const rootId = task !== null && task !== undefined && typeof task.ownerSession === 'string' && task.ownerSession !== '' ? task.ownerSession : null
    if (rootId === null) return null
    let rows = null
    try {
      if (typeof agents.listAgentsFor === 'function') rows = await agents.listAgentsFor(rootId)
      else if (typeof agents.listFor === 'function') rows = await agents.listFor(rootId)
    } catch (error) {
      rows = null
    }
    if (Array.isArray(rows) === false) return null
    const ids = new Set()
    for (const row of rows) {
      if (row === null || row === undefined) continue
      if (row.activity === 'inactive') continue
      ids.add(String(row.id))
    }
    return ids
  }

  /**
   * T-261: the live stage children of ONE card, WITH their names.
   *
   * The orphan reconciler needs more than "some id is live": a child may only be
   * adopted for a round when its NAME proves it is that card's child in that
   * role. This is the same list read `liveChildIds` already pays for, kept
   * separate so the release path never starts depending on a name it does not
   * need.
   *
   * `rows: null` means "cannot tell" (no runtime, no owning Session, an
   * unreadable catalog) — never read as "no child". The DSH catalog is
   * append-only, so a DISPOSED child stays a row with activity:'inactive': those
   * rows are returned too (the caller filters), because that is the only proof
   * the reconciler can get that a recorded delivery's child terminated.
   */
  async function liveStageChildren(task, kind) {
    if (agents === null || agents === undefined) {
      return { ok: false, code: 'agent-runtime-unavailable', message: 'no task-agent runtime', rows: null }
    }
    const rootId = task !== null && task !== undefined && typeof task.ownerSession === 'string' && task.ownerSession !== '' ? task.ownerSession : null
    if (rootId === null) return { ok: false, code: 'no-root', message: 'the card names no owning Session', rows: null }
    let rows = null
    try {
      if (typeof agents.listAgentsFor === 'function') rows = await agents.listAgentsFor(rootId)
      else if (typeof agents.listFor === 'function') rows = await agents.listFor(rootId)
    } catch (error) {
      rows = null
    }
    if (Array.isArray(rows) === false) return { ok: false, code: 'agent-tree-unavailable', message: 'the agent tree did not answer for ' + rootId, rows: null }
    const taskId = task !== null && task !== undefined && task.id !== undefined && task.id !== null ? String(task.id) : ''
    const children = []
    for (const row of rows) {
      if (row === null || row === undefined) continue
      const id = row.id !== undefined ? row.id : row.sessionId
      if (id === undefined || id === null || String(id) === '') continue
      if (stageChildNameMatches(kind, taskId, row.name) === false) continue
      children.push({
        id: String(id),
        name: typeof row.name === 'string' && row.name !== '' ? row.name : null,
        activity: row.activity === undefined || row.activity === null ? null : String(row.activity),
      })
    }
    return { ok: true, rows: children }
  }

  /**
   * T-197: a card has at most ONE live stage child per role. A re-delivery
   * (refreshMerge opens a new review round, a takeover re-sends the brief)
   * disposes the previous child FIRST; if it cannot be disposed, a second one is
   * never started behind it.
   */
  async function disposePriorChild(kind, task) {
    const prior = deliveredChildOf(task, kind)
    if (prior === null) return { ok: true, replaced: null }
    const disposed = await releaseTaskImpl(task, { roles: [kind], reason: 'replacing the previous ' + kind })
    const live = await liveChildIds(task)
    if (live !== null && live.has(prior.id)) {
      return {
        ok: false,
        code: 'stage-child-still-live',
        message: 'the previous ' + kind + ' (' + prior.id + ') is still running; refusing to start a second one',
        replaced: { agentId: prior.id, released: false },
      }
    }
    return { ok: true, replaced: { agentId: prior.id, released: disposed !== null && disposed.ok === true } }
  }

  async function start(kind, task, brief, extra) {
    // T-214: the caller names the directory the stage child must start in (a
    // tester passes the candidate checkout it tests). A missing path is passed
    // through as "no cwd"; the stage never guesses one.
    const requested = extra === undefined || extra === null ? {} : extra
    const spawnOptions = typeof requested.cwd === 'string' && requested.cwd.trim() !== '' ? { cwd: requested.cwd.trim() } : undefined
    try {
      const prior = await disposePriorChild(kind, task)
      if (prior.ok !== true) return prior
      const started = kind === 'reviewer'
        ? await agents.startReviewer(task, brief, spawnOptions)
        : await agents.startTester(task, brief, spawnOptions)
      return {
        ok: true,
        agentId: started.agentId,
        name: started.name,
        target: { name: started.name, id: started.agentId },
        created: [{ name: started.name, id: started.agentId, kind: kind }],
        reused: [],
        refused: [],
        replaced: prior.replaced,
        kind: kind,
      }
    } catch (error) {
      return { ok: false, code: 'spawn-failed', message: String((error && error.message) || error) }
    }
  }

  /** The per-root task-agent set, when the facade can still resolve it. */
  function instanceFor(task) {
    if (typeof agents.taskAgentsFor !== 'function') return null
    const rootId = task !== null && task !== undefined && typeof task.ownerSession === 'string' ? task.ownerSession : null
    if (rootId === null || rootId === '') return null
    try {
      return agents.taskAgentsFor(rootId)
    } catch (error) {
      return null
    }
  }

  /**
   * Release every stage child of one card by role, including children whose handle
   * map was lost. T-197: the one-live-stage-child rule reuses this before a
   * replacement starts, so a card is never worked by two reviewers/testers.
   */
  async function releaseTaskImpl(task, options) {
    const releaseOptions = options === undefined || options === null ? {} : options
    const roles = rolesOf(releaseOptions)
    const taskId = task !== null && task !== undefined && task.id !== undefined ? String(task.id) : null
    // T-185: a verdict action runs inside its caller's turn; the caller must
    // never be disposed before the tool result reaches it.
    const callerAgentId = callerAgentIdOf(releaseOptions)
    const instance = instanceFor(task)
    if (instance !== null && typeof instance.releaseTask === 'function') {
      try {
        const result = await instance.releaseTask(task, { roles: roles, reason: releaseOptions.reason, signal: releaseOptions.signal, callerAgentId: callerAgentId })
        if (result !== null && result !== undefined && typeof result === 'object') {
          const released = Array.isArray(result.released) ? result.released : []
          const failed = Array.isArray(result.failed) ? result.failed : []
          const unresolved = Array.isArray(result.unresolved) ? result.unresolved : []
          const deferred = Array.isArray(result.deferred) ? result.deferred : []
          if (result.ok === true || released.length > 0 || failed.length > 0 || unresolved.length > 0 || deferred.length > 0) {
            return Object.assign({}, result, { deferred: deferred })
          }
        }
      } catch (error) {}
    }
    // Fallback: only the ids the board itself recorded. This is the path for
    // a facade that cannot resolve the root (or an older task-agent set).
    const released = []
    const unresolved = []
    const deferred = []
    for (const id of recordedIdsOf(task, roles)) {
      if (callerAgentId !== null && id === callerAgentId) {
        // Queue the self-release; the process-wide reconciler retires it after
        // the caller's turn ends. Never disposed from inside the action.
        const entry = deferReleaseAgent(id, {
          taskId: taskId,
          rootId: task === null || task === undefined || typeof task.ownerSession !== 'string' ? null : task.ownerSession,
          reason: releaseOptions.reason,
        })
        deferred.push({ agentId: id, name: null, role: null, sources: ['record'], queued: entry !== null })
        continue
      }
      let ok = false
      try {
        ok = await agents.release(id, { callerAgentId: callerAgentId })
      } catch (error) {
        ok = false
      }
      if (!ok) {
        // The root may no longer resolve at all; the process-wide receipt is
        // still enough to dispose this exact child after a reload.
        try {
          ok = await releaseAgent(id)
        } catch (error) {
          ok = false
        }
      }
      if (ok) released.push({ agentId: id, name: null, role: null, sources: ['record'] })
      else unresolved.push({ agentId: id, name: null, role: null, sources: ['record'] })
    }
    return { ok: unresolved.length === 0, taskId: taskId, roles: roles, released: released, interrupted: [], unresolved: unresolved, failed: [], deferred: deferred }

  }

  return {
    available: true,
    startReviewer(task, brief, extra) { return start('reviewer', task, brief, extra) },
    liveStageChildren(task, kind) {
      return liveStageChildren(task, kind)
    },
    startTester(task, brief, extra) { return start('tester', task, brief, extra) },
    async release(agentId, options) {
      if (typeof agentId !== 'string' || agentId === '') return false
      const releaseOptions = options === undefined || options === null ? {} : options
      // T-185: the caller of a verdict action is in flight; queue its retirement
      // instead of disposing the activation its tool result is still owed to.
      if (typeof releaseOptions.callerAgentId === 'string' && releaseOptions.callerAgentId !== '' && releaseOptions.callerAgentId === agentId) {
        deferReleaseAgent(agentId, { taskId: releaseOptions.taskId, reason: releaseOptions.reason })
        return false
      }
      try {
        if (await agents.release(agentId, releaseOptions)) return true
      } catch (error) {}
      // The per-root handle map can be gone (plugin reloaded) while the child is
      // still alive: the process-wide activation receipt is the last capability.
      try {
        return await releaseAgent(agentId)
      } catch (error) {
        return false
      }
    },
    /**
     * Release every stage child of one card by role, including children whose
     * handle map was lost. Prefers the root's task-agent set (which can also scan
     * the live agent tree by name); falls back to the ids the board recorded.
     */
    releaseTask(task, options) {
      return releaseTaskImpl(task, options)
    },
    /**
     * T-185: the verdict action has computed its result. Only now may the
     * reconciler start the bounded wait of the caller's deferred self-release.
     */
    markCallerReturned(agentId) {
      return markDeferredReleaseReturned(agentId)
    },
    /** T-185: retire queued self-releases whose turn has ended. */
    async drainDeferredReleases(options) {
      try {
        return await reapDeferredReleases(options)
      } catch (error) {
        return []
      }
    },
    async sendAssignee(task, text) {
      const id = task !== null && task !== undefined && task.assignee !== null && task.assignee !== undefined ? task.assignee.session : null
      if (typeof id !== 'string' || id === '') return { ok: false, code: 'no-assignee', message: 'task has no assignee Session id' }
      try {
        await agents.send(id, text, { rootId: task.ownerSession })
        return { ok: true, agentId: id }
      } catch (error) {
        return { ok: false, code: 'send-failed', message: String((error && error.message) || error) }
      }
    },
  }
}
