import { failure, messageOf, ok } from './api-result.mjs'
import { writePolicyFor } from './state.mjs'
import { projectRefOf, readRoleConfig } from './board.mjs'
import { join, resolve, dirname } from 'node:path'
import * as model from './service.mjs'
import { projectNameOf } from './onboard.mjs'
import { dispatchPort } from './dispatch-port.mjs'

const {
  workspace: { probeWorktree, isTransientEnvironmentCode },
} = dispatchPort

export function createProjectReadiness({
  git, ctx, state, readBoardOrFail, taskAgents, clock,
}) {
  /**
   * Refuse to enter running dispatch when the worktree environment cannot host
   * it. Returns null when starting is allowed, or a readable refusal otherwise.
   * Worktrees are the execution model, so this is a precondition of starting —
   * not a per-task fallback.
   */
  async function worktreeRefusal(projectPath) {
    const probe = await probeWorktree(git, projectPath)
    if (probe.ok === true) return null
    // a dirty main tree (or an unreadable git status) is a TRANSIENT window —
    // the merge pipeline works in the main checkout while dispatch runs. Starting
    // is allowed: the affected card is skipped and retried, never paused for it.
    if (isTransientEnvironmentCode(probe.code)) return null
    return failure(
      'worktree-unavailable',
      'Cannot start dispatch: every task runs in its own git worktree, and this project cannot host one right now — ' +
        probe.message +
        '. Fix the git environment (install/enable the subprocess service, initialise the repository, commit or stash the working tree), then start dispatch again.',
      { worktree: probe.code },
    )
  }

  /** Set the project the panel and scheduler follow, after proving it is a
   * directory. This is the only place a caller can point the task center at a
   * new tree, and it is a user action on the route. */
  /**
   * Workspace hygiene: the task center creates .agents/ and .worktrees/ inside
   * the project, so they must be ignored by git or the working tree goes dirty
   * and worktree creation is refused. Only .git/info/exclude is touched - never
   * .gitignore, so nothing enters a commit. Idempotent.
   */
  async function ensureLocalExclusions(projectPath) {
    const located = await git.gitPath(projectPath, 'info/exclude')
    if (located.ok !== true) return failure('cannot-exclude', 'could not locate .git/info/exclude: ' + String(located.message || ''))
    const absolute = String(located.path)
    let text = ''
    try {
      const target = await ctx.fs.resolve(absolute, { cwd: projectPath })
      const info = await ctx.fs.stat(target)
      if (info !== undefined) text = await ctx.fs.readText(target)
    } catch (error) {
      text = ''
    }
    const lines = text.split(/\r?\n/)
    const wanted = ['/.agents/', '/.worktrees/']
    const added = []
    for (const entry of wanted) {
      if (lines.some((line) => line.trim() === entry)) continue
      lines.push(entry)
      added.push(entry)
    }
    const next = lines.join('\n').replace(/\n+$/, '') + '\n'
    if (added.length > 0) {
      try {
        const target = await ctx.fs.resolve(absolute, { cwd: projectPath })
        const info = await ctx.fs.stat(target)
        const expected = info === undefined ? { kind: 'createIfAbsent' } : { kind: 'replaceIfVersion', version: info.version }
        await ctx.fs.writeText(target, next, expected, undefined, writePolicyFor(projectPath))
      } catch (error) {
        return failure('cannot-exclude', 'could not write .git/info/exclude: ' + messageOf(error))
      }
    }
    return ok({ path: absolute, added: added })
  }

  /** Where this project's task checkouts live: registry override or .worktrees/. */
  function worktreeRootFor(projectPath) {
    const ref = projectRefOf(projectPath)
    const entry = state.memory.registry.projects.filter((candidate) => candidate.id === ref.id)[0]
    if (entry !== undefined && entry !== null && typeof entry.worktreeRoot === 'string' && entry.worktreeRoot.length > 0) return entry.worktreeRoot
    return join(ref.root, '.worktrees')
  }

  /**
   * The readiness gate openProject returns and dispatch enforces. Every check is
   * reported, so a refusal says exactly what is missing instead of a bare
   * "cannot start".
   */
  async function preflightProject(projectPath, options) {
    const opts = options === undefined || options === null ? {} : options
    const checks = []
    // `openBlocking: false` marks a check that tells the truth about readiness but
    // must not slam the project shut: the Team belongs to a session (T-110), and the
    // panel has to be able to OPEN the project to show "no team yet, do this".
    const record = (id, label, verdict, detail, extra) =>
      checks.push({
        id: id,
        label: label,
        ok: verdict === true,
        detail: detail === undefined || detail === null ? null : String(detail),
        openBlocking: !(extra !== undefined && extra !== null && extra.openBlocking === false),
      })

    const repo = git === null ? { ok: false, repo: false } : await git.isRepo(projectPath)
    const isRepo = repo.ok === true && repo.repo === true
    record('repository', 'git repository', isRepo, isRepo ? null : 'not a git working tree')

    let exclusions = null
    if (isRepo && git !== null) {
      exclusions = await ensureLocalExclusions(projectPath)
      record('exclude', '.agents/ and .worktrees/ excluded locally', exclusions.ok === true, exclusions.ok === true ? (exclusions.added.length === 0 ? 'already ignored' : 'added ' + exclusions.added.join(', ')) : exclusions.message)
      const ignored = await git.checkIgnore(projectPath, ['.agents', '.worktrees'])
      let excludeText = ''
      if (exclusions.ok === true) {
        try {
          const target = await ctx.fs.resolve(exclusions.path, { cwd: projectPath })
          excludeText = await ctx.fs.readText(target)
        } catch (error) {
          excludeText = ''
        }
      }
      const wanted = ['.agents', '.worktrees']
      const effective = wanted.filter((path) => ignored.ignored.indexOf(path) >= 0 || excludeText.indexOf('/' + path + '/') >= 0)
      const both = ignored.ok === true && effective.length === 2
      record('ignored', '.agents/ and .worktrees/ resolve as ignored', both, both ? null : JSON.stringify(ignored.notIgnored || ignored.message))
    } else {
      record('exclude', '.agents/ and .worktrees/ excluded locally', false, 'no repository to exclude in')
      record('ignored', '.agents/ and .worktrees/ resolve as ignored', false, 'no repository to check')
    }

    const worktreeRoot = typeof opts.worktreeRoot === 'string' && opts.worktreeRoot.trim().length > 0 ? resolve(opts.worktreeRoot.trim()) : worktreeRootFor(projectPath)
    let worktreeOk = false
    let worktreeDetail = worktreeRoot
    try {
      const target = await ctx.fs.resolve(worktreeRoot, { cwd: projectPath })
      const info = await ctx.fs.stat(target)
      if (info !== undefined && info.type === 'directory') {
        worktreeOk = true
      } else {
        const parent = await ctx.fs.stat(await ctx.fs.resolve(dirname(worktreeRoot), { cwd: projectPath }))
        worktreeOk = parent !== undefined && parent.type === 'directory'
        worktreeDetail = worktreeRoot + (worktreeOk ? ' (parent writable, will be created)' : ' (parent missing)')
      }
    } catch (error) {
      worktreeDetail = worktreeRoot + ' (' + messageOf(error) + ')'
    }
    record('worktree', 'worktree root can be created', worktreeOk, worktreeDetail)

    let rolesOk = false
    let rolesDetail = 'no role manager'
    try {
      const roleRead = await readRoleConfig({ fs: ctx.fs }, { projectPath: projectPath })
      const reviewer = roleRead.config.profiles[roleRead.config.stages.review]
      const tester = roleRead.config.profiles[roleRead.config.stages.test]
      rolesOk = reviewer !== undefined && tester !== undefined
      rolesDetail = rolesOk ? 'reviewer and tester profiles are bound (provision dry-run)' : 'missing reviewer/tester profile'
    } catch (error) {
      rolesDetail = messageOf(error)
    }
    record('roles', 'reviewer/tester can be provisioned', rolesOk, rolesDetail)

    // v3: the only execution prerequisite is the root Agent's subagent runtime.
    // Board-only direct callers may omit it; dispatch then reports its own error.
    const boardRead = await readBoardOrFail(projectPath)
    if (taskAgents) {
      // A child may request dispatch on behalf of a different root. Check the
      // owners of ready cards and leave individual unavailable cards queued.
      const owners = new Set(boardRead.failed ? [] : model.readyTasks(boardRead.board).map(task => task.ownerSession).filter(Boolean))
      if (!owners.size && opts.sessionId) owners.add(opts.sessionId)
      const ready = taskAgents.available === true && (!owners.size || typeof taskAgents.rootFor !== 'function' ||
        [...owners].some(owner => taskAgents.rootFor(owner)))
      record('agents', 'the root Agent can start subagents', ready,
        ready ? 'root resolved per task' : 'no active root Agent for ready tasks', { openBlocking: false })
    }

    record('board', 'board is readable', boardRead.failed === undefined, boardRead.failed === undefined ? null : boardRead.failed.message)

    const failed = checks.filter((check) => check.ok !== true)
    const openFailed = failed.filter((check) => check.openBlocking !== false)
    return {
      ok: failed.length === 0,
      // openProject's gate: a missing Team is reported but never closes the project.
      openOk: openFailed.length === 0,
      openFailed: openFailed,
      checkedAt: new Date(clock()).toISOString(),
      worktreeRoot: worktreeRoot,
      checks: checks,
      failed: failed,
    }
  }

  /** Refuse to start dispatch when any readiness check fails; keep the reason. */
  async function preflightRefusal(projectPath, options) {
    const opts = options === undefined || options === null ? {} : options
    // A host without a git facade keeps its dedicated worktree-unavailable path.
    if (git === null) return null
    const preflight = await preflightProject(projectPath, { sessionId: opts.sessionId })
    if (preflight.ok === true) {
      // A ready project clears an old refusal so the panel stops showing it.
      const current = await readBoardOrFail(projectPath)
      if (current.failed === undefined) {
        const dispatch = current.board.dispatch
        const pausedByPreflight = dispatch.state !== 'running' && dispatch.pauseSource === 'preflight'
        if (dispatch.error !== null || pausedByPreflight) {
          const patch = { error: null }
          // only a preflight-owned pause may rewrite by/pauseSource/
          // pauseReason here. For a user/scheduler/worktree pause this is an
          // error-only cleanup; service.setDispatch deliberately ignores error
          // alone as a pause-audit write, so the original attribution survives.
          // preflight recovery must not leave a paused dispatch with no
          // readable reason. Keep the pause, but say why it is still paused and
          // that a resume is the next step.
          if (pausedByPreflight) {
            patch.pauseSource = 'preflight'
            patch.pauseReason = 'Preflight checks now pass; resume dispatch to continue.'
          }
          try {
            await state.apply(
              projectPath,
              (board) => {
                const next = model.setDispatch(board, patch, clock(), 'preflight')
                return next.ok === true ? { ok: true, board: next.board, events: next.events } : next
              },
              writePolicyFor(projectPath),
            )
          } catch (error) {}
        }
      }
      return null
    }
    const missing = preflight.failed.map((check) => check.label + (check.detail === null ? '' : ' (' + check.detail + ')')).join('; ')
    const code = 'not-ready'
    const message = 'Cannot start dispatch: ' + missing
    try {
      await state.apply(
        projectPath,
        (board) => {
          // a failed preflight must never demote a running dispatch, and
          // when it pauses a paused/legacy board it must name itself instead of
          // silently keeping the previous @user identity.
          if (board.dispatch.state === 'running') return { ok: true, board: board, events: [] }
          const next = model.setDispatch(
            board,
            { state: 'paused', error: missing, pauseSource: 'preflight', pauseReason: missing },
            clock(),
            'preflight',
          )
          return next.ok === true ? { ok: true, board: next.board, events: next.events } : next
        },
        writePolicyFor(projectPath),
      )
    } catch (error) {}
    const refused = failure(code, message)
    refused.preflight = preflight
    if (opts.nextStep !== undefined) refused.nextStep = opts.nextStep
    return refused
  }

/**
   * the ONE-call onboarding.
   *
   * Resolves the project root (explicit path, then the session workspace walked
   * up), checks the git/Godot markers, binds the project through the same
   * preflight openProject uses, reads the board, bootstraps a missing Team, and
   * answers a SHORT brief plus ONE machine-readable next step.
   *
   * It never creates cards, never starts dispatch, never runs git init and never
   * writes .agents/tasks.json. It is idempotent: a second call on a healthy board
   * refreshes the binding and provisions nothing.
   */
  async function onboardWorkspaceOf(context, sessionId) {
    const fromContext =
      context !== undefined && context !== null && typeof context.projectPath === 'string' && context.projectPath.trim() !== '' ? context.projectPath.trim() : ''
    if (fromContext !== '') return fromContext
    if (sessionId !== null && state !== null && typeof state.lookupSessionRoot === 'function') {
      try {
        const looked = await state.lookupSessionRoot(sessionId)
        if (looked !== null && looked !== undefined && looked.ok === true && typeof looked.path === 'string' && looked.path !== '') return looked.path
      } catch (error) {}
    }
    return null
  }

  /** The public project summary: paths/markers/counts, no board internals. */
  function onboardProjectSummary(f) {
    const path = typeof f.root === 'string' && f.root !== '' ? f.root : typeof f.workspace === 'string' && f.workspace !== '' ? f.workspace : null
    const counts = f.counts === null || f.counts === undefined ? null : f.counts
    return {
      path: path,
      root: typeof f.root === 'string' && f.root !== '' ? projectRefOf(f.root).root : null,
      name: typeof f.root === 'string' && f.root !== '' ? projectNameOf(f.root) : null,
      branch: typeof f.branch === 'string' ? f.branch : null,
      head: typeof f.head === 'string' ? f.head : null,
      git: f.git === true,
      godot: f.godot === true,
      boardExisted: f.boardExisted === true,
      counts: counts,
      ready: Number.isFinite(f.readyCount) ? f.readyCount : 0,
      blocked: Array.isArray(f.blocked) ? f.blocked : [],
      active: Array.isArray(f.active) ? f.active : [],
      queue: Number.isFinite(f.readyCount) ? f.readyCount : 0,
    }
  }

  /** The public dispatch summary: state plus the request the user must decide. */
  function onboardDispatchSummary(dispatch) {
    const d = dispatch === null || dispatch === undefined ? {} : dispatch
    const raw = d.request === undefined || d.request === null ? null : d.request
    return {
      state: typeof d.state === 'string' ? d.state : null,
      request:
        raw === null
          ? null
          : {
              id: typeof raw.id === 'string' ? raw.id : null,
              by: typeof raw.by === 'string' ? raw.by : null,
              at: typeof raw.at === 'string' ? raw.at : null,
              note: typeof raw.note === 'string' ? raw.note : null,
            },
      since: typeof d.since === 'string' ? d.since : null,
      maxConcurrent: Number.isFinite(d.maxConcurrent) ? d.maxConcurrent : null,
    }
  }

  return {
    preflightProject, onboardWorkspaceOf, onboardProjectSummary, onboardDispatchSummary,
    preflightRefusal, worktreeRefusal,
  }
}
