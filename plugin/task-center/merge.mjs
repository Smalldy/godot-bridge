/**
 * Merge queue — one merge request at a time.
 *
 * A merge request is a task that is already `done` and whose `merge.status` is
 * `open`. Merging it is a small integration pipeline, never a push:
 *
 *   1. the main working tree must be clean and on the task's target branch;
 *   2. a throwaway integration worktree (`<root>/merge-<id>`, branch
 *      `merge/<id>`) is created from the target's HEAD;
 *   3. the candidate branch is merged into it with `--no-ff`;
 *   4. the project's verification command runs INSIDE that integration worktree;
 *   5. only when it is green is the target fast-forwarded to `merge/<id>`;
 *   6. anything red/conflicted aborts and removes the integration checkout and
 *      leaves the main checkout untouched. The task worktree is kept for repair.
 *
 * The queue is a promise chain: a second `mergeRequest` waits for the first, so
 * two merges can never interleave their git commands. Nothing here pushes,
 * rebases or rewrites history.
 */

import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { serialiseWorktreeCreate } from './git.mjs'
import { HOST_ACTION_TIMEOUT_MS, nextTestGeneration, normaliseVerify } from './schema.mjs'
// T-201: merge results are card transitions, not merge-record writes.
import { MERGE_OUTCOMES, enterState, isMergeEligible, transition } from './state-machine.mjs'

export const DEFAULT_VERIFY_COMMAND = 'npm run verify'

/**
 * T-156: the script-like paths a verify command mentions. The fingerprint hashes
 * the command AND these files' contents, so an edit to the test script the worker
 * was told to satisfy is visible to the reviewer instead of silent.
 *
 * Deliberate cap: at most the FIRST EIGHT script-like paths are content-hashed
 * (a pathological command must not turn into an unbounded file walk). A ninth
 * script still contributes its path to the command string, so renaming/splitting
 * the command is visible; only a content-only edit to the 9th+ path is not.
 * gates.md states the same limit.
 */
export function verifyScriptPaths(verify) {
  const spec = normaliseVerify(verify)
  if (spec === null) return []
  const tokens = spec.command.split(/[\s;&|()]+/).map((token) => token.replace(/^['"]|['"]$/g, '')).filter((token) => token !== '')
  const paths = []
  for (const token of tokens) {
    if (!/^[A-Za-z0-9_./\\-]+$/.test(token)) continue
    if (!/\.(mjs|js|cjs|gd|sh|py|ts|json)$/i.test(token)) continue
    if (paths.indexOf(token) < 0) paths.push(token)
    if (paths.length >= 8) break
  }
  return paths
}

/**
 * T-156: a stable fingerprint of what was declared. Pure, so both the dispatcher
 * and the review/test stages can compute the same value; script contents are
 * hashed by the caller (which has the filesystem) and folded in by path order.
 */
export function fingerprintVerify(verify, scripts) {
  const spec = normaliseVerify(verify)
  if (spec === null) return null
  const files = []
  if (Array.isArray(scripts)) {
    for (const entry of scripts) {
      if (entry === null || typeof entry !== 'object') continue
      const path = typeof entry.path === 'string' ? entry.path : ''
      const text = typeof entry.text === 'string' ? entry.text : ''
      if (path === '') continue
      files.push({ path: path, hash: createHash('sha256').update(text).digest('hex').slice(0, 16) })
    }
  }
  files.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0))
  const payload = JSON.stringify({ command: spec.command, timeoutMs: spec.timeoutMs === undefined ? null : spec.timeoutMs, scripts: files })
  return 'sha256:' + createHash('sha256').update(payload).digest('hex').slice(0, 16)
}

/** The candidate checkout for a task's independent test: <root>/test-<id>. */
export function testCandidateFor(projectPath, root, taskId) {
  const base = typeof root === 'string' && root.length > 0 ? root : '.worktrees'
  return { path: join(projectPath, base, 'test-' + String(taskId)), branch: 'test/' + String(taskId) }
}

/** Keep a failed verification readable without letting the board grow forever. */
const MAX_OUTPUT_BYTES = 8 * 1024

/** Collect far more than we record: the diagnosis lives at the END of a long run. */
const MAX_COLLECT_BYTES = 4 * 1024 * 1024

/** Room reserved for the extracted failure lines at the head of the output body. */
const MAX_FAILURE_SUMMARY_BYTES = 2048
const MAX_FAILURE_LINES = 12

function failure(code, message) {
  return { ok: false, code: code, message: message }
}

function messageOf(result) {
  if (result === null || result === undefined) return 'git returned no result'
  const message = result.message === undefined || result.message === null ? '' : String(result.message)
  if (message !== '') return message
  return result.code === undefined || result.code === null ? 'git failed' : String(result.code)
}

function clip(text) {
  const value = String(text === undefined || text === null ? '' : text)
  if (Buffer.byteLength(value, 'utf8') <= MAX_OUTPUT_BYTES) return value
  // Byte-counted, but never split a surrogate pair mid-character.
  return Buffer.from(value, 'utf8').subarray(0, MAX_OUTPUT_BYTES).toString('utf8')
}

function bytesOf(text) {
  return Buffer.byteLength(String(text === undefined || text === null ? '' : text), 'utf8')
}

/**
 * The longest SUFFIX that fits a byte budget, starting on a UTF-8 code point.
 *
 * A buffer cut at an arbitrary byte offset can start inside a multi-byte
 * character (a 4-byte surrogate pair included), and decoding that produces
 * U+FFFD garbage. Stepping back over continuation bytes (10xxxxxx) lands on the
 * character's first byte, so the tail is always valid UTF-8.
 */
function tailOf(text, maxBytes) {
  const value = String(text === undefined || text === null ? '' : text)
  const buffer = Buffer.from(value, 'utf8')
  const total = buffer.length
  if (total <= maxBytes) return { text: value, truncated: false, total: total, kept: total }
  if (maxBytes <= 0) return { text: '', truncated: true, total: total, kept: 0 }
  let start = total - Math.floor(maxBytes)
  while (start > 0 && (buffer[start] & 0xc0) === 0x80) start--
  return { text: buffer.subarray(start).toString('utf8'), truncated: true, total: total, kept: total - start }
}

/** The diagnostic lines of a long run: FAIL/FAILED/Error, in order. */
function failureLines(text) {
  return String(text === undefined || text === null ? '' : text)
    .split(/\r?\n/)
    .filter((line) => /(FAIL|FAILED|Error)/.test(line))
}

/** A labelled tail section that never exceeds its byte budget. */
function tailSection(label, text, budget) {
  if (text === '' || budget <= 0) return ''
  const marker = '--- ' + label + ' (tail) ---\n'
  let tail = tailOf(text, Math.max(0, budget - bytesOf(marker)))
  if (tail.text === '') return ''
  if (tail.truncated) {
    const note = '… truncated: showing last ' + String(tail.kept) + ' of ' + String(tail.total) + ' bytes …\n'
    const contentBudget = Math.max(0, budget - bytesOf(marker) - bytesOf(note))
    tail = tailOf(text, contentBudget)
    if (tail.text === '') return ''
    return marker + note + tail.text
  }
  return marker + tail.text
}

/**
 * Format one verification run for the board.
 *
 * The pass/fail decision is the exit code and nothing else. What we RETAIN for
 * a human is the header (command + exit code), the last failure-looking lines,
 * and the TAILS of stdout and stderr — the head of a 20 MB PASS log is the one
 * part that never explains a failure.
 */
export function formatVerificationOutput(command, code, result) {
  const header = '$ ' + command + '  (exit ' + String(code) + ')'
  const stdout = result !== null && result !== undefined && typeof result.stdout === 'string' ? result.stdout.trim() : ''
  const stderr = result !== null && result !== undefined && typeof result.stderr === 'string' ? result.stderr.trim() : ''
  const combined = stdout === '' ? stderr : stderr === '' ? stdout : stdout + '\n' + stderr
  // Reserve the header, its newline and the joins between up to three sections.
  const totalBudget = MAX_OUTPUT_BYTES - bytesOf(header) - 1 - 8
  if (totalBudget <= 0) return header
  if (bytesOf(combined) <= totalBudget) return combined === '' ? header : header + '\n' + combined

  const sections = []
  let used = 0
  const matched = failureLines(combined)
  if (matched.length > 0) {
    const summary = matched.slice(-MAX_FAILURE_LINES).join('\n')
    const budget = Math.min(MAX_FAILURE_SUMMARY_BYTES, Math.max(0, totalBudget - 1024))
    const section = tailSection('failure lines', summary, budget)
    sections.push(section)
    used += bytesOf(section)
  }
  let remaining = totalBudget - used
  if (stdout !== '' && stderr !== '' && remaining > 0) {
    // Give stderr a guaranteed share, then spend what is left on stdout.
    const stderrBudget = Math.min(remaining, Math.max(512, Math.floor(remaining * 0.45)))
    const stdoutSection = tailSection('stdout', stdout, remaining - stderrBudget)
    sections.push(stdoutSection)
    remaining -= bytesOf(stdoutSection)
    sections.push(tailSection('stderr', stderr, Math.max(0, remaining)))
  } else if (stderr !== '') {
    sections.push(tailSection('stderr', stderr, remaining))
  } else {
    sections.push(tailSection('stdout', stdout, remaining))
  }
  const body = sections.filter((section) => section !== '').join('\n')
  const output = body === '' ? header : header + '\n' + body
  if (bytesOf(output) <= MAX_OUTPUT_BYTES) return output
  // Safety net only: budgets should never get here; keep the header regardless.
  const kept = tailOf(body, Math.max(0, MAX_OUTPUT_BYTES - bytesOf(header) - 1))
  return kept.text === '' ? header : header + '\n' + kept.text
}

/**
 * The production verification runner: one unconfined subprocess, stdout/stderr
 * collected. A profile without the subprocess service answers null, and merge
 * requests refuse readably instead of pretending verification happened.
 */
export function verifyFor(ctx) {
  let subprocess = null
  try {
    subprocess = ctx.get('subprocess')
  } catch (error) {
    return null
  }
  if (subprocess === undefined || subprocess === null || typeof subprocess.spawn !== 'function') return null
  return async function verify(request) {
    const command = request !== undefined && typeof request.command === 'string' && request.command.trim() !== '' ? request.command : DEFAULT_VERIFY_COMMAND
    // The verification setting is a shell command ("npm run verify"), and on
    // Windows npm is a .cmd shim that must be run through the shell. One command
    // string is also what the output header reports.
    const argv =
      process.platform === 'win32'
        ? ['cmd.exe', '/d', '/s', '/c', command]
        : ['/bin/sh', '-c', command]
    let handle
    try {
      handle = subprocess.spawn({
        argv: argv,
        cwd: request === undefined ? undefined : request.cwd,
        stdio: {
          stdin: 'ignore',
          stdout: { collect: { maxBytes: MAX_COLLECT_BYTES } },
          stderr: { collect: { maxBytes: MAX_COLLECT_BYTES } },
        },
        graceMs: 120000,
      })
    } catch (error) {
      return { code: 1, stdout: '', stderr: String((error && error.message) || error) }
    }
    let outcome = null
    try {
      outcome = await handle.done
    } catch (error) {
      return { code: 1, stdout: '', stderr: String((error && error.message) || error) }
    }
    let stdout = ''
    let stderr = ''
    try {
      if (handle.collected && handle.collected.stdout && typeof handle.collected.stdout.readFrom === 'function') {
        stdout = handle.collected.stdout.readFrom(0).text || ''
      }
      if (handle.collected && handle.collected.stderr && typeof handle.collected.stderr.readFrom === 'function') {
        stderr = handle.collected.stderr.readFrom(0).text || ''
      }
    } catch (error) {
      // A missing collector only loses output, not the exit code.
    }
    const code = outcome !== null && outcome !== undefined && Number.isFinite(outcome.exitCode) ? outcome.exitCode : 1
    return { code: code, stdout: stdout, stderr: stderr }
  }
}

/**
 * The merge queue over one injected git facade and one verification runner.
 *
 * @param options.git - a `createGit` result. Null means the profile cannot merge.
 * @param options.verify - async ({ cwd, command, task }) -> { code, stdout, stderr }.
 * @param options.verifyCommand - defaults to `npm run verify`.
 * @param options.now - clock injection for tests.
 */
export function createMerger(options) {
  const opts = options === undefined ? {} : options
  const git = opts.git === undefined ? null : opts.git
  const verify = typeof opts.verify === 'function' ? opts.verify : null
  const journalFor = typeof opts.journalFor === 'function' ? opts.journalFor : null
  const workspace = opts.workspace === undefined ? null : opts.workspace
  const verifyCommand = typeof opts.verifyCommand === 'string' && opts.verifyCommand.trim() !== '' ? opts.verifyCommand : DEFAULT_VERIFY_COMMAND
  const clock = typeof opts.now === 'function' ? opts.now : Date.now
  // One hung queue unit must not hold the merge queue forever: bound each unit
  // and RESET the chain when it times out, so later merges still run.
  // The action-level bound should fire first; the queue guard is the backstop for
  // a hung unit that is not waiting on an action (e.g. a sweep turn).
  const enqueueTimeoutMs = Number.isFinite(opts.enqueueTimeoutMs) ? Math.max(1, Math.floor(opts.enqueueTimeoutMs)) : HOST_ACTION_TIMEOUT_MS + 15 * 1000
  const QUEUE_TIMEOUT = Symbol('queue-timeout')
  // Per key: one chain per target branch, so a hotfix and a feature line merge in
  // parallel while two requests into the SAME target stay strictly ordered.
  const chains = new Map()
  // In-memory queue facts for /diagnostics. This is not a second source of
  // truth: the board still records the outcome; this only makes a stuck or
  // abandoned unit visible before the next sweep.
  const queueState = { active: 0, queued: 0, last: null }


  /**
   * Run one unit of merge work; every caller queues behind the previous one.
   * A unit that exceeds enqueueTimeoutMs is ABANDONED: the token turns aborted
   * and the queue turn resolves (so the next queued unit runs), but the chain is
   * NOT reset — resetting would let a later caller run concurrently with units
   * already queued. The work itself may still finish its git cleanup, yet the
   * api checks the token before writing the board, so an abandoned turn cannot
   * record a late result.
   */
  function enqueue(work, key) {
    const token = { aborted: false }
    // The bound covers EXECUTION, not time spent waiting in the queue: it starts
    // when the unit begins. A timeout abandons the unit (token) and resolves the
    // queue turn so the next unit runs; the chain is never reset, so units that
    // were already queued keep their order.
    function guardUnit() {
      queueState.queued = Math.max(0, queueState.queued - 1)
      queueState.active += 1
      const startedAt = clock()
      let timer = null
      const timeout = new Promise(function (resolveTimeout) {
        timer = setTimeout(function () {
          resolveTimeout(QUEUE_TIMEOUT)
        }, enqueueTimeoutMs)
      })
      const execution = Promise.resolve().then(function () {
        return work(token)
      })
      return Promise.race([execution, timeout]).then(
        function (value) {
          if (timer !== null) clearTimeout(timer)
          if (value === QUEUE_TIMEOUT) {
            token.aborted = true
            return failure('queue-timeout', 'the merge queue unit exceeded ' + String(enqueueTimeoutMs) + 'ms and was abandoned')
          }
          return value
        },
        function (error) {
          if (timer !== null) clearTimeout(timer)
          return failure('queue-failed', messageOf(error))
        },
      ).then(function (result) {
        queueState.active = Math.max(0, queueState.active - 1)
        queueState.last = {
          at: new Date(clock()).toISOString(),
          key: queueKey,
          ok: result !== null && result !== undefined && result.ok === true,
          code: result !== null && result !== undefined && result.code !== undefined ? result.code : null,
          message: result !== null && result !== undefined && result.message !== undefined ? result.message : null,
          ms: clock() - startedAt,
        }
        return result
      })
    }
    const queueKey = typeof key === 'string' && key !== '' ? key : '_global'
    queueState.queued += 1
    const chain = chains.get(queueKey) === undefined ? Promise.resolve() : chains.get(queueKey)
    const run = chain.then(guardUnit, guardUnit)
    chains.set(
      queueKey,
      run.then(
        function () {},
        function () {},
      ),
    )
    return run
  }

  async function callGit(action, args) {
    if (git === null || typeof git[action] !== 'function') return failure('no-git-service', 'the git service does not provide ' + action)
    try {
      return await git[action].apply(git, args)
    } catch (error) {
      return failure(action + '-threw', String((error && error.message) || error))
    }
  }

  async function currentBranchOf(projectPath) {
    const result = await callGit('currentBranch', [projectPath])
    if (result !== null && result !== undefined && result.ok === true) return { ok: true, branch: result.branch }
    return { ok: false, message: messageOf(result) }
  }

  async function cleanOf(projectPath) {
    const result = await callGit('isClean', [projectPath])
    if (result !== null && result !== undefined && result.ok === true) return { ok: true, clean: result.clean === true }
    return { ok: false, message: messageOf(result) }
  }

  async function headOf(root) {
    const result = await callGit('head', [root])
    if (result !== null && result !== undefined && result.ok === true && typeof result.hash === 'string' && result.hash.length > 0) return result.hash
    return null
  }

  async function conflictedOf(checkout) {
    const result = await callGit('conflictedFiles', [checkout])
    if (result !== null && result !== undefined && result.ok === true && Array.isArray(result.files)) return result.files
    return []
  }

  /** Best-effort removal of the throwaway integration checkout and its branch. */
  /** Branch-safe slug for a target (feature/a.b -> feature-a-b). */
function targetSlug(target) {
  const value = typeof target === 'string' ? target : ''
  const slug = value.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40)
  return slug === '' ? 'default' : slug
}

async function discardIntegration(projectPath, integrationPath, mergeBranch) {
    await callGit('worktreeRemove', [projectPath, integrationPath, { force: true }])
    await callGit('deleteBranch', [projectPath, mergeBranch, { force: true }])
  }

  async function runVerification(checkout, task) {
    if (verify === null) return { ok: false, output: 'no verification runner is configured for this profile' }
    let result = null
    try {
      result = await verify({ cwd: checkout, command: verifyCommand, task: task })
    } catch (error) {
      return { ok: false, output: 'verification runner threw: ' + String((error && error.message) || error) }
    }
    if (result === null || result === undefined || typeof result !== 'object') {
      return { ok: false, output: 'verification runner returned no result' }
    }
    const code = Number.isFinite(result.code) ? Math.floor(result.code) : null
    if (code === null) return { ok: false, output: 'verification runner returned no exit code' }
    return { ok: code === 0, output: formatVerificationOutput(verifyCommand, code, result) }
  }

  /**
   * Always address a branch as refs/heads/<name>. A short name can be ambiguous
   * (git check-ref-format --branch "fix/eval-debugger-trap" reports so), and an
   * ambiguous update-ref can silently fail while the merge is still recorded.
   */
  function qualifiedRef(branch) {
    const value = String(branch === undefined || branch === null ? '' : branch).trim()
    return value.startsWith('refs/heads/') ? value : 'refs/heads/' + value
  }

  /** The worktree that has a branch checked out (or null when none does). */
  async function worktreeOfBranch(projectPath, branch) {
    const listed = await callGit('worktreeList', [projectPath])
    if (listed === null || listed === undefined || listed.ok !== true || !Array.isArray(listed.worktrees)) return null
    const hit = listed.worktrees.filter((entry) => entry !== null && typeof entry === 'object' && entry.branch === branch)[0]
    return hit === undefined ? null : hit.path
  }

  /**
   * Advance a target branch to `commit`. A branch that is checked out somewhere
   * must be fast-forwarded IN that worktree, otherwise the ref moves but its
   * files/index stay at the old commit and the checkout turns dirty; only an
   * un-checked-out branch is advanced with update-ref.
   */
  async function advanceTarget(projectPath, target, commit, mergeBranch) {
    const checkedOut = await worktreeOfBranch(projectPath, target)
    if (checkedOut === null) {
      const updated = await callGit('updateRef', [projectPath, qualifiedRef(target), commit])
      if (updated === null || updated === undefined || updated.ok !== true) return updated
      return await verifyAdvanced(projectPath, target, commit, updated)
    }
    const current = await currentBranchOf(checkedOut)
    if (current.ok !== true || current.branch !== target) {
      return failure('wrong-target', 'the worktree at ' + checkedOut + ' is supposed to be on ' + target + ' but reports ' + (current.ok === true ? String(current.branch) : 'no branch'))
    }
    const clean = await cleanOf(checkedOut)
    if (clean.ok !== true) return failure('clean-unreadable', 'could not check whether ' + checkedOut + ' is clean: ' + clean.message)
    if (clean.clean !== true) return failure('dirty-worktree', 'the worktree checked out on ' + target + ' is not clean; commit or stash it before merging')
    const forwarded = await callGit('mergeFfOnly', [checkedOut, mergeBranch])
    if (forwarded === null || forwarded === undefined || forwarded.ok !== true) return forwarded
    return await verifyAdvanced(projectPath, target, commit, forwarded)
  }

  /** Re-read the target ref after advancing: the merge only counts if it moved. */
  async function verifyAdvanced(projectPath, target, commit, gitResult) {
    const after = await branchHeadOf(projectPath, target)
    if (after === commit) return { ok: true, ref: qualifiedRef(target), hash: after }
    return failure(
      'target-not-advanced',
      'the merge was refused: ' + qualifiedRef(target) + ' is at ' + String(after) + ' instead of ' + String(commit) + '; git said: ' + messageOf(gitResult),
    )
  }

  /** Resolve a branch ref to its commit without touching any checkout. */
  async function branchHeadOf(projectPath, branch) {
    const resolved = await callGit('revParse', [projectPath, qualifiedRef(branch)])
    if (resolved !== null && resolved !== undefined && resolved.ok === true && typeof resolved.hash === 'string' && resolved.hash !== '') {
      return resolved.hash
    }
    // Single-checkout compatibility: if the main checkout IS on that branch, its
    // HEAD is the target head (the pre-T-71 behavior).
    const current = await currentBranchOf(projectPath)
    if (current.ok === true && current.branch === branch) return headOf(projectPath)
    return null
  }

  /**
   * Run the integration pipeline for one open merge request.
   *
   * Returns a precondition refusal (`{ ok: false, code, message }`) when the
   * environment cannot start, or a completed outcome for the API to record:
   * `{ ok: true, status: 'merged'|'conflict'|'failed', mergeCommit, conflict, output }`.
   * It never writes the board and never touches the main checkout on a failure.
   */
  /**
   * Journal wrapper: record the intent before git work and the outcome after it.
   * Journal failures never block a merge; the board remains the source of truth.
   */
  async function mergeRequest(task, projectPath, request) {
    const req = request === undefined || request === null ? {} : request
    let journal = null
    let intent = null
    if (journalFor !== null) {
      try {
        journal = journalFor(projectPath)
      } catch (error) {
        journal = null
      }
      if (journal !== null && typeof journal.begin === 'function') {
        const base = req.base === undefined ? task.merge === undefined || task.merge === null ? task.base : task.merge.base : req.base
        const head = req.head === undefined ? task.merge === undefined || task.merge === null ? task.commit : task.merge.head : req.head
        if (base !== undefined && base !== null && base !== '' && head !== undefined && head !== null && head !== '') {
          try {
            const begun = await journal.begin({ id: task.id, target: task.target, base: base, head: head, candidate: task.branch })
            if (begun !== null && begun !== undefined && begun.ok === true) intent = begun.intent
          } catch (error) {
            intent = null
          }
        }
      }
    }
    let outcome
    try {
      outcome = await mergeRequestInner(task, projectPath, req)
    } catch (error) {
      if (journal !== null && intent !== null && typeof journal.finish === 'function') {
        try {
          await journal.finish(intent.key, { status: 'failed', mergeCommit: null, code: 'threw', message: String((error && error.message) || error) })
        } catch (ignored) {}
      }
      throw error
    }
    if (journal !== null && intent !== null && typeof journal.finish === 'function') {
      const status = outcome !== null && outcome !== undefined && typeof outcome.status === 'string' ? outcome.status : 'failed'
      try {
        await journal.finish(intent.key, {
          status: status,
          mergeCommit: outcome !== null && outcome !== undefined && outcome.mergeCommit !== undefined ? outcome.mergeCommit : null,
          code: outcome !== null && outcome !== undefined && outcome.code !== undefined ? outcome.code : null,
          message: outcome !== null && outcome !== undefined && outcome.message !== undefined ? outcome.message : null,
        })
      } catch (ignored) {}
    }
    return outcome
  }

  async function mergeRequestInner(task, projectPath, request) {
    const req = request === undefined || request === null ? {} : request
    if (git === null) return failure('no-git-service', 'the merge queue needs the git service, and this profile has none; merging is unavailable')
    if (typeof task.branch !== 'string' || task.branch.length === 0) return failure('missing-branch', task.id + ' has no candidate branch to merge')
    if (typeof task.target !== 'string' || task.target.length === 0) return failure('missing-target', task.id + ' has no target branch to merge into')
    // Recover a stale index.lock before the clean/target probes: otherwise every
    // merge unit fails with an unreadable status and the sweep only skips.
    if (workspace !== null && typeof workspace.plan === 'function') {
      let plan
      try {
        plan = await workspace.plan(projectPath)
      } catch (error) {
        return failure('workspace-check-failed', 'could not inspect the merge workspace: ' + String((error && error.message) || error))
      }
      if (plan === null || plan === undefined || plan.ok !== true) {
        return failure('workspace-check-failed', 'the merge workspace check returned no usable plan')
      }
      if (plan.action === 'remove-stale-index-lock') {
        const applied = await workspace.apply(plan)
        if (applied === null || applied === undefined || applied.ok !== true) {
          return failure('workspace-recovery-failed', 'the stale index.lock could not be isolated: ' + String(applied === null || applied === undefined ? 'no result' : applied.message || applied.code || 'unknown'))
        }
      } else if (plan.action !== 'none') {
        const reasons = Array.isArray(plan.reasons) ? plan.reasons.join('; ') : ''
        return failure('workspace-blocked', 'the merge cannot start: ' + String(plan.action) + (reasons === '' ? '' : ' — ' + reasons))
      }
    }
    // The merge advances the TASK target ref, not whatever the main checkout has
    // checked out, so a hotfix (main) and a feature (feat/x) can merge in parallel.
    const clean = await cleanOf(projectPath)
    if (clean.ok !== true) return failure('clean-unreadable', 'could not check whether ' + projectPath + ' is clean: ' + clean.message)
    if (clean.clean !== true) return failure('dirty-worktree', 'the main working tree is not clean; commit or stash it before merging ' + task.id)
    const targetHead = await branchHeadOf(projectPath, task.target)
    if (targetHead === null) return failure('target-unreadable', 'could not read the head of target branch ' + task.target)

    const root = typeof req.worktreeRoot === 'string' && req.worktreeRoot.length > 0 ? req.worktreeRoot : '.worktrees'
    const integrationPath = join(projectPath, root, 'merge-' + task.id)
    const mergeBranch = 'merge/' + targetSlug(task.target) + '/' + task.id

    // Share dispatch's global gate: two parallel target merges must not race on
    // git's worktree metadata.
    const added = await serialiseWorktreeCreate(projectPath, () =>
      callGit('worktreeAdd', [projectPath, { path: integrationPath, branch: mergeBranch, base: targetHead }]),
    )
    if (added === null || added === undefined || added.ok !== true) {
      // A refused add may leave a stale integration checkout/branch behind from
      // an earlier crash; discard it so the next attempt can start clean.
      await discardIntegration(projectPath, integrationPath, mergeBranch)
      return {
        ok: true,
        status: 'failed',
        mergeCommit: null,
        conflict: null,
        output: clip('could not create the integration worktree: ' + messageOf(added)),
        integration: { created: false, path: integrationPath },
      }
    }

    const merged = await callGit('mergeNoFf', [projectPath, integrationPath, task.branch])
    if (merged === null || merged === undefined || merged.ok !== true) {
      const conflicted = merged !== null && merged !== undefined && merged.code === 'merge-conflict'
      let conflict = null
      if (conflicted) {
        const files = await conflictedOf(integrationPath)
        conflict = files.length > 0 ? 'conflicted files: ' + files.join(', ') : messageOf(merged)
      }
      await callGit('mergeAbort', [integrationPath])
      await discardIntegration(projectPath, integrationPath, mergeBranch)
      return {
        ok: true,
        status: conflicted ? 'conflict' : 'failed',
        mergeCommit: null,
        conflict: conflict,
        output: conflicted ? null : clip('the merge failed: ' + messageOf(merged)),
        integration: { created: true, path: integrationPath },
      }
    }

    const mergeCommit = (await headOf(integrationPath)) || (await headOf(projectPath))
    // The tester already ran the project's verification on the candidate tree.
    // A legacy/manual merge may still inject a runner; the auto path never does
    // (T-25 removed the host's third verify gate).
    let verifiedOutput = null
    if (verify !== null) {
      const verified = await runVerification(integrationPath, task)
      if (verified.ok !== true) {
        await callGit('resetHard', [integrationPath])
        await discardIntegration(projectPath, integrationPath, mergeBranch)
        return {
          ok: true,
          status: 'failed',
          mergeCommit: null,
          conflict: null,
          output: clip(verified.output),
          integration: { created: true, path: integrationPath },
        }
      }
      verifiedOutput = verified.output
    }

    // Verify did not touch the main checkout, but a person or another tool could
    // have; never fast-forward a tree that stopped being the clean target.
    const stillClean = await cleanOf(projectPath)
    if (stillClean.ok !== true || stillClean.clean !== true) {
      await discardIntegration(projectPath, integrationPath, mergeBranch)
      return {
        ok: true,
        status: 'failed',
        mergeCommit: null,
        conflict: null,
        output: clip('the main working tree became dirty during verification; nothing was merged'),
        integration: { created: true, path: integrationPath },
      }
    }
    const stillTargetHead = await branchHeadOf(projectPath, task.target)
    if (stillTargetHead !== targetHead) {
      await discardIntegration(projectPath, integrationPath, mergeBranch)
      return {
        ok: true,
        status: 'failed',
        mergeCommit: null,
        conflict: null,
        output: clip(task.target + ' moved during verification (now ' + String(stillTargetHead).slice(0, 10) + '); nothing was merged'),
        integration: { created: true, path: integrationPath },
      }
    }

    // Advance the target BRANCH to the integration commit; the main checkout's
    // branch is never touched, so two targets can merge concurrently.
    const forwarded = await advanceTarget(projectPath, task.target, mergeCommit, mergeBranch)
    if (forwarded === null || forwarded === undefined || forwarded.ok !== true) {
      await discardIntegration(projectPath, integrationPath, mergeBranch)
      const code = forwarded === null || forwarded === undefined ? null : forwarded.code
      if (code === 'wrong-target' || code === 'dirty-worktree' || code === 'clean-unreadable' || code === 'target-not-advanced' || code === 'update-ref-failed' || code === 'merge-ff-only-failed') return forwarded
      return {
        ok: true,
        status: 'failed',
        mergeCommit: null,
        conflict: null,
        output: clip('could not advance ' + task.target + ' to ' + String(mergeCommit).slice(0, 10) + ': ' + messageOf(forwarded)),
        integration: { created: true, path: integrationPath },
      }
    }

    await callGit('worktreeRemove', [projectPath, integrationPath, { force: true }])
    await callGit('deleteBranch', [projectPath, mergeBranch, { force: false }])
    let taskWorktreeRemoved = false
    if (typeof task.worktree === 'string' && task.worktree.length > 0) {
      await callGit('worktreeRemove', [projectPath, task.worktree, { force: true }])
      taskWorktreeRemoved = true
    }
    return {
      ok: true,
      status: 'merged',
      mergeCommit: mergeCommit,
      conflict: null,
      output: verifiedOutput,
      integration: { created: true, path: integrationPath },
      taskWorktreeRemoved: taskWorktreeRemoved,
    }
  }

  /** Where a task's test candidate lives. Derived from the task id, never stored. */
  function candidateAt(projectPath, root, taskId) {
    return testCandidateFor(projectPath, root, taskId)
  }

  async function discardCandidateAt(projectPath, candidate) {
    await callGit('worktreeRemove', [projectPath, candidate.path, { force: true }])
    await callGit('deleteBranch', [projectPath, candidate.branch, { force: true }])
  }

  /**
   * Build the independent test candidate: a throwaway checkout of the target's
   * CURRENT head with the task branch merged into it (branch test/<id>). Nothing
   * in the main checkout moves; a conflict is a refusal the caller reports.
   */
  async function createCandidate(task, projectPath, request) {
    const req = request === undefined || request === null ? {} : request
    if (git === null) return failure('no-git-service', 'the tester workflow needs the git service, and this profile has none')
    if (typeof task.branch !== 'string' || task.branch.length === 0) return failure('missing-branch', task.id + ' has no candidate branch to test')
    if (typeof task.target !== 'string' || task.target.length === 0) return failure('missing-target', task.id + ' has no target branch to test against')
    const clean = await cleanOf(projectPath)
    if (clean.ok !== true) return failure('clean-unreadable', 'could not check whether ' + projectPath + ' is clean: ' + clean.message)
    if (clean.clean !== true) return failure('dirty-worktree', 'the main working tree is not clean; commit or stash it before building a test candidate for ' + task.id)
    const targetHead = await branchHeadOf(projectPath, task.target)
    if (targetHead === null) return failure('target-unreadable', 'could not read the head of target branch ' + task.target)
    const candidate = candidateAt(projectPath, req.worktreeRoot, task.id)
    await discardCandidateAt(projectPath, candidate)
    const added = await serialiseWorktreeCreate(projectPath, () =>
      callGit('worktreeAdd', [projectPath, { path: candidate.path, branch: candidate.branch, base: targetHead }]),
    )
    if (added === null || added === undefined || added.ok !== true) {
      await discardCandidateAt(projectPath, candidate)
      return failure('candidate-unavailable', 'could not create the test candidate for ' + task.id + ': ' + messageOf(added))
    }
    const merged = await callGit('mergeNoFf', [projectPath, candidate.path, task.branch])
    if (merged === null || merged === undefined || merged.ok !== true) {
      const conflicted = merged !== null && merged !== undefined && merged.code === 'merge-conflict'
      const files = conflicted ? await conflictedOf(candidate.path) : []
      await callGit('mergeAbort', [candidate.path])
      await discardCandidateAt(projectPath, candidate)
      return {
        ok: false,
        code: conflicted ? 'candidate-conflict' : 'candidate-failed',
        message: conflicted
          ? 'the test candidate for ' + task.id + ' conflicts with ' + task.target + ': ' + (files.length > 0 ? files.join(', ') : messageOf(merged))
          : 'could not merge ' + task.branch + ' into the test candidate for ' + task.id + ': ' + messageOf(merged),
        conflict: conflicted && files.length > 0 ? 'conflicted files: ' + files.join(', ') : null,
      }
    }
    const candidateHead = await headOf(candidate.path)
    if (candidateHead === null) {
      await discardCandidateAt(projectPath, candidate)
      return failure('candidate-unreadable', 'could not read the head of the test candidate for ' + task.id)
    }
    // The candidate is built from the target's CURRENT head, which may be newer
    // than the base recorded at submit. Recompute the changed-file list here so
    // recordCandidate() can refresh the board instead of leaving a stale
    // declared-vs-actual comparison for the reviewer.
    let actualFiles = null
    if (git !== null && typeof git.diffNameOnly === 'function') {
      const diff = await callGit('diffNameOnly', [candidate.path, targetHead, candidateHead])
      if (diff === null || diff === undefined || diff.ok !== true) {
        await discardCandidateAt(projectPath, candidate)
        return failure('candidate-diff-failed', 'could not list the files changed in the test candidate for ' + task.id + ': ' + messageOf(diff))
      }
      actualFiles = Array.isArray(diff.files) ? diff.files : []
    }
    return { ok: true, path: candidate.path, branch: candidate.branch, base: targetHead, head: candidateHead, actualFiles: actualFiles }
  }

  /**
   * Merge the ACCEPTED candidate: only if the target still points at the base the
   * candidate was built from. The candidate was already review-approved and
   * tester-passed, so there is no verification here. Fast-forward only; main is
   * never rewritten and a moved target returns status 'stale' for a retest.
   */
  async function mergeCandidate(task, projectPath, request) {
    const req = request === undefined || request === null ? {} : request
    if (git === null) return failure('no-git-service', 'the tester workflow needs the git service, and this profile has none')
    if (typeof task.target !== 'string' || task.target.length === 0) return failure('missing-target', task.id + ' has no target branch')
    const merge = task.merge === null || task.merge === undefined ? {} : task.merge
    const base = typeof task.base === 'string' && task.base.length > 0 ? task.base : typeof merge.base === 'string' ? merge.base : null
    const mergeCommit = typeof merge.mergeCommit === 'string' && merge.mergeCommit.length > 0 ? merge.mergeCommit : null
    if (base === null || mergeCommit === null) return failure('no-candidate', task.id + ' has no recorded test candidate to merge')
    const clean = await cleanOf(projectPath)
    if (clean.ok !== true) return failure('clean-unreadable', 'could not check whether ' + projectPath + ' is clean: ' + clean.message)
    if (clean.clean !== true) return failure('dirty-worktree', 'the main working tree is not clean; the tested candidate cannot be merged right now')
    const currentHead = await branchHeadOf(projectPath, task.target)
    if (currentHead === null) return failure('target-unreadable', 'could not read the head of target branch ' + task.target)
    if (currentHead !== base) {
      return { ok: true, status: 'stale', base: base, currentHead: currentHead, mergeCommit: mergeCommit }
    }
    const candidate = candidateAt(projectPath, req.worktreeRoot, task.id)
    const forwarded = await advanceTarget(projectPath, task.target, mergeCommit, candidate.branch)
    if (forwarded === null || forwarded === undefined || forwarded.ok !== true) {
      return failure('candidate-merge-failed', 'could not advance ' + task.target + ' to the tested candidate: ' + messageOf(forwarded))
    }
    await discardCandidateAt(projectPath, candidate)
    let taskWorktreeRemoved = false
    if (typeof task.worktree === 'string' && task.worktree.length > 0) {
      await callGit('worktreeRemove', [projectPath, task.worktree, { force: true }])
      taskWorktreeRemoved = true
    }
    return {
      ok: true,
      status: 'merged',
      mergeCommit: mergeCommit,
      base: base,
      candidateRemoved: true,
      taskWorktreeRemoved: taskWorktreeRemoved,
    }
  }

  /** Remove the test candidate (failed test, or before rebuilding it). */
  async function discardCandidate(task, projectPath, request) {
    const req = request === undefined || request === null ? {} : request
    if (git === null) return { ok: true }
    await discardCandidateAt(projectPath, candidateAt(projectPath, req.worktreeRoot, task.id))
    return { ok: true }
  }

  function status() {
    return {
      active: queueState.active,
      queued: queueState.queued,
      chains: chains.size,
      last: queueState.last === null ? null : Object.assign({}, queueState.last),
    }
  }

  return {
    enqueue: enqueue,
    mergeRequest: mergeRequest,
    createCandidate: createCandidate,
    mergeCandidate: mergeCandidate,
    discardCandidate: discardCandidate,
    status: status,
    verifyCommand: verifyCommand,
    now: clock,
  }
}

/**
 * Record a freshly built test candidate on the board. Pure: the API applies it
 * through the board's CAS. Retest resets the test round (a moved target
 * invalidates the tester verdict), otherwise the review approval already opened
 * the pending test round.
 */
export function recordCandidate(board, id, candidate, now, options) {
  const opts = options === undefined || options === null ? {} : options
  const next = JSON.parse(JSON.stringify(board))
  const task = next.tasks.filter((entry) => entry.id === id)[0]
  if (task === undefined) return failure('unknown-task', 'no task with id ' + String(id))
  if (task.merge === null || typeof task.merge !== 'object' || Array.isArray(task.merge)) {
    return failure('no-merge-request', id + ' has no merge request to attach a test candidate to')
  }
  if (candidate === null || typeof candidate !== 'object' || typeof candidate.base !== 'string' || typeof candidate.head !== 'string') {
    return failure('invalid-candidate', id + ' needs a base and a head for its test candidate')
  }
  const at = new Date(now).toISOString()
  const candidateFiles = Array.isArray(candidate.actualFiles) ? candidate.actualFiles.slice() : null
  // The base recorded by the submission (or dispatch) is what the candidate's
  // base is compared against: a candidate is always built from the target's
  // CURRENT head, so a difference is evidence the target moved under the card.
  const previousBase =
    typeof task.merge.base === 'string' && task.merge.base !== '' ? task.merge.base : typeof task.base === 'string' && task.base !== '' ? task.base : null
  task.base = candidate.base
  task.merge = Object.assign({}, task.merge, {
    status: 'open',
    base: candidate.base,
    mergeCommit: candidate.head,
    conflict: null,
    output: null,
    at: at,
  })
  const audit = []
  if (previousBase !== null && previousBase !== candidate.base) {
    // T-156: TARGET DRIFT. Not a failure: the candidate was rebuilt on the new
    // head, the diff/actualFiles are refreshed below, and the review must see it.
    task.merge.targetDrift = { from: previousBase, to: candidate.base, at: at }
    audit.push('target drift ' + previousBase + ' -> ' + candidate.base)
  }
  if (opts.verifyFingerprint !== undefined && opts.verifyFingerprint !== null) {
    const nextPrint = String(opts.verifyFingerprint)
    const previousPrint = typeof task.verifyFingerprint === 'string' && task.verifyFingerprint !== '' ? task.verifyFingerprint : null
    task.verifyFingerprint = nextPrint
    if (previousPrint !== null && previousPrint !== nextPrint) {
      // T-156: the command (or a script it names) changed while the card was in
      // flight. The reviewer must be told both fingerprints; never continue quietly.
      task.merge.verifyChanged = true
      task.merge.verifyFingerprints = { from: previousPrint, to: nextPrint }
      audit.push('verify changed ' + previousPrint + ' -> ' + nextPrint)
    }
  }
  if (candidateFiles !== null) {
    task.actualFiles = candidateFiles.slice()
    task.merge.actualFiles = candidateFiles.slice()
  }
  if (opts.retest === true) {
    // T-201 T25: a target drift retest is a transition of the testing state. The
    // table checks the card really is a testing card with an open request; a
    // wrong call is a typed refusal instead of a silent forced status.
    //
    // T-257: the previous round's delivery is deliberately NOT carried over: the
    // new generation is a NEW test round and the host merge worker has already
    // released the tester the old round named (releaseInvalidatedTester) before
    // this reset, then records the new generation's tester through the stage
    // coordinator. Keeping the old id here would leave a dead delivery on the
    // new round (T-254).
    const entered = enterState(task, 'targetDriftRetest', { task: task, actor: 'host' }, now)
    if (entered.ok !== true) return failure(entered.code, entered.message)
    const previous = task.test === null || task.test === undefined ? null : task.test
    // T-259: the reset opens a NEW generation and does NOT blanket-clear the
    // delivery. A tester the host proved still live keeps ownership (the
    // coordinator re-briefs that same child); a delivery that is gone is dropped
    // here, and the coordinator starts the new generation's tester. The
    // generation the delivery was bound to can never be written again.
    const keepId = typeof opts.keepDeliveryId === 'string' && opts.keepDeliveryId !== '' ? opts.keepDeliveryId : null
    const previousDelivery =
      previous !== null && previous !== undefined && previous.deliveredTo !== null && previous.deliveredTo !== undefined ? previous.deliveredTo : null
    const keptDelivery = keepId !== null && previousDelivery !== null && previousDelivery.id === keepId ? previousDelivery : null
    task.test = {
      status: 'pending',
      by: null,
      byName: null,
      at: at,
      evidence: null,
      attempt: (previous === null || !Number.isFinite(previous.attempt) ? 0 : previous.attempt) + 1,
      generation: nextTestGeneration(previous),
      deliveredTo: keptDelivery,
    }
  }
  task.updatedAt = at
  task.history.push({
    at: at,
    by: opts.by === undefined ? 'system' : opts.by,
    from: task.status,
    to: task.status,
    note:
      (opts.retest === true ? 'test verdict invalidated (target moved); new candidate ' : 'test candidate built at ') +
      String(candidate.head) +
      ' for ' +
      String(candidate.base) +
      (audit.length === 0 ? '' : ' · ' + audit.join(' · ')),
  })
  return { ok: true, board: next, events: [{ kind: 'candidate', id: id, head: candidate.head }] }
}

function mergeNote(outcome) {
  if (outcome.status === 'merged') return 'merge request merged' + (outcome.mergeCommit === null || outcome.mergeCommit === undefined ? '' : ' as ' + outcome.mergeCommit)
  if (outcome.status === 'conflict') return 'merge request conflicted; left for its owner: ' + String(outcome.conflict === null || outcome.conflict === undefined ? 'conflict' : outcome.conflict)
  if (outcome.status === 'failed') return 'merge verification failed; the target branch was not changed'
  if (outcome.status === 'rejected') return 'merge request rejected'
  return 'merge request ' + String(outcome.status)
}

/**
 * Record a merge-request outcome on the board. Pure: the API applies it through
 * the board's CAS. The merge fields the queue owns (`status`, `mergeCommit`,
 * `conflict`, `output`, `reviewer`, `at`) are replaced; candidate/base/head and
 * the declared/actual file lists are left as the submission recorded them.
 */
export function recordMergeResult(board, id, outcome, now, by, byName, actor) {
  const next = JSON.parse(JSON.stringify(board))
  const task = next.tasks.filter((candidate) => candidate.id === id)[0]
  if (task === undefined) return failure('unknown-task', 'no task with id ' + String(id))
  if (task.merge === null || typeof task.merge !== 'object' || Array.isArray(task.merge)) {
    return failure('no-merge-request', id + ' has no merge request to record')
  }
  // T21 idempotency (document 4.6): a repeated merged result on an already-merged
  // request answers already-merged instead of blaming the phase.
  if (task.merge.status === 'merged') return failure('already-merged', id + ' already records a merged request')
  const status = outcome === null || outcome === undefined ? null : outcome.status
  // T-201: only the four real outcomes are board states. 'stale' is a queue
  // answer that must go through targetDriftRetest/baseOnlyDrift instead.
  if (MERGE_OUTCOMES.indexOf(status) < 0) {
    return failure('invalid-merge-outcome', 'the merge queue returned ' + JSON.stringify(status) + '; only ' + MERGE_OUTCOMES.join('/') + ' may be recorded on a card')
  }
  const at = new Date(now).toISOString()
  const from = task.status
  const event = status === 'merged' ? 'mergeMerged' : status === 'conflict' ? 'mergeConflict' : status === 'failed' ? 'mergeFailed' : 'mergeRejected'
  // The blocked reason is the typed merge outcome; a conflict/failed/rejected
  // request never leaves the card sitting in testing with a non-open request.
  const detail =
    status === 'conflict'
      ? 'the test candidate conflicted with the target' + (typeof outcome.conflict === 'string' && outcome.conflict !== '' ? ': ' + outcome.conflict : '')
      : status === 'failed'
        ? 'the merge failed' + (typeof outcome.output === 'string' && outcome.output !== '' ? ': ' + String(outcome.output).slice(0, 400) : '')
        : status === 'rejected'
          ? 'the merge request was rejected'
          : null
  // T21/T22/T23 are host queue events; T24 is the user-only rejection.
  const fallbackActor = status === 'rejected' ? 'user' : 'host'
  const entered = enterState(task, event, { task: task, actor: actor === undefined || actor === null ? fallbackActor : actor, blockedDetail: detail }, now)
  if (entered.ok !== true) return failure(entered.code, entered.message)
  const merge = Object.assign({}, task.merge, {
    status: status,
    reviewer: by,
    at: at,
  })
  if (outcome.mergeCommit !== undefined) merge.mergeCommit = outcome.mergeCommit
  if (outcome.conflict !== undefined) merge.conflict = outcome.conflict
  if (outcome.output !== undefined) merge.output = outcome.output
  task.merge = merge
  task.updatedAt = at
  task.history.push({
    at: at,
    by: by,
    byName: byName === undefined || byName === null || byName === '' ? null : String(byName),
    from: from,
    to: task.status,
    note: mergeNote(outcome),
  })
  return { ok: true, board: next, events: [{ kind: 'merge', id: id, status: status }] }
}

/**
 * Is this task's merge request ready for the queue right now? The phase machine
 * decides: the task must be in TESTING with a passed test and an open request.
 * A submission still under review is not eligible. Nothing here mutates; the
 * queue re-validates when it actually merges.
 */
export function mergeEligible(task) {
  // T-201: ONE definition, shared with the mergeMerged transition in
  // state-machine.mjs, so the queue gate and the table can never drift apart.
  return isMergeEligible(task)
}

/**
 * Refresh an open merge request to the task branch's current head AND current
 * base. Pure: the API applies it through the board's CAS after reading the
 * branch head, the target head and the diff itself.
 *
 * A submit records the base and head it saw; if the branch moves, or the target
 * branch advances (or the branch merges the target in while resolving a
 * conflict), that record goes stale. This is the explicit repair: it re-bases
 * the request on the target's current head, re-points it at the branch's real
 * head, refreshes the changed-file list, re-opens a failed/conflicted request
 * and clears the previous outcome. It never commits, merges or pushes.
 *
 * @param base - the commit the diff was taken from (the API passes the target's
 *   current head, or the request's old base when the task has no target).
 *
 * A new head invalidates the review/test decisions taken on the old one, so the
 * task returns to the REVIEW phase with a fresh round; the test record is
 * cleared and is created again when the review is approved.
 */
export function refreshMergeRequest(board, id, base, head, actualFiles, now, by, byName, actor) {
  const next = JSON.parse(JSON.stringify(board))
  const task = next.tasks.filter((candidate) => candidate.id === id)[0]
  if (task === undefined) return failure('unknown-task', 'no task with id ' + String(id))
  if (task.merge === null || typeof task.merge !== 'object' || Array.isArray(task.merge)) {
    return failure('no-merge-request', id + ' has no merge request to refresh')
  }
  if (typeof base !== 'string' || base.length === 0) return failure('missing-base', id + ' has no base commit to record')
  if (typeof head !== 'string' || head.length === 0) return failure('missing-head', id + ' has no branch head to record')
  const at = new Date(now).toISOString()
  const files = Array.isArray(actualFiles) ? actualFiles.slice() : []
  const previousBase = typeof task.merge.base === 'string' ? task.merge.base : null
  const previousHead = typeof task.merge.head === 'string' ? task.merge.head : null
  // T-201 T27: a refresh is only a transition when the request actually changed
  // (base, head or outcome); otherwise it is a typed no-change and the review
  // round budget is NOT spent. closed cards are refused before any write.
  const change = {
    base: String(previousBase) !== String(base),
    head: String(previousHead) !== String(head),
    outcome: task.merge.status !== 'open',
  }
  const decided = transition('refreshMerge', task.status, { task: task, actor: actor === undefined || actor === null ? undefined : actor, change: change })
  if (decided.ok !== true) return failure(decided.code, decided.message)
  task.commit = head
  task.actualFiles = files.slice()
  // T-156 review: the refresh changes WHICH base the request is against, so the
  // top-level record must move with it — the review brief and detailOf print the
  // diff range from task.base, and mergeCandidate prefers task.base over
  // merge.base. Leaving it old made the brief show base-1 while the drift text
  // claimed the current base was shown.
  task.base = base
  task.targetBase = base
  task.merge = Object.assign({}, task.merge, {
    status: 'open',
    base: base,
    head: head,
    actualFiles: files.slice(),
    mergeCommit: null,
    conflict: null,
    output: null,
    reviewer: null,
    at: at,
  })
  if (typeof previousBase === 'string' && previousBase !== '' && previousBase !== base) {
    // A refresh is an explicit repair, but the target still moved: keep the same
    // audit trail the reviewer's brief shows for an automatic rebuild.
    task.merge.targetDrift = { from: previousBase, to: base, at: at }
  }
  const previousReview = task.review
  const from = task.status
  // T-201 T27: reviewing/testing -> reviewing (a new review round on the new head).
  const entered = enterState(task, 'refreshMerge', { task: task, actor: actor === undefined || actor === null ? undefined : actor, change: change }, now)
  if (entered.ok !== true) return failure(entered.code, entered.message)
  task.review = {
    status: 'pending',
    by: by,
    at: at,
    reasons: null,
    attempt: (previousReview === null || previousReview === undefined ? 0 : previousReview.attempt) + 1,
  }
  task.test = null
  task.updatedAt = at
  task.history.push({
    at: at,
    by: by,
    byName: byName === undefined || byName === null || byName === '' ? null : String(byName),
    from: from,
    to: 'reviewing',
    note: 'merge request refreshed: base ' + String(previousBase) + ' -> ' + base + ', head ' + String(previousHead) + ' -> ' + head,
  })
  return { ok: true, board: next, events: [{ kind: 'merge-refreshed', id: id, base: base, head: head }] }
}
