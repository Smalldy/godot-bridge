/**
 * T-298 — the project VERSION store (release planning data layer).
 *
 * Release planning is project working state, and it deliberately does not live
 * in tasks.json: the board's top-level `version` already means the BOARD SCHEMA
 * version, and normaliseBoard rebuilds every card from known keys, so an unknown
 * field is silently dropped on the next write — a version ledger would be lost.
 * Versions therefore live in their own file beside the board
 * (<project>/.agents/versions.json), which an older host never reads and never
 * writes, so upgrading and downgrading both stay compatible.
 *
 * File schema v1:
 *   { version: 1, revision, versions: [...], branches: [...], updatedAt }
 *
 * NAMING RULE (the same trap the board hit): the file's top-level `version` is
 * the FILE schema version, like decisions.json; one version record's number field
 * is `number`, never `version`. The read API (V2) may map number -> version in
 * exactly one place; this module never does.
 *
 * READ policy (deliberately DIFFERENT from the board): one untrustworthy record
 * is skipped and reported in `skipped`, because this file is a hand-editable
 * planning ledger and one bad row must not blank the page. A STRUCTURAL problem
 * (not JSON, top level not an object, over a bound, a future schema version)
 * refuses the whole file and never rewrites a byte. The board is the host's
 * dispatch authority, so it stays all-or-nothing; this file is not.
 *
 * WRITE policy: one file, two layers, with the decisions.mjs template —
 * writeVersionStore is the fs-CAS primitive (createIfAbsent / replaceIfVersion)
 * and updateVersions is the serialised read-modify-write entry point (in-process
 * serialise + a monotonic `revision` bumped on every commit). A mutation that
 * would store an invalid record is REFUSED with a typed error instead of being
 * silently dropped: skipping is a READ repair, not a licence to lose data on
 * write.
 *
 * T-298 delivers the data layer only: no action, no route, no board field, no
 * real git/tag/branch work.
 */

import { join } from 'node:path'
import {
  BOARD_DIRECTORY,
  BRANCH_STATES,
  MAX_VERSION_BRANCHES,
  MAX_VERSIONS,
  MAX_VERSIONS_BYTES,
  VERSIONS_FILENAME,
  VERSIONS_VERSION,
  VERSION_STATES,
} from './schema.mjs'

/** Where one project's version ledger lives. */
export function versionsPath(projectPath) {
  return join(projectPath, BOARD_DIRECTORY, VERSIONS_FILENAME)
}

function failure(code, message, extra) {
  return Object.assign({ ok: false, code: code, message: message }, extra === undefined ? {} : extra)
}

function describe(error) {
  return error === null || error === undefined ? 'unknown error' : String((error && error.message) || error)
}

function iso(now) {
  return new Date(now).toISOString()
}

function isIso(value) {
  return typeof value === 'string' && value !== '' && Number.isFinite(Date.parse(value))
}

function isStale(error) {
  if (error === null || error === undefined) return false
  if (typeof error.code === 'string' && error.code === 'FS_STALE_VERSION') return true
  return /FS_STALE_VERSION/.test(String(error.message || ''))
}

/** The clock: callers pass a NUMBER so a test can pin it; Date.now() is the fallback. */
function nowOf(options) {
  return options !== null && options !== undefined && Number.isFinite(options.now) ? options.now : Date.now()
}

function textOf(value, limit) {
  return typeof value === 'string' ? value.trim().slice(0, limit) : ''
}

/**
 * A real calendar date in the page's YYYY-MM-DD form. The regex alone would
 * accept 2027-02-30, so the round trip through Date.UTC is the actual gate.
 */
function isTargetDate(value) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value)
  if (match === null) return false
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const at = new Date(Date.UTC(year, month - 1, day))
  return at.getUTCFullYear() === year && at.getUTCMonth() === month - 1 && at.getUTCDate() === day
}

/** Per-field caps: a ledger row is a line, not a document. */
const MAX_NUMBER = 64
const MAX_BRANCH_NAME = 200
const MAX_COMMIT = 128
const MAX_SCOPE = 500
const MAX_TASK_ID = 64
const MAX_SCOPE_TASK_IDS = 200

/** The empty store a missing file reads as, and the shape a first write starts from. */
export function emptyVersionStore(now) {
  return {
    version: VERSIONS_VERSION,
    revision: 0,
    versions: [],
    branches: [],
    updatedAt: iso(Number.isFinite(now) ? now : Date.now()),
  }
}

/** Task ids are repaired (deduplicated, trimmed), never allowed to break a row. */
function normaliseTaskIds(raw) {
  if (!Array.isArray(raw)) return []
  const out = []
  for (const entry of raw) {
    if (typeof entry !== 'string') continue
    const id = entry.trim().slice(0, MAX_TASK_ID)
    if (id === '' || out.indexOf(id) >= 0) continue
    out.push(id)
    if (out.length >= MAX_SCOPE_TASK_IDS) break
  }
  return out
}

/**
 * One version row, or a typed reason why it cannot be trusted.
 *
 * Hard rules (T-296 §2.3 / prototype semantics):
 *   - `number` is required and unique in the file;
 *   - `status` is explicitly one of VERSION_STATES (a lifecycle state is never
 *     guessed — a missing one means the row cannot be read);
 *   - a PLANNED version never carries a commit: a plan binds scope, not code
 *     (the prototype's core promise), so planned + commit is a contradiction;
 *   - `targetDate`, when present, is a real YYYY-MM-DD calendar date.
 * Everything else is shape-repaired (trimmed, bounded, deduplicated).
 */
function normaliseVersionRecord(raw, seenNumbers) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, reason: 'not-an-object' }
  const number = textOf(raw.number, MAX_NUMBER)
  if (number === '') return { ok: false, reason: 'missing-number' }
  if (seenNumbers.has(number)) return { ok: false, reason: 'duplicate-number' }
  if (VERSION_STATES.indexOf(raw.status) < 0) return { ok: false, reason: 'invalid-status' }
  const status = raw.status
  const commitText = textOf(raw.commit, MAX_COMMIT)
  const commit = commitText === '' ? null : commitText
  if (status === 'planned' && commit !== null) return { ok: false, reason: 'planned-with-commit' }
  let targetDate = null
  if (raw.targetDate !== undefined && raw.targetDate !== null) {
    targetDate = textOf(raw.targetDate, 10)
    if (isTargetDate(targetDate) !== true) return { ok: false, reason: 'invalid-target-date' }
  }
  return {
    ok: true,
    record: {
      number: number,
      status: status,
      commit: commit,
      targetDate: targetDate,
      scope: textOf(raw.scope, MAX_SCOPE),
      scopeTaskIds: normaliseTaskIds(raw.scopeTaskIds),
      tag: textOf(raw.tag, MAX_COMMIT) || null,
      releasedAt: isIso(raw.releasedAt) ? raw.releasedAt : null,
      createdAt: isIso(raw.createdAt) ? raw.createdAt : null,
      updatedAt: isIso(raw.updatedAt) ? raw.updatedAt : null,
      createdBy: textOf(raw.createdBy, MAX_COMMIT) || null,
    },
  }
}

/**
 * One branch row, or a typed reason it cannot be trusted.
 *
 * A branch is not a version: it records where it started (`fromCommit`) and
 * which version it is aiming at (`targetVersion`). The target MUST name a
 * version read from the SAME file — a branch pointing at nothing would render on
 * the page as a promise the ledger cannot keep. Duplicate names are refused the
 * same way duplicate numbers are.
 */
function normaliseBranchRecord(raw, seenNames, versionNumbers) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, reason: 'not-an-object' }
  const name = textOf(raw.name, MAX_BRANCH_NAME)
  if (name === '') return { ok: false, reason: 'missing-name' }
  if (seenNames.has(name)) return { ok: false, reason: 'duplicate-name' }
  const fromCommit = textOf(raw.fromCommit, MAX_COMMIT)
  if (fromCommit === '') return { ok: false, reason: 'missing-from-commit' }
  if (BRANCH_STATES.indexOf(raw.status) < 0) return { ok: false, reason: 'invalid-status' }
  const targetVersion = textOf(raw.targetVersion, MAX_NUMBER)
  if (targetVersion === '') return { ok: false, reason: 'missing-target-version' }
  if (versionNumbers.has(targetVersion) !== true) return { ok: false, reason: 'unknown-target-version' }
  const mergedInto = textOf(raw.mergedInto, MAX_NUMBER)
  return {
    ok: true,
    record: {
      name: name,
      fromCommit: fromCommit,
      targetVersion: targetVersion,
      status: raw.status,
      mergedInto: mergedInto === '' ? null : mergedInto,
      mergedAt: isIso(raw.mergedAt) ? raw.mergedAt : null,
      createdAt: isIso(raw.createdAt) ? raw.createdAt : null,
      updatedAt: isIso(raw.updatedAt) ? raw.updatedAt : null,
    },
  }
}

/**
 * Coerce a parsed file into the canonical store plus the records it had to skip.
 *
 * Structural refusals (whole file): not a JSON object, a future schema version,
 * more versions/branches than the bounds. Record refusals (skipped): every rule
 * in normaliseVersionRecord / normaliseBranchRecord. A branch is validated AFTER
 * the versions, so it can only aim at a version that survived this pass.
 */
export function normaliseVersionStore(parsed, now) {
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return failure('versions-unrecognisable', 'the versions file is not a JSON object')
  }
  if (Number.isFinite(parsed.version) && parsed.version > VERSIONS_VERSION) {
    return failure(
      'unsupported-version',
      'the versions file version ' + String(parsed.version) + ' is newer than this host understands',
    )
  }
  const rawVersions = Array.isArray(parsed.versions) ? parsed.versions : []
  const rawBranches = Array.isArray(parsed.branches) ? parsed.branches : []
  if (rawVersions.length > MAX_VERSIONS) {
    return failure('versions-too-large', 'the versions file holds ' + String(rawVersions.length) + ' versions; the limit is ' + String(MAX_VERSIONS))
  }
  if (rawBranches.length > MAX_VERSION_BRANCHES) {
    return failure(
      'versions-too-large',
      'the versions file holds ' + String(rawBranches.length) + ' branches; the limit is ' + String(MAX_VERSION_BRANCHES),
    )
  }
  const skipped = []
  const versions = []
  const numbers = new Set()
  for (let index = 0; index < rawVersions.length; index += 1) {
    const normalised = normaliseVersionRecord(rawVersions[index], numbers)
    if (normalised.ok !== true) {
      skipped.push({ kind: 'version', index: index, reason: normalised.reason })
      continue
    }
    numbers.add(normalised.record.number)
    versions.push(normalised.record)
  }
  const branches = []
  const names = new Set()
  for (let index = 0; index < rawBranches.length; index += 1) {
    const normalised = normaliseBranchRecord(rawBranches[index], names, numbers)
    if (normalised.ok !== true) {
      skipped.push({ kind: 'branch', index: index, reason: normalised.reason })
      continue
    }
    names.add(normalised.record.name)
    branches.push(normalised.record)
  }
  return {
    ok: true,
    store: {
      version: VERSIONS_VERSION,
      revision: Number.isFinite(parsed.revision) && parsed.revision >= 0 ? Math.floor(parsed.revision) : 0,
      versions: versions,
      branches: branches,
      updatedAt: isIso(parsed.updatedAt) ? parsed.updatedAt : iso(Number.isFinite(now) ? now : Date.now()),
    },
    skipped: skipped,
  }
}

/**
 * Read one project's ledger.
 *
 * A missing file is an EMPTY store, not an error (existed:false, revision:0).
 * Any unreadable/invalid file answers a typed failure with a `versions-*` code
 * and is never rewritten by the read path. The answer carries the store fields at
 * the top level (`revision` / `versions` / `branches` / `skipped`) as well as
 * the nested `store`, so a reader never has to unwrap twice.
 */
export async function readVersionStore(io, options) {
  const projectPath = options.projectPath
  const signal = options.signal
  try {
    const target = await io.fs.resolve(versionsPath(projectPath), { cwd: projectPath, signal: signal })
    const info = await io.fs.stat(target, signal)
    if (info === undefined) {
      const store = emptyVersionStore(nowOf(options))
      return { ok: true, store: store, version: null, existed: false, revision: store.revision, versions: [], branches: [], skipped: [] }
    }
    if (Number.isFinite(info.size) && info.size > MAX_VERSIONS_BYTES) {
      return failure('versions-too-large', 'the versions file is ' + String(info.size) + ' bytes; refusing to load more than ' + String(MAX_VERSIONS_BYTES))
    }
    const text = await io.fs.readText(target, signal)
    if (Buffer.byteLength(text, 'utf8') > MAX_VERSIONS_BYTES) {
      return failure('versions-too-large', 'the versions file is larger than ' + String(MAX_VERSIONS_BYTES) + ' bytes')
    }
    let parsed
    try {
      parsed = JSON.parse(text)
    } catch (error) {
      return failure('versions-unparseable', 'the versions file is not valid JSON, so it is left untouched: ' + describe(error))
    }
    const normalised = normaliseVersionStore(parsed, nowOf(options))
    if (normalised.ok !== true) return normalised
    const store = normalised.store
    return {
      ok: true,
      store: store,
      version: info.version,
      existed: true,
      revision: store.revision,
      versions: store.versions,
      branches: store.branches,
      skipped: normalised.skipped,
    }
  } catch (error) {
    return failure('versions-unreadable', describe(error))
  }
}

/**
 * Rebuild a store for writing. Unlike the read path this is STRICT: a record the
 * normaliser would skip makes the write a typed refusal, because committing the
 * canonical subset would silently delete the row the caller just tried to store.
 */
function preparedForWrite(store, now) {
  const normalised = normaliseVersionStore(store, now)
  if (normalised.ok !== true) return normalised
  if (normalised.skipped.length > 0) {
    const detail = normalised.skipped
      .map((entry) => entry.kind + '[' + String(entry.index) + '] ' + entry.reason)
      .join('; ')
    return failure('versions-invalid-record', 'refusing to write a versions store with ' + String(normalised.skipped.length) + ' invalid record(s): ' + detail, {
      skipped: normalised.skipped,
    })
  }
  return { ok: true, store: normalised.store }
}

/**
 * Write one store under the fs facade's version CAS.
 *
 * `version` is the token the caller read (info.version): null/undefined means
 * createIfAbsent, anything else means replaceIfVersion(version). A lost race is
 * reported as code 'stale' so the caller can re-read and retry instead of
 * overwriting a newer file.
 *
 * The BYTE cap is enforced here, on the exact text that would land: the read
 * path refuses a file over MAX_VERSIONS_BYTES, so a write that produced one
 * would make the ledger unreadable by the very host that wrote it. The count
 * caps are already refused by preparedForWrite; this is the serialised size.
 */
export async function writeVersionStore(io, options, store, version) {
  const prepared = preparedForWrite(store, nowOf(options))
  if (prepared.ok !== true) return prepared
  const text = JSON.stringify(prepared.store, null, 2) + '\n'
  const bytes = Buffer.byteLength(text, 'utf8')
  if (bytes > MAX_VERSIONS_BYTES) {
    return failure(
      'versions-too-large',
      'refusing to write a versions store of ' + String(bytes) + ' bytes; the limit is ' + String(MAX_VERSIONS_BYTES),
      { bytes: bytes, limit: MAX_VERSIONS_BYTES },
    )
  }
  try {
    const target = await io.fs.resolve(versionsPath(options.projectPath), { cwd: options.projectPath, signal: options.signal })
    const expected =
      version === null || version === undefined ? { kind: 'createIfAbsent' } : { kind: 'replaceIfVersion', version: version }
    const outcome = await io.fs.writeText(
      target,
      text,
      expected,
      options.signal,
      options.sandboxPolicy,
    )
    return { ok: true, store: prepared.store, version: outcome === undefined || outcome === null ? null : outcome.version }
  } catch (error) {
    return failure(isStale(error) ? 'stale' : 'versions-unwritable', describe(error))
  }
}

/** Writes to one path run one at a time; a rejection never poisons the queue. */
const chains = new Map()
export function serialise(key, operation) {
  const previous = chains.get(key) || Promise.resolve()
  const run = previous.then(operation, operation)
  chains.set(
    key,
    run.then(
      () => undefined,
      () => undefined,
    ),
  )
  return run
}

async function ensureDirFor(io, projectPath, options) {
  if (typeof options.ensureDir !== 'function') return
  try {
    await Promise.resolve(options.ensureDir(join(projectPath, BOARD_DIRECTORY)))
  } catch (error) {
    // A missing creator is not fatal here: the write below reports the real error.
  }
}

/**
 * The serialised read-modify-write entry point for the ledger (writeVersionStore
 * is the raw CAS primitive underneath): read, mutate, commit under the file's
 * version CAS, retry on a lost race.
 *
 * mutate(store, attempt) returns the next store, or null to abort. The revision
 * is owned HERE: every commit writes exactly current.revision + 1, so a caller
 * cannot invent a generation. A file with skipped (unreadable) records is NOT
 * rewritten — that would turn a read repair into silent deletion; the caller gets
 * 'versions-skipped-records' and must repair the file first.
 */
export async function updateVersions(io, options, mutate) {
  if (typeof mutate !== 'function') return failure('versions-invalid-mutation', 'updateVersions needs a mutate function')
  const limit = Number.isFinite(options.attempts) && options.attempts >= 1 ? Math.floor(options.attempts) : 3
  return serialise(versionsPath(options.projectPath), async () => {
    let attempts = 0
    for (;;) {
      attempts += 1
      const current = await readVersionStore(io, options)
      if (current.ok !== true) return current
      if (Array.isArray(current.skipped) && current.skipped.length > 0) {
        return failure(
          'versions-skipped-records',
          'refusing to rewrite a versions file that holds ' + String(current.skipped.length) + ' unreadable record(s); repair or remove them first',
          { skipped: current.skipped, attempts: attempts },
        )
      }
      const next = mutate(current.store, attempts)
      if (next === undefined || next === null) return failure('versions-aborted', 'the mutator declined the change')
      // The revision belongs to the FILE, not to the mutator: a caller that
      // returns a fresh object (or a stale copy) still commits exactly the
      // generation it read, + 1, so the revision can never go backwards.
      const revision = current.store.revision + 1
      // Merge onto what was read: a mutator may return the store it was given
      // (the usual case) or a fresh full object, and neither may erase the
      // fields it did not touch by accident.
      const payload = Object.assign({}, current.store, next, {
        version: VERSIONS_VERSION,
        revision: revision,
        updatedAt: iso(nowOf(options)),
      })
      await ensureDirFor(io, options.projectPath, options)
      const written = await writeVersionStore(io, options, payload, current.existed === true ? current.version : null)
      if (written.ok === true) {
        return { ok: true, store: written.store, version: written.version, attempts: attempts, revision: written.store.revision }
      }
      if (written.code !== 'stale' || attempts >= limit) return Object.assign({}, written, { attempts: attempts })
    }
  })
}
