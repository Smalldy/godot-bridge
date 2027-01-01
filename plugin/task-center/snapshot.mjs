import { boardCacheStats, boardPath, boardSizeReport, projectIdOf, readRoleConfig, projectRefOf } from './board.mjs'
import { messageOf, ok, failure } from './api-result.mjs'
import * as model from './service.mjs'
import * as locks from './locks.mjs'
import { isFreshEnvironmentReading } from './environment.mjs'
import { resolve } from 'node:path'
import { boardTimeline } from './timeline.mjs'
import { buildTaskSummary, buildTaskDetail, buildBoardSummary } from './read-model.mjs'
import { normaliseArchiveSettings, archivedIndexRows } from './archive.mjs'
import { dispatchPort } from './dispatch-port.mjs'

const {
  workspace: { isTransientEnvironmentCode, probeWorktree },
} = dispatchPort

export function createSnapshot({
  ctx, hostReads, activity, state, scheduler, git, merger, taskAgents, agentRowsFor, boundedAwait,
  pagedProjectScopeOf, projectScopeOf, agentTreeTimeoutMs, worktreeSnapshot, archiveInfo,
  currentDecisionPolicyView, rolePreviewsFor, nextStepForScope, readBoardOrFail, clock,
  scopeRequestOf, META_CACHE_TTL_MS, pruneBoundedCache, readViewOf, decisionStore,
  withDecisionPolicy, archivedTask, readArchivedCards, summaryOf, worktreeRootOf,
}) {
  /** How long one main-checkout cleanliness read is trusted by the panel payload. */
  const ENVIRONMENT_CACHE_MS = 4000

  const STATUS_RANK = { pending: 0, running: 1, reviewing: 2, testing: 3, blocked: 4, done: 5, cancelled: 6 }

  const metaCache = new Map()

  const metaFlights = new Map()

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
    // the board memo counters are measured like the host reads, so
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
            // how the scope was answered — built here (and how many
            // sessions that build read), reused inside the TTL, or joined to a
            // build another request had already started.
            scopeBuild: hostReads.scopeBuild - baseline.scopeBuild,
            scopeBuildCached: hostReads.scopeBuildCached - baseline.scopeBuildCached,
            scopeBuildShared: hostReads.scopeBuildShared - baseline.scopeBuildShared,
            scopeSessions: hostReads.scopeSessions - baseline.scopeSessions,
            // board decodes this request paid for, and reads answered by the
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

  // a cursored scope page answers the page and nothing else — every host
  // inventory segment is deferred, exactly like the light first paint.
  const DEFERRED_ACTIVITY = { available: false, error: 'deferred', source: 'board', limit: 0, count: 0, total: 0, truncated: false, cursor: null, entries: [] }

  const METADATA_FIELDS = ['scope', 'agentTree', 'agentHistory', 'worktrees', 'environment', 'activityEvents', 'roles', 'rolePreviews', 'decisionPolicy', 'archive', 'nextStep']

  /** The in-memory activity ring for the snapshot (newest first). */
  function activitySnapshot() {
    if (activity === null || typeof activity.snapshot !== 'function') {
      return { available: false, limit: 0, count: 0, pushed: 0, actors: { system: 0, host: 0, agent: 0 }, entries: [] }
    }
    return Object.assign({ available: true }, activity.snapshot())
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
   * The main-checkout environment the panel shows next to dispatch: is the tree
   * clean right now, when was that read, and are any cards waiting on it? The
   * read is cached for a few seconds (it is a git subprocess on a 2.5 s poll) and
   * the per-card streaks come from the dispatcher, which owns them (T-108).
   */
  const environmentCache = { project: null, at: 0, value: null }

  async function environmentSnapshot(projectPath, now, board) {
    const projectId = projectIdOf(projectPath)
    // ask the dispatcher for THIS project's reading. Its probe slot used to
    // be global (last tick wins), which showed another project's tree in here.
    const schedulerStatus = scheduler === null || scheduler === undefined || typeof scheduler.status !== 'function' ? null : scheduler.status(projectPath)
    const fromDispatcher = schedulerStatus !== null && schedulerStatus.environment !== undefined && schedulerStatus.environment !== null ? schedulerStatus.environment : null
    const retrying = fromDispatcher === null || !Array.isArray(fromDispatcher.retrying) ? [] : fromDispatcher.retrying
    const escalated = fromDispatcher === null || !Array.isArray(fromDispatcher.escalated) ? [] : fromDispatcher.escalated
    // The dispatcher probes once per running pass; its reading is the one to show —
    // but ONLY when that probe names this project. Streaks (retrying/escalated/
    // dirty) are already project-filtered by the dispatcher status.
    if (isFreshEnvironmentReading(fromDispatcher, projectId, now)) {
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

  /**
   * the real merge-queue reading, or null when this host has no merger.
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
   * The live execution tree for the panel: the exact root plus every ACTIVE
   * child. This is derived from the runtime on every snapshot; there is no
   * roster file.
   *
   * this listing is ACTIVE-ONLY. The DSH catalog is append-only (a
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
    // /meta gives this segment a bound. A host catalog that cannot answer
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
    // the stage sessions the board OWNS right now, one entry per Session.
    // A row claimed here is a CURRENT executor even when the host reports it
    // inactive (the card handed that stage to it), so it stays on the tree.
    const liveAgents = model.liveStageAgentsOf(board)
    // The sessions only ENDED cards still record: history, even when the host
    // still reports the child running (a not-yet-retired catalog row).
    const historyAgents = model.recordedStageAgentIdsOf(board)
    try {
      // the SAME cached listing the handoff inventory reads; the panel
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
        // ACTIVE-ONLY membership. A history row — inactive, or running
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
   * the dispatcher's panel block, or null when it cannot answer. The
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
   * the DEFERRED half of one snapshot — every block a first paint does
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
    // the /meta answer reads the PAGED (hot working set) scope; every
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
      // the /meta answer bounds the host tree it waits for (the same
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
      // only /meta?scope=history fills this; the hot answer names the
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
   * the activity timeline as its OWN read.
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
   * the OPTIONS take cursor only. `opts.since` was the old request name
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
   * the /meta answer — the deferred half of the snapshot on its own.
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
   * the SCOPE inside it is PAGED. The default answer carries the hot
   * working set (the asking session + the newest `limit` sessions) and a
   * nextCursor for the rest; `scope=history`/a cursor reads a lightweight page
   * instead of rebuilding anything. The scope itself is cached per PROJECT (see
   * scopeBaseFor), so two sessions on one project share one build.
   *
   * the host agent tree is never allowed to hold this answer. The one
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
    // what page the caller asked for. History mode is a READ of the
    // lightweight session index, so it is neither served from nor written to the
    // shared metadata cache (a cached answer always describes the page it was
    // built for).
    const scopeRequest = scopeRequestOf(opts)
    const historyMode = scopeRequest.mode === 'history'
    // the TTL check runs BEFORE the board is read. It used to run after, so
    // a warm /meta decoded the whole 5 MB board only to discover the answer was
    // already known. The board is still read below (the activity timeline carries
    // this request's cursor and cannot be served from the build), but on a warm
    // answer that read is a stat-validated cache hit — a lookup, not a decode.
    const projectRef = projectRefOf(projectPath)
    // the page size is part of the key — the cached answer carries the
    // page it was built for, so a different limit is a different answer.
    // the archive flag does NOT need to be part of the key: it only shapes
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
    // a HISTORY page answers the page (and the session next step) only.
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
          // history keeps the archived sessions unless the caller asked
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
      // the agent HISTORY entry point. The hot tree is active-only, so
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
          // the /meta scope answers the hot working set, paged.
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
    // the panel session is resolved ONCE. Every block below either speaks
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
    // opt-in per-segment timings (`/state?...&timings=1`), so a slow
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
    // ONE view per request. /state.tasks, /state.queue, /list and the tool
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
    // Only dispatch advances deadlines. Polling reads the committed queue.
    let pendingDecisions = []
    let decisionsError = null
    // the sweep/queue generation. The client treats this snapshot's
    // `decisions` as a BOOTSTRAP (and drops an answer whose revision is older
    // than the queue it already shows); decisionList answers the same number.
    let decisionRevision = null
    const decisionsStarted = Date.now()
    try {
      const queue = await decisionStore.pending(projectPath)
      if (queue.ok === true) {
        pendingDecisions = queue.pending.map(withDecisionPolicy)
        decisionRevision = Number.isFinite(queue.revision) ? queue.revision : null
      } else {
        decisionsError = queue.code === undefined ? 'unreadable' : queue.code
      }
    } catch (error) {
      decisionsError = 'unreadable'
    }
    if (segments !== null) segments.decisions = Date.now() - decisionsStarted
    const registryStatus = typeof state.registryStatus === 'function' ? state.registryStatus() : null
    const projectRef = projectRefOf(projectPath)
    // the deferred half of the snapshot, built ONCE for both callers and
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
    // the project/session scopes are an EXPLICIT source, not something the
    // panel has to infer from "the current team". The board belongs to the
    // project; each participating session owns its own team and its own cards.
    //
    // the light answer reads the LIGHT scope (registry evidence, no host
    // inventory); a failure degrades to null without taking the board down.
    let scope = null
    if (heavy !== null) scope = heavy.scope
    else if (light === true) {
      scope = await guardedSegment(heavyErrors, segments, 'scope', null, () =>
        projectScopeOf(projectPath, board, panelSession, { light: true, resolveSessionProjects: opts.resolveSessionProjects !== false }),
      )
    }
    // consistency is about THIS board vs THIS panel session — never about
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
      // the explicit project/session source (see projectScopeOf).
      scope: scope,
      version: board.version,
      seq: seq,
      full: full,
      removed: removed,
      // the archive index is part of the deferred metadata (the cards do
      // not need it). T-242: the LIGHT answer still names the count it already
      // knows for free — the board's own archived-card index — so the status line
      // and the settings page never show "0 archived" while /meta is in flight;
      // /meta then replaces it with the FILE count (legacy archives included).
      archivedCount: heavy === null ? (Array.isArray(board.archivedDone) ? board.archivedDone.length : 0) : heavy.archive.archivedCount,
      archiveRange: heavy === null ? DEFERRED_ARCHIVE.archiveRange : heavy.archive.archiveRange,
      updatedAt: board.updatedAt,
      dispatch: board.dispatch,
      // the archive settings the settings page edits, plus the size of the
      // archived-card index. Both live on the board, so this costs no extra read;
      // the AUTHORITATIVE archived count stays the deferred /meta field above
      // (it counts the archive FILE, legacy files included).
      archiveSettings: normaliseArchiveSettings(board.archive),
      archivedIndexCount: Array.isArray(board.archivedDone) ? board.archivedDone.length : 0,
      roles: heavy === null ? null : heavy.roles,
      rolePreviews: heavy === null ? null : heavy.rolePreviews,
      worktrees: heavy === null ? DEFERRED_WORKTREES : heavy.worktrees,
      // the host action ring stays (the status page renders its host-check
      // and error rows); the board-derived TIMELINE moved to GET /activity?cursor=
      // (T-236) and is no longer attached to /state.
      activity: activitySnapshot(),
      // Sweep telemetry (merged/skipped counts) — deliberately NOT an event.
      lastSweep: state.memory.maintenanceByProject.get(projectRef.id) ?? null,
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
      // the REAL merge queue, read from the merger that owns it. A host
      // without a merger answers null — never a fabricated zero.
      mergeQueue: timer === null ? mergerQueueStatus() : await timer.measure('mergeQueue', () => mergerQueueStatus()),
      // pending host decisions (one-shot, server deadline). Resolved
      // history is served by decisionList, not by the polling snapshot.
      // `decisions` + `decisionRevision` are the BOOTSTRAP pair. The client
      // seeds its decisions domain from the first answer and then keeps the queue
      // fresh through decisionList (same revision numbering), so an older /state
      // answer can never repaint a newer queue.
      decisions: pendingDecisions,
      decisionRevision: decisionRevision,
      decisionsError: decisionsError,
      // the resolved decision policy (global default + project override)
      // the settings page edits. Deferred from the light first paint like roles.
      decisionPolicy: heavy === null ? null : heavy.decisionPolicy,
      tasks: tasks,
      locks: locks.view(readView.locks, board, now).map((lock) =>
        Object.assign({}, lock, { waiters: lockWaiters(board, lock) }),
      ),
      // the panel's scheduler block (including its environment) is scoped
      // to the project this snapshot is for.
      // a dispatcher that throws is a MISSING block, never a dead board.
      scheduler: schedulerStatusOf(projectPath),
      // "is the main tree clean, and when was that checked" — the panel uses
      // it to tell a merge-window blip from a really dirty checkout.
      environment: heavy === null ? null : heavy.environment,
      // v3: the live execution tree is the root Agent plus every live descendant.
      // It is the only membership view the new panel uses; `team` below remains
      // for the old direct API surface until that surface is deleted.
      agentTree: heavy === null ? DEFERRED_AGENT_TREE : heavy.agentTree,
      nextStep: heavy === null ? null : heavy.nextStep,
      // what this answer DEFERRED, and which deferred segment failed.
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
   * ONE board read for an agent caller — the first page of TaskSummary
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
      locks: locks.view(readView.locks, board, now),
    })
  }

  return {
    snapshot, taskList, boardPage, boardSizeOf, environmentSnapshot, metadata, activityTimeline,
    taskDetail,
  }
}
