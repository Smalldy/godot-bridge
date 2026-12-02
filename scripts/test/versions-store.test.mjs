// T-298 — the versions.json data layer.
//
// Covers the six acceptance points: the empty read, typed failures that never
// touch the file, per-record skip with a skipped list, CAS retry under a lost
// race, two independent fs facades that cannot overwrite one another, and the
// store rules (unique numbers, planned has no commit, a real targetDate, and a
// branch targetVersion that must exist).
//
// The store is project working state in its own file, so nothing here touches
// the board or the prototype: it drives the module directly with the shared
// fake filesystem, whose CAS semantics are real.

import { join } from 'node:path'
import { PROJECT, createFakeFs } from './support/fixtures.mjs'
import {
  emptyVersionStore,
  normaliseVersionStore,
  readVersionStore,
  serialise,
  updateVersions,
  versionsPath,
  writeVersionStore,
} from '../../plugin/task-center/versions.mjs'
import {
  BRANCH_STATES,
  MAX_VERSION_BRANCHES,
  MAX_VERSIONS,
  MAX_VERSIONS_BYTES,
  VERSIONS_FILENAME,
  VERSIONS_VERSION,
  VERSION_STATES,
} from '../../plugin/task-center/schema.mjs'

const NOW = Date.parse('2026-12-02T13:00:00.000Z')
const NOW_ISO = '2026-12-02T13:00:00.000Z'
const PATH = versionsPath(PROJECT)

let failures = 0
function check(label, condition, detail) {
  if (!condition) failures++
  console.log((condition ? 'PASS' : 'FAIL') + '  ' + label + (condition || detail === undefined ? '' : '  -> ' + detail))
}

function options(extra) {
  return Object.assign({ projectPath: PROJECT, now: NOW, ensureDir: function () {} }, extra === undefined ? {} : extra)
}

/** A fake filesystem holding this project, optionally with a seeded ledger file. */
function seed(text) {
  const fs = createFakeFs()
  fs.dirs.add(PROJECT)
  fs.dirs.add(join(PROJECT, '.git'))
  fs.dirs.add(join(PROJECT, '.agents'))
  if (text !== undefined) fs.files.set(PATH, { text: text, version: 'seed' })
  return fs
}

function versionRow(number, overrides) {
  return Object.assign(
    {
      number: number,
      status: 'planned',
      commit: null,
      targetDate: '2027-01-15',
      scope: 'Boss room and save rework',
      scopeTaskIds: ['T-12', 'T-15'],
      tag: null,
      releasedAt: null,
      createdAt: '2026-12-02T12:00:00.000Z',
      updatedAt: '2026-12-02T12:00:00.000Z',
      createdBy: 'session-abc',
    },
    overrides === undefined ? {} : overrides,
  )
}

function branchRow(name, targetVersion, overrides) {
  return Object.assign(
    {
      name: name,
      fromCommit: 'a13f90',
      targetVersion: targetVersion,
      status: 'active',
      mergedInto: null,
      mergedAt: null,
      createdAt: '2026-11-29T00:00:00.000Z',
      updatedAt: '2026-11-29T00:00:00.000Z',
    },
    overrides === undefined ? {} : overrides,
  )
}

function storeText(versions, branches, revision) {
  return JSON.stringify({
    version: 1,
    revision: revision === undefined ? 0 : revision,
    versions: versions,
    branches: branches,
    updatedAt: NOW_ISO,
  })
}

/**
 * A SECOND fs facade over the SAME on-disk state: two processes, not two
 * in-memory copies. The shared fixture facade keeps its maps in closures, so the
 * second facade is built over the same maps here; the CAS rules are the real
 * ones (createIfAbsent / replaceIfVersion).
 */
function secondProcess(primary) {
  const files = primary.files
  const dirs = primary.dirs
  let counter = 0
  const stale = () => Object.assign(new Error('FS_STALE_VERSION: moved'), { code: 'FS_STALE_VERSION' })
  return {
    files: files,
    dirs: dirs,
    hooks: { beforeWrite: null },
    async resolve(path) {
      return { targetKey: path, displayPath: path }
    },
    async stat(target) {
      const key = target.targetKey
      if (dirs.has(key)) return { type: 'directory', version: 'dir', size: 0 }
      const entry = files.get(key)
      return entry === undefined ? undefined : { version: entry.version, type: 'file', size: entry.text.length }
    },
    async readText(target) {
      const entry = files.get(target.targetKey)
      if (entry === undefined) throw new Error('ENOENT')
      return entry.text
    },
    async writeText(target, content, expected) {
      const key = target.targetKey
      const entry = files.get(key)
      if (expected !== undefined && expected.kind === 'createIfAbsent' && entry !== undefined) throw stale()
      if (expected !== undefined && expected.kind === 'replaceIfVersion') {
        if (entry === undefined || entry.version !== expected.version) throw stale()
      }
      counter += 1
      const version = 'p2-' + String(counter)
      files.set(key, { text: content, version: version })
      return { operation: entry === undefined ? 'create' : 'update', version: version }
    },
  }
}

// ── the documented vocabulary ────────────────────────────────────────────────
{
  check('the ledger is .agents/versions.json', PATH === join(PROJECT, '.agents', VERSIONS_FILENAME), PATH)
  check('the file schema version is 1', VERSIONS_VERSION === 1)
  check('the three version states are planned/frozen/released', VERSION_STATES.join(',') === 'planned,frozen,released')
  check('the two branch states are active/merged', BRANCH_STATES.join(',') === 'active,merged')
  check(
    'the bounds are 200 versions / 200 branches / 1 MB',
    MAX_VERSIONS === 200 && MAX_VERSION_BRANCHES === 200 && MAX_VERSIONS_BYTES === 1024 * 1024,
    String(MAX_VERSIONS) + '/' + String(MAX_VERSION_BRANCHES) + '/' + String(MAX_VERSIONS_BYTES),
  )
  const empty = emptyVersionStore(NOW)
  check(
    'the empty store is revision 0 with empty arrays',
    empty.version === 1 && empty.revision === 0 && empty.versions.length === 0 && empty.branches.length === 0,
    JSON.stringify(empty),
  )
}

// ── acceptance 1: a missing file is an empty store, not an error ─────────────
{
  const fs = seed()
  const read = await readVersionStore({ fs: fs }, options())
  check('a missing file reads as an empty store', read.ok === true && read.existed === false, JSON.stringify(read))
  check(
    'the empty answer is exactly revision 0 / no versions / no branches',
    read.revision === 0 && read.versions.length === 0 && read.branches.length === 0 && read.skipped.length === 0,
    JSON.stringify(read),
  )
  check('the empty answer still carries the store shape', read.store.version === 1 && read.version === null, JSON.stringify(read.store))

  const created = await writeVersionStore({ fs: fs }, options(), read.store, null)
  check('a first write uses createIfAbsent', created.ok === true && typeof created.version === 'string', JSON.stringify(created))
  const after = await readVersionStore({ fs: fs }, options())
  check('the created file reads back as existed', after.ok === true && after.existed === true && after.revision === 0, JSON.stringify(after))
  const again = await writeVersionStore({ fs: fs }, options(), read.store, null)
  check('createIfAbsent over an existing file is a typed stale', again.ok === false && again.code === 'stale', JSON.stringify(again))
  const replaced = await writeVersionStore(
    { fs: fs },
    options(),
    Object.assign({}, after.store, { revision: 1, versions: [versionRow('v0.5.0')] }),
    after.version,
  )
  check('replaceIfVersion commits with the token it read', replaced.ok === true && JSON.parse(fs.files.get(PATH).text).versions.length === 1, JSON.stringify(replaced))
}

// ── acceptance 2: structural failures are typed and never rewrite bytes ──────
{
  const badJson = seed('{ not json')
  const before = badJson.files.get(PATH).text
  const unparseable = await readVersionStore({ fs: badJson }, options())
  check('invalid JSON is versions-unparseable', unparseable.ok === false && unparseable.code === 'versions-unparseable', JSON.stringify(unparseable))
  check('invalid JSON leaves the file untouched', badJson.files.get(PATH).text === before)

  const notObject = seed('[]')
  const arrayBefore = notObject.files.get(PATH).text
  const unrecognisable = await readVersionStore({ fs: notObject }, options())
  check(
    'a non-object top level is versions-unrecognisable',
    unrecognisable.ok === false && unrecognisable.code === 'versions-unrecognisable',
    JSON.stringify(unrecognisable),
  )
  check('a non-object top level leaves the file untouched', notObject.files.get(PATH).text === arrayBefore)

  const hugeText = ' '.repeat(MAX_VERSIONS_BYTES + 1)
  const huge = seed(hugeText)
  const tooLarge = await readVersionStore({ fs: huge }, options())
  check('a file over MAX_VERSIONS_BYTES is versions-too-large', tooLarge.ok === false && tooLarge.code === 'versions-too-large', JSON.stringify(tooLarge))
  check('an oversized file is not rewritten', huge.files.get(PATH).text === hugeText)

  const manyVersions = seed(
    storeText(
      Array.from({ length: MAX_VERSIONS + 1 }, (_, index) => versionRow('v' + String(index))),
      [],
      1,
    ),
  )
  const manyBefore = manyVersions.files.get(PATH).text
  const overVersions = await readVersionStore({ fs: manyVersions }, options())
  check('more versions than the bound is versions-too-large', overVersions.ok === false && overVersions.code === 'versions-too-large', JSON.stringify(overVersions))
  check('the over-full version file is not rewritten', manyVersions.files.get(PATH).text === manyBefore)

  const manyBranches = seed(
    storeText(
      [versionRow('v0.5.0')],
      Array.from({ length: MAX_VERSION_BRANCHES + 1 }, (_, index) => branchRow('branch-' + String(index), 'v0.5.0')),
      1,
    ),
  )
  const overBranches = await readVersionStore({ fs: manyBranches }, options())
  check('more branches than the bound is versions-too-large', overBranches.ok === false && overBranches.code === 'versions-too-large', JSON.stringify(overBranches))

  const futureText = JSON.stringify({ version: 2, revision: 0, versions: [], branches: [] })
  const future = seed(futureText)
  const unsupported = await readVersionStore({ fs: future }, options())
  check('a future schema version is unsupported-version', unsupported.ok === false && unsupported.code === 'unsupported-version', JSON.stringify(unsupported))
  check('a future schema version leaves the bytes untouched', future.files.get(PATH).text === futureText)
}

// ── acceptance 3 + 6: bad records are skipped, good ones survive ─────────────
{
  const text = storeText(
    [
      versionRow('v0.5.0'),
      versionRow('v0.5.0', { status: 'frozen', commit: 'a13f90' }), // duplicate number
      versionRow('v0.6.0', { commit: 'a13f90' }), // planned with a commit
      versionRow('v0.7.0', { targetDate: '2027-02-30' }), // not a calendar date
      versionRow('', {}), // missing number
      versionRow('v0.8.0', { status: 'frozen', commit: 'b12cd3', targetDate: '2027-03-01' }),
      versionRow('v0.9.0', { status: 'shipped' }), // unknown state
    ],
    [
      branchRow('fix-save-corruption', 'v0.4.0'), // target version does not exist
      branchRow('feature-boss-room', 'v0.8.0'),
      branchRow('feature-boss-room', 'v0.8.0', { status: 'merged' }), // duplicate name
      branchRow('feature-inventory', 'v0.8.0', { fromCommit: '' }), // missing start commit
      branchRow('feature-audio', 'v0.8.0', { status: 'paused' }), // unknown state
    ],
    7,
  )
  const fs = seed(text)
  const read = await readVersionStore({ fs: fs }, options())
  check('the file still reads ok with bad rows', read.ok === true && read.existed === true && read.revision === 7, JSON.stringify({ ok: read.ok, revision: read.revision }))
  check('the readable versions are exactly v0.5.0 and v0.8.0', read.versions.map((entry) => entry.number).join(',') === 'v0.5.0,v0.8.0', read.versions.map((entry) => entry.number).join(','))
  check('the readable branch is exactly feature-boss-room', read.branches.map((entry) => entry.name).join(',') === 'feature-boss-room', read.branches.map((entry) => entry.name).join(','))
  check('every rejected record is reported in skipped', read.skipped.length === 9, JSON.stringify(read.skipped))
  check(
    'skipped names the kind, the index and the reason',
    read.skipped[0].kind === 'version' && read.skipped[0].index === 1 && read.skipped[0].reason === 'duplicate-number',
    JSON.stringify(read.skipped[0]),
  )
  const reasons = read.skipped.map((entry) => entry.reason)
  for (const reason of ['planned-with-commit', 'invalid-target-date', 'missing-number', 'invalid-status', 'unknown-target-version', 'duplicate-name', 'missing-from-commit']) {
    check('the skip reasons include ' + reason, reasons.indexOf(reason) >= 0, reasons.join(','))
  }
  const planned = read.versions[0]
  check('a planned version reads with a null commit', planned.status === 'planned' && planned.commit === null)
  check('the planned version keeps its date, scope and task ids', planned.targetDate === '2027-01-15' && planned.scope === 'Boss room and save rework' && planned.scopeTaskIds.join(',') === 'T-12,T-15')
  const frozen = read.versions[1]
  check('a frozen version keeps its cutoff commit', frozen.status === 'frozen' && frozen.commit === 'b12cd3' && frozen.targetDate === '2027-03-01')

  const direct = normaliseVersionStore({ version: 1, revision: 2, versions: [{ number: 'v1.0.0', status: 'planned', commit: 'abc' }], branches: [] }, NOW)
  check(
    'normaliseVersionStore reports a skipped record directly',
    direct.ok === true && direct.skipped.length === 1 && direct.skipped[0].kind === 'version' && direct.skipped[0].index === 0,
    JSON.stringify(direct),
  )
}

// ── acceptance 4: a lost CAS race is retried and the revision is exactly +1 ──
{
  const fs = seed()
  let runs = 0
  let throws = 1
  fs.hooks.beforeWrite = function () {
    if (throws > 0) {
      throws -= 1
      return 'stale'
    }
    return undefined
  }
  const result = await updateVersions({ fs: fs }, options(), function (store) {
    runs += 1
    store.versions = [versionRow('v0.5.0')]
    return store
  })
  check('a stale write is retried, not lost', result.ok === true && result.attempts === 2 && runs === 2, JSON.stringify({ ok: result.ok, attempts: result.attempts, runs: runs }))
  const stored = JSON.parse(fs.files.get(PATH).text)
  check('the retry commits revision 1 exactly once', stored.revision === 1 && stored.versions.length === 1, JSON.stringify(stored))
  check('the commit stamps the injected clock', stored.updatedAt === NOW_ISO, String(stored.updatedAt))
}

// A concurrent process commits first; our retry must MERGE, not clobber.
{
  const fs = seed(storeText([versionRow('v0.1.0')], [], 1))
  let injected = false
  fs.hooks.beforeWrite = function (context) {
    if (injected === true) return undefined
    injected = true
    // Another process wins the race with its own revision bump.
    context.write(storeText([versionRow('v0.1.0'), versionRow('v0.2.0')], [], 2))
    return 'stale'
  }
  let runs = 0
  const result = await updateVersions({ fs: fs }, options(), function (store) {
    runs += 1
    store.versions.push(versionRow('v0.3.0'))
    return store
  })
  const stored = JSON.parse(fs.files.get(PATH).text)
  check('a concurrent commit is merged instead of overwritten', result.ok === true && runs === 2, JSON.stringify({ ok: result.ok, runs: runs }))
  check(
    "both writers' versions survive the retry",
    stored.versions.map((entry) => entry.number).join(',') === 'v0.1.0,v0.2.0,v0.3.0',
    stored.versions.map((entry) => entry.number).join(','),
  )
  check('the merged revision is exactly the concurrent revision + 1', stored.revision === 3, String(stored.revision))
}

// ── acceptance 5: two fs instances cannot overwrite each other ───────────────
{
  const fsA = seed(storeText([versionRow('v0.1.0')], [], 1))
  const fsB = secondProcess(fsA)
  const readA = await readVersionStore({ fs: fsA }, options())
  const readB = await readVersionStore({ fs: fsB }, options())
  check('both processes read the same file version', readA.ok === true && readB.ok === true && readA.version === readB.version, JSON.stringify({ a: readA.version, b: readB.version }))

  const commitA = await writeVersionStore(
    { fs: fsA },
    options(),
    Object.assign({}, readA.store, { revision: 2, versions: readA.store.versions.concat([versionRow('v0.2.0')]) }),
    readA.version,
  )
  check('process A commits under the version it read', commitA.ok === true, JSON.stringify(commitA))

  const commitB = await writeVersionStore(
    { fs: fsB },
    options(),
    Object.assign({}, readB.store, { revision: 2, versions: readB.store.versions.concat([versionRow('v0.3.0')]) }),
    readB.version,
  )
  check('process B loses the CAS instead of overwriting A', commitB.ok === false && commitB.code === 'stale', JSON.stringify(commitB))
  const afterB = JSON.parse(fsA.files.get(PATH).text)
  check(
    "A's commit is intact and B wrote nothing",
    afterB.revision === 2 && afterB.versions.map((entry) => entry.number).join(',') === 'v0.1.0,v0.2.0',
    afterB.versions.map((entry) => entry.number).join(','),
  )

  const merged = await updateVersions({ fs: fsB }, options(), function (store) {
    store.versions.push(versionRow('v0.3.0'))
    return store
  })
  const afterMerge = JSON.parse(fsA.files.get(PATH).text)
  check(
    'B can still commit through the CAS retry, keeping all three versions',
    merged.ok === true && afterMerge.revision === 3 && afterMerge.versions.map((entry) => entry.number).join(',') === 'v0.1.0,v0.2.0,v0.3.0',
    JSON.stringify({ ok: merged.ok, revision: afterMerge.revision }),
  )
}

// ── writes refuse invalid records and unreadable files instead of dropping ──
{
  const fs = seed(storeText([versionRow('v0.1.0')], [], 4))
  const before = fs.files.get(PATH).text
  const badVersion = await updateVersions({ fs: fs }, options(), function (store) {
    store.versions.push({ number: 'v0.2.0', status: 'planned', commit: 'deadbeef' })
    return store
  })
  check('a mutation that would store a planned+commit row is refused', badVersion.ok === false && badVersion.code === 'versions-invalid-record', JSON.stringify(badVersion))
  check('the refused mutation leaves every byte intact', fs.files.get(PATH).text === before)

  const badBranch = await updateVersions({ fs: fs }, options(), function (store) {
    store.branches.push({ name: 'feature-x', fromCommit: 'abc123', targetVersion: 'v9.9.9', status: 'active' })
    return store
  })
  check('a branch aiming at a version that does not exist is refused', badBranch.ok === false && badBranch.code === 'versions-invalid-record', JSON.stringify(badBranch))
  check('the refused branch leaves every byte intact', fs.files.get(PATH).text === before)

  const duplicate = await updateVersions({ fs: fs }, options(), function (store) {
    store.versions.push(versionRow('v0.1.0'))
    return store
  })
  check('a duplicate version number is refused on write', duplicate.ok === false && duplicate.code === 'versions-invalid-record', JSON.stringify(duplicate))

  const withSkipped = seed(storeText([versionRow('v0.1.0'), { number: 'v0.2.0', status: 'planned', commit: 'abc' }], [], 1))
  const skippedBefore = withSkipped.files.get(PATH).text
  const refused = await updateVersions({ fs: withSkipped }, options(), function (store) {
    store.versions.push(versionRow('v0.3.0'))
    return store
  })
  check('a file with unreadable rows is not silently rewritten', refused.ok === false && refused.code === 'versions-skipped-records', JSON.stringify(refused))
  check('the unreadable rows keep their bytes', withSkipped.files.get(PATH).text === skippedBefore)

  const declined = await updateVersions({ fs: fs }, options(), function () {
    return null
  })
  check('a mutator that declines is a typed abort', declined.ok === false && declined.code === 'versions-aborted', JSON.stringify(declined))

  // A mutator may hand back a FRESH store object (the immutable style) instead
  // of the one it was given: the commit must still build on the file it read.
  const fresh = await updateVersions({ fs: fs }, options(), function (store) {
    return { versions: store.versions.concat([versionRow('v1.0.0')]), branches: store.branches }
  })
  const freshStored = JSON.parse(fs.files.get(PATH).text)
  check(
    'a fresh store object commits on top of the file it read',
    fresh.ok === true && freshStored.revision === 5 && freshStored.versions.map((entry) => entry.number).join(',') === 'v0.1.0,v1.0.0',
    JSON.stringify({ ok: fresh.ok, revision: freshStored.revision }),
  )
}

// ── the WRITE path enforces the same 1 MB cap the READ path does ────────────
//
// The reviewer's reproduction: 200 versions with 200 task ids each is under
// every COUNT cap but serialises to well over 1 MB. Committing it would make
// the ledger unreadable by the very next read, so the write must refuse and
// leave the previous bytes untouched.
{
  const fs = seed(storeText([versionRow('v0.1.0')], [], 1))
  const before = fs.files.get(PATH).text
  const refused = await updateVersions({ fs: fs }, options(), function (store) {
    store.versions = Array.from({ length: MAX_VERSIONS }, function (_, index) {
      const ids = []
      for (let at = 0; at < 200; at += 1) {
        ids.push('T' + String(at).padStart(3, '0') + '-' + String(index) + '-' + 'x'.repeat(40))
      }
      return versionRow('v' + String(index), { scopeTaskIds: ids })
    })
    return store
  })
  check(
    'a write over MAX_VERSIONS_BYTES is refused',
    refused.ok === false && refused.code === 'versions-too-large' && Number.isFinite(refused.bytes) && refused.bytes > MAX_VERSIONS_BYTES,
    JSON.stringify({ ok: refused.ok, code: refused.code, bytes: refused.bytes }),
  )
  check('the refused oversized write leaves the file untouched', fs.files.get(PATH).text === before)
  const stillReadable = await readVersionStore({ fs: fs }, options())
  check(
    'the file is still readable after the refused write',
    stillReadable.ok === true && stillReadable.versions.length === 1 && stillReadable.versions[0].number === 'v0.1.0',
    JSON.stringify({ ok: stillReadable.ok, code: stillReadable.code }),
  )
}

// The same construction just UNDER the cap must still commit: the refusal
// above must be a real boundary, not "any large store is refused".
{
  const storeFor = function (idLength) {
    const ids = function () {
      const out = []
      for (let at = 0; at < 200; at += 1) out.push(String(at).padStart(idLength, '0'))
      return out
    }
    return {
      version: 1,
      revision: 0,
      versions: Array.from({ length: MAX_VERSIONS }, function (_, index) {
        return versionRow('v' + String(index), { scopeTaskIds: ids() })
      }),
      branches: [],
      updatedAt: NOW_ISO,
    }
  }
  // Pretty-printing grows monotonically with the id length, so walk up to the
  // LAST length whose serialised file still fits; that is the boundary case.
  let fitting = null
  for (let idLength = 2; idLength <= 64; idLength += 1) {
    const normalised = normaliseVersionStore(storeFor(idLength), NOW)
    const bytes = Buffer.byteLength(JSON.stringify(normalised.store, null, 2) + '\n', 'utf8')
    if (bytes > MAX_VERSIONS_BYTES) break
    fitting = { store: storeFor(idLength), bytes: bytes }
  }
  check(
    'the boundary case really is just under the cap',
    fitting !== null && MAX_VERSIONS_BYTES - fitting.bytes < 40001,
    fitting === null ? 'no fitting store' : String(MAX_VERSIONS_BYTES - fitting.bytes) + ' bytes of headroom',
  )
  const fs = seed()
  const written = await updateVersions({ fs: fs }, options(), function () {
    return fitting.store
  })
  const storedBytes = Buffer.byteLength(fs.files.get(PATH).text, 'utf8')
  check(
    'a store just under MAX_VERSIONS_BYTES is accepted',
    written.ok === true && storedBytes <= MAX_VERSIONS_BYTES && storedBytes === fitting.bytes,
    JSON.stringify({ ok: written.ok, bytes: storedBytes, expected: fitting.bytes }),
  )
  const readBack = await readVersionStore({ fs: fs }, options())
  check(
    'the boundary store reads back in full',
    readBack.ok === true && readBack.versions.length === MAX_VERSIONS && readBack.skipped.length === 0,
    JSON.stringify({ ok: readBack.ok, code: readBack.code, versions: readBack.versions === undefined ? null : readBack.versions.length }),
  )
}

// ── in-process serialise + revision monotonicity + ensureDir ────────────────
{
  check('serialise is exported for the single write path', typeof serialise === 'function')
  const fs = seed()
  const opts = options()
  const first = updateVersions({ fs: fs }, opts, function (store) {
    store.versions = store.versions.concat([versionRow('v0.1.0')])
    return store
  })
  const second = updateVersions({ fs: fs }, opts, function (store) {
    store.versions = store.versions.concat([versionRow('v0.2.0')])
    return store
  })
  const results = await Promise.all([first, second])
  const stored = JSON.parse(fs.files.get(PATH).text)
  check(
    'two in-process writers are serialised, never lost',
    results.every((entry) => entry.ok === true) && stored.versions.map((entry) => entry.number).sort().join(',') === 'v0.1.0,v0.2.0',
    JSON.stringify(results.map((entry) => entry.code)),
  )
  check('the revision is monotonic across both commits', stored.revision === 2, String(stored.revision))

  const strictFs = createFakeFs({ strictWriteDirs: true })
  strictFs.dirs.add(PROJECT)
  const created = []
  const withDir = await updateVersions(
    { fs: strictFs },
    {
      projectPath: PROJECT,
      now: NOW,
      ensureDir: function (dir) {
        created.push(dir)
        strictFs.dirs.add(dir)
      },
    },
    function (store) {
      store.versions = [versionRow('v0.1.0')]
      return store
    },
  )
  check(
    'updateVersions asks for .agents before writing a nested file',
    withDir.ok === true && created.length === 1 && created[0] === join(PROJECT, '.agents'),
    JSON.stringify({ ok: withDir.ok, created: created }),
  )
}

console.log(
  failures === 0
    ? '\nPASS  the versions store reads empty, refuses structure, skips bad rows and commits under the CAS'
    : '\nFAIL  ' + String(failures) + ' versions store check(s)',
)
process.exit(failures === 0 ? 0 : 1)
