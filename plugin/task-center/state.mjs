/**
 * The state the task center's surfaces share.
 *
 * One object owns the board (through the CAS storage layer) and the in-memory
 * file locks, so the tool, the HTTP route and the scheduler all see the same
 * truth. The only thing that differs between surfaces is who is calling.
 */

import { readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { createSessionLookup } from './session-lookup.mjs'
import { join, resolve } from 'node:path'
import {
  PROJECT_ACTIVE_MS,
  mergeProjectSessions,
  normaliseProjectSessions,
  projectRefOf,
  readBoard,
  readProjectRegistry,
  resolveProjectRoot,
  updateBoard,
  writeProjectRegistry,
} from './board.mjs'
import { emptyLocks, expire as expireLocks } from './locks.mjs'

/** A readable message for anything thrown; state must never throw at a caller. */
function messageOf(error) {
  return error === null || error === undefined ? 'unknown error' : String((error && error.message) || error)
}

/**
 * T-239: the RECENCY order of participating sessions — newest lastSeenAt first,
 * then newest firstSeenAt, then the id (so the order is total and stable).
 *
 * A session the registry/board has never timestamped has NO recency and sorts
 * last; nothing is guessed from the clock. This is deliberately pure: paging
 * must be a function of the LIGHTWEIGHT index alone, so the same list always
 * yields the same pages. Exported because the API cuts and continues cursors
 * with the very same comparison.
 */
export function compareSessionRecency(left, right) {
  const leftLast = typeof left.lastSeenAt === 'string' ? left.lastSeenAt : ''
  const rightLast = typeof right.lastSeenAt === 'string' ? right.lastSeenAt : ''
  const byLast = rightLast.localeCompare(leftLast)
  if (byLast !== 0) return byLast
  const leftFirst = typeof left.firstSeenAt === 'string' ? left.firstSeenAt : ''
  const rightFirst = typeof right.firstSeenAt === 'string' ? right.firstSeenAt : ''
  const byFirst = rightFirst.localeCompare(leftFirst)
  if (byFirst !== 0) return byFirst
  return String(left.sessionId).localeCompare(String(right.sessionId))
}

/**
 * T-240: one session id in canonical form.
 *
 * DSH names a session both with and without the `session-` prefix (the sessions
 * tree writes `session-<id>` or `<id>`), so archive membership is compared on
 * the canonical id instead of guessing which spelling the store recorded.
 */
export function canonicalSessionId(sessionId) {
  const text = typeof sessionId === 'string' ? sessionId.trim() : ''
  return text.indexOf('session-') === 0 ? text.slice('session-'.length) : text
}

/**
 * T-240: the HOST's archive state — which sessions DSH has archived.
 *
 * The source is the host workspace store (`<home>/.dsh/storages/workspace.json`
 * → `global.archivedSessionIds`), NEVER a guess from the sessions tree: a DSH
 * session directory that still exists says a session was once seen, not that it
 * is active, and a missing one says nothing at all. A host without the store (or
 * one that cannot read it) answers "nothing archived", never "everything old is
 * archived".
 *
 * The store is re-read only when its stat changes, so a /meta poll pays one stat
 * instead of parsing the file every answer. GODOT_BRIDGE_WORKSPACE_STORAGE
 * points the reader at another host store (alternative DSH homes and fixtures),
 * exactly like GODOT_BRIDGE_SESSIONS_DIR does for the sessions tree.
 */
export function createSessionArchive(options) {
  const o = options === undefined || options === null ? {} : options
  const home = typeof o.homeDir === 'string' && o.homeDir.length > 0 ? o.homeDir : homedir()
  const envPath =
    typeof process.env.GODOT_BRIDGE_WORKSPACE_STORAGE === 'string' && process.env.GODOT_BRIDGE_WORKSPACE_STORAGE !== ''
      ? process.env.GODOT_BRIDGE_WORKSPACE_STORAGE
      : null
  const storagePath =
    typeof o.storagePath === 'string' && o.storagePath.length > 0 ? o.storagePath : envPath !== null ? envPath : join(home, '.dsh', 'storages', 'workspace.json')
  const readFile = typeof o.readFile === 'function' ? o.readFile : (path) => readFileSync(path, 'utf8')
  const statOf =
    typeof o.stat === 'function'
      ? o.stat
      : (path) => statSync(path)
  // { key, ids, canonical } — keyed by the stat of the store that produced it.
  let cache = { key: null, ids: new Set(), canonical: new Set() }
  function readStore() {
    let info = null
    try {
      info = statOf(storagePath)
    } catch (error) {
      info = null
    }
    if (info === null || info === undefined) {
      cache = { key: null, ids: new Set(), canonical: new Set() }
      return cache
    }
    const mtime = info.mtimeMs === undefined ? info.mtime : info.mtimeMs
    const key = String(mtime) + '|' + String(info.size)
    if (cache.key === key) return cache
    const ids = new Set()
    let parsed = null
    try {
      parsed = JSON.parse(String(readFile(storagePath)))
    } catch (error) {
      // Unreadable/unparseable: no archive information. Never derive it from
      // anything else.
      parsed = null
    }
    const list =
      parsed !== null && typeof parsed === 'object' && parsed.global !== null && typeof parsed.global === 'object' && Array.isArray(parsed.global.archivedSessionIds)
        ? parsed.global.archivedSessionIds
        : []
    for (const id of list) {
      if (typeof id === 'string' && id.trim() !== '') ids.add(id.trim())
    }
    const canonical = new Set()
    for (const id of ids) canonical.add(canonicalSessionId(id))
    cache = { key: key, ids: ids, canonical: canonical }
    return cache
  }
  return {
    storagePath: storagePath,
    /** Every archived session id the host recorded (raw spelling), as a copy. */
    archivedSessionIds: function () {
      return new Set(readStore().ids)
    },
    /** Is THIS session archived? Both id spellings are accepted; nothing is guessed. */
    isArchived: function (sessionId) {
      const canonical = canonicalSessionId(sessionId)
      return canonical === '' ? false : readStore().canonical.has(canonical)
    },
  }
}

/**
 * @param ctx - the row's context; needs fs.
 * @param options.now - clock injection, for tests.
 * @param options.afterWrite - called after a board write lands; its result is
 *   not awaited, because a publish should not wait for a dispatch.
 */
export function createState(ctx, options) {
  const opts = options === undefined ? {} : options
  const clock = typeof opts.now === 'function' ? opts.now : Date.now
  // projectHint stays for callers that only need "the last project seen", but
  // it is never a resolution fallback; the registry + resolver own that.
  const memory = {
    projectLocks: new Map(),
    maintenanceByProject: new Map(),
    projectHint: null,
    registry: { version: 1, projects: [], lastActiveProjectId: null },
    registryLoaded: false,
    // T-96: session id -> { root, at }. The panel and the tool each carry their
    // own session id; no request may read another session's binding. This Map is
    // the ONLY store, and sessionRootOf(id) is the only reader.
    sessionRoots: new Map(),
    // Where the registry actually landed (or why it did not). Surfaced in the
    // snapshot and in openProject so "not persisted" is never silent again.
    registryStatus: { location: null, path: null, error: null, attempts: [], ok: false },
  }
  const SESSION_TTL_MS = 12 * 60 * 60 * 1000
  const SESSION_MAX = 64

  /** Sessions expire and are capped so a long-lived host cannot grow unbounded. */
  function pruneSessions() {
    const nowNow = clock()
    for (const [key, entry] of memory.sessionRoots) {
      if (entry === undefined || nowNow - entry.at > SESSION_TTL_MS) memory.sessionRoots.delete(key)
    }
    while (memory.sessionRoots.size > SESSION_MAX) {
      let oldestKey = null
      let oldestAt = Infinity
      for (const [key, entry] of memory.sessionRoots) {
        if (entry.at < oldestAt) {
          oldestAt = entry.at
          oldestKey = key
        }
      }
      if (oldestKey === null) break
      memory.sessionRoots.delete(oldestKey)
    }
  }

  const homeDir = typeof opts.homeDir === 'string' && opts.homeDir.length > 0 ? opts.homeDir : homedir()
  const afterWrite = typeof opts.afterWrite === 'function' ? opts.afterWrite : null
  // The registry needs a directory that may not exist yet (`~/.dsh/godot-bridge`),
  // and a write policy that allows the target. Both come from the row; the
  // defaults degrade to "no directory creation, board policy".
  const ensureDir = typeof opts.ensureDir === 'function' ? opts.ensureDir : null
  const policyFor = typeof opts.sandboxPolicyFor === 'function' ? opts.sandboxPolicyFor : writePolicyFor
  const onRegistryError = typeof opts.onRegistryError === 'function' ? opts.onRegistryError : null
  // Session id -> workspace reverse lookup (T-102). Production injects the real
  // <home>/.dsh/sessions reader; tests inject a fixture so nothing touches disk.
  // undefined = build the real reader (production convenience); null = DISABLED
  // (every test rig opts out, so no test ever reads the developer's ~/.dsh).
  const lookupOption = opts.sessionLookup === undefined ? 'default' : opts.sessionLookup
  let lookupInstance = null
  function sessionLookup() {
    if (lookupOption === null) return null
    if (lookupInstance !== null) return lookupInstance
    lookupInstance = lookupOption === 'default' ? createSessionLookup({ homeDir: homeDir, isDir: opts.isDir }) : lookupOption
    return lookupInstance
  }
  // T-240: the host's ARCHIVE state (which sessions DSH archived). Same option
  // shape as the lookup above: undefined = the real host store, null = disabled
  // (a host WITHOUT the store answers "nothing archived", never a guess).
  const archiveOption = opts.sessionArchive === undefined ? 'default' : opts.sessionArchive
  let archiveInstance = null
  function sessionArchive() {
    if (archiveOption === null) return null
    if (archiveInstance !== null) return archiveInstance
    archiveInstance = archiveOption === 'default' ? createSessionArchive({ homeDir: homeDir }) : archiveOption
    return archiveInstance
  }

  let registryWrite = Promise.resolve()

  /** Merge two registry snapshots by project id, newest lastSeenAt wins — and the
   * participating-session sets are ALWAYS unioned (T-152): a session recorded by
   * another surface must never be erased by the newer copy of the file. */
  function mergeRegistries(left, right) {
    const byId = new Map()
    for (const entry of left.projects.concat(right.projects)) {
      const current = byId.get(entry.id)
      const newer = current === undefined || String(entry.lastSeenAt).localeCompare(String(current.lastSeenAt)) > 0
      const sameInstant = current !== undefined && String(entry.lastSeenAt) === String(current.lastSeenAt)
      // Two touches in the same millisecond must not drop a worktreeRoot/preflight
      // that only one of them carries.
      const richer = sameInstant && (entry.worktreeRoot !== null || entry.preflight !== null) && (current.worktreeRoot === null && current.preflight === null)
      if (current === undefined) {
        byId.set(entry.id, Object.assign({}, entry, { sessions: normaliseProjectSessions(entry.sessions) }))
        continue
      }
      if (newer || (sameInstant && (richer || current === undefined))) {
        byId.set(entry.id, Object.assign({}, entry, { sessions: mergeProjectSessions(current.sessions, entry.sessions) }))
      } else {
        byId.set(entry.id, Object.assign({}, current, { sessions: mergeProjectSessions(current.sessions, entry.sessions) }))
      }
    }
    // The last-active marker follows the newer copy, exactly like the file merge in
    // board.mjs — a touch made while this read was in flight must win.
    let lastActiveProjectId = null
    let best = null
    for (const candidate of [left.lastActiveProjectId, right.lastActiveProjectId]) {
      if (typeof candidate !== 'string' || candidate === '') continue
      const entry = byId.get(candidate)
      if (entry === undefined) continue
      if (best === null || String(entry.lastSeenAt).localeCompare(best) > 0) {
        best = entry.lastSeenAt
        lastActiveProjectId = candidate
      }
    }
    return { version: 1, projects: Array.from(byId.values()), lastActiveProjectId: lastActiveProjectId }
  }

  /** Load the persisted project registry once per process. projectRootOverride is
   * the session's workspace (T-96's per-session binding): it lets the workspace
   * fallback registry be merged even when the home copy is sandboxed away. */
  async function loadRegistry(projectRootOverride) {
    if (memory.registryLoaded) return memory.registry
    const projectRoot =
      typeof projectRootOverride === 'string' && projectRootOverride !== '' ? projectRootOverride : memory.projectHint
    const result = await readProjectRegistry({ fs: ctx.fs }, { homeDir: homeDir, projectRoot: projectRoot })
    // The disk is the older source: a project touched while this read was in
    // flight stays (the merge keeps the newer lastSeenAt per id).
    memory.registry = mergeRegistries(memory.registry, result.registry)
    memory.registryLoaded = true
    if (result.locations.length > 0) {
      memory.registryStatus = Object.assign({}, memory.registryStatus, { location: result.locations[0], ok: true, error: null })
    }
    return memory.registry
  }

  /**
   * Persist by READ-MERGE-WRITE: another surface (a second panel session, another
   * plugin instance) can touch its own project between our read and our write,
   * and a last-writer-wins whole-file write would silently drop it. On a CAS
   * loss the merge is retried against the fresh file.
   */
  function persistRegistry() {
    const run = async function () {
      let written = null
      for (let attempt = 0; attempt < 3; attempt++) {
        const projectRoot = memory.projectHint
        const disk = await readProjectRegistry({ fs: ctx.fs }, { homeDir: homeDir, projectRoot: projectRoot })
        // Merge, never replace: a touch may have landed while the read was in
        // flight, and that project must not be dropped by disk's older snapshot.
        memory.registry = mergeRegistries(memory.registry, disk.registry)
        written = await writeProjectRegistry(
          { fs: ctx.fs },
          {
            homeDir: homeDir,
            projectRoot: projectRoot,
            sandboxPolicy: projectRoot === null ? undefined : policyFor(projectRoot),
            ensureDir: ensureDir,
          },
          memory.registry,
        )
        if (written.ok === true) break
      }
      if (written !== null && written.ok === true) {
        memory.registryStatus = { location: written.location, path: written.path, error: null, attempts: written.attempts === undefined ? [] : written.attempts, ok: true }
      } else {
        const failure = written === null ? { message: 'the registry write never ran', attempts: [] } : written
        memory.registryStatus = {
          location: null,
          path: null,
          error: failure.message === undefined ? 'registry-unwritable' : failure.message,
          attempts: failure.attempts === undefined ? [] : failure.attempts,
          ok: false,
        }
        if (onRegistryError !== null) {
          try {
            onRegistryError(memory.registryStatus)
          } catch (error) {}
        }
      }
      return written === null ? { ok: false } : written
    }
    registryWrite = registryWrite.then(run, run)
    return registryWrite
  }

  /** Where the registry was persisted, or the readable reason it was not. */
  function registryStatus() {
    return Object.assign({}, memory.registryStatus)
  }

  /** Wait for any pending registry write (tests and clean shutdown). */
  async function flushRegistry() {
    await registryWrite
  }

  /**
   * The participating-session set after one session touched the project: first
   * sighting keeps its firstSeenAt, every sighting moves lastSeenAt. The set is
   * NEVER ranked, so touching a project can only add or refresh a session — it can
   * never make one session "the project's session" (T-152).
   */
  function recordProjectSession(sessions, sessionId, nowIso) {
    const rows = normaliseProjectSessions(sessions)
    const sid = typeof sessionId === 'string' ? sessionId.trim() : ''
    if (sid === '') return rows
    const index = rows.map((row) => row.sessionId).indexOf(sid)
    if (index < 0) {
      rows.push({ sessionId: sid, firstSeenAt: nowIso, lastSeenAt: nowIso })
    } else {
      rows[index] = { sessionId: sid, firstSeenAt: rows[index].firstSeenAt === null ? nowIso : rows[index].firstSeenAt, lastSeenAt: nowIso }
    }
    return normaliseProjectSessions(rows)
  }

  /** Remember a project as active: memory now, disk soon, never blocking the caller. */
  function touchProject(projectPath, sessionId, extra) {
    if (typeof projectPath !== 'string' || projectPath.length === 0) return null
    const ref = projectRefOf(resolve(projectPath))
    const nowIso = new Date(clock()).toISOString()
    const previous = memory.registry.projects.filter((entry) => entry.id === ref.id)[0]
    const projects = memory.registry.projects.filter((entry) => entry.id !== ref.id)
    const previousSessions = previous === undefined ? [] : normaliseProjectSessions(previous.sessions)
    projects.unshift({
      id: ref.id,
      root: ref.root,
      lastSeenAt: nowIso,
      // Legacy single-value marker (the last call site that passed a session).
      // It is NOT a scope source: projectSessionsFor() is the only reader that
      // decides who participates, and it reads the SET below.
      lastSessionId: typeof sessionId === 'string' && sessionId.trim() !== '' ? sessionId.trim() : null,
      sessions: recordProjectSession(previousSessions, sessionId, nowIso),
      worktreeRoot: extra !== undefined && extra !== null && typeof extra.worktreeRoot === 'string' ? extra.worktreeRoot : previous === undefined ? null : previous.worktreeRoot,
      preflight: extra !== undefined && extra !== null && extra.preflight !== undefined ? extra.preflight : previous === undefined ? null : previous.preflight,
    })
    // Every successful activation stamps the single "last active" id.
    memory.registry = { version: 1, projects: projects, lastActiveProjectId: ref.id }
    memory.projectHint = ref.root
    persistRegistry()
    return ref
  }

  /** @deprecated use touchProject; kept so existing call sites keep compiling. */
  function noteProject(projectPath, sessionId) {
    touchProject(projectPath, sessionId)
  }

  /**
   * The workspace a session id maps to, by looking its DSH session directory up.
   * Never guessed: an unknown id, an undecodable directory or an ambiguous name is
   * a readable failure, and it does NOT fall back to "the most recent project".
   */
  async function lookupSessionRoot(sessionId) {
    if (typeof sessionId !== 'string' || sessionId.trim() === '') return { ok: false, code: 'bad-session-id', message: 'no session id' }
    let instance
    try {
      instance = sessionLookup()
    } catch (error) {
      return { ok: false, code: 'lookup-unavailable', message: messageOf(error) }
    }
    if (instance === null) return { ok: false, code: 'lookup-unavailable', message: 'session lookup is not configured' }
    const fn = instance !== null && typeof instance === 'object' && typeof instance.lookup === 'function' ? instance.lookup : typeof instance === 'function' ? instance : null
    if (fn === null) return { ok: false, code: 'lookup-unavailable', message: 'no session lookup adapter' }
    try {
      const result = await fn(sessionId)
      if (result === null || result === undefined || result.ok !== true) {
        return { ok: false, code: result !== null && result !== undefined && result.code !== undefined ? result.code : 'no-session', message: result !== null && result !== undefined && result.message !== undefined ? String(result.message) : 'session workspace unknown' }
      }
      return { ok: true, path: String(result.path), dir: result.dir === undefined ? null : result.dir }
    } catch (error) {
      return { ok: false, code: 'lookup-failed', message: messageOf(error) }
    }
  }

  /**
   * The single resolution rule: explicit wins, then the SESSION LOOKUP (so a
   * panel that has not called a tool yet still knows its project), then the
   * workspace this session recorded, then a readable no-project-bound refusal.
   *
   * T-203: the "last active project" fallback is BACKGROUND-ONLY. The foreground
   * (the panel's /state, the plugin home page, the tool call) must never be
   * handed the project some OTHER session was driving last time as if it were
   * this session's project: that is how a 'todo' board appeared under a
   * 'godot-bridge' chat, and how the workspace bar read todo -> todo. A
   * foreground caller without a session now gets the readable no-project-bound
   * answer (the panel's setup state); only an explicit pin (the explicit branch
   * above) or this session's own workspace can name a project. A background
   * caller — the scheduler/startup path — opts in with background:true, which is
   * the only way allowLastActive can still apply.
   *
   * Every failure names its source as 'unbound', so the panel can say "nothing
   * is bound yet" instead of guessing from a project path.
   */
  async function resolveProject(options) {
    const o = options === undefined || options === null ? {} : options
    const explicit = typeof o.explicit === 'string' && o.explicit.trim().length > 0 ? o.explicit.trim() : ''
    if (explicit !== '') {
      return { ok: true, project: projectRefOf(resolve(explicit)), resolvedFrom: o.explicitSource === 'panel' ? 'panel' : 'explicit' }
    }
    const sessionId = typeof o.sessionId === 'string' && o.sessionId.trim() !== '' ? o.sessionId.trim() : null
    if (sessionId !== null) {
      const looked = await lookupSessionRoot(sessionId)
      if (looked.ok === true) {
        // Walk the looked-up workspace UP to its nearest git project, exactly like
        // a recorded session workspace: the sessions dir names the workspace, not
        // necessarily the repository root.
        const viaLookup = await resolveProjectRoot({ fs: ctx.fs }, { explicit: null, sessionRoot: looked.path })
        if (viaLookup.ok === true) {
          return { ok: true, project: projectRefOf(viaLookup.root), resolvedFrom: 'session-lookup', sessionWarn: null }
        }
      }
    }
    const start = typeof o.sessionRoot === 'string' && o.sessionRoot.length > 0 ? o.sessionRoot : null
    const resolved = await resolveProjectRoot({ fs: ctx.fs }, { explicit: null, sessionRoot: start })
    if (resolved.ok === true) return { ok: true, project: projectRefOf(resolved.root), resolvedFrom: resolved.resolvedFrom }
    // LAST resort, BACKGROUND ONLY (T-203): the single project the host activated
    // last time. The scheduler/startup path opts in with background:true; a
    // foreground caller can never reach this branch, even if it passes
    // allowLastActive, because "the project that was active last time" is not a
    // scope source for the UI. Absent => the readable unbound answer below,
    // never "some recently active project".
    if (o.allowLastActive === true && o.background === true) {
      const lastActive = lastActiveProject()
      if (lastActive !== null) {
        const viaLast = await resolveProjectRoot({ fs: ctx.fs }, { explicit: null, sessionRoot: lastActive.root })
        if (viaLast.ok === true) return { ok: true, project: projectRefOf(viaLast.root), resolvedFrom: 'last-active' }
      }
    }
    return Object.assign({}, resolved, { resolvedFrom: 'unbound' })
  }

  /**
   * The project that was active when the host last ran, or null when NOTHING was
   * ever activated. Deliberately NOT "the most recently seen project": startup
   * must be able to say "nothing activated" instead of picking a card.
   */
  function lastActiveProject() {
    const id = memory.registry.lastActiveProjectId
    if (typeof id !== 'string' || id === '') return null
    const entry = memory.registry.projects.filter((candidate) => candidate.id === id)[0]
    return entry === undefined ? null : entry
  }

  /** Projects the background loop should drive right now (seen in the last 24h). */
  function activeProjects(nowMs) {
    const now = typeof nowMs === 'number' ? nowMs : clock()
    return memory.registry.projects
      .filter((entry) => {
        const at = Date.parse(entry.lastSeenAt)
        return Number.isFinite(at) && now - at <= PROJECT_ACTIVE_MS
      })
      .sort((left, right) => String(right.lastSeenAt).localeCompare(String(left.lastSeenAt)))
  }

  /**
   * Every session that participates in this project, as a SET (T-152).
   *
   * The registry's recorded sessions come first (they carry first/lastSeenAt).
   * The board is the other source of clean participation evidence: a card's
   * tasks[].ownerSession. A board written before T-152 has no registry set, so
   * that is the fallback — but the owners are also UNIONED into a non-empty set,
   * so upgrading cannot hide a pre-T-152 card's owner just because another
   * session touched the project first. All owners are kept in first-appearance
   * order: there is no "main" session and no picking of one. A caller that reads
   * this must therefore treat it as a set, not a priority list.
   */
  function projectSessionsFor(projectPath, board) {
    if (typeof projectPath !== 'string' || projectPath === '') return { source: 'none', sessions: [] }
    const ref = projectRefOf(resolve(projectPath))
    const entry = memory.registry.projects.filter((candidate) => candidate.id === ref.id)[0]
    const recorded = entry === undefined ? [] : normaliseProjectSessions(entry.sessions)
    const derived = []
    const tasks = board !== null && board !== undefined && Array.isArray(board.tasks) ? board.tasks : []
    for (const task of tasks) {
      const sessionId = task !== null && task !== undefined && typeof task.ownerSession === 'string' ? task.ownerSession.trim() : ''
      if (sessionId === '') continue
      if (derived.some((row) => row.sessionId === sessionId)) continue
      // A legacy card records WHO owns it but not when that session was seen; the
      // timestamps stay null instead of inventing a time.
      derived.push({ sessionId: sessionId, firstSeenAt: null, lastSeenAt: null })
    }
    if (recorded.length === 0) return { source: derived.length > 0 ? 'board-owners' : 'none', sessions: derived }
    // Once the registry has a set, the board's owners are still participation
    // evidence (pre-T-152 cards outlive the upgrade): union them in, never drop
    // one because another session happened to touch the project first.
    const sessions = recorded.slice()
    for (const row of derived) {
      if (!sessions.some((candidate) => candidate.sessionId === row.sessionId)) sessions.push(row)
    }
    return { source: derived.length > 0 ? 'registry+board-owners' : 'registry', sessions: sessions }
  }

  /**
   * T-239: the LIGHTWEIGHT session index of one project — the input a PAGED
   * scope needs.
   *
   * Paging needs two facts that the participation SET does not provide: the
   * project's TOTAL, and a deterministic recency ORDER to cut pages on. Neither
   * may cost a host read, so this index carries only what the registry and the
   * board already record — sessionId, firstSeenAt, lastSeenAt — plus the
   * archive flag below — and never touches a DSH session directory, a
   * conversation log or a workspace lookup.
   * projectSessionsFor() stays the SET reader (first-appearance order, no
   * ranking); this is explicitly a paging ORDER.
   *
   * T-240: every row names whether the HOST archived that session. That is what
   * lets the hot working set exclude finished sessions without deleting them
   * from the project: they stay in the index (and in archivedTotal), so the
   * history page can still reach them. The flag is one lookup against the host
   * store per answer (stat-cached inside it), not a read per session.
   */
  function projectSessionIndexFor(projectPath, board) {
    const read = projectSessionsFor(projectPath, board)
    const rows = Array.isArray(read.sessions) ? read.sessions : []
    const archive = sessionArchive()
    // ONE snapshot of the host store per answer (the reader stat-caches it), so a
    // project with 300 participants still costs a single stat + one membership
    // test per row — never a host read per session.
    let archivedKeys = null
    if (archive !== null && typeof archive.archivedSessionIds === 'function') {
      try {
        archivedKeys = new Set(Array.from(archive.archivedSessionIds()).map((id) => canonicalSessionId(id)))
      } catch (error) {
        archivedKeys = null
      }
    }
    const sessions = rows
      .map((row) => ({
        sessionId: row.sessionId,
        firstSeenAt: typeof row.firstSeenAt === 'string' ? row.firstSeenAt : null,
        lastSeenAt: typeof row.lastSeenAt === 'string' ? row.lastSeenAt : null,
        // True only when the HOST says so; an unknown host store means false.
        archived: archivedKeys !== null && archivedKeys.has(canonicalSessionId(row.sessionId)),
      }))
      .sort(compareSessionRecency)
    const archivedTotal = sessions.reduce((count, row) => count + (row.archived === true ? 1 : 0), 0)
    return {
      source: read.source,
      sessions: sessions,
      total: sessions.length,
      archivedTotal: archivedTotal,
      // 'host' = the archive store was consulted; 'none' = this host has none.
      archivedSource: archive === null ? 'none' : 'host',
    }
  }

  /** Adopt the project a panel request carries, and make sure the loop drives it. */
  async function adoptPanelProject(projectPath, sessionId) {
    const ref = touchProject(projectPath, sessionId)
    return ref
  }

  /**
   * Read the board through the state layer.
   *
   * T-232: the read is cache-backed — an unchanged stat answers from the parsed
   * board without decoding the file (updateBoard's write path is the one reader
   * that bypasses it). `cached` says whether THIS read paid a decode, and `size`
   * is the byte size of the board the caller is holding, so a surface that warns
   * about the board's size does not have to stat the file a second time.
   */
  async function read(projectPath) {
    const result = await readBoard({ fs: ctx.fs }, { projectPath: projectPath, now: clock() })
    if (result.ok === false) return { failed: result }
    return {
      failed: null,
      board: result.board,
      existed: result.existed,
      version: result.version,
      size: result.size,
      cached: result.cached === true,
    }
  }

  /**
   * Apply a model function under the board's CAS.
   *
   * A refusal from the model aborts the write, so a refused action never touches
   * the file. On a lost version race the mutation runs again against freshly
   * read content.
   */
  async function apply(projectPath, mutate, sandboxPolicy) {
    let outcome = null
    const written = await updateBoard(
      { fs: ctx.fs },
      {
        projectPath: projectPath,
        sandboxPolicy: sandboxPolicy,
        now: clock(),
        mutate: function (board, attempt) {
          const result = mutate(board, attempt)
          outcome = result
          return result !== null && result !== undefined && result.ok === true ? result.board : undefined
        },
      },
    )
    if (outcome !== null && outcome.ok === false) return { failed: outcome }
    if (written.ok === false) return { failed: { ok: false, code: written.code, message: written.message } }
    if (afterWrite !== null) {
      try {
        const pending = afterWrite({ projectPath: projectPath, board: written.board, events: outcome === null ? [] : outcome.events })
        if (pending !== undefined && pending !== null && typeof pending.catch === 'function') pending.catch(function () {})
      } catch (error) {}
    }
    return {
      failed: null,
      board: written.board,
      version: written.version,
      attempts: written.attempts,
      events: outcome === null ? [] : outcome.events,
    }
  }

  // Task IDs and paths are unique only within a project. Reads never mutate
  // the live table, including while a dispatcher is preparing a worktree.
  function locksFor(project) {
    const id = projectRefOf(resolve(project)).id
    if (!memory.projectLocks.has(id)) memory.projectLocks.set(id, {locks: emptyLocks()})
    return memory.projectLocks.get(id)
  }

  function visibleLocks(project, board, now) {
    if (!project) return emptyLocks()
    const running = new Set(board.tasks.filter(t => t.status === 'running').map(t => t.id))
    const held = memory.projectLocks.get(projectRefOf(resolve(project)).id)?.locks ?? {}
    return Object.fromEntries(Object.entries(held).filter(([,lock]) =>
      (!lock.taskId || running.has(lock.taskId)) && (!lock.leaseUntil || Date.parse(lock.leaseUntil) > now)))
  }

  function sweepLocks(project) {
    const table = locksFor(project)
    const result = expireLocks(table.locks, clock())
    table.locks = result.locks
    return result.expired
  }

  return {
    locksFor,
    visibleLocks,
    clock: clock,
    memory: memory,
    read: read,
    apply: apply,
    sweepLocks: sweepLocks,
    noteProject: noteProject,
    touchProject: touchProject,
    loadRegistry: loadRegistry,
    flushRegistry: flushRegistry,
    lookupSessionRoot: lookupSessionRoot,
    lastActiveProject: lastActiveProject,
    resolveProject: resolveProject,
    activeProjects: activeProjects,
    projectSessionsFor: projectSessionsFor,
    projectSessionIndexFor: projectSessionIndexFor,
    adoptPanelProject: adoptPanelProject,
    setSessionRoot: function (sessionId, root) {
      if (typeof sessionId !== 'string' || sessionId === '' || root === undefined) return null
      pruneSessions()
      memory.sessionRoots.set(sessionId, { root: typeof root === 'string' && root.length > 0 ? root : null, at: clock() })
      const entry = memory.sessionRoots.get(sessionId)
      // T-98: a session root is the first chance to merge THAT project's workspace
      // registry (the home copy may be sandboxed away). Only when the registry is
      // still empty, so a concurrent touch cannot be dropped by this read.
      if (memory.registryLoaded !== true && entry.root !== null && memory.registry.projects.length === 0) void loadRegistry(entry.root)
      return entry
    },
    sessionRootOf: function (sessionId) {
      if (typeof sessionId !== 'string' || sessionId === '') return null
      pruneSessions()
      const entry = memory.sessionRoots.get(sessionId)
      return entry === undefined || entry.root === null ? null : entry.root
    },
    registryStatus: registryStatus,
  }
}

/** The sandbox policy a board write needs: the board sits inside the project,
 * which may lie outside the session workspace. */
export function writePolicyFor(projectPath) {
  return { mode: 'workspace-write', workspaceRoot: projectPath }
}
