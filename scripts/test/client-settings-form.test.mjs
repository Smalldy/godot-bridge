// SettingsForm: the sectioned settings-page body (dispatch, retry, decision
// policy and the engine path). T-205 moved the form out of the modal: the page
// owns the title/nav/footer, the form owns the fields, the drafts, the save
// action and the engine config scope.
//
// The tests drive the component with a stub React (no DOM): the module keeps its
// policy drafts in the factory closure and the page footer drives
// SettingsForm.actions.save, so a manual re-render after an onChange behaves
// like a real render. Each block uses its own factory so one block's unsaved
// edit cannot leak into the next.

import assert from 'node:assert/strict'
import { mock } from 'node:test'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import {
  DECISION_EVENT_CATALOG,
  DECISION_MODES,
  DISPATCH_DEFAULTS,
  DISPATCH_LIMITS,
  decisionCatalogView,
  resolveDecisionPolicy,
} from '../../plugin/task-center/schema.mjs'

const require = createRequire(import.meta.url)
const { createEngineSection, engineCopy } = require('../../client/src/views/engine-settings.cjs')
const { createSettingsForm } = require('../../client/src/views/settings-form.cjs')

const HEAD = readFileSync(new URL('../../client/src/00-head.part', import.meta.url), 'utf8') + readFileSync(new URL('../../client/src/views/engine-settings.cjs', import.meta.url), 'utf8')

function h(type, props, ...children) {
  return { type, props: Object.assign({}, props, children.length === 0 ? {} : { children: children.length === 1 ? children[0] : children }) }
}

// Every harness is one form INSTANCE for React.useId(): a new harness means a
// new mounted page, and its drafts must not be shared with a previous one.
let harnessSeq = 0

/** The smallest hook harness that survives manual re-renders (useState only). */
function createHarness() {
  const states = []
  const harness = {
    id: 'form-instance-' + String(++harnessSeq),
    cursor: 0,
    React: {
      useId: function () {
        return harness.id
      },
      useEffect: function () {},
      useRef: function () {
        return { current: null }
      },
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
      useMemo: function (factory) {
        return factory()
      },
      useSyncExternalStore: function (subscribe, read) {
        return read()
      },
    },
  }
  return harness
}

const posts = []
let sendOverride = null
function createStore() {
  return {
    send: async (action, body) => {
      if (typeof sendOverride === 'function') return sendOverride(action, body)
      posts.push({ action: action, body: body })
      return { ok: true, payload: { ok: true } }
    },
  }
}

function newForm(harness) {
  const stub = harness === undefined ? createHarness() : harness
  return {
    harness: stub,
    form: createSettingsForm({ createEngineSection, React: stub.React, h: h, store: createStore() }),
  }
}

// A dictionary-shaped translate: unknown keys fall back to the key (like the
// real t), error keys resolve so the localized failure text is observable.
const t = (key) => (String(key).indexOf('err_') === 0 ? 'ERR:' + key : key)
const defaults = resolveDecisionPolicy({}, {})
const globalView = resolveDecisionPolicy({ 'dev-timeout': { timeoutSeconds: 400 } }, {})
const projectView = resolveDecisionPolicy({ 'dev-timeout': { timeoutSeconds: 400 } }, { 'dev-timeout': { mode: 'notify' } })
const policy = {
  version: 1,
  mode: 'effective',
  // T-284: the server view ships its catalog; the panel renders THAT, without a
  // client copy of the events or options.
  catalog: decisionCatalogView(),
  defaults: defaults,
  global: globalView,
  project: projectView,
  overrides: { global: { 'dev-timeout': { timeoutSeconds: 400 } }, project: { 'dev-timeout': { mode: 'notify' } } },
  storage: { global: 'home', globalPath: '/home/.dsh/godot-bridge/decision-policy.json', projectPath: '/p/.agents/decision-policy.json' },
  guards: { deleteDependencyTreeRequiresWord: true, timeoutNeverDeletes: true },
  errors: [],
}
// T-273: the snapshot's dispatch carries the SERVER's defaults/limits view
// (schema.mjs normaliseDispatch); the form renders from it and must not have a
// number of its own.
const dispatch = {
  maxConcurrent: 3,
  maxAttempts: 2,
  defaultTarget: '',
  defaults: { maxConcurrent: DISPATCH_DEFAULTS.maxConcurrent, maxAttempts: DISPATCH_DEFAULTS.maxAttempts },
  limits: { maxConcurrent: Object.assign({}, DISPATCH_LIMITS.maxConcurrent), maxAttempts: Object.assign({}, DISPATCH_LIMITS.maxAttempts) },
}
const engineScope = {
  calls: [],
  snapshot: { status: 'ready', revision: 1, value: { godotPath: 'C:\\Godot\\godot.exe' }, user: { godotPath: 'C:\\Godot\\godot.exe' }, writable: true },
  getSnapshot: function () {
    return engineScope.snapshot
  },
  subscribe: function () {
    return function () {}
  },
  set: function (field, value) {
    engineScope.calls.push(['set', field, value])
    return Promise.resolve(true)
  },
  unset: function (field) {
    engineScope.calls.push(['unset', field])
    return Promise.resolve(true)
  },
}

function propsFor(extra) {
  return Object.assign({ t: t, dispatch: dispatch, policy: policy, theme: 'dsh', section: 'general', engineScope: engineScope, onThemeChange: function () {} }, extra === undefined ? {} : extra)
}

function walk(node, visit) {
  if (node === null || node === undefined || typeof node !== 'object') return
  visit(node)
  const children = node.props && node.props.children
  if (Array.isArray(children)) children.forEach((child) => walk(child, visit))
  else walk(children, visit)
}

function find(root, predicate) {
  let found = null
  walk(root, (node) => {
    if (found === null && predicate(node)) found = node
  })
  return found
}

function findAll(root, predicate) {
  const found = []
  walk(root, (node) => {
    if (predicate(node)) found.push(node)
  })
  return found
}

function sectionOf(tree, key) {
  return find(tree, (node) => node.props && node.props['data-settings-section'] === key)
}

function rows(tree) {
  const byEvent = new Map()
  walk(tree, (node) => {
    const key = node.props && node.props['data-policy-event']
    if (typeof key !== 'string' || node.type !== 'tr') return
    byEvent.set(key, node)
  })
  return byEvent
}

function fieldOf(row, name) {
  return find(row, (node) => node.props && node.props['data-policy-field'] === name)
}

function fieldByData(tree, name) {
  return find(tree, (node) => node.props && node.props['data-field'] === name)
}

async function flush() {
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
}

// ── the continuous page: section 'all' keeps every theme visible ──────────
const main = newForm()
let tree = main.form(propsFor({ section: 'all' }))
assert.equal(tree.type, 'div')
const treeJson = JSON.stringify(tree)
assert.ok(!treeJson.includes('gbt-overlay'), 'the form no longer draws a modal overlay')
assert.ok(!treeJson.includes('gbt-modal'), 'the form no longer draws the modal shell')
assert.ok(treeJson.includes('"data-settings-sections":"true"'))
const sectionKeys = ['general', 'dispatch', 'retry', 'decisions', 'engine']
const allSections = sectionKeys.map((key) => sectionOf(tree, key))
for (const [index, key] of sectionKeys.entries()) {
  const section = allSections[index]
  assert.ok(section !== null && section !== undefined, key + ' has a section')
  assert.equal(section.type, 'section', key + ' is a real section element')
  assert.equal(section.props.hidden, undefined, key + ' is visible on the continuous page')
  assert.equal(section.props['aria-hidden'], undefined, key + ' is not aria-hidden on the continuous page')
  assert.equal(typeof section.props.id, 'string', key + ' carries a stable id')
  assert.ok(section.props.id.length > key.length, key + ' id is namespaced')
}
assert.equal(new Set(allSections.map((section) => section.props.id)).size, sectionKeys.length, 'the section ids are distinct')
// More than one (indeed all five) visible at once — the page is not tabbed.
const visibleSections = allSections.filter((section) => section.props.hidden !== true)
assert.equal(visibleSections.length, sectionKeys.length, 'first render shows every section at once')
// The historical single-section seam still renders one section without
// unmounting the others (the page itself always passes 'all' now).
const legacy = main.form(propsFor())
assert.equal(sectionOf(legacy, 'general').props.hidden, undefined, 'the single-section seam shows the named section')
assert.equal(sectionOf(legacy, 'decisions').props.hidden, true, 'the other sections stay mounted but hidden')
console.log('PASS  section all renders all five themes at once (continuous page)')

// ── the page-owned archive section is slotted into the reading order ───────
// The page renders 归档 itself (T-242) but it must read 常规→派发→重试→关键
// 决策→归档→Godot 引擎 on the continuous page, so the form interleaves it.
{
  const block = newForm()
  const slot = { type: 'archive-slot-stub', props: { children: 'archive' } }
  function orderOf(view) {
    const container = find(view, (node) => node.props && node.props['data-settings-sections'] === 'true')
    const children = Array.isArray(container.props.children) ? container.props.children : [container.props.children]
    return children
      .filter(function (child) {
        return child !== null && child !== undefined
      })
      .map(function (child) {
        if (child.type === 'archive-slot-stub') return 'archive'
        return child.props && child.props['data-settings-section']
      })
  }
  assert.deepEqual(orderOf(block.form(propsFor({ section: 'all', archiveSlot: slot }))), ['general', 'dispatch', 'retry', 'decisions', 'archive', 'engine'], 'archive sits between decisions and engine')
  assert.deepEqual(orderOf(block.form(propsFor({ section: 'all' }))), ['general', 'dispatch', 'retry', 'decisions', 'engine'], 'no archive slot means no gap')
}
console.log('PASS  the page-owned archive section is slotted between 关键决策 and engine')

// ── every section has a heading, including the engine block ────────────────
{
  const block = newForm()
  const view = block.form(propsFor({ section: 'all' }))
  for (const key of sectionKeys) {
    const section = sectionOf(view, key)
    const head = find(section, (node) => node.props && node.props.className === 'gbt-settingsgrouphead')
    assert.ok(head !== null && head !== undefined, key + ' has a group heading of its own')
  }
  assert.ok(JSON.stringify(sectionOf(view, 'engine')).includes('settingsNavEngine'), 'the engine section heading names the engine')
  const headings = findAll(view, (node) => node.props && node.props.className === 'gbt-settingsgrouphead')
    .map((node) => node.props.children)
  assert.ok(headings.indexOf('settingsNavEngine') >= 0, 'the engine heading is part of the form copy')
}
console.log('PASS  every continuous-page section has its own heading')
// ── every old control is still there ──────────────────────────────────────
const text = JSON.stringify(tree)
assert.ok(text.includes('maxConcurrent'))
assert.ok(text.includes('defaultTargetLabel'))
assert.ok(text.includes('concurrencyHint'))
assert.ok(text.includes('settingsThemeGroup'))
assert.ok(text.includes('settingsRetryGroup'))
assert.ok(!text.includes('maxWorkAgents'))
assert.ok(!text.includes('max-work-agents'))
assert.ok(!text.includes('settingsWorkerGroup'))
assert.ok(!text.includes('settingsCapacity'))
assert.ok(!text.includes('allow-spawn'))
console.log('PASS  dispatch/retry/theme controls kept, no worker-pool fields')

// ── the decision policy editor is present ──────────────────────────────────
assert.ok(text.includes('decisionSettingsTitle'), 'the aligned page title is rendered')
assert.ok(text.includes('decisionScopeGlobal') && text.includes('decisionScopeProject'), 'both scopes are offered')
assert.ok(text.includes('decisionModeLabel') && text.includes('decisionDefaultLabel'), 'the mode/default columns exist')
assert.ok(text.includes('decisionTimeoutLabel') && text.includes('decisionLimitLabel') && text.includes('decisionAutoRecoverLabel'), 'the numeric columns exist')
assert.ok(text.includes('decisionResetAll'), 'reset-all exists')

// T-284: the panel NO LONGER holds an event/option table. The rows are built
// from the server's decisionPolicy.catalog at render time — the SERVER's derived
// rules (fixedMode, noDefault) and the SERVER's stable label keys — so these
// assertions run against the catalog the server actually ships.
assert.equal(main.form.decisionEvents, undefined, 'the component publishes no event mirror')
assert.equal(main.form.decisionEventsSource, undefined, 'the deprecation marker is gone with the mirror')
const formSource = readFileSync(new URL('../../client/src/views/settings-form.cjs', import.meta.url), 'utf8')
assert.ok(!/decisionEvent_[a-z]/.test(formSource), 'the view hard-codes no per-event i18n key')
assert.ok(!/decisionOpt_[a-z]/.test(formSource), 'the view hard-codes no per-option i18n key')
assert.deepEqual(main.form.decisionModes, DECISION_MODES, 'the mode list is the server DECISION_MODES')
const serverCatalog = policy.catalog
assert.ok(Array.isArray(serverCatalog) && serverCatalog.length === DECISION_EVENT_CATALOG.length, 'the fixture carries the real server catalog')
const table = rows(tree)
assert.deepEqual([...table.keys()], serverCatalog.map((entry) => entry.key), 'the rows are exactly the catalog, in order')
assert.ok(table.has('dev-timeout') && table.has('delete') && table.has('review-rounds-exhausted'), 'the named events are rows')
for (const entry of serverCatalog) {
  assert.ok(HEAD.includes(entry.labelKey + ':'), entry.key + ' has an i18n event label')
  for (const option of entry.options) {
    assert.ok(HEAD.includes(option.labelKey + ':'), entry.key + '/' + option.id + ' has an i18n option label')
  }
  // The row header is the catalog's label (the t() key resolves here to the
  // server's aligned copy, since this stub dictionary only knows err_ keys).
  assert.equal(find(table.get(entry.key), (node) => node.type === 'th').props.children, entry.label, entry.key + ' renders its catalog label')
}

// The fixed guards are shown, checked and disabled.
const guards = find(tree, (node) => node.props && node.props['data-policy-guards'] === 'true')
assert.ok(guards !== null && guards !== undefined, 'the fixed guards block is rendered')
const guardInputs = []
walk(guards, (node) => {
  if (node.type === 'input' && node.props && typeof node.props['data-policy-guard'] === 'string') guardInputs.push(node)
})
assert.deepEqual(guardInputs.map((node) => node.props['data-policy-guard']), ['delete-word', 'timeout-no-delete'])
for (const input of guardInputs) {
  assert.equal(input.props.checked, true, 'the guard is checked')
  assert.equal(input.props.disabled, true, 'the guard cannot be turned off')
}

// The delete row's mode is fixed to ask (the server would force it anyway).
const deleteMode = fieldOf(table.get('delete'), 'mode')
assert.equal(deleteMode.props.value, 'ask')
assert.equal(deleteMode.props.disabled, true, 'the delete mode cannot be switched away from ask')
console.log('PASS  decision policy table, scopes and fixed guards are intact')

// ── T-284: a NEW catalog event renders with no client change ───────────────
{
  const synthetic = {
    key: 'future-event',
    kind: 'event',
    label: '未来事件',
    labelKey: 'decisionEvent_future_event',
    fixedMode: null,
    defaults: { mode: 'ask', defaultOption: 'go', timeoutSeconds: 120, limit: null, autoRecover: null },
    options: [
      { id: 'go', label: '继续', labelKey: 'decisionOpt_future_event_go', danger: false, auto: true, noDefault: false },
      { id: 'stop', label: '终止', labelKey: 'decisionOpt_future_event_stop', danger: true, auto: false, noDefault: true },
    ],
  }
  const extended = Object.assign({}, policy, {
    catalog: policy.catalog.concat([synthetic]),
    defaults: Object.assign({}, defaults, { 'future-event': synthetic.defaults }),
    global: Object.assign({}, globalView, { 'future-event': synthetic.defaults }),
    project: Object.assign({}, projectView, { 'future-event': synthetic.defaults }),
  })
  const block = newForm()
  const view = block.form(propsFor({ section: 'decisions', policy: extended }))
  const extendedRows = rows(view)
  assert.deepEqual([...extendedRows.keys()], extended.catalog.map((entry) => entry.key), 'the server-only event is a row, in catalog order')
  const row = extendedRows.get('future-event')
  assert.ok(row !== undefined && row !== null, 'an event the client has never heard of still renders')
  assert.equal(find(row, (node) => node.type === 'th').props.children, '未来事件', 'its label is the server copy (no i18n key exists yet)')
  const select = fieldOf(row, 'default')
  const choices = (Array.isArray(select.props.children) ? select.props.children : [select.props.children]).filter(Boolean)
  assert.deepEqual(choices.map((node) => node.props.value), ['go'], 'the server-derived noDefault hides the destructive option from the default list')
  assert.deepEqual(choices.map((node) => node.props.children), ['继续'], 'the option label comes from the catalog')

  // The catalog is the single source: a resolved row the catalog does not name is
  // never rendered (and never saved) just because the policy view still has it.
  const stale = Object.assign({}, extended, {
    project: Object.assign({}, extended.project, { legacy: { mode: 'ask', defaultOption: 'x', timeoutSeconds: 1, limit: null, autoRecover: null } }),
  })
  const staleView = newForm().form(propsFor({ section: 'decisions', policy: stale }))
  assert.equal(rows(staleView).has('legacy'), false, 'an event the catalog does not name is never fabricated')
}
console.log('PASS  T-284 the settings rows are the server catalog, including a new event')

// ── T-284: an older server with no catalog degrades explicitly ─────────────
{
  const legacy = Object.assign({}, policy)
  delete legacy.catalog
  const block = newForm()
  const view = block.form(propsFor({ section: 'decisions', policy: legacy }))
  assert.equal(rows(view).size, 0, 'no catalog means no event rows')
  const notice = find(view, (node) => node.props && node.props['data-policy-catalog'] === 'unsupported')
  assert.ok(notice !== null && notice !== undefined, 'the page states that the server ships no catalog')
  assert.equal(notice.props.children, 'decisionCatalogUnsupported', 'the statement is localized copy')
  assert.equal(find(view, (node) => node.props && node.props['data-decision-policy-table'] === 'true'), null, 'no fabricated table')
  assert.equal(find(view, (node) => node.props && node.props['data-policy-reset-all'] !== undefined).props.disabled, true, 'the inert reset-all is disabled')
  posts.length = 0
  const outcome = await block.form.actions.save()
  assert.equal(outcome.ok, true, 'the page still saves the settings it does own')
  assert.equal(posts.length, 1, 'no decision policy is posted')
  assert.equal(posts[0].action, 'settings')
  // A null policy (a snapshot from before the view existed) degrades the same way.
  const nullView = block.form(propsFor({ section: 'decisions', policy: null }))
  assert.equal(rows(nullView).size, 0, 'no policy snapshot means no rows')
  assert.ok(find(nullView, (node) => node.props && node.props['data-policy-catalog'] === 'unsupported') !== null, 'the degradation is stated')
}
console.log('PASS  T-284 a server without the decision catalog degrades explicitly')

// ── the values are the scope's resolved policy ─────────────────────────────
assert.equal(fieldOf(table.get('dev-timeout'), 'timeout').props.value, '400', 'the project scope shows the effective timeout')
assert.equal(fieldOf(table.get('dev-timeout'), 'mode').props.value, 'notify', 'the project override mode is shown')
assert.equal(fieldOf(table.get('create'), 'mode').props.value, 'ask', 'an unconfigured event shows the built-in mode')
// A notify event has no deadline (packet §5 "—"): the field is EMPTY, never a fake 120.
assert.equal(fieldOf(table.get('worker-lost'), 'timeout').props.value, '', 'a notify event shows the built-in fallback as empty')
console.log('PASS  the fields show the resolved policy per scope')

// ── saving with no policy edit sends only the dispatch settings ────────────
{
  posts.length = 0
  const pending = main.form.actions.save()
  const outcome = await pending
  assert.equal(outcome.ok, true)
  assert.equal(posts.length, 1, 'an untouched policy is not posted')
  assert.equal(posts[0].action, 'settings')
  assert.equal(posts[0].body.maxConcurrent, 3)
  assert.equal(posts[0].body.maxAttempts, 2)
  assert.equal(posts[0].body.defaultTarget, '')
  assert.equal(Object.hasOwn(posts[0].body, 'maxWorkAgents'), false)
  assert.equal(Object.hasOwn(posts[0].body, 'allowSpawn'), false)
}
console.log('PASS  save sends the dispatch settings (and nothing else)')

// ── the DOM refs are what is written (the page's inputs) ──────────────────
{
  const block = newForm()
  let view = block.form(propsFor({ section: 'dispatch' }))
  const concurrentInput = fieldByData(view, 'max-concurrent')
  const targetInput = fieldByData(view, 'default-target')
  assert.ok(concurrentInput !== null && targetInput !== null, 'the dispatch inputs exist')
  concurrentInput.props.ref.current = { value: '5' }
  targetInput.props.ref.current = { value: ' origin/main ' }
  posts.length = 0
  await block.form.actions.save()
  assert.equal(posts[0].body.maxConcurrent, 5, 'the typed concurrency is saved')
  assert.equal(posts[0].body.defaultTarget, 'origin/main', 'the typed default target is trimmed and saved')
}
console.log('PASS  the inputs the user sees are the values that are written')

// ── T-273: the panel has no dispatch default of its own ───────────────────
// The server owns the number: an older snapshot that omits both the value and
// the defaults must render BLANK (not a client-side 3) and must omit the key
// from the save, so the server keeps whatever it already stored.
{
  const block = newForm()
  const view = block.form(propsFor({ section: 'dispatch', dispatch: { state: 'paused', defaultTarget: '' } }))
  const concurrentInput = fieldByData(view, 'max-concurrent')
  const attemptsInput = fieldByData(view, 'max-attempts')
  assert.equal(concurrentInput.props.defaultValue, '', 'an unknown concurrency is blank, not a client default')
  assert.equal(attemptsInput.props.defaultValue, '', 'an unknown attempt budget is blank, not a client default')
  assert.equal(concurrentInput.props['data-dispatch-unknown'], 'true', 'the blank state is marked for the reader')
  assert.equal(attemptsInput.props['data-dispatch-unknown'], 'true')
  assert.equal(concurrentInput.props.min, undefined, 'without server limits there is no client range')
  assert.equal(attemptsInput.props.max, undefined, 'without server limits there is no client range')
  posts.length = 0
  const outcome = await block.form.actions.save()
  assert.equal(outcome.ok, true, 'an untouched unknown form saves without inventing a number')
  assert.equal(posts.length, 1)
  assert.equal(Object.hasOwn(posts[0].body, 'maxConcurrent'), false, 'the unknown concurrency is omitted')
  assert.equal(Object.hasOwn(posts[0].body, 'maxAttempts'), false, 'the unknown attempt budget is omitted')
  assert.equal(posts[0].body.defaultTarget, '')
}
console.log('PASS  T-273 an unknown dispatch renders blank and is omitted from the save')

// ── T-273: a server-supplied default is the effective value ───────────────
// The server normalises an unset knob to DISPATCH_DEFAULTS before it answers, so
// a default is the value the server would use. The panel renders THAT number —
// never one of its own — and a save writes back exactly what the server said.
{
  const block = newForm()
  const view = block.form(
    propsFor({
      section: 'retry',
      dispatch: { state: 'paused', defaultTarget: '', defaults: { maxAttempts: 7 }, limits: { maxAttempts: { min: 2, max: 9 } } },
    }),
  )
  const attemptsInput = fieldByData(view, 'max-attempts')
  assert.equal(attemptsInput.props.defaultValue, '7', 'the server default is rendered as the effective value')
  assert.equal(attemptsInput.props['data-dispatch-unknown'], undefined, 'a defaulted value is not unknown')
  assert.equal(attemptsInput.props.min, 2, 'the range is the server range')
  assert.equal(attemptsInput.props.max, 9, 'the range is the server range')
  posts.length = 0
  await block.form.actions.save()
  assert.equal(posts[0].body.maxAttempts, 7, 'the number written back is the server default, not a client one')
}
console.log('PASS  T-273 a server-supplied default is rendered and saved as the effective value')

// ── T-273: the bounds are the server's, not a hardcoded 1..8 / 1..10 ───────
{
  const narrow = newForm()
  const view = narrow.form(propsFor({ section: 'dispatch', dispatch: Object.assign({}, dispatch, { limits: { maxConcurrent: { min: 1, max: 4 }, maxAttempts: { min: 1, max: 2 } } }) }))
  fieldByData(view, 'max-concurrent').props.ref.current = { value: '5' }
  posts.length = 0
  let outcome = await narrow.form.actions.save()
  assert.equal(outcome.ok, false, 'a value beyond the SERVER range is refused')
  assert.equal(outcome.error, 'invalidConcurrency')
  assert.equal(posts.length, 0, 'nothing was written')
  fieldByData(view, 'max-concurrent').props.ref.current = { value: '4' }
  fieldByData(view, 'max-attempts').props.ref.current = { value: '3' }
  outcome = await narrow.form.actions.save()
  assert.equal(outcome.ok, false, 'the attempt budget obeys the server range too')
  assert.equal(outcome.error, 'invalidMaxAttempts')
  // With no limits the form cannot pre-check: the value goes to the server,
  // which is the authority.
  const open = newForm()
  const openView = open.form(propsFor({ section: 'dispatch', dispatch: { state: 'paused', maxConcurrent: 3, maxAttempts: 2, defaultTarget: '' } }))
  fieldByData(openView, 'max-concurrent').props.ref.current = { value: '9' }
  posts.length = 0
  outcome = await open.form.actions.save()
  assert.equal(outcome.ok, true, 'without server limits the save is not blocked by a client rule')
  assert.equal(posts[0].body.maxConcurrent, 9, 'the server decides whether 9 is acceptable')
}
console.log('PASS  T-273 dispatch bounds come from the snapshot, not the panel')

// ── T-273: a policy row the host omitted is blank, not a 120s copy ────────
{
  const partial = {
    version: 1,
    mode: 'effective',
    catalog: decisionCatalogView(),
    defaults: Object.assign({}, defaults),
    global: Object.assign({}, globalView),
    project: Object.assign({}, projectView),
    overrides: { global: {}, project: {} },
    storage: null,
    guards: {},
    errors: [],
  }
  delete partial.defaults.reopen
  delete partial.global.reopen
  delete partial.project.reopen
  const block = newForm()
  const view = block.form(propsFor({ section: 'decisions', policy: partial }))
  const timeout = fieldOf(rows(view).get('reopen'), 'timeout')
  assert.equal(timeout.props.value, '', 'an unresolved event shows an empty deadline, never a fabricated 120')
}
console.log('PASS  T-273 an omitted policy row is not filled with a client default')

// ── editing a field is sent as the decisionPolicy patch ────────────────────
{
  const block = newForm()
  let view = block.form(propsFor({ section: 'decisions' }))
  fieldOf(rows(view).get('reopen'), 'mode').props.onChange({ target: { value: 'silent' } })
  // 0 is a real answer deadline (no deadline at all): it is sent as 0, not null.
  fieldOf(rows(view).get('worker-lost'), 'timeout').props.onChange({ target: { value: '0' } })
  view = block.form(propsFor({ section: 'decisions' }))
  assert.equal(fieldOf(rows(view).get('reopen'), 'mode').props.value, 'silent', 'the edit survives a re-render')
  assert.equal(fieldOf(rows(view).get('worker-lost'), 'timeout').props.value, '0', 'an explicit 0 stays distinguishable from the empty fallback')
  posts.length = 0
  const outcome = await block.form.actions.save()
  assert.equal(outcome.ok, true)
  assert.equal(posts.length, 2, 'save saves the dispatch settings and then the policy')
  assert.equal(posts[0].action, 'settings')
  assert.equal(posts[1].action, 'decisionPolicy')
  assert.equal(posts[1].body.scope, 'project')
  assert.deepEqual(posts[1].body.events, { reopen: { mode: 'silent' }, 'worker-lost': { timeoutSeconds: 0 } })
  assert.deepEqual(posts[1].body.reset, [])
}
console.log('PASS  a policy edit is saved as a sparse decisionPolicy patch, page stays open')

// ── reset clears the override in the current scope ────────────────────────
{
  const block = newForm()
  let view = block.form(propsFor({ section: 'decisions' }))
  const resetButton = find(rows(view).get('dev-timeout'), (node) => node.type === 'button' && node.props && node.props['data-policy-reset'] === 'dev-timeout')
  assert.ok(resetButton !== null && resetButton !== undefined, 'the row has a reset button')
  assert.equal(resetButton.props.disabled, false, 'a stored override can be reset')
  resetButton.props.onClick()
  view = block.form(propsFor({ section: 'decisions' }))
  assert.equal(fieldOf(rows(view).get('dev-timeout'), 'timeout').props.value, '400', 'resetting shows what the scope inherits (global 400s)')
  assert.equal(fieldOf(rows(view).get('dev-timeout'), 'mode').props.value, 'ask', 'the project mode inherits the global/built-in ask')
  posts.length = 0
  await block.form.actions.save()
  assert.equal(posts.length, 2)
  assert.equal(posts[1].action, 'decisionPolicy')
  assert.deepEqual(posts[1].body.reset, ['dev-timeout'])
  assert.deepEqual(posts[1].body.events, {}, 'a pure reset sends no patch')
}
console.log('PASS  reset clears the override and sends reset without a patch')

// ── the global scope shows the global default ─────────────────────────────
{
  const block = newForm()
  let view = block.form(propsFor({ section: 'decisions' }))
  const globalTab = find(view, (node) => node.props && node.props['data-policy-scope'] === 'global')
  assert.ok(globalTab !== null && globalTab !== undefined)
  globalTab.props.onClick()
  view = block.form(propsFor({ section: 'decisions' }))
  assert.equal(fieldOf(rows(view).get('dev-timeout'), 'timeout').props.value, '400', 'the global scope shows the global override')
  assert.equal(fieldOf(rows(view).get('dev-timeout'), 'mode').props.value, 'ask', 'the global scope does not see the project override')
  const projectTab = find(view, (node) => node.props && node.props['data-policy-scope'] === 'project')
  projectTab.props.onClick()
  view = block.form(propsFor({ section: 'decisions' }))
  assert.equal(fieldOf(rows(view).get('dev-timeout'), 'mode').props.value, 'notify', 'switching back restores the project scope')
}
console.log('PASS  the decision scope tabs switch the resolved rows')

// ── a validation refusal is returned, not swallowed ───────────────────────
{
  sendOverride = async (action) => ({ ok: action === 'settings', payload: { ok: false, code: 'invalid-policy-option' } })
  const block = newForm()
  let view = block.form(propsFor({ section: 'decisions' }))
  fieldOf(rows(view).get('create'), 'mode').props.onChange({ target: { value: 'notify' } })
  view = block.form(propsFor({ section: 'decisions' }))
  const outcome = await block.form.actions.save()
  sendOverride = null
  assert.equal(outcome.ok, false, 'the refusal is reported to the page')
  assert.ok(outcome.error.indexOf('err_invalid_policy_option') >= 0, 'the refusal code is localized: ' + outcome.error)
}
console.log('PASS  a refused decision policy is surfaced to the page footer')

// ── a project theme is disabled while nothing is bound ────────────────────
{
  posts.length = 0
  const block = newForm()
  const view = block.form(propsFor({ section: 'dispatch', unbound: true }))
  const concurrentInput = fieldByData(view, 'max-concurrent')
  const targetInput = fieldByData(view, 'default-target')
  assert.equal(concurrentInput.props.disabled, true, 'concurrency is disabled without a project')
  assert.equal(targetInput.props.disabled, true, 'default target is disabled without a project')
  const decisionRow = rows(view).get('delete')
  assert.equal(fieldOf(decisionRow, 'mode').props.disabled, true)
  const outcome = await block.form.actions.save()
  assert.equal(outcome.ok, false, 'a project save cannot succeed unbound')
  assert.equal(posts.length, 0, 'nothing was written')
  // T-263: unbound hides nothing — the sections stay readable, their project
  // fields are just disabled.
  const unboundAll = block.form(propsFor({ section: 'all', unbound: true }))
  for (const key of sectionKeys) {
    assert.equal(sectionOf(unboundAll, key).props.hidden, undefined, key + ' stays visible while unbound')
  }
  const themeView = block.form(propsFor({ unbound: true }))
  assert.equal(fieldByData(themeView, 'ui-theme').props.disabled, undefined, 'the browser theme stays editable without a project')
}
console.log('PASS  project-level controls are disabled while nothing is bound')

// ── the engine path still reads and writes the config scope ───────────────
// The engine section is a child component (like in the browser); the stub
// harness has to invoke it so its own hooks are exercised.
function engineElementOf(view) {
  return find(view, (node) => typeof node.type === 'function')
}
{
  const block = newForm()
  const view = block.form(propsFor({ section: 'engine' }))
  const engineElement = engineElementOf(view)
  assert.ok(engineElement !== null && engineElement !== undefined, 'the engine section component is mounted')
  const formStateCount = block.harness.cursor
  block.harness.cursor = formStateCount
  let engineView = engineElement.type(engineElement.props)
  assert.ok(JSON.stringify(engineView).includes('settingsEngineLabel'), 'the engine section is rendered')
  const input = find(engineView, (node) => node.props && node.props['data-settings-engine-input'] === 'true')
  assert.ok(input !== null && input !== undefined, 'the engine path input exists')
  assert.equal(input.props.defaultValue, 'C:\\Godot\\godot.exe', 'the stored value is shown')
  const saveButton = find(engineView, (node) => node.props && node.props['data-settings-engine-save'] === 'true')
  assert.equal(saveButton.props.disabled, true, 'an untouched path is not saved')
  input.props.onInput({})
  block.harness.cursor = formStateCount
  engineView = engineElement.type(engineElement.props)
  const enabled = find(engineView, (node) => node.props && node.props['data-settings-engine-save'] === 'true')
  assert.equal(enabled.props.disabled, false, 'editing enables the engine save')
  // The re-render mounts a fresh (uncontrolled) input: the browser would carry
  // the typed text over, so the test writes it into the current ref.
  const currentInput = find(engineView, (node) => node.props && node.props['data-settings-engine-input'] === 'true')
  currentInput.props.ref.current = { value: 'D:\\Godot\\godot.exe' }
  enabled.props.onClick()
  await flush()
  assert.deepEqual(engineScope.calls[engineScope.calls.length - 1], ['set', 'godotPath', 'D:\\Godot\\godot.exe'], 'the config scope is written')
}
{
  const block = newForm()
  const element = engineElementOf(block.form(propsFor({ section: 'engine' })))
  const view = element.type(element.props)
  const toggle = find(view, (n) => n.props?.['data-update-enabled'] === 'true')
  await toggle.props.onChange({target: {checked: false}})
  assert.deepEqual(engineScope.calls.at(-1), ['set', 'updateNotice', 'off'])
  engineScope.snapshot.value.updateNotice = 'off'
  const second = newForm()
  const next = engineElementOf(second.form(propsFor({ section: 'engine' })))
  const check = find(next.type(next.props), (n) => n.props?.['data-update-check'] === 'true')
  assert.equal(check.props.disabled, true)
  delete engineScope.snapshot.value.updateNotice
}
console.log('PASS  the engine path section reads and writes the config scope')

// Manual checks should recover on the same page, including after timeout.
{
  const harness = createHarness()
  const section = createEngineSection({ React: harness.React, h, version: '1.9.0', updateRepo: 'owner/repo' })
  const render = (locale = 'zh') => {
    harness.cursor = 0
    const view = section({ scope: engineScope, t: key => engineCopy[locale][key] })
    return {
      check: find(view, n => n.props?.['data-update-check'] === 'true').props,
      message: find(view, n => n.props?.role === 'status')?.props.children,
    }
  }
  let respond
  const request = mock.method(globalThis, 'fetch', (...args) => respond(...args))
  mock.timers.enable({ apis: ['setTimeout'] })
  try {
    assert.equal(render().message, undefined)
    engineScope.snapshot.value.updateNotice = 'off'
    await render().check.onClick()
    assert.equal(request.mock.callCount(), 0)
    delete engineScope.snapshot.value.updateNotice
    respond = (_, { signal }) => new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), {once: true})
    })
    const pending = render().check.onClick()
    mock.timers.tick(4999)
    assert.equal(render().check.disabled, true)
    assert.equal(render().message, '正在检查…')
    mock.timers.tick(1)
    await pending
    assert.match(render().message, /超时/)
    assert.match(render('en').message, /timed out/)
    for (const [fetch, zh, en] of [
      [async () => { throw new TypeError('offline') }, /检查网络/, /connection/],
      [async () => new Response('', { status: 503 }), /暂时不可用/, /unavailable/],
      [async () => new Response('bad json'), /无法识别/, /Could not read/],
      [async () => Response.json({version: '1.0.0broken'}), /无法识别/, /Could not read/],
      [async () => Response.json({version: '1.9.0'}), /已是最新版本/, /Up to date/],
      [async () => Response.json({version: '1.10.0'}), /有新版本 1\.10\.0/, /New version 1\.10\.0/],
    ]) {
      respond = fetch
      assert.equal(render().check.disabled, false)
      await render().check.onClick()
      assert.match(render().message, zh)
      assert.match(render('en').message, en)
    }
    assert.equal(request.mock.callCount(), 7)
  } finally {
    delete engineScope.snapshot.value.updateNotice
    mock.timers.reset()
    request.mock.restore()
  }
}
console.log('PASS  manual update checks distinguish network, timeout, service and version errors in both languages and allow retry')

// ── the engine section is honest when the runtime has no config form ──────
{
  const block = newForm()
  const view = block.form(propsFor({ section: 'engine', engineScope: null }))
  const engineElement = engineElementOf(view)
  const engineView = engineElement.type(engineElement.props)
  const unavailable = find(engineView, (node) => node.props && node.props['data-settings-engine'] === 'unavailable')
  assert.ok(unavailable !== null && unavailable !== undefined, 'a missing config service says so')
  assert.ok(JSON.stringify(engineView).includes('settingsEngineUnavailable'))
}
console.log('PASS  the engine section explains a runtime without a config form')

// ── two mounted pages cannot share drafts or DOM ids ──────────────────────
{
  const first = newForm()
  const second = newForm()
  let firstView = first.form(propsFor({ section: 'decisions' }))
  fieldOf(rows(firstView).get('reopen'), 'mode').props.onChange({ target: { value: 'silent' } })
  firstView = first.form(propsFor({ section: 'decisions' }))
  assert.equal(fieldOf(rows(firstView).get('reopen'), 'mode').props.value, 'silent', 'the first page keeps its own draft')
  const secondView = second.form(propsFor({ section: 'decisions' }))
  assert.equal(fieldOf(rows(secondView).get('reopen'), 'mode').props.value, 'ask', 'a second page does not inherit the first page draft')

  function engineInputOf(block) {
    const view = block.form(propsFor({ section: 'engine' }))
    const element = find(view, (node) => typeof node.type === 'function')
    block.harness.cursor = block.harness.cursor
    const engineView = element.type(element.props)
    const input = find(engineView, (node) => node.props && node.props['data-settings-engine-input'] === 'true')
    const label = find(engineView, (node) => node.type === 'label' && node.props && typeof node.props.htmlFor === 'string')
    return { input: input, label: label }
  }
  const firstInput = engineInputOf(first).input
  const secondInput = engineInputOf(second).input
  assert.ok(typeof firstInput.props.id === 'string' && firstInput.props.id.length > 0, 'the engine input has an id')
  assert.notEqual(firstInput.props.id, secondInput.props.id, 'two mounted forms cannot duplicate the engine input id')
  const firstSectionIds = sectionKeys.map((key) => sectionOf(first.form(propsFor({ section: 'all' })), key).props.id)
  const secondSectionIds = sectionKeys.map((key) => sectionOf(second.form(propsFor({ section: 'all' })), key).props.id)
  assert.notEqual(firstSectionIds.join(','), secondSectionIds.join(','), 'two mounted forms cannot duplicate a section anchor id either')
  const labelled = engineInputOf(first)
  assert.equal(labelled.label.props.htmlFor, labelled.input.props.id, 'the label points at this instance\'s input')
}
console.log('PASS  two mounted settings pages keep separate drafts and engine input ids')

// ── theme switching is handed to the owner immediately ────────────────────
{
  const seen = []
  const block = newForm()
  const view = block.form(propsFor({ onThemeChange: (next) => seen.push(next) }))
  const themeSelect = fieldByData(view, 'ui-theme')
  assert.ok(themeSelect !== null && themeSelect !== undefined, 'the theme select exists')
  assert.equal(themeSelect.props.value, 'dsh')
  themeSelect.props.onChange({ target: { value: 'console' } })
  assert.deepEqual(seen, ['console'], 'the theme change is applied at once, not on save')
}
console.log('PASS  the theme select applies immediately through its owner')

// ── the new page copy exists in both locales ──────────────────────────────
for (const key of ['settingsPageTitle', 'settingsNavGeneral', 'settingsNavDispatch', 'settingsNavRetry', 'settingsNavDecisions', 'settingsNavEngine', 'settingsUnbound', 'settingsUnboundHint', 'settingsSaved', 'settingsEngineLabel', 'settingsEngineHint', 'settingsEngineReset', 'decisionCatalogUnsupported']) {
  const matches = [...HEAD.matchAll(new RegExp('^\\s*' + key + ':', 'gm'))]
  assert.equal(matches.length, 2, key + ' is present in both locales')
}
console.log('PASS  the settings page copy exists in zh and en')

console.log('PASS  SettingsForm is the sectioned page body; the page owns the chrome')
