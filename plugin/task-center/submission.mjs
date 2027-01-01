import { parseNumstat, parseKeyHunks, buildCandidateArtifact, summariseArtifact } from './stage-contract.mjs'
import { failure, ok, messageOf } from './api-result.mjs'
import { join, dirname } from 'node:path'
import { writePolicyFor } from './state.mjs'
import { dispatchPort } from './dispatch-port.mjs'

const {
  workspace: { cleanupInvestigationCheckouts },
  task: { verifyFingerprintFor },
} = dispatchPort

export function createSubmission({
  git, ensureDir, ctx,
}) {
  /**
   * the git facts of one candidate range (diffstat + first hunk per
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
    // the project path is needed to read the target ref and the verify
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
    // the host derives the CandidateArtifact from git. The reviewer brief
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

  return {
    cleanupInvestigation, readTargetHead, readBranchHead, prepareMergeRequest, buildArtifactFor,
    probeCommitsOf, writeReportFile,
  }
}
