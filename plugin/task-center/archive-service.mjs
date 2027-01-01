import { ok, failure, messageOf } from './api-result.mjs'
import { normaliseArchiveSettings, archivePlanOf, appendToTaskArchive, cardContentSignature, archivedIndexRows, mergeArchivedIndex, removeFromTaskArchive, readTaskArchive, validateArchiveSettingsPatch, applyArchiveSettings } from './archive.mjs'
import { writePolicyFor } from './state.mjs'
import { resolve } from 'node:path'
import { archiveYears, readArchive } from './board.mjs'

export function createArchiveService({
  clock, ctx, readBoardOrFail, ensureDir, state, detailOf, mutate,
}) {
  /**
   * the cold-archive sweep.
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
      // the index is DERIVED, so a board can lose it without losing a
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
   * rebuild the derived archived-card index from the archive FILE.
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
   * the panel's settings save. The settings page owns the archive knobs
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

  return {
    archivedTask, maybeArchive, settingsAction, archiveInfo, readArchivedCards,
  }
}
