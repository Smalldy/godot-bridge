import { AGENT_LIST_TIMEOUT_MS } from './task-agents.mjs'
import * as model from './service.mjs'
import { HANDOFF_ACTIVE_STATUSES, buildHandoff, handoffNextCode } from './handoff.mjs'
import { projectRefOf, projectIdOf } from './board.mjs'
import { compareSessionRecency } from './state.mjs'
import { dispatchPort } from './dispatch-port.mjs'

const {
  lead: { sessionLastActiveAt },
  workspace: { sessionWorkspaceOf },
} = dispatchPort

export function createProjectScope({
  opts, taskAgents, pruneBoundedCache, boundedAwait, state, clock, readBoardOrFail,
}) {
  // host-read caches, so one panel poll is not one host inventory.
  // The full snapshot used to rebuild the SAME host state on every poll: one
  // subagent listing per session the board mentions (twice when the panel
  // session was also a card owner) and a DSH sessions-directory scan per
  // participating session. Both reads are memoised for a short window and
  // single-flighted, so:
  //   - a poll inside the window reuses the answer (warm),
  //   - concurrent requests share ONE host call instead of stacking,
  //   - /meta can serve a warm answer in well under the 2 s budget.
  //
  // the window is a DISPLAY window, not evidence, and the catalog read it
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

  // the ONE host-tree read a /meta request may still wait for. It is the
  // same bound T-221 gave the last-resort agent-tree read, so a hung catalog can
  // never hold a poll past it: past the bound the answer degrades (handoff
  // partial, agent tree unavailable) instead of failing. A test / an operator can
  // tighten it with GODOT_BRIDGE_AGENT_TREE_TIMEOUT_MS.
  const agentTreeTimeoutMs = (() => {
    const raw = Number(process.env.GODOT_BRIDGE_AGENT_TREE_TIMEOUT_MS)
    if (Number.isFinite(raw) && raw > 0) return Math.floor(raw)
    return Number.isFinite(opts.agentTreeTimeoutMs) ? Math.max(1, Math.floor(opts.agentTreeTimeoutMs)) : AGENT_LIST_TIMEOUT_MS
  })()

  // the /meta scope is the expensive half of the answer, so it is cached
  // and single-flighted PER PROJECT (not per project|session): two panels on one
  // project must pay for ONE hot-set read sequence. The window is short enough
  // that a new session or a liveness change is never hidden for long.
  //
  // the base is cached when ITS build completes, but the answer that used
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
    // a LIVENESS decision (handoff/takeover) reads fresh: a cached
    // "alive" row must never outlive the child it describes. Display-only
    // callers (the agent tree pill, the advisory /meta handoff) use the window.
    //
    // the window is separate for a FAILED read (it is not evidence, so it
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
        // a FAILED read is remembered for the short window only. It is not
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

  /** The session a card belongs to, or null for a legacy ownerless card. */
  function cardOwnerSessionOf(task) {
    return task !== null && task !== undefined && typeof task.ownerSession === 'string' && task.ownerSession !== '' ? task.ownerSession : null
  }

  /**
   * what the handoff inventory needs to know about ONE card's executors.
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
   * the handoff inventory of one board, for one panel session.
   * 'sessions' defaults to the project's participating set (registry / board
   * owners); a caller that already read it passes it in so one snapshot reads it
   * once. Also feeds sessionSummaries, so liveness has ONE definition.
   */
  /**
   * Live child Session ids per root, for the cards on this board.
   *
   * the roots are read CONCURRENTLY. The old loop awaited one host
   * listing per owner session one after another, which on a board with many
   * owners turned the metadata build into a serial chain of host round-trips.
   * The listings themselves are shared with the agent tree (agentRowsFor), so
   * the panel session is not read twice in one answer.
   *
   * the read is a WAIT, so the caller decides how much of it it can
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
    // only a card still IN PROGRESS can appear in the handoff inventory,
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
    // TAKEOVER evidence. This path is the one that may move another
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
      // one memoised DSH activity read per session per window, not one
      // uncached directory scan per participating session on every poll.
      sessionActiveAtOf: (id) => sessionActiveCached(id),
      executorStatesOf: (task) => executorStatesOf(task, alive.byRoot.get(task !== null && task !== undefined ? task.ownerSession : null)),
    })
  }

  /**
   * the per-session view of ONE project.
   *
   * Every participating session gets its own row — its own team, its own card
   * count, its own liveness — so the panel never has to read the CURRENT
   * session's team as if it were the project's team.
   *
   * liveness comes from the handoff inventory (ONE definition), so a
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
   * the paging request a /meta answer was asked for.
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
   * the hot ORDER. The session that ASKED is always first (a panel must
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
   * the ordering ONE scope walk uses.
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
   * the PROJECT-level half of a paged scope — the hot working set.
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
   * the hot working set is the ACTIVE (host-unarchived) sessions. The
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
      // the whole project's archived count, not this page's.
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
   * the project base, cached for a short TTL and SINGLE-FLIGHTED per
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
   * one paged /meta scope answer — the shared project base with THIS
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
   * the inventory is unchanged, but the host tree that would prove a
   * CLEARANCE is read through a display window and bounded by one budget — a
   * history page does not read it at all. Past the bound, or off the hot page,
   * the handoff answers `partial` with its eligibility UNEVALUATED, and the
   * takeover action re-reads this fresh (unbounded) before it may write.
   *
   * the host's ARCHIVED sessions shape the page, not the project's size.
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
    // the ordering is the VIEW's (active-only for hot, archive-aware for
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
    // this is the read that made /meta 17-20 s (T-287). It is NOT on the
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
      // true only when the HOST archived this session.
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
      // liveness came from the host (DSH directory) for the page.
      livenessSource: 'host',
      light: false,
      sessionSummaries: summaries,
      currentSessionProject: currentSessionProject,
      handoff: handoff,
      // the page, its position, and the size of the project's recorded
      // participation set (never the size of this page).
      sessions: sessions,
      summaries: summaries,
      total: base.total,
      limit: request.limit,
      mode: request.mode,
      cursor: request.cursor,
      truncated: nextCursor !== null,
      nextCursor: nextCursor,
      // the archive's place in the project and in this page. `total`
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
   * the project/session SCOPES of one snapshot.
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
      // 'registry' means the status is registry/lease evidence only;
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
      // foreign in-progress cards + liveness + takeover eligibility.
      handoff: handoff,
    }
  }

  /**
   * the next step for an UNRESOLVED handoff (another session's cards are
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
   * nextStep belongs to the PANEL SESSION, never to the project.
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
      // another session's in-progress cards must be resolved FIRST. Until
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
   * the ONE session gate create/start share with the snapshot.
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

  return {
    handoffOf, sessionGateFor, hostReads, agentRowsFor, pagedProjectScopeOf, projectScopeOf,
    agentTreeTimeoutMs, nextStepForScope, scopeRequestOf, META_CACHE_TTL_MS,
  }
}
