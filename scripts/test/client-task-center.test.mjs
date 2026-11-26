import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { createTaskCenter } = require('../../client/src/views/task-center.cjs')
const { createTaskStore } = require('../../client/src/store.cjs')
const { tcAgentTreeOf, tcAgentStatusKey } = require('../../client/src/selectors.cjs')

function h(type, props, ...children) {
  return { type, props: Object.assign({}, props, children.length === 0 ? {} : { children: children.length === 1 ? children[0] : children }) }
}
const view = (name) => (props) => ({ type: name, props: props })
const projectFormView = view('project-form')
const agentTree = {
  available: true,
  root: { id: 'session-root', name: 'root', role: 'lead' },
  members: [{ id: 'session-w1', name: 'worker-1', role: 'worker', status: 'running', taskId: 'T-1' }],
  count: 1,
  error: null,
}
const deps = {
  React: { useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}], useEffect: () => {} },
  h: h,
  Board: view('board'),
  QueueView: view('queue'),
  WorkersView: view('workers'),
  StatusView: view('status'),
  RolesView: view('roles'),
  DetailView: view('detail'),
  DoneAllDrawer: view('done-all'),
  TaskForm: view('task-form'),
  // T-205: the settings entry mounts this page (never a modal form).
  SettingsPage: view('settings-page'),
  engineScopeOf: () => null,
  ProjectForm: projectFormView,
  useTranslate: () => (key) => key,
  useSnapshot: () => ({
    source: 'host',
    project: '/repo',
    projectRoot: '/repo',
    sessionProject: '/repo',
    message: '',
    dispatch: { state: 'paused', maxConcurrent: 3, defaultTarget: '' },
    counts: {},
    tasks: [],
    queue: [],
    details: {},
    locks: [],
    agentTree: agentTree,
    scope: { panelSession: null, sessionSummaries: [] },
    roles: null,
    worktrees: null,
    environment: null,
    boardSize: null,
    archivedCount: 0,
    archiveRange: null,
    scheduler: null,
    activity: { entries: [] },
    lastSweep: null,
  }),
  useNow: () => 1000,
  panelState: { view: 'board', selectedId: null, doneAllOpen: false, doneAllArchived: false },
  projectFormState: { value: null },
  doneAllReset: () => {},
  projectMismatchOf: () => null,
  projectSourceKey: () => 'session',
  projectSourceLabel: () => 'session',
  tcAgo: () => 'now',
  tcAgentTreeOf: tcAgentTreeOf,
  tcAgentStatusKey: tcAgentStatusKey,
  roleKindLabel: (kind) => kind,
  copyToClipboard: async () => true,
  store: { send: async () => ({ ok: true }), startPolling: () => {}, stopPolling: () => {}, switchProject: async () => ({ ok: true }), loadDetail: async () => ({ ok: true }) },
}
const TaskCenter = createTaskCenter(deps)
const out = TaskCenter({})
assert.equal(out.type, 'div')
assert.equal(out.props.className, 'gbt-root')
assert.equal(out.props['data-panel'], 'task-center')
const text = JSON.stringify(out)
assert.ok(text.includes('gbt-tabs'))
assert.ok(text.includes('data-agent-pill'))
assert.ok(text.includes('"data-agent-pill":"ready"'))
assert.ok(text.includes('data-agent-popover'))
assert.ok(text.includes('agentsPopoverTitle'))
assert.ok(text.includes('worker-1'))
assert.ok(!text.includes('data-team-pill'))
assert.ok(!text.includes('data-team-popover'))
assert.ok(!text.includes('bootstrapTeam'))
assert.ok(!text.includes('teamPill'))
assert.ok(!text.includes('workersTab'))
console.log('PASS  TaskCenter renders the agent-tree pill and popover, never a team')

// ── T-228: 看板 / 状态 / 角色 — queue + agents live on the status page ──────
// The top nav exposes three destinations. The retired queue/workers views are
// not reachable from it, and a persisted (or caller-supplied) legacy view lands
// on the status page instead of rendering a page the nav no longer shows.
{
  const navViews = []
  collect(out, (node) => { if (node.props !== undefined && typeof node.props['data-view'] === 'string') navViews.push(node.props['data-view']) })
  assert.deepEqual(navViews, ['board', 'status', 'roles'], 'the top nav is exactly 看板 / 状态 / 角色')
  assert.ok(!text.includes('"data-view":"queue"') && !text.includes('"data-view":"workers"'), 'no queue/workers tab is rendered')

  const statusSpy = (props) => ({ type: 'status', props: props })
  const findStatus = (tree) => {
    const found = []
    collect(tree, (node) => { if (node.type === statusSpy) found.push(node) })
    return found
  }

  for (const legacy of ['queue', 'workers']) {
    const harness = createHookHarness()
    const Legacy = createTaskCenter(Object.assign({}, deps, { React: harness.React, StatusView: statusSpy, panelState: { view: legacy, selectedId: null, doneAllOpen: false, doneAllArchived: false } }))
    const tree = renderAt(harness, Legacy, {})
    const status = findStatus(tree)
    assert.equal(status.length, 1, 'a persisted ' + legacy + ' view renders the status page')
    assert.equal(typeof status[0].props.onOpen, 'function', 'the status page can open a task detail')
  }

  // The same fallback applies to a caller-supplied initialView (the rendering
  // seam), so no test or host can revive the retired pages. A fresh harness per
  // case: useState only seeds its value on mount.
  const directView = function (initialView) {
    const harness = createHookHarness()
    const Direct = createTaskCenter(Object.assign({}, deps, { React: harness.React, StatusView: statusSpy }))
    return renderAt(harness, Direct, { initialView: initialView })
  }
  for (const legacy of ['queue', 'workers']) {
    assert.equal(findStatus(directView(legacy)).length, 1, 'initialView ' + legacy + ' falls back to the status page')
  }
  assert.equal(findStatus(directView('board')).length, 0, 'the board is still reachable directly')

  // Clicking the 状态 tab mounts the status page (the nav drives the view).
  const clickHarness = createHookHarness()
  const Click = createTaskCenter(Object.assign({}, deps, { React: clickHarness.React, StatusView: statusSpy }))
  let tree = renderAt(clickHarness, Click, {})
  let statusTab = null
  collect(tree, (node) => {
    if (statusTab === null && node.type === 'button' && node.props !== undefined && node.props['data-view'] === 'status') statusTab = node
  })
  assert.ok(statusTab !== null, 'the status tab is rendered')
  statusTab.props.onClick()
  tree = renderAt(clickHarness, Click, {})
  assert.equal(findStatus(tree).length, 1, 'the status tab opens the status page')
  console.log('PASS  T-228 the top nav is board/status/roles and legacy views land on status')
}

// ── T-210: the header is ready from the LIGHT state, not from the inventory ──
// The light /state carries the session scope while the agent tree is deferred to
// /meta. The header must render (and the sessions pill must be usable) with the
// cards; only the deferred agent pill may still say 'loading'. A FAILED
// metadata request says so instead of spinning forever, and never blocks the
// board or the header.
{
  const lightSnapshot = Object.assign({}, deps.useSnapshot(), {
    // The board is already here while the deferred pill still loads.
    counts: { total: 1, running: 1 },
    tasks: [{ id: 'T-1', status: 'running', title: 'repo-card', ownerSession: 'session-test' }],
    agentTree: { available: false, root: null, members: [], count: 0, error: 'deferred' },
    scope: { panelSession: 'session-test', currentSessionProject: '/repo', light: true, sessionSummaries: [{ sessionId: 'session-test', status: 'live', cards: { owned: 1, active: 0 } }] },
    environment: null,
    worktrees: { available: false, error: 'deferred', total: null, active: null, counts: null, worktrees: [] },
    metadata: { status: 'loading', errors: {} },
  })
  const lightJson = JSON.stringify(createTaskCenter(Object.assign({}, deps, { useSnapshot: () => lightSnapshot }))({}))
  assert.ok(lightJson.includes('"data-header-ready":"true"'), 'the header is ready before the inventory')
  assert.ok(lightJson.includes('"data-metadata-state":"loading"'), 'the deferred blocks report their own state')
  assert.ok(lightJson.includes('"data-sessions-count":"1"'), 'the sessions pill is usable from the light scope')
  assert.ok(lightJson.includes('"data-sessions-pill":"true"') && !lightJson.includes('"data-sessions-count":"loading"'), 'the sessions pill is NOT waiting for the inventory')
  assert.ok(lightJson.includes('"data-agent-pill":"loading"'), 'the deferred agent pill is the only thing loading')
  assert.ok(lightJson.includes('gbt-tabs'), 'the board shell renders while the metadata is still out')
  assert.ok(lightJson.includes('repo-card'), 'the cards render while the deferred pill loads (no host inventory wait)')
  console.log('PASS  T-210 the header renders from the light state while the agent tree is deferred')

  const degradedSnapshot = Object.assign({}, lightSnapshot, { metadata: { status: 'degraded', errors: { agentTree: 'host unavailable' } } })
  const degradedJson = JSON.stringify(createTaskCenter(Object.assign({}, deps, { useSnapshot: () => degradedSnapshot }))({}))
  assert.ok(degradedJson.includes('"data-header-ready":"true"'), 'a failed metadata request still leaves the header ready')
  assert.ok(degradedJson.includes('"data-agent-degraded":"true"'), 'the failed deferred block is named as degraded')
  assert.ok(degradedJson.includes('"data-agent-pill":"none"'), 'a degraded agent pill never reports a fake live count')
  assert.ok(!degradedJson.includes('"data-agent-pill":"loading"'), 'a degraded agent pill stops spinning')
  console.log('PASS  T-210 a failed metadata request degrades the agent pill instead of blocking the header')
}

// T-155: there is exactly ONE workspace switch — the scope bar.
const mismatchSnapshot = Object.assign({}, deps.useSnapshot(), {
  project: '/repo',
  projectRoot: '/repo',
  sessionProject: '/session',
})
const mismatchView = createTaskCenter(Object.assign({}, deps, {
  useSnapshot: () => mismatchSnapshot,
  projectMismatchOf: () => '/session',
}))
const mismatchOut = mismatchView({})
const mismatchJson = JSON.stringify(mismatchOut)
assert.ok(mismatchJson.includes('data-workspace-scope'))
assert.ok(mismatchJson.includes('"data-workspace-state":"switching"'))
assert.ok(mismatchJson.includes('workspaceFollowing'))
assert.ok(!mismatchJson.includes('switch-to-session-project'))
assert.ok(!mismatchJson.includes('switch-team-project'))
assert.ok(!mismatchJson.includes('projectTeamOpenSession'))
assert.ok(mismatchJson.includes('copy-session-id'))
assert.ok(mismatchJson.includes('copySessionId'))
console.log('PASS  one workspace scope bar, no per-project switch duplicates')

// ── T-181: the empty project state ───────────────────────────────────────────
// With no project the panel shows the "not activated" guidance and a manual
// entry; the project dialog is mounted ONLY from that entry (or the header
// action), and closing it must return to the guidance instead of re-rendering
// the modal in place. A hook harness keeps state across renders so the open →
// close → reopen cycle is exercised for real.
function createHookHarness() {
  const states = []
  const harness = {
    cursor: 0,
    React: {
      useState: function (initial) {
        const index = harness.cursor++
        if (index >= states.length) states.push(typeof initial === 'function' ? initial() : initial)
        return [
          states[index],
          function (next) {
            states[index] = typeof next === 'function' ? next(states[index]) : next
          },
        ]
      },
      useEffect: function () {},
    },
  }
  return harness
}

function renderAt(harness, Component, props) {
  harness.cursor = 0
  return Component(props)
}

function collect(node, predicate, found) {
  if (node === null || node === undefined) return
  if (Array.isArray(node)) {
    for (const child of node) collect(child, predicate, found)
    return
  }
  if (typeof node !== 'object') return
  if (predicate(node)) found.push(node)
  collect(node.props === undefined ? undefined : node.props.children, predicate, found)
}

const emptySnapshot = Object.assign({}, deps.useSnapshot(), {
  source: 'host',
  project: null,
  projectRoot: null,
  sessionProject: null,
  message: '',
})
const emptyHarness = createHookHarness()
const EmptyTaskCenter = createTaskCenter(Object.assign({}, deps, {
  React: emptyHarness.React,
  useSnapshot: () => emptySnapshot,
}))

const projectDialogs = (tree) => {
  const found = []
  collect(tree, (node) => node.type === projectFormView, found)
  return found
}
const openProjectEntryButtons = (tree) => {
  const found = []
  collect(tree, (node) => node.props !== undefined && node.props['data-action'] === 'open-project-empty', found)
  return found
}

// 1. Default empty state: guidance visible, dialog NOT mounted.
const emptyTree = renderAt(emptyHarness, EmptyTaskCenter, {})
const emptyJson = JSON.stringify(emptyTree)
assert.equal(projectDialogs(emptyTree).length, 0, 'the empty project state must not mount the project dialog by default')
assert.ok(emptyJson.includes('"data-not-activated":"true"'), 'the empty state keeps the not-activated guidance')
assert.ok(emptyJson.includes('notActivatedTitle'))
assert.ok(emptyJson.includes('notActivatedStepCall'))
assert.ok(emptyJson.includes('notActivatedStepOpen'))
assert.ok(emptyJson.includes('"data-not-activated-actions":"true"'), 'the empty state keeps a manual open-project entry')
assert.equal(openProjectEntryButtons(emptyTree).length, 1)
console.log('PASS  empty project state: guidance + manual entry, no auto-mounted dialog')

// 2. The manual entry opens the dialog.
openProjectEntryButtons(emptyTree)[0].props.onClick()
const openedTree = renderAt(emptyHarness, EmptyTaskCenter, {})
const openedDialogs = projectDialogs(openedTree)
assert.equal(openedDialogs.length, 1, 'the manual entry mounts exactly one project dialog')
assert.ok(JSON.stringify(openedTree).includes('"data-not-activated":"true"'), 'the guidance stays under the dialog')
console.log('PASS  empty project state: the manual entry opens the project dialog')

// 3. Closing (modal backdrop / cancel both call onClose) unmounts it and
//    returns to the SAME guidance, not straight back into the dialog.
openedDialogs[0].props.onClose()
const closedTree = renderAt(emptyHarness, EmptyTaskCenter, {})
assert.equal(projectDialogs(closedTree).length, 0, 'closing the dialog must unmount it')
assert.ok(JSON.stringify(closedTree).includes('"data-not-activated":"true"'))
const closedJson = JSON.stringify(closedTree)
assert.ok(!closedJson.includes('project-form'))
console.log('PASS  empty project state: closing the dialog returns to the guidance')

// 4. ...and the entry still reopens it afterwards.
const closedEntry = openProjectEntryButtons(closedTree)
assert.equal(closedEntry.length, 1, 'the manual entry survives the close')
closedEntry[0].props.onClick()
assert.equal(projectDialogs(renderAt(emptyHarness, EmptyTaskCenter, {})).length, 1, 'the manual entry reopens the dialog after a close')
console.log('PASS  empty project state: the dialog can be reopened after closing it')

// 5. Both locales route the empty-state first step through the task-center
//    entry skill (/godot-bridge-task-center-init), not just a bare
//    "call task_center" line.
const headSource = readFileSync(new URL('../../client/src/00-head.part', import.meta.url), 'utf8')
const stepCalls = [...headSource.matchAll(/notActivatedStepCall:\s*'([^']*)'/g)].map((match) => match[1])
assert.equal(stepCalls.length, 2, 'the zh and en locales both carry notActivatedStepCall')
for (const copy of stepCalls) assert.ok(copy.includes('/godot-bridge-task-center-init'), 'the empty-state copy names the task-center init skill: ' + copy)
const stepOpens = [...headSource.matchAll(/notActivatedStepOpen:\s*'([^']*)'/g)].map((match) => match[1])
assert.equal(stepOpens.length, 2, 'the zh and en locales both carry notActivatedStepOpen')
assert.ok(stepOpens[0].includes('打开项目'), 'the zh manual step names the visible entry')
assert.ok(stepOpens[1].includes('Open project'), 'the en manual step names the visible entry')
console.log('PASS  empty-state copy points at /godot-bridge-task-center-init in zh and en')

// ── T-182: no-project-bound is a SETUP state, not a failed operation ───────
// The host answers { ok: false, code: 'no-project-bound' } before any project is
// opened. The panel used to turn that into a generic "操作失败" banner that then
// outlived the binding. It must read as "no project selected yet", carry the
// open-project entry, and never raise the alarm banner.
const unboundSnapshot = Object.assign({}, deps.useSnapshot(), {
  source: 'setup',
  project: null,
  projectRoot: null,
  sessionProject: null,
  message: '',
  tasks: [],
  counts: {},
})
const unboundHarness = createHookHarness()
const UnboundTaskCenter = createTaskCenter(Object.assign({}, deps, {
  React: unboundHarness.React,
  useSnapshot: () => unboundSnapshot,
}))
const unboundTree = renderAt(unboundHarness, UnboundTaskCenter, {})
const unboundJson = JSON.stringify(unboundTree)
assert.equal(unboundJson.includes('gbt-banner'), false, 'an unbound session must not raise a banner')
assert.ok(unboundJson.includes('"data-unbound":"true"'), 'the empty state marks itself as unbound')
assert.ok(unboundJson.includes('projectUnknown'), 'the empty state says no project has been selected')
assert.ok(!unboundJson.includes('notActivatedTitle'), 'the unbound copy replaces the generic not-activated title')
assert.ok(unboundJson.includes('"data-action":"open-project"'), 'the header open-project tab survives')
assert.equal(openProjectEntryButtons(unboundTree).length, 1, 'the setup state keeps its manual open-project entry')
assert.equal(projectDialogs(unboundTree).length, 0, 'the setup state still does not auto-mount the dialog')
openProjectEntryButtons(unboundTree)[0].props.onClick()
assert.equal(projectDialogs(renderAt(unboundHarness, UnboundTaskCenter, {})).length, 1, 'the setup entry still opens the project dialog')
console.log('PASS  an unbound session renders its setup state, never a failure banner')

// A setup snapshot is silent only while it has nothing to report: a real
// action failure in the setup state (a bind that could not reach the host)
// must surface its reason instead of hiding it — the setup wording stays.
const failedSetupSnapshot = Object.assign({}, unboundSnapshot, { message: 'connect ECONNREFUSED 127.0.0.1:9090' })
const failedSetupJson = JSON.stringify(createTaskCenter(Object.assign({}, deps, { useSnapshot: () => failedSetupSnapshot }))({}))
assert.ok(failedSetupJson.includes('gbt-banner'), 'a setup snapshot with a real failure keeps a banner')
assert.ok(failedSetupJson.includes('ECONNREFUSED'), 'the real reason is surfaced, not suppressed')
assert.ok(failedSetupJson.includes('"data-unbound":"true"'), 'the empty state still asks for a project')
console.log('PASS  a setup snapshot with a real failure surfaces its reason')

// A real failure keeps reporting itself: the banner and its reason are still there.
const failedSnapshot = Object.assign({}, deps.useSnapshot(), {
  source: 'error',
  project: null,
  projectRoot: null,
  sessionProject: null,
  message: 'connect ECONNREFUSED 127.0.0.1:9090',
  tasks: [],
  counts: {},
})
const failedJson = JSON.stringify(createTaskCenter(Object.assign({}, deps, { useSnapshot: () => failedSnapshot }))({}))
assert.ok(failedJson.includes('gbt-banner'), 'a real failure keeps its banner')
assert.ok(failedJson.includes('ECONNREFUSED'), 'a real failure keeps its reason')
console.log('PASS  setup is silent while a real failure still reports its reason')

// The store side: the same code must become a setup snapshot, and the next good
// /state (or a successful binding) must clear whatever text was left behind.
function storeSnapshot(payload, source, message) {
  return {
    ok: payload.ok !== false,
    source: source,
    message: message === undefined ? '' : message,
    project: typeof payload.project === 'string' ? payload.project : null,
    projectRoot: typeof payload.project === 'string' ? payload.project : null,
    // T-203: where the Host said the project came from (session / panel /
    // explicit / unbound). The setup snapshot must carry it too.
    resolvedFrom: typeof payload.resolvedFrom === 'string' ? payload.resolvedFrom : null,
    sessionProject: typeof payload.sessionProject === 'string' ? payload.sessionProject : null,
    tasks: Array.isArray(payload.tasks) ? payload.tasks : [],
    counts: payload.counts === undefined ? {} : payload.counts,
    details: {},
    seq: null,
    activityEvents: null,
    actionResult: null,
    actionError: null,
  }
}
const storeDeps = {
  TC_STATE_URL: '/state',
  TC_WORKTREES_URL: '/worktrees',
  TC_TASK_URL: '/task',
  TC_LIST_URL: '/list',
  TC_ACTION_URL: '/action',
  tcSnapshot: storeSnapshot,
  tcPinnedProject: () => null,
  tcMergeSnapshot: (previous, payload) => Object.assign({}, previous, storeSnapshot(payload, 'host', '')),
  tcErrorMessage: (payload, t) => {
    const code = payload !== null && payload !== undefined && typeof payload.code === 'string' ? payload.code : ''
    if (code === 'no-project-bound') return t('err_no_project_bound')
    if (payload !== null && payload !== undefined && typeof payload.message === 'string' && payload.message !== '') return payload.message
    return t('error')
  },
  tcWithSession: (url) => url,
  tcSessionId: () => 'session-test',
  tcPinProject: () => {},
}
const answers = []
// A queued Error simulates a rejected fetch (the failed-bind regression below).
globalThis.fetch = async () => {
  const next = answers.shift()
  if (next instanceof Error) throw next
  return { json: async () => next }
}
const boundStore = createTaskStore((key) => key, storeDeps)

answers.push({ ok: false, code: 'no-project-bound', params: {} })
await boundStore.load()
assert.equal(boundStore.getSnapshot().source, 'setup', 'no-project-bound is a setup state')
assert.equal(boundStore.getSnapshot().project, null, 'the setup snapshot has no project')
assert.equal(boundStore.getSnapshot().message, '', 'the setup snapshot carries no failure text')
// T-203: "nothing is bound" NAMES its source, even when an older Host omits it.
assert.equal(boundStore.getSnapshot().resolvedFrom, 'unbound', 'the setup snapshot names its source as unbound')
assert.equal(boundStore.getSnapshot().sessionProject, null, 'the setup snapshot never inherits a session project')
console.log('PASS  the store maps no-project-bound to the setup state, not to an error')

answers.push({ ok: true, full: true, project: '/repo', tasks: [], counts: {} })
await boundStore.load()
assert.equal(boundStore.getSnapshot().source, 'host')
assert.equal(boundStore.getSnapshot().project, '/repo')
assert.equal(boundStore.getSnapshot().message, '')

// A real /state failure is reported, and the next good answer clears it.
answers.push({ ok: false, code: 'failed', message: 'board read failed' })
await boundStore.load()
assert.equal(boundStore.getSnapshot().source, 'error')
assert.equal(boundStore.getSnapshot().message, 'board read failed')
answers.push({ ok: true, full: true, project: '/repo', tasks: [], counts: {} })
await boundStore.load()
assert.equal(boundStore.getSnapshot().message, '', 'a successful /state clears the stale failure')
console.log('PASS  a real /state failure reports its reason and the next good answer clears it')

// An ACTION's own outcome is not wiped by a routine poll.
answers.push({ ok: false, code: 'blocked', message: 'start refused' })
const refused = await boundStore.send('start', {})
assert.equal(refused.ok, false)
assert.equal(boundStore.getSnapshot().message, 'start refused')
answers.push({ ok: true, full: true, project: '/repo', tasks: [], counts: {} })
await boundStore.load()
assert.equal(boundStore.getSnapshot().message, 'start refused', 'a routine poll keeps the action outcome')
// ...and an AUTOMATIC workspace follow (quiet) must not clear it either.
answers.push({ ok: true, project: '/followed', projectRoot: '/followed', tasks: [], counts: {} })
await boundStore.switchProject('/followed', { quiet: true })
assert.equal(boundStore.getSnapshot().message, 'start refused', 'a quiet follow keeps the action outcome')
console.log('PASS  an action outcome survives a routine poll and a quiet follow')

// Binding a project ends the setup state and takes the banner with it.
const bindingStore = createTaskStore((key) => key, storeDeps)
answers.push({ ok: false, code: 'no-project-bound', params: {} })
await bindingStore.load()
assert.equal(bindingStore.getSnapshot().source, 'setup')
answers.push({ ok: true, project: '/opened', projectRoot: '/opened', tasks: [], counts: {} })
const opened = await bindingStore.switchProject('/opened')
assert.equal(opened.ok, true)
assert.equal(bindingStore.getSnapshot().project, '/opened')
assert.equal(bindingStore.getSnapshot().source, 'host')
assert.equal(bindingStore.getSnapshot().message, '')
console.log('PASS  binding a project leaves the setup state and clears the banner')

// A bind the host cannot answer (rejected fetch) keeps the REAL reason in the
// snapshot: the dialog reads result.error and the panel banner surfaces
// store.message. The setup state stays, so the empty state keeps asking for a
// project; a later successful bind clears the failure.
const unreachableStore = createTaskStore((key) => key, storeDeps)
answers.push({ ok: false, code: 'no-project-bound', params: {} })
await unreachableStore.load()
assert.equal(unreachableStore.getSnapshot().source, 'setup')
answers.push(new Error('connect ECONNREFUSED 127.0.0.1:9090'))
const failedBind = await unreachableStore.switchProject('/unreachable')
assert.equal(failedBind.ok, false)
assert.ok(String(failedBind.error && failedBind.error.message).includes('ECONNREFUSED'), 'the dialog receives the thrown error')
assert.equal(unreachableStore.getSnapshot().source, 'setup', 'the setup state survives a failed bind')
assert.ok(unreachableStore.getSnapshot().message.includes('ECONNREFUSED'), 'the store keeps the real reason for the banner')
answers.push({ ok: true, project: '/opened', projectRoot: '/opened', tasks: [], counts: {} })
const recovered = await unreachableStore.switchProject('/opened')
assert.equal(recovered.ok, true)
assert.equal(unreachableStore.getSnapshot().source, 'host')
assert.equal(unreachableStore.getSnapshot().message, '')
console.log('PASS  a failed bind keeps its real reason and a later bind clears it')

// A bad path is still a real, readable failure.
answers.push({ ok: false, code: 'invalid-project', message: 'ENOENT: no such directory' })
const badPath = await bindingStore.switchProject('/does-not-exist')
assert.equal(badPath.ok, false)
assert.equal(bindingStore.getSnapshot().message, 'ENOENT: no such directory')
console.log('PASS  a bad project path still fails with its own reason')

// The fallback copy exists in both locales (a code with no dictionary entry would
// fall back to the generic "操作失败" everywhere it is used).
const zhStart = headSource.indexOf('zh: {')
const enStart = headSource.indexOf('en: {')
assert.ok(zhStart >= 0 && enStart > zhStart, 'both locale blocks exist')
const zhBlock = headSource.slice(zhStart, enStart)
const enBlock = headSource.slice(enStart)
assert.ok(zhBlock.includes("err_no_project_bound: '尚未选择项目"), 'the zh copy names the missing project')
assert.ok(enBlock.includes('err_no_project_bound:'), 'the en copy exists')
console.log('PASS  no-project-bound has explicit copy in both locales')

// ── T-203: the foreground carries its session and NAMES the project source ──
// (1) Every foreground request carries the session the panel acts as. A request
// without one is what let the Host fall back to "some project that was active
// last" and paint that board under a different conversation.
{
  const calls = []
  globalThis.fetch = async (url, options) => {
    calls.push({
      url: String(url),
      body:
        options !== undefined && options !== null && typeof options.body === 'string'
          ? JSON.parse(options.body)
          : null,
    })
    return { json: async () => ({ ok: true, full: true, project: '/repo', projectRoot: '/repo', resolvedFrom: 'session', sessionProject: '/repo', tasks: [], counts: {} }) }
  }
  const sessionDeps = Object.assign({}, storeDeps, {
    tcWithSession: (url) => url + (url.indexOf('?') >= 0 ? '&' : '?') + 'session=session-test',
  })
  const sessionStore = createTaskStore((key) => key, sessionDeps)
  await sessionStore.load()
  assert.ok(calls[0].url.indexOf('/state') === 0 && calls[0].url.indexOf('session=session-test') > 0, 'the /state request carries the session: ' + calls[0].url)
  await sessionStore.send('pause', {})
  assert.equal(calls[1].url, '/action?session=session-test', 'the action URL carries the session')
  assert.equal(calls[1].body.session, 'session-test', 'the action body carries the session')
  await sessionStore.listTasks({ status: 'done' })
  assert.ok(calls[2].url.indexOf('/list') === 0 && calls[2].url.indexOf('session=session-test') > 0, 'the list request carries the session')
  await sessionStore.loadWorktrees(['/repo/.worktrees/T-1-1'])
  assert.ok(calls[3].url.indexOf('/worktrees') === 0 && calls[3].url.indexOf('session=session-test') > 0, 'the worktrees request carries the session')
  console.log('PASS  T-203 every foreground request carries its session id')
}

// (2) The panel SHOWS where the project came from.
{
  // The DSH session-directory lookup IS this session's own workspace: it has to
  // read as the session source (the legacy map only knew 'session').
  const lookupSnapshot = Object.assign({}, deps.useSnapshot(), {
    resolvedFrom: 'session-lookup',
    project: '/repo',
    projectRoot: '/repo',
    sessionProject: '/repo',
  })
  const lookupJson = JSON.stringify(createTaskCenter(Object.assign({}, deps, { useSnapshot: () => lookupSnapshot }))({}))
  assert.ok(lookupJson.includes('"data-project-source":"session"'), 'a session-directory lookup shows the session source')
  assert.ok(lookupJson.includes('projectSourceSession'), 'and its localized label')

  // A Host that still names the next-to-useless 'last-active' source must not be
  // painted as this session's workspace source.
  const legacyJson = JSON.stringify(
    createTaskCenter(Object.assign({}, deps, { useSnapshot: () => Object.assign({}, lookupSnapshot, { resolvedFrom: 'last-active' }) }))({}),
  )
  assert.ok(!legacyJson.includes('"data-project-source":"last-active"'), 'a last-active source is never displayed as a source')
  assert.ok(!legacyJson.includes('"data-workspace-source":"last-active"'), 'and the scope bar never repeats it')

  // A panel pin against another session project: the scope bar names the PIN and
  // the mismatch instead of pretending the two workspaces are the same.
  const pinSnapshot = Object.assign({}, deps.useSnapshot(), {
    resolvedFrom: 'panel',
    project: '/pinned',
    projectRoot: '/pinned',
    sessionProject: '/session',
  })
  const pinJson = JSON.stringify(
    createTaskCenter(Object.assign({}, deps, { useSnapshot: () => pinSnapshot, projectMismatchOf: () => '/session' }))({}),
  )
  assert.ok(pinJson.includes('"data-workspace-scope":"true"'), 'the pin opens the workspace scope bar')
  assert.ok(pinJson.includes('"data-workspace-state":"switching"'), 'the bar reports the mismatch it is following')
  assert.ok(pinJson.includes('"data-workspace-source":"panel"'), 'the bar names the panel as the source')
  assert.ok(pinJson.includes('projectSourceManual'), 'the bar shows the pin label')

  // An unbound setup snapshot says plainly that the source is unbound.
  const setupJson = JSON.stringify(
    createTaskCenter(Object.assign({}, deps, { useSnapshot: () => Object.assign({}, unboundSnapshot, { resolvedFrom: 'unbound' }) }))({}),
  )
  assert.ok(setupJson.includes('"data-project-source":"unbound"'), 'the empty state names its source as unbound')
  assert.ok(setupJson.includes('"data-unbound":"true"'), 'and stays the setup state')
  assert.ok(!setupJson.includes('last-active'), 'the empty state never names a last-active project')
  console.log('PASS  T-203 the panel names session / panel / unbound instead of guessing')
}

// ── T-205: the settings entry opens a PAGE, not the dispatch-settings modal ──
// The old flow mounted a tall modal over the board. The entry now replaces the
// board with the shared SettingsPage (the same component the plugin bundle card
// mounts); cancel/back returns to the board. No modal element is involved.
{
  function firstOf(tree, predicate) {
    const found = []
    collect(tree, predicate, found)
    return found.length === 0 ? null : found[0]
  }

  const settingsHarness = createHookHarness()
  const settingsPageView = view('settings-page')
  const settingsDeps = Object.assign({}, deps, {
    React: settingsHarness.React,
    SettingsPage: settingsPageView,
    engineScopeOf: () => 'config-scope',
  })
  const SettingsTaskCenter = createTaskCenter(settingsDeps)

  let tree = renderAt(settingsHarness, SettingsTaskCenter, {})
  assert.equal(firstOf(tree, (node) => node.props !== undefined && node.props['data-settings-open'] !== undefined), null, 'the board is the default, not the settings page')
  assert.equal(firstOf(tree, (node) => node.type === settingsPageView), null, 'the settings page is not mounted up front')

  const settingsEntry = firstOf(tree, (node) => node.type === 'button' && node.props !== undefined && node.props['data-action'] === 'settings')
  assert.ok(settingsEntry !== null, 'the task center keeps its settings entry')
  settingsEntry.props.onClick()
  tree = renderAt(settingsHarness, SettingsTaskCenter, {})

  const root = tree
  assert.equal(root.props['data-settings-open'], 'true', 'the panel switches to the settings page')
  const pageElement = firstOf(tree, (node) => node.type === settingsPageView)
  assert.ok(pageElement !== null, 'the shared SettingsPage is mounted')
  assert.equal(pageElement.props.mode, 'panel')
  assert.equal(typeof pageElement.props.t, 'function')
  assert.equal(pageElement.props.t('settingsPageTitle'), 'settingsPageTitle', 'the page speaks the task center locale')
  assert.equal(pageElement.props.snapshot.project, '/repo', 'the page reads the current task-center project')
  assert.equal(pageElement.props.engineScope, 'config-scope', 'the engine section receives the config scope')
  assert.equal(pageElement.props.store, settingsDeps.store, 'the page saves through the panel store')
  assert.equal(typeof pageElement.props.onClose, 'function', 'the page can return to the board')
  assert.ok(!JSON.stringify(tree).includes('gbt-overlay'), 'no modal overlay is mounted')
  assert.ok(!JSON.stringify(tree).includes('gbt-modal'), 'no modal shell is mounted over the board')

  pageElement.props.onClose()
  tree = renderAt(settingsHarness, SettingsTaskCenter, {})
  assert.equal(firstOf(tree, (node) => node.type === settingsPageView), null, 'closing the page unmounts it')
  assert.ok(JSON.stringify(tree).includes('gbt-tabs'), 'closing the page returns to the task center board')
  console.log('PASS  T-205 the settings entry opens the shared page, cancel returns to the board')

  // Rendering tests can also land directly on the page (the production slot
  // passes no props; this is the documented seam, not a hidden default).
  const directHarness = createHookHarness()
  const DirectTaskCenter = createTaskCenter(Object.assign({}, deps, { React: directHarness.React, SettingsPage: settingsPageView, engineScopeOf: () => null }))
  const directTree = renderAt(directHarness, DirectTaskCenter, { initialSettingsOpen: true })
  const directPage = firstOf(directTree, (node) => node.type === settingsPageView)
  assert.ok(directPage !== null, 'initialSettingsOpen lands on the page')
  assert.equal(directPage.props.engineScope, null, 'a runtime without a config form passes null, not a guessed scope')
  console.log('PASS  T-205 the settings page is reachable directly (and honestly unbound to a scope)')
}

// ── T-243: the history drawer (sessions + archived cards) ───────────────────
// The status page's entry mounts a read-only drawer over the panel. It pages
// BOTH history reads by cursor, never polls, and clicking a row opens a
// conversation (sessions) or the task detail (archived cards).
{
  const { createHistoryView } = require('../../client/src/views/history-view.cjs')
  const { tcAgo, tcMergeOf, tcMergeLabel, tcMergeTone } = require('../../client/src/selectors.cjs')

  // A hook harness whose effects RUN (the shared panel harness keeps them inert).
  // Without it the drawer's one first-page request would never be observable.
  function createEffectHarness() {
    const states = []
    const harness = {
      cursor: 0,
      effects: [],
      React: {
        useState: function (initial) {
          const index = harness.cursor++
          if (index >= states.length) states.push(typeof initial === 'function' ? initial() : initial)
          return [states[index], function (next) { states[index] = typeof next === 'function' ? next(states[index]) : next }]
        },
        useEffect: function (effect) { harness.effects.push(effect) },
      },
    }
    return harness
  }
  function renderEffect(harness, Component, props) {
    harness.cursor = 0
    harness.effects = []
    const tree = Component(props)
    const pending = harness.effects.slice()
    harness.effects = []
    pending.forEach(function (effect) { effect() })
    return tree
  }
  async function flush() {
    await new Promise(function (resolve) { setTimeout(resolve, 0) })
  }
  function only(tree, predicate) {
    const found = []
    collect(tree, predicate, found)
    return found
  }
  const byAction = (action) => (node) => node.props !== undefined && node.props['data-action'] === action
  const nowMs = Date.parse('2026-11-26T12:00:00.000Z')
  const pageOne = {
    ok: true,
    meta: {
      scope: {
        sessions: [
          { sessionId: 'session-aaaa', lastSeenAt: '2026-11-26T00:00:00.000Z', firstSeenAt: '2026-11-01T00:00:00.000Z', archived: false },
          { sessionId: 'session-bbbb', lastSeenAt: '2026-11-25T00:00:00.000Z', firstSeenAt: '2026-11-02T00:00:00.000Z', archived: true },
        ],
        nextCursor: 'cursor-1',
        total: 42,
        archivedTotal: 7,
      },
    },
  }
  const pageTwo = {
    ok: true,
    meta: {
      scope: {
        sessions: [{ sessionId: 'session-cccc', lastSeenAt: '2026-11-20T00:00:00.000Z', firstSeenAt: '2026-11-03T00:00:00.000Z', archived: false }],
        nextCursor: null,
        total: 42,
        archivedTotal: 7,
      },
    },
  }
  const emptyPage = { ok: true, meta: { scope: { sessions: [], nextCursor: null, total: 0, archivedTotal: 0 } } }
  function historyProps(overrides) {
    return Object.assign(
      {
        t: (key) => key,
        store: { listTasks: async () => ({ ok: true, tasks: [], nextCursor: null }) },
        now: nowMs,
        project: '/repo',
        liveSessions: [{ sessionId: 'session-aaaa', status: 'live', cards: { owned: 3, active: 2 } }],
        onClose: function () {},
        onOpenSession: function () { return true },
        onOpenTask: function () {},
      },
      overrides,
    )
  }

  // ── the session tab: one page of /meta history, then an explicit cursor ──
  {
    const sessionCalls = []
    const harness = createEffectHarness()
    const history = createHistoryView({
      React: harness.React,
      h: h,
      loadSessions: function (options) {
        sessionCalls.push(options)
        return Promise.resolve(sessionCalls.length === 1 ? pageOne : pageTwo)
      },
      tcAgo: tcAgo,
      tcMergeOf: tcMergeOf,
      tcMergeLabel: tcMergeLabel,
      tcMergeTone: tcMergeTone,
    })
    const HistoryView = history.HistoryView
    const archivedCalls = []
    const store = { listTasks: function (query) { archivedCalls.push(query); return Promise.resolve({ ok: true, tasks: [], nextCursor: null }) } }
    let tree = renderEffect(harness, HistoryView, historyProps({ store: store }))
    assert.equal(sessionCalls.length, 1, 'opening the drawer asks for exactly one session page')
    assert.deepEqual(sessionCalls[0], { project: '/repo', cursor: null, limit: 20 }, 'page 1 is the history scope of the CURRENT project with no cursor')
    assert.equal(archivedCalls.length, 0, 'the archived tab is not read until it is shown')
    await flush()
    tree = renderEffect(harness, HistoryView, historyProps({ store: store }))
    assert.equal(sessionCalls.length, 1, 'a re-render never repeats the first page')
    let text = JSON.stringify(tree)
    assert.ok(text.includes('"data-history-session":"session-aaaa"'), 'a session row is rendered')
    assert.ok(text.includes('"data-history-session":"session-bbbb"'))
    assert.ok(text.includes('"data-history-status":"ready"'), 'a live session carries the live chip (joined from the panel scope)')
    assert.ok(text.includes('sessionsStatusLive'))
    assert.ok(text.includes('historySessionArchived'), 'a host-archived session says so')
    assert.ok(text.includes('3 / 2'), 'the card counts come from the live session summary')
    assert.ok(text.includes(tcAgo('2026-11-26T00:00:00.000Z', nowMs)), 'the row shows its last activity as an age')
    assert.ok(text.includes('historyLoaded'))

    // Load more appends the next page instead of replacing the rows.
    const more = only(tree, byAction('history-more'))
    assert.equal(more.length, 1, 'a page with a next cursor offers load more')
    more[0].props.onClick()
    assert.equal(sessionCalls.length, 2, 'load more asks the Host once')
    assert.equal(sessionCalls[1].cursor, 'cursor-1', 'load more continues THIS tab\'s own cursor')
    await flush()
    tree = renderEffect(harness, HistoryView, historyProps({ store: store }))
    assert.equal(only(tree, (node) => node.props !== undefined && node.props['data-history-session'] !== undefined).length, 3, 'the next page is appended to the rows already shown')
    assert.equal(only(tree, byAction('history-more')).length, 0, 'the last page hides load more')
    console.log('PASS  T-243 the session tab pages the history scope by its own cursor')

    // ── the archived-card tab owns its own cursor and rows ──
    const archivedTask = { id: 'T-77', title: 'old done card', status: 'done', updatedAt: '2026-10-01T00:00:00.000Z', merge: { status: 'merged', at: '2026-10-02T00:00:00.000Z' } }
    store.listTasks = function (query) {
      archivedCalls.push(query)
      return Promise.resolve({ ok: true, tasks: [archivedTask], nextCursor: 'archived-cursor' })
    }
    const switched = only(tree, (node) => node.props !== undefined && node.props.role === 'tab' && node.props['data-history-tab'] === 'archived')
    assert.equal(switched.length, 1, 'the drawer has an archived-card tab')
    switched[0].props.onClick()
    tree = renderEffect(harness, HistoryView, historyProps({ store: store }))
    assert.deepEqual(archivedCalls[0], { archived: true, limit: 20, cursor: null }, 'the archive tab reads /list?archived=1 with no cursor first')
    await flush()
    tree = renderEffect(harness, HistoryView, historyProps({ store: store }))
    text = JSON.stringify(tree)
    assert.ok(text.includes('"data-history-archived-card":"T-77"'), 'an archived card renders as a row')
    assert.ok(text.includes('mergeMerged'), 'its merge state is labelled')
    assert.ok(text.includes('2026-10-02'), 'it shows when the card was finished')
    assert.ok(text.includes('"data-action":"history-more"'), 'a page with a next cursor offers load more')
    assert.equal(sessionCalls.length, 2, 'switching tabs never re-reads the session tab')

    // A card row opens the task detail.
    const openedTasks = []
    tree = renderEffect(harness, HistoryView, historyProps({ store: store, onOpenTask: function (id) { openedTasks.push(id) } }))
    const cardRow = only(tree, (node) => node.props !== undefined && node.props['data-history-archived-card'] === 'T-77')[0]
    cardRow.props.onClick()
    assert.deepEqual(openedTasks, ['T-77'], 'clicking an archived card opens its detail')

    // Back on the session tab the rows and cursor survive; a session row opens
    // the conversation through the panel, and a shell that cannot switch says so.
    const back = only(tree, (node) => node.props !== undefined && node.props.role === 'tab' && node.props['data-history-tab'] === 'sessions')[0]
    back.props.onClick()
    tree = renderEffect(harness, HistoryView, historyProps({ store: store }))
    assert.equal(only(tree, (node) => node.props !== undefined && node.props['data-history-session'] !== undefined).length, 3, 'the session rows survive a tab round-trip')
    assert.equal(sessionCalls.length, 2, 'and the session tab is not read again')
    const openedSessions = []
    tree = renderEffect(harness, HistoryView, historyProps({ store: store, onOpenSession: function (id) { openedSessions.push(id); return true } }))
    const sessionRow = only(tree, (node) => node.props !== undefined && node.props['data-history-session'] === 'session-cccc')[0]
    sessionRow.props.onClick()
    assert.deepEqual(openedSessions, ['session-cccc'], 'clicking a session row opens its conversation')
    assert.ok(!JSON.stringify(tree).includes('"data-history-session-failed"'), 'a successful switch shows no failure note')
    tree = renderEffect(harness, HistoryView, historyProps({ store: store, onOpenSession: function () { return false } }))
    only(tree, (node) => node.props !== undefined && node.props['data-history-session'] === 'session-cccc')[0].props.onClick()
    tree = renderEffect(harness, HistoryView, historyProps({ store: store, onOpenSession: function () { return false } }))
    assert.ok(JSON.stringify(tree).includes('"data-history-session-failed":"true"'), 'a shell without a workspace service says it cannot switch sessions')
    console.log('PASS  T-243 the archived-card tab pages its own cursor and both row kinds open')
  }

  // ── empty and error states are per tab and retryable ──────────────────────
  {
    const emptyHarness = createEffectHarness()
    const emptyView = createHistoryView({ React: emptyHarness.React, h: h, loadSessions: async () => emptyPage, tcAgo: tcAgo, tcMergeOf: tcMergeOf, tcMergeLabel: tcMergeLabel, tcMergeTone: tcMergeTone })
    let tree = renderEffect(emptyHarness, emptyView.HistoryView, historyProps({}))
    await flush()
    tree = renderEffect(emptyHarness, emptyView.HistoryView, historyProps({}))
    let text = JSON.stringify(tree)
    assert.ok(text.includes('"data-history-empty":"sessions"'), 'an empty session history says so')
    assert.ok(text.includes('historySessionsEmpty'))
    only(tree, (node) => node.props !== undefined && node.props.role === 'tab' && node.props['data-history-tab'] === 'archived')[0].props.onClick()
    tree = renderEffect(emptyHarness, emptyView.HistoryView, historyProps({}))
    await flush()
    tree = renderEffect(emptyHarness, emptyView.HistoryView, historyProps({}))
    assert.ok(JSON.stringify(tree).includes('"data-history-empty":"archived"'), 'an empty archive says so on its own tab')
    assert.ok(JSON.stringify(tree).includes('historyArchivedEmpty'))

    const errorHarness = createEffectHarness()
    let attempts = 0
    const errorView = createHistoryView({
      React: errorHarness.React,
      h: h,
      loadSessions: function () {
        attempts += 1
        return Promise.resolve(attempts === 1 ? { ok: false, code: 'failed' } : emptyPage)
      },
      tcAgo: tcAgo,
      tcMergeOf: tcMergeOf,
      tcMergeLabel: tcMergeLabel,
      tcMergeTone: tcMergeTone,
    })
    tree = renderEffect(errorHarness, errorView.HistoryView, historyProps({}))
    await flush()
    tree = renderEffect(errorHarness, errorView.HistoryView, historyProps({}))
    text = JSON.stringify(tree)
    assert.ok(text.includes('"data-history-error":"sessions"'), 'a failed page shows the error state, not an empty list')
    assert.ok(text.includes('historyLoadError'))
    const retryButtons = only(tree, byAction('history-retry'))
    assert.equal(retryButtons.length, 1, 'the error state offers a retry')
    retryButtons[0].props.onClick()
    await flush()
    tree = renderEffect(errorHarness, errorView.HistoryView, historyProps({}))
    assert.ok(JSON.stringify(tree).includes('"data-history-empty":"sessions"'), 'a retry that succeeds replaces the error with the real (empty) answer')
    assert.equal(attempts, 2)
    console.log('PASS  T-243 the history tabs carry their own empty and error states')
  }

  // ── the drawer never polls: no interval, and no request on a re-render ────
  {
    const intervals = []
    const realSetInterval = globalThis.setInterval
    const realSetTimeout = globalThis.setTimeout
    globalThis.setInterval = function (callback, ms) { intervals.push(ms); return 1 }
    try {
      const harness = createEffectHarness()
      const calls = []
      const viewWithTimers = createHistoryView({
        React: harness.React,
        h: h,
        loadSessions: function (options) { calls.push(options); return Promise.resolve(pageOne) },
        tcAgo: tcAgo,
        tcMergeOf: tcMergeOf,
        tcMergeLabel: tcMergeLabel,
        tcMergeTone: tcMergeTone,
      })
      let tree = renderEffect(harness, viewWithTimers.HistoryView, historyProps({}))
      await flush()
      tree = renderEffect(harness, viewWithTimers.HistoryView, historyProps({}))
      only(tree, (node) => node.props !== undefined && node.props.role === 'tab' && node.props['data-history-tab'] === 'archived')[0].props.onClick()
      tree = renderEffect(harness, viewWithTimers.HistoryView, historyProps({}))
      await flush()
      renderEffect(harness, viewWithTimers.HistoryView, historyProps({}))
      assert.deepEqual(intervals, [], 'the history drawer never installs a polling interval')
      assert.equal(calls.length, 1, 'and a re-render never asks the Host again')
      assert.equal(globalThis.setTimeout, realSetTimeout, 'no timer was substituted to read a page')
    } finally {
      globalThis.setInterval = realSetInterval
    }
    console.log('PASS  T-243 the history drawer never polls; only opening and load more read')
  }

  // ── the panel mounts it from the status page and returns there ────────────
  {
    const harness = createHookHarness()
    const historySpy = (props) => ({ type: 'history', props: props })
    const statusSpy = (props) => ({ type: 'status', props: props })
    const detailSpy = (props) => ({ type: 'detail', props: props })
    const boardTasks = [{ id: 'T-77', title: 'archived card', status: 'done', updatedAt: '2026-10-01T00:00:00.000Z' }]
    const panelSnapshot = Object.assign({}, deps.useSnapshot(), {
      tasks: boardTasks,
      archivedCount: 5,
      archiveRange: { from: '2024-01-01T00:00:00Z', to: '2024-02-01T00:00:00Z' },
      scope: {
        panelSession: 'session-1',
        total: 30,
        truncated: true,
        archivedTotal: 4,
        sessionSummaries: [{ sessionId: 'session-aaaa', status: 'live', cards: { owned: 1, active: 1 } }],
      },
    })
    let resets = 0
    const openedSessions = []
    const panel = createTaskCenter(
      Object.assign({}, deps, {
        React: harness.React,
        StatusView: statusSpy,
        HistoryView: historySpy,
        DetailView: detailSpy,
        historyReset: function () { resets += 1 },
        openSessionConversation: function (sessionId) { openedSessions.push(sessionId); return true },
        useSnapshot: () => panelSnapshot,
        panelState: { view: 'status', selectedId: null, doneAllOpen: false, doneAllArchived: false },
      }),
    )
    const findHistory = (tree) => only(tree, (node) => node.type === historySpy)
    const findStatus = (tree) => only(tree, (node) => node.type === statusSpy)
    let tree = renderAt(harness, panel, {})
    assert.equal(findHistory(tree).length, 0, 'the drawer starts closed')
    const firstStatus = findStatus(tree)
    assert.equal(firstStatus.length, 1, 'the status page is the open view')
    assert.equal(typeof firstStatus[0].props.onOpenHistory, 'function', 'the status page has the history entry')
    firstStatus[0].props.onOpenHistory()
    tree = renderAt(harness, panel, {})
    const drawers = findHistory(tree)
    assert.equal(drawers.length, 1, 'the entry mounts the history drawer')
    assert.equal(resets, 1, 'every open resets the drawer cursors')
    assert.equal(drawers[0].props.project, '/repo', 'the drawer reads the board\'s project')
    assert.equal(drawers[0].props.liveSessions.length, 1, 'the drawer receives the live summaries it may join')
    assert.equal(drawers[0].props.onOpenSession('session-aaaa'), true, 'a session row asks the panel to switch conversation')
    assert.deepEqual(openedSessions, ['session-aaaa'], 'the panel uses the host openSession call')
    tree = renderAt(harness, panel, {})
    assert.equal(findHistory(tree).length, 0, 'a successful conversation switch closes the drawer')
    assert.equal(findStatus(tree).length, 1, 'and leaves the human on the status page')
    assert.equal(findStatus(tree)[0].props.snapshot, panelSnapshot, 'the board/active lists behind it are unchanged')

    // An archived card opens the task detail (and the drawer gets out of the way).
    findStatus(tree)[0].props.onOpenHistory()
    tree = renderAt(harness, panel, {})
    findHistory(tree)[0].props.onOpenTask('T-77')
    tree = renderAt(harness, panel, {})
    assert.equal(findHistory(tree).length, 0, 'opening a card closes the drawer')
    const details = only(tree, (node) => node.type === detailSpy)
    assert.equal(details.length, 1, 'the card detail is open')
    assert.equal(details[0].props.task.id, 'T-77', 'the clicked archived card is the one shown')
    console.log('PASS  T-243 the panel opens the history drawer from the status page and returns there')
  }
}
