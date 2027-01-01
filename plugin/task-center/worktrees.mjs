import { failure, ok } from './api-result.mjs'

export function createWorktrees({
  opts, git, readBoardOrFail,
}) {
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
   * the task id encoded in the DIRECTORY or BRANCH name, independent of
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

  // worktree inventory (git worktree list) and the expensive dirty/merged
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
    // the probe answer carries the inventory numbers too. The status card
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
   * preview or execute the removal of stale worktrees. Only NON-main,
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

  return {
    worktreesCleanup, invalidateWorktreeCaches, worktreesProbe, worktreeSnapshot,
  }
}
