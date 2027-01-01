/**
 * Shared fixtures for the task-center tests.
 *
 * The fake filesystem has real FsVersion semantics, so a lost race can be
 * provoked. The fake task-agent facade starts/sends/releases by Session id, so a
 * test can decide when a child is alive instead of hoping a real harness
 * cooperates.
 */

import { join } from 'node:path'
import { boardPath } from '../../../plugin/task-center/board.mjs'
import { createState } from '../../../plugin/task-center/state.mjs'
import { createDispatcher } from '../../../plugin/task-center/dispatch.mjs'
import { createApi } from '../../../plugin/task-center/api.mjs'

export const PROJECT = join(process.cwd(), 'demo-project')

/**
 * A Cordis-shaped STRICT context for tests (T-104). Cordis throws on reading a
 * service that was not declared in `inject`; a plain object never does, which is
 * exactly how a bare `ctx.agent` read killed the row in production while the
 * suite stayed green. Wrapping the fixture context in this Proxy makes the same
 * mistake fail here.
 */
export function createStrictCtx(base, declared) {
  const allowed = new Set(Array.isArray(declared) ? declared : [])
  const ctxMethods = ['get', 'inject', 'plugin', 'effect', 'on', 'off', 'once', 'emit', 'logger']
  return new Proxy(base === undefined || base === null ? {} : base, {
    get(target, prop) {
      if (typeof prop === 'symbol' || prop === 'then') return undefined
      const name = String(prop)
      if (ctxMethods.indexOf(name) >= 0) return target[name]
      if (allowed.has(name)) return target[name]
      throw new Error('cannot get property "' + name + '" without inject')
    },
    set(target, prop, value) {
      target[prop] = value
      return true
    },
    has(target, prop) {
      return typeof prop === 'string' && (allowed.has(prop) || ctxMethods.indexOf(prop) >= 0)
    },
  })
}

/**
 * The fake filesystem. By default a write ignores its parent directory (the real
 * facade does too — it never creates one). With `strictWriteDirs: true` a write
 * into a directory that was never created FAILS, which is how a test proves the
 * caller asked ensureDir before writing a nested file (T-131 reports).
 */
export function createFakeFs(options) {
  const opts = options === undefined ? {} : options
  const strictWriteDirs = opts.strictWriteDirs === true
  const files = new Map()
  const dirs = new Set()
  const hooks = { beforeWrite: null }
  let counter = 0
  const bump = () => 'v' + String(++counter)
  const fs = {
    files,
    dirs,
    hooks,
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
      // The real facade does not create parent directories; in strict mode the
      // fake does not either, so a nested write without ensureDir fails.
      if (strictWriteDirs) {
        // Paths come from two builders (node:path on Windows uses "\\", the git
        // facade composes "/"), so compare separators-normalised directories.
        const normalizeDir = (value) => String(value).replace(/\\/g, '/').replace(/\/+$/, '')
        const parent = normalizeDir(key.replace(/[\\/][^\\/]*$/, ''))
        if (parent !== normalizeDir(key) && parent !== '' && !Array.from(dirs).some((dir) => normalizeDir(dir) === parent)) {
          throw Object.assign(new Error('ENOENT: no such directory ' + parent), { code: 'ENOENT' })
        }
      }
      const entry = files.get(key)
      if (expected !== undefined && expected.kind === 'createIfAbsent' && entry !== undefined) {
        throw Object.assign(new Error('FS_STALE_VERSION: exists'), { code: 'FS_STALE_VERSION' })
      }
      if (expected !== undefined && expected.kind === 'replaceIfVersion') {
        if (entry === undefined || entry.version !== expected.version) {
          throw Object.assign(new Error('FS_STALE_VERSION: moved'), { code: 'FS_STALE_VERSION' })
        }
      }
      if (hooks.beforeWrite !== null) {
        const verdict = hooks.beforeWrite({ key, content, write: (text) => files.set(key, { text, version: bump() }) })
        if (verdict === 'stale') throw Object.assign(new Error('FS_STALE_VERSION: lost the race'), { code: 'FS_STALE_VERSION' })
      }
      const version = bump()
      files.set(key, { text: content, version })
      return { operation: entry === undefined ? 'create' : 'update', version }
    },
  }
  return fs
}

export function seedBoard(fs, project, text) {
  fs.dirs.add(project)
  // A project root is a git checkout with a task board, so the resolver's walk
  // (nearest git root carrying .agents/ or project.godot) finds it.
  fs.dirs.add(join(project, '.git'))
  fs.dirs.add(join(project, '.agents'))
  fs.files.set(boardPath(project), { text, version: 'seed' })
}

export function boardText(fs, project) {
  const entry = fs.files.get(boardPath(project))
  return entry === undefined ? null : entry.text
}

export function boardJson(fs, project) {
  const text = boardText(fs, project)
  return text === null ? null : JSON.parse(text)
}

/**
 * A git facade for tests: a clean repository by default, with the refusals a
 * test needs behind options. Dispatch now REQUIRES a usable worktree
 * environment, so every rig gets one unless it explicitly asks for a broken
 * one — scheduling tests should fail on scheduling, not on git.
 *
 * Options: repo:false (not a repository), clean:false (dirty tree),
 * addFails:true (worktree add refused), commitFails:true /
 * nothingToCommit:true (submit), base/branch/commitHash/diffFiles (values).
 */
export function createFakeGit(options) {
  const opts = options === undefined ? {} : options
  const calls = []
  const record = (name, detail) => {
    calls.push({ name: name, detail: detail })
  }
  let lastRoot = opts.project === undefined ? null : opts.project
  const fakeStaged = []
  // T-131: an OPT-IN worktree registry, so cleanup tests can ask "was the
  // scratch/probe checkout removed?". The historical default stays an empty list
  // (an empty list means "this facade does not report worktrees").
  const tracking = opts.trackWorktrees === true || Array.isArray(opts.worktrees)
  const tracked = Array.isArray(opts.worktrees) ? opts.worktrees.slice() : []
  return {
    calls: calls,
    async raw(root, args) {
      if (args[0] === 'add') {
        if (opts.nothingToCommit === true) return { ok: true, code: 0, stdout: '', stderr: '' }
        if (args[1] === '-u') {
          if (fakeStaged.length === 0) fakeStaged.push('scripts/a.gd')
        } else if (args.indexOf('--') >= 0) {
          for (const path of args.slice(args.indexOf('--') + 1)) if (fakeStaged.indexOf(path) < 0) fakeStaged.push(path)
        }
        return { ok: true, code: 0, stdout: '', stderr: '' }
      }
      if (args[0] === 'diff' && args[1] === '--cached') {
        return { ok: true, code: 0, stdout: fakeStaged.length === 0 ? '' : fakeStaged.join('\n') + '\n', stderr: '' }
      }
      if (args[0] === 'rev-parse' && args[1] === 'HEAD') {
        return { ok: true, code: 0, stdout: String(opts.commitHash === undefined ? 'commit-sha' : opts.commitHash) + '\n', stderr: '' }
      }
      if (args[0] === 'ls-files') return { ok: true, code: 0, stdout: '', stderr: '' }
      if (args[0] === 'reset') {
        const path = args[args.length - 1]
        const at = fakeStaged.indexOf(path)
        if (at >= 0) fakeStaged.splice(at, 1)
        return { ok: true, code: 0, stdout: '', stderr: '' }
      }
      if (args[0] === 'status') return { ok: true, code: 0, stdout: '', stderr: '' }
      if (args[0] === 'commit') {
        if (opts.commitFails === true) return { ok: false, code: 1, stdout: '', stderr: 'fatal: commit refused' }
        if (opts.commit !== undefined && opts.commit !== null) {
          return { ok: false, code: opts.commit.code === undefined ? 1 : opts.commit.code, stdout: opts.commit.stdout || '', stderr: opts.commit.stderr || '' }
        }
        return { ok: true, code: 0, stdout: '', stderr: '' }
      }
      record('raw', args)
      lastRoot = root
      if (args[0] === 'rev-parse' && args[1] === '--git-path') {
        return { ok: true, code: 0, stdout: String(root).replace(/[\\/]+$/, '') + '/.git/' + args[2] + '\n', stderr: '' }
      }
      if (args[0] === 'check-ignore') {
        const wanted = args.slice(2)
        let ignored = wanted
        if (opts.fs !== undefined && lastRoot !== null) {
          const key = String(lastRoot).replace(/[\\/]+$/, '') + '/.git/info/exclude'
          const entry = opts.fs.files.get(key)
          const text = entry === undefined ? '' : entry.text
          ignored = wanted.filter((path) => text.indexOf('/' + path + '/') >= 0)
        } else if (opts.ignored === false) {
          ignored = []
        }
        return { ok: ignored.length > 0, code: ignored.length > 0 ? 0 : 1, stdout: ignored.map((path) => path + '\n').join(''), stderr: '' }
      }
      return { ok: true, code: 0, stdout: '', stderr: '' }
    },
    async gitPath(root, name) {
      lastRoot = root
      return { ok: true, path: String(root).replace(/[\\/]+$/, '') + '/.git/' + name }
    },
    async checkIgnore(root, paths) {
      const result = await this.raw(root, ['check-ignore', '--', ...paths])
      const ignored = String(result.stdout).split(/\r?\n/).map((line) => line.trim()).filter((line) => line.length > 0)
      return { ok: true, ignored: ignored, notIgnored: paths.filter((path) => ignored.indexOf(path) < 0) }
    },
    async isRepo() {
      record('isRepo')
      return { ok: true, repo: opts.repo !== false }
    },
    async isClean() {
      record('isClean')
      return { ok: true, clean: opts.clean !== false }
    },
    async head(where) {
      record('head', where)
      // T-131: a test can give a scratch checkout its own HEAD (a commit the
      // investigator made by accident).
      const byPath = opts.heads !== undefined && opts.heads !== null && typeof where === 'string' ? opts.heads[where] : undefined
      return { ok: true, hash: byPath === undefined ? (opts.base === undefined ? 'base-sha' : opts.base) : byPath }
    },
    async currentBranch() {
      record('currentBranch')
      return { ok: true, branch: opts.branch === undefined ? 'main' : opts.branch }
    },
    async worktreeAdd(root, input) {
      record('worktreeAdd', input)
      if (opts.addFails === true) {
        return { ok: false, code: 'worktree-add-failed', message: 'fatal: could not create work tree' }
      }
      const entry = {
        path: input.path,
        branch: input.branch === undefined ? null : input.branch,
        base: input.base === undefined ? null : input.base,
        detached: input.detach === true,
      }
      if (tracking) tracked.push(entry)
      return { ok: true, path: entry.path, branch: entry.branch, base: entry.base, detached: entry.detached }
    },
    async worktreeRemove(root, path) {
      record('worktreeRemove', path)
      if (tracking) {
        const at = tracked.findIndex((entry) => entry.path === path)
        if (at >= 0) tracked.splice(at, 1)
      }
      return { ok: true, path: path }
    },
    async worktreeList() {
      record('worktreeList')
      return { ok: true, worktrees: tracking ? tracked.slice() : [] }
    },
    async commitAll(cwd, message) {
      record('commitAll', { cwd: cwd, message: message })
      if (opts.commitFails === true) return { ok: false, code: 'commit-failed', message: 'fatal: commit refused' }
      if (opts.nothingToCommit === true) return { ok: false, code: 'nothing-to-commit', message: 'nothing to commit' }
      return { ok: true, hash: opts.commitHash === undefined ? 'commit-sha' : opts.commitHash }
    },
    async diffNameOnly(cwd, base, head) {
      record('diffNameOnly', { cwd: cwd, base: base, head: head })
      return { ok: true, files: Array.isArray(opts.diffFiles) ? opts.diffFiles.slice() : [] }
    },
    async revParse(root, ref) {
      record('revParse', ref)
      return { ok: true, hash: opts.base === undefined ? 'base-sha' : opts.base }
    },
    async branchExists() {
      return { ok: true, exists: false }
    },
    async mergeNoFf() {
      return { ok: true }
    },
    async mergeAbort() {
      return { ok: true }
    },
    async rebaseOnto() {
      return { ok: true }
    },
  }
}

export function createRig(options) {
  const opts = options === undefined ? {} : options
  const project = opts.project === undefined ? PROJECT : opts.project
  // T-131: a test can supply its own fake fs (e.g. strictWriteDirs) and the
  // row's directory creator, so a nested write path is provable end to end.
  const fs = opts.fs === undefined ? createFakeFs(opts.fsOptions) : opts.fs
  fs.dirs.add(project)
  fs.dirs.add(join(project, '.git'))
  fs.dirs.add(join(project, '.agents'))
  const agents = opts.agents === undefined ? { list: () => [{ id: 'session-lead' }] } : opts.agents
  const subagents = { list: () => ['spawn'] }
  // T-104: the fixture ctx is Cordis-shaped and STRICT: reading a service that
  // was not declared in inject throws, exactly like the real host. A bare
  // `ctx.agent` read therefore fails here instead of only killing production.
  const ctx = createStrictCtx(
    {
      fs,
      sandboxPolicy: { resolve: () => ({ workspaceRoot: project }) },
      get(key) {
        if (key === 'agents') return agents
        if (key === 'subagents') return subagents
        return undefined
      },
    },
    ['fs', 'sandboxPolicy', 'tools', 'webServer'],
  )
  const state = createState(ctx, {
    now: opts.now,
    // T-102: tests inject the sessions-tree fixture (and its own home) so the
    // reverse lookup never touches the developer's real ~/.dsh.
    homeDir: opts.homeDir,
    // Test rigs opt OUT of the real sessions tree unless they pass a fixture.
    sessionLookup: opts.sessionLookup === undefined ? null : opts.sessionLookup,
    isDir: opts.isDir,
    // T-131: the row's directory creator, injectable so a test can assert it.
    ensureDir: opts.ensureDir,
  })
  // A rig is one session on one project: the resolver's session workspace is
  // this project unless a test clears it to exercise no-project-bound.
  // Every rig is one session; tests pass ?session=session-lead on HTTP calls.
  state.setSessionRoot('session-lead', project)
  // Worktrees are mandatory, so a rig that does not name a git facade gets a
  // working fake one; pass { git: null } (or a broken createFakeGit) to test
  // the refusal path.
  const git = opts.git === undefined ? createFakeGit(opts.gitOptions) : opts.git
  const scheduler = createDispatcher(ctx, {
    state: state,
    leaseGate: opts.leaseGate,
    projectPath: () => project,
    allowSpawn: opts.allowSpawn !== false,
    git: git,
    // v3: an optional task-agent runtime; when present dispatch bypasses the
    // legacy Team pick path entirely.
    taskAgents: opts.taskAgents,
    // T-43: tests bound ONE worktree creation (a hanging git must not hang the
    // pass). Production uses the dispatcher default.
    worktreeDeadlineMs: opts.worktreeDeadlineMs,
  })
  const api = createApi(ctx, {
    state: state,
    leaseGate: opts.leaseGate,
    scheduler: scheduler,
    git: git,
    now: opts.now,
    merger: opts.merger,
    taskAgents: opts.taskAgents,
    // T-131: report files need the parent directory; the rig mirrors the row.
    ensureDir: opts.ensureDir,
  })
  // T-117: the panel carries its session; a team-gate read without one is a
  // no-session-context refusal by design, so the rig models the real panel.
  const user = { projectPath: project, by: '@user', role: 'user', agent: null, sessionId: 'session-lead' }
  async function action(name, body) {
    return api.perform(name, body === undefined ? {} : body, user)
  }
  async function settle() {
    return scheduler.settle(project)
  }
  return { project, fs, ctx, state, scheduler, api, git, user, action, settle }
}

export async function createTask(rig, input) {
  // T-192: a NEW dev card must declare an executable probe. Suites about
  // dispatch/review/test do not care which probe it is, so the shared rig
  // states one once here instead of in every call site.
  const body = Object.assign({}, input)
  if (body.verification === undefined && body.kind !== 'investigate') body.verification = { probes: [{ id: 'suite', command: 'npm test' }] }
  const result = await rig.action('create', body)
  if (result.ok !== true) throw new Error('create failed: ' + JSON.stringify(result))
  return result.task
}

export async function submitAsUser(rig, id, evidence) {
  return rig.action('submit', { id: id, evidence: evidence === undefined ? 'done' : evidence })
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
/**
 * A fake task-agent facade: the ONLY execution edge dispatch has in v3. It
 * records start/send/release calls and reports a mutable set of live child ids,
 * so a test can decide when a child is alive.
 */
export function createFakeTaskAgents(options) {
  const opts = options === undefined ? {} : options
  const calls = []
  const live = new Set(opts.live === undefined ? [] : opts.live)
  let counter = 0
  const agents = {
    available: true,
    root: { id: 'session-lead', name: 'lead' },
    rootId: 'session-lead',
    runtime: null,
    calls,
    live,
    async listAgentsFor(rootId) {
      return Array.from(live).map((id) => ({ kind: 'child', id: id, name: id, activity: 'running' }))
    },
    rootFor(rootId) {
      return rootId === 'session-lead' || opts.children?.includes(rootId) ? { id: 'session-lead', name: 'lead' } : null
    },
    async listFor(rootId) {
      if (typeof rootId !== 'string' || rootId === '') return []
      return Array.from(live).map((id) => ({ kind: 'child', id: id, name: id, activity: 'running', parentId: rootId }))
    },
    async startWorker(task, prompt) {
      const agentId = 'worker-' + String(task.id) + '-' + String(++counter)
      if (opts.startThrows !== true) live.add(agentId)
      calls.push({ kind: 'startWorker', taskId: String(task.id), agentId: agentId, text: prompt })
      if (opts.startThrows === true) throw new Error('spawn refused')
      return { agentId: agentId, name: 'worker-' + String(task.id) }
    },
    async startReviewer(task, prompt) {
      const agentId = 'reviewer-' + String(task.id) + '-' + String(++counter)
      live.add(agentId)
      calls.push({ kind: 'startReviewer', taskId: String(task.id), agentId: agentId, text: prompt })
      return { agentId: agentId, name: 'reviewer-' + String(task.id) }
    },
    async startTester(task, prompt) {
      const agentId = 'tester-' + String(task.id) + '-' + String(++counter)
      live.add(agentId)
      calls.push({ kind: 'startTester', taskId: String(task.id), agentId: agentId, text: prompt })
      return { agentId: agentId, name: 'tester-' + String(task.id) }
    },
    async send(agentId, text) {
      calls.push({ kind: 'send', agentId: agentId, text: text })
      return { ok: true }
    },
    async release(agentId) {
      calls.push({ kind: 'release', agentId: agentId })
      return live.delete(String(agentId))
    },
    async releaseTask(task, releaseOptions) {
      const roles = releaseOptions !== undefined && releaseOptions !== null && Array.isArray(releaseOptions.roles) ? releaseOptions.roles : ['worker', 'reviewer', 'tester']
      const ids = []
      if (roles.indexOf('worker') >= 0 && task !== null && task !== undefined && task.assignee !== null && task.assignee !== undefined && task.assignee.session !== null) ids.push(task.assignee.session)
      if (roles.indexOf('reviewer') >= 0 && task !== null && task !== undefined && task.review !== null && task.review !== undefined && task.review.deliveredTo !== null && task.review.deliveredTo !== undefined) ids.push(task.review.deliveredTo.id)
      if (roles.indexOf('tester') >= 0 && task !== null && task !== undefined && task.test !== null && task.test !== undefined && task.test.deliveredTo !== null && task.test.deliveredTo !== undefined) ids.push(task.test.deliveredTo.id)
      for (const entry of task !== null && task !== undefined && Array.isArray(task.executors) ? task.executors : []) {
        if (entry !== null && entry !== undefined && entry.retiredAt === null && typeof entry.session === 'string' && ids.indexOf(entry.session) < 0) ids.push(entry.session)
      }
      const released = []
      for (const id of ids) if (typeof id === 'string' && id !== '' && live.delete(id)) released.push({ agentId: id })
      calls.push({ kind: 'releaseTask', taskId: task === null || task === undefined ? null : String(task.id), released: released })
      return { ok: true, released: released, interrupted: [], unresolved: [], failed: [], deferred: [] }
    },
  }
  return agents
}
