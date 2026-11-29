// SettingsPage: the settings entry as a CONTINUOUS long page (T-205, T-263).
//
// The page owns the title, the fixed left index rail, the independently
// scrolling right column and the save/cancel footer. The task center panel and
// the plugin bundle card mount the SAME component; these tests drive it with a
// stub React and a stub form so the chrome, the scrollspy and the unbound state
// are observable without a DOM.
//
// T-263 turns the rail from a tab strip into a scrollspy index: every section is
// rendered at once (the page tells the form section 'all' and slots the
// page-owned archive section into the reading order), the highlighted item
// follows the scroll position, a click smooth-scrolls to the section, and the
// page opens on initialSection. The scroll container is a fake element here:
// querySelectorAll / getBoundingClientRect / scrollTo / events are the only DOM
// surface the component touches, and IntersectionObserver is faked globally.

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
// T-242: drive the page with the REAL snapshot projection (review round 1).
import { loadClientStateProjection } from './support/client-state.mjs'
// T-273: the archive defaults/bounds are the SERVER's. The test builds the
// snapshot from archive.mjs's own view so a client-side copy would show up as a
// mismatch instead of passing by coincidence.
import { ARCHIVE_DEFAULTS, ARCHIVE_LIMITS, normaliseArchiveSettings } from '../../plugin/task-center/archive.mjs'

const require = createRequire(import.meta.url)
const { createSettingsViews } = require('../../client/src/views/settings-page.cjs')

const HEAD = readFileSync(new URL('../../client/src/00-head.part', import.meta.url), 'utf8')

const t = (key) => key
function h(type, props, ...children) {
  return { type, props: Object.assign({}, props, children.length === 0 ? {} : { children: children.length === 1 ? children[0] : children }) }
}

const SECTION_KEYS = ['general', 'dispatch', 'retry', 'decisions', 'archive', 'engine']

let harnessSeq = 0

/**
 * The smallest hook harness that survives manual re-renders. Hooks are keyed by
 * the component scope the test enters (page / archive / card), like React keys
 * them per mounted component: a page re-render must not allocate new refs, and
 * rendering the page-owned archive component must not reuse the page's slots.
 */
function createHarness(name) {
  const buckets = new Map()
  const harness = {
    id: name === undefined ? 'page-' + String(++harnessSeq) : name,
    scope: 'page',
    React: null,
  }
  function bucket(kind) {
    const key = kind + ':' + harness.scope
    let entry = buckets.get(key)
    if (entry === undefined) {
      entry = { items: [], cursor: 0 }
      buckets.set(key, entry)
    }
    return entry
  }
  function begin(scope) {
    harness.scope = scope
    bucket('state').cursor = 0
    bucket('ref').cursor = 0
  }
  harness.begin = begin
  harness.React = {
    useId: function () {
      return harness.id
    },
    useRef: function (initial) {
      const entry = bucket('ref')
      const index = entry.cursor++
      if (index >= entry.items.length) entry.items.push({ current: initial })
      return entry.items[index]
    },
    useState: function (initial) {
      const entry = bucket('state')
      const index = entry.cursor++
      if (index >= entry.items.length) entry.items.push(typeof initial === 'function' ? initial() : initial)
      return [
        entry.items[index],
        function (next) {
          entry.items[index] = typeof next === 'function' ? next(entry.items[index]) : next
        },
      ]
    },
    useEffect: function (effect) {
      // Effects run where React would run them (after the tree is committed);
      // the component under test only registers listeners and scrolls here.
      return effect()
    },
    useLayoutEffect: function (effect) {
      return effect()
    },
    useReducer: function (reducer, initial) {
      return [initial, function () {}]
    },
    useSyncExternalStore: function (subscribe, read) {
      return read()
    },
  }
  return harness
}

function renderPage(harness, component, props) {
  harness.begin('page')
  const tree = component(props)
  const form = find(tree, (node) => node.type === SettingsForm)
  if (form !== null && form !== undefined) form.type(form.props)
  return tree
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

// ── the fake scroll container ──────────────────────────────────────────────
// It exposes exactly the DOM surface the page uses: the sections in reading
// order, their rects, the container rect/metrics and a recording scrollTo.
function createScrollRoot(keys, initialTops) {
  const nodes = keys.map((key) => {
    const node = {
      key: key,
      top: initialTops === undefined || initialTops[key] === undefined ? 0 : initialTops[key],
      scrollIntoViewCalls: [],
    }
    node.getAttribute = function (name) {
      return name === 'data-settings-section' ? node.key : null
    }
    node.getBoundingClientRect = function () {
      return { top: node.top, bottom: node.top + 200 }
    }
    node.scrollIntoView = function (options) {
      node.scrollIntoViewCalls.push(options)
    }
    return node
  })
  const root = {
    nodes: nodes,
    scrollTop: 0,
    clientHeight: 600,
    scrollHeight: 3600,
    scrollToCalls: [],
    scrollListeners: [],
    querySelectorAll: function () {
      return nodes
    },
    querySelector: function (selector) {
      const match = /\[data-settings-section="([^"]+)"\]/.exec(String(selector))
      if (match === null) return null
      for (const node of nodes) if (node.key === match[1]) return node
      return null
    },
    getBoundingClientRect: function () {
      return { top: 0, bottom: 600 }
    },
    addEventListener: function (type, listener) {
      if (type === 'scroll') root.scrollListeners.push(listener)
    },
    removeEventListener: function (type, listener) {
      if (type !== 'scroll') return
      root.scrollListeners = root.scrollListeners.filter((entry) => entry !== listener)
    },
    scrollTo: function (options) {
      root.scrollToCalls.push(options)
    },
    node: function (key) {
      for (const node of nodes) if (node.key === key) return node
      return null
    },
    latestScroll: function () {
      return root.scrollListeners[root.scrollListeners.length - 1]
    },
  }
  return root
}

class FakeIntersectionObserver {
  constructor(callback, options) {
    this.callback = callback
    this.options = options
    this.targets = []
    this.disconnected = false
    FakeIntersectionObserver.instances.push(this)
  }

  observe(target) {
    this.targets.push(target)
  }

  disconnect() {
    this.disconnected = true
  }

  static reset() {
    FakeIntersectionObserver.instances = []
  }

  static latest() {
    return FakeIntersectionObserver.instances[FakeIntersectionObserver.instances.length - 1]
  }
}
FakeIntersectionObserver.instances = []
globalThis.IntersectionObserver = FakeIntersectionObserver

const posts = []
const store = {
  send: async (action, body) => {
    posts.push({ action: action, body: body })
    return { ok: true, payload: { ok: true } }
  },
}

const dispatch = { state: 'paused', maxConcurrent: 3, maxAttempts: 2, defaultTarget: '' }
const policy = { version: 1, mode: 'effective', defaults: {}, global: {}, project: {}, overrides: { global: {}, project: {} }, storage: null, guards: {}, errors: [] }
const boundSnapshot = { project: '/repo', dispatch: dispatch, decisionPolicy: policy }
const scope = {
  snapshot: { status: 'ready', revision: 1, value: { godotPath: 'C:\\Godot\\godot.exe' }, user: {}, writable: true },
  getSnapshot: function () {
    return scope.snapshot
  },
  subscribe: function () {
    return function () {}
  },
  set: function () {
    return Promise.resolve(true)
  },
  unset: function () {
    return Promise.resolve(true)
  },
}

let saveOutcome = { ok: true }
let saveCalls = 0
let closed = 0
const themeCalls = []
// The real form publishes its save into the page-owned actions object on every
// render; the stub does the same so the footer wiring is exercised for real.
function stubSave() {
  saveCalls += 1
  return Promise.resolve(saveOutcome)
}
function onThemeChange(next) {
  themeCalls.push(next)
}
function onClose() {
  closed += 1
}
const SettingsForm = (props) => {
  props.actions.save = stubSave
  return { type: 'settings-form-stub', props: props }
}

function pageProps(extra) {
  return Object.assign(
    {
      t: t,
      mode: 'panel',
      snapshot: boundSnapshot,
      store: store,
      theme: 'dsh',
      onThemeChange: onThemeChange,
      onClose: onClose,
      engineScope: scope,
    },
    extra === undefined ? {} : extra,
  )
}

function newViews(harness) {
  return createSettingsViews({ React: harness.React, h: h, SettingsForm: SettingsForm })
}

/** Render once (the ref is still empty), attach the fake root, render again. */
function mount(harness, views, props, keys, tops) {
  const root = createScrollRoot(keys === undefined ? SECTION_KEYS : keys, tops)
  let tree = renderPage(harness, views.SettingsPage, props)
  const scroll = find(tree, (node) => node.props && node.props['data-settings-scroll'] === 'true')
  assert.ok(scroll !== null && scroll !== undefined, 'the page renders its scroll container')
  assert.ok(scroll.props.ref !== undefined && scroll.props.ref !== null, 'the scroll container is refed for the scrollspy')
  scroll.props.ref.current = root
  tree = renderPage(harness, views.SettingsPage, props)
  return { root: root, tree: tree }
}

function activeOf(tree) {
  return tree.props['data-settings-active']
}

function navOf(tree, key) {
  return findAll(tree, (node) => node.type === 'button' && node.props && node.props['data-settings-nav'] === key)[0]
}

function archiveElementOf(tree) {
  const form = find(tree, (node) => node.type === SettingsForm)
  return form !== null && form !== undefined && form.props !== undefined ? form.props.archiveSlot : null
}

// ── the entry is a continuous page, never a modal or a tab pane ────────────
{
  const harness = createHarness()
  const views = newViews(harness)
  const tree = renderPage(harness, views.SettingsPage, pageProps())
  assert.equal(tree.type, 'div')
  assert.equal(tree.props['data-settings-page'], 'true')
  assert.equal(tree.props['data-settings-mode'], 'panel')
  const pageJson = JSON.stringify(tree)
  assert.ok(!pageJson.includes('gbt-overlay'), 'the settings page must not draw a modal overlay')
  assert.ok(!pageJson.includes('gbt-modal'), 'the settings page must not draw the modal shell')
  assert.equal(tree.props['data-settings-bound'], 'true')
  const title = find(tree, (node) => node.props && node.props['data-settings-title'] === 'true')
  assert.ok(title !== null && title !== undefined, 'the page has a title')
  assert.equal(title.type, 'h1')
  assert.equal(title.props.children, 'settingsPageTitle')
  assert.ok(HEAD.includes("settingsPageTitle: '设置'"), 'the zh page title is 设置')
  assert.ok(HEAD.includes("settingsPageTitle: 'Settings'"), 'the en page title is Settings')
  assert.ok(pageJson.includes('/repo'), 'a bound page names its project')
  assert.ok(pageJson.includes('data-action'), 'an in-panel page offers a back/cancel control')
  console.log('PASS  the settings entry renders one continuous page, not a modal or tabs')
}

// ── every section is rendered at once, in reading order ───────────────────
{
  const harness = createHarness()
  const views = newViews(harness)
  const tree = renderPage(harness, views.SettingsPage, pageProps({ initialSection: undefined }))
  const form = find(tree, (node) => node.type === SettingsForm)
  assert.ok(form !== null && form !== undefined, 'the page mounts the settings form')
  assert.equal(form.props.section, 'all', "the page tells the form to render every section ('all')")
  assert.equal(form.props.unbound, false)
  assert.equal(form.props.engineScope, scope, 'the engine path keeps the config scope')
  assert.equal(form.props.dispatch, dispatch)
  assert.equal(form.props.policy, policy)
  assert.equal(form.props.onThemeChange, onThemeChange, 'theme changes reach the page owner')
  // The scroll container holds the form directly (no hidden form host).
  const scroll = find(tree, (node) => node.props && node.props['data-settings-scroll'] === 'true')
  assert.equal(scroll.props.children.type, SettingsForm, 'the continuous form is the scroll container content')
  assert.equal(JSON.stringify(tree).includes('data-settings-formhost'), false, 'the old form-host wrapper is gone')
  // The page-owned archive section is handed to the form and stays visible.
  const archive = archiveElementOf(tree)
  assert.ok(archive !== null && archive !== undefined, 'the page mounts the archive section')
  assert.equal(archive.props.hidden, undefined, 'the archive section is never hidden')
  assert.equal(archive.props.disabled, false, 'the archive section is editable while a project is bound')
  assert.equal(typeof archive.props.sectionId, 'string', 'the archive section carries a stable id')
  console.log('PASS  section all + the page-owned archive section: one continuous document')
}

// ── the left rail is an index over that document ──────────────────────────
{
  const harness = createHarness()
  const views = newViews(harness)
  const tree = renderPage(harness, views.SettingsPage, pageProps())
  const navItems = findAll(tree, (node) => node.type === 'button' && node.props && typeof node.props['data-settings-nav'] === 'string')
  assert.deepEqual(navItems.map((node) => node.props['data-settings-nav']), SECTION_KEYS, 'the rail lists the six sections in reading order')
  assert.deepEqual(navItems.map((node) => node.props.children), ['settingsNavGeneral', 'settingsNavDispatch', 'settingsNavRetry', 'settingsNavDecisions', 'settingsNavArchive', 'settingsNavEngine'])
  const nav = find(tree, (node) => node.props && node.props['data-settings-nav'] === 'true')
  assert.ok(nav !== null && nav !== undefined, 'the nav landmark exists')
  assert.equal(nav.type, 'nav')
  assert.equal(nav.props['aria-label'], 'settingsNavLabel')
  assert.equal(navItems[0].props['data-active'], 'true', 'general is the initial location')
  assert.equal(navItems[0].props['aria-current'], 'location', 'the current item is a location, not a page')
  assert.equal(navItems[3].props['data-active'], 'false')
  // The rail is fixed width 200px and the right column scrolls on its own.
  assert.ok(HEAD.includes('.gbt-settingsnav{display:flex;flex-direction:column;gap:2px;flex:0 0 200px;width:200px'), 'the rail is a 200px fixed column')
  const scroll = find(tree, (node) => node.props && node.props['data-settings-scroll'] === 'true')
  assert.equal(scroll.props.className, 'gbt-settingsscroll')
  assert.ok(HEAD.includes('.gbt-settingsscroll{flex:1;min-height:0;overflow:auto;padding:16px 20px 20px;scroll-padding-top:16px'), 'the right column scrolls independently')
  console.log('PASS  the left rail indexes the continuous page (aria-current=location)')
}

// ── the scrollspy: observer entries move the highlight ───────────────────
{
  FakeIntersectionObserver.reset()
  const harness = createHarness()
  const views = newViews(harness)
  const mounted = mount(harness, views, pageProps())
  const observer = FakeIntersectionObserver.latest()
  assert.ok(observer !== null && observer !== undefined, 'the page creates an IntersectionObserver')
  assert.equal(observer.options.root, mounted.root, 'the observer watches the settings scroll container')
  assert.equal(observer.options.rootMargin, '-24px 0px -574px 0px', 'the observed band sits on the reading line (sticky header offset)')
  assert.deepEqual(observer.targets.map((node) => node.key), SECTION_KEYS, 'every section is observed in reading order')
  assert.equal(activeOf(mounted.tree), 'general', 'the page starts at the top')
  // The observer says the reader reached 关键决策.
  observer.callback([
    { target: mounted.root.node('general'), isIntersecting: false },
    { target: mounted.root.node('retry'), isIntersecting: false },
    { target: mounted.root.node('decisions'), isIntersecting: true },
  ])
  const updated = renderPage(harness, views.SettingsPage, pageProps())
  assert.equal(activeOf(updated), 'decisions', 'a section entering the reading band becomes the active index item')
  assert.equal(navOf(updated, 'decisions').props['data-active'], 'true')
  assert.equal(navOf(updated, 'decisions').props['aria-current'], 'location')
  assert.equal(navOf(updated, 'general').props['data-active'], 'false')
  // The no-observer fallback measures the live layout on scroll.
  const savedObserver = globalThis.IntersectionObserver
  globalThis.IntersectionObserver = undefined
  try {
    const fallbackHarness = createHarness()
    const fallbackViews = newViews(fallbackHarness)
    const fallback = mount(fallbackHarness, fallbackViews, pageProps(), SECTION_KEYS, { general: -700, dispatch: -400, retry: -200, decisions: 8, archive: 900, engine: 1600 })
    const scrollHandler = fallback.root.latestScroll()
    assert.equal(typeof scrollHandler, 'function', 'without IntersectionObserver the page listens to scroll')
    scrollHandler()
    const fallbackTree = renderPage(fallbackHarness, fallbackViews.SettingsPage, pageProps())
    assert.equal(activeOf(fallbackTree), 'decisions', 'the fallback highlights the section under the reading line')
  } finally {
    globalThis.IntersectionObserver = savedObserver
  }
  console.log('PASS  observer entries (and the scroll fallback) update the highlighted section')
}

// ── clicking an item scrolls the container, then holds the observer ─────
{
  FakeIntersectionObserver.reset()
  const harness = createHarness()
  const views = newViews(harness)
  const mounted = mount(harness, views, pageProps())
  const decisions = mounted.root.node('decisions')
  decisions.top = 1204
  const expectedTop = mounted.root.scrollTop + decisions.top - 16
  navOf(mounted.tree, 'decisions').props.onClick()
  assert.equal(activeOf(renderPage(harness, views.SettingsPage, pageProps())), 'decisions', 'a click marks the item at once')
  assert.deepEqual(mounted.root.scrollToCalls[mounted.root.scrollToCalls.length - 1], { top: expectedTop, behavior: 'smooth' }, 'the click smooth-scrolls the container to the section')
  // While the smooth scroll is in flight the observer must not bounce the
  // highlight through the sections it passes.
  const observer = FakeIntersectionObserver.latest()
  observer.callback([{ target: mounted.root.node('archive'), isIntersecting: true }])
  assert.equal(activeOf(renderPage(harness, views.SettingsPage, pageProps())), 'decisions', 'the observer stays quiet while the click scroll is in flight')
  // The target arrives: the lock is released immediately, not by a timer.
  observer.callback([{ target: mounted.root.node('decisions'), isIntersecting: true }])
  assert.equal(activeOf(renderPage(harness, views.SettingsPage, pageProps())), 'decisions', 'the arrived target keeps the highlight')
  observer.callback([{ target: mounted.root.node('decisions'), isIntersecting: false }])
  assert.equal(activeOf(renderPage(harness, views.SettingsPage, pageProps())), 'archive', 'after arrival the scroll position wins at once (no wait)')
  // A target that never arrives is released by the deadline: the reader may
  // have scrolled somewhere else during the animation.
  navOf(renderPage(harness, views.SettingsPage, pageProps()), 'decisions').props.onClick()
  observer.callback([{ target: mounted.root.node('archive'), isIntersecting: false }, { target: mounted.root.node('engine'), isIntersecting: true }])
  assert.equal(activeOf(renderPage(harness, views.SettingsPage, pageProps())), 'decisions', 'an unarrived target still holds the highlight')
  await new Promise((resolve) => setTimeout(resolve, views.settingsScroll.SCROLL_LOCK_MS + 80))
  observer.callback([{ target: mounted.root.node('engine'), isIntersecting: false }, { target: mounted.root.node('archive'), isIntersecting: true }])
  assert.equal(activeOf(renderPage(harness, views.SettingsPage, pageProps())), 'archive', 'the deadline releases an unarrived target')
  console.log('PASS  a rail click smooth-scrolls to the section and holds the observer until it arrives')
}

// ── initialSection: the page opens where it was asked to ─────────────────
{
  FakeIntersectionObserver.reset()
  const harness = createHarness()
  const views = newViews(harness)
  const tops = { general: 16, dispatch: 320, retry: 700, decisions: 1000, archive: 2000, engine: 2500 }
  const mounted = mount(harness, views, pageProps({ initialSection: 'engine' }), SECTION_KEYS, tops)
  assert.equal(activeOf(mounted.tree), 'engine', 'the initial section is marked')
  const engine = mounted.root.node('engine')
  const initialCalls = mounted.root.scrollToCalls.filter((call) => call && call.behavior === 'auto')
  assert.deepEqual(initialCalls[0], { top: engine.top - 16, behavior: 'auto' }, 'entering the page scrolls straight to initialSection')
  assert.deepEqual(engine.scrollIntoViewCalls, [], 'the container is scrolled, not the outer page')
  // The one-shot latch: a later render must not yank the reader back.
  renderPage(harness, views.SettingsPage, pageProps({ initialSection: 'engine' }))
  const after = mounted.root.scrollToCalls.filter((call) => call && call.behavior === 'auto')
  assert.equal(after.length, initialCalls.length, 'initialSection is applied once, not on every render')
  // The panel default is still general (the top of the page).
  const panelHarness = createHarness()
  const panelViews = newViews(panelHarness)
  const panel = mount(panelHarness, panelViews, pageProps())
  assert.equal(activeOf(panel.tree), 'general')
  assert.deepEqual(panel.root.scrollToCalls[0], { top: 0, behavior: 'auto' }, 'the panel opens at the top')
  console.log('PASS  initialSection opens the card on the engine section and does not re-scroll')
}

// ── the footer holds save and cancel ─────────────────────────────────────
{
  const harness = createHarness()
  const views = newViews(harness)
  const tree = renderPage(harness, views.SettingsPage, pageProps())
  const footer = find(tree, (node) => node.props && node.props['data-settings-footer'] === 'true')
  assert.ok(footer !== null && footer !== undefined, 'the page has a footer')
  assert.equal(footer.type, 'footer')
  const saveButton = find(tree, (node) => node.props && node.props['data-settings-save'] === 'true')
  const cancelButton = find(tree, (node) => node.props && node.props['data-settings-cancel'] === 'true')
  assert.ok(saveButton !== null && saveButton !== undefined, 'save lives in the page footer')
  assert.ok(cancelButton !== null && cancelButton !== undefined, 'cancel lives in the page footer')
  assert.equal(saveButton.props.children, 'apply', 'the existing save copy is kept')
  assert.equal(cancelButton.props.children, 'cancel')
  saveOutcome = { ok: true }
  saveCalls = 0
  saveButton.props.onClick()
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(saveCalls, 1, 'the footer drives the form save')
  let afterSave = renderPage(harness, views.SettingsPage, pageProps())
  const status = find(afterSave, (node) => node.props && typeof node.props['data-settings-status'] === 'string')
  assert.ok(status !== null && status !== undefined)
  assert.equal(status.props['data-settings-status'], 'saved', 'a successful save says so')
  assert.equal(status.props.children, 'settingsSaved')
  assert.equal(closed, 0, 'saving does not close the page')
  cancelButton.props.onClick()
  assert.equal(closed, 1, 'cancel closes the page')
  saveOutcome = { ok: false, error: 'ERR:invalid_concurrency' }
  saveCalls = 0
  saveButton.props.onClick()
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(saveCalls, 1)
  afterSave = renderPage(harness, views.SettingsPage, pageProps())
  const failed = find(afterSave, (node) => node.props && node.props['data-settings-status'] === 'error')
  assert.ok(failed !== null && failed !== undefined, 'a refused save is shown')
  assert.equal(failed.props.children, 'ERR:invalid_concurrency')
  console.log('PASS  save/cancel live in the footer; save reports, cancel leaves')
}

// ── an unbound session disables the project sections but shows them ──────
{
  const unboundHarness = createHarness()
  const unboundViews = newViews(unboundHarness)
  const unboundSnapshot = { project: null, lastProject: '/repo-last-active', dispatch: dispatch, decisionPolicy: null }
  const unbound = mount(unboundHarness, unboundViews, pageProps({ snapshot: unboundSnapshot }))
  const tree = unbound.tree
  const unboundJson = JSON.stringify(tree)
  assert.equal(tree.props['data-settings-bound'], 'false')
  assert.ok(!unboundJson.includes('/repo-last-active'), 'the page never falls back to a last-active project')
  const banner = find(tree, (node) => node.props && node.props['data-settings-unbound'] === 'true')
  assert.ok(banner !== null && banner !== undefined, 'the unbound state is shown')
  assert.ok(unboundJson.includes('settingsUnboundHint'))
  const unboundNav = findAll(tree, (node) => node.type === 'button' && node.props && typeof node.props['data-settings-nav'] === 'string')
  assert.equal(unboundNav[0].props.disabled, false, 'the browser theme stays available')
  assert.equal(unboundNav[5].props.disabled, false, 'the engine path stays available')
  for (const index of [1, 2, 3, 4]) assert.equal(unboundNav[index].props.disabled, true, 'a project section is disabled without a project')
  const unboundSave = find(tree, (node) => node.props && node.props['data-settings-save'] === 'true')
  assert.equal(unboundSave.props.disabled, true, 'a project save is disabled without a project')
  // Nothing is hidden while unbound: the sections stay readable, just disabled.
  const form = find(tree, (node) => node.type === SettingsForm)
  assert.equal(form.props.section, 'all', 'the unbound page is still the continuous page')
  assert.equal(form.props.unbound, true)
  const archive = archiveElementOf(tree)
  assert.equal(archive.props.disabled, true, 'the page-owned archive knobs are disabled without a project')
  unboundHarness.begin('archive')
  const archiveSection = archive.type(archive.props)
  assert.equal(archiveSection.type, 'section')
  assert.equal(archiveSection.props['data-settings-section'], 'archive')
  assert.equal(archiveSection.props.hidden, undefined, 'the archive section stays visible while unbound')
  const archiveInputs = findAll(archiveSection, (node) => node.type === 'input' && node.props && node.props['data-archive-input'] !== undefined)
  assert.equal(archiveInputs.length, 4)
  for (const input of archiveInputs) assert.equal(input.props.disabled, true, 'archive field ' + input.props['data-archive-input'] + ' is disabled while unbound')
  // An unbound click on a disabled project item moves neither the highlight nor
  // the scroll container.
  const scrollCallsBefore = unbound.root.scrollToCalls.length
  unboundNav[3].props.onClick()
  assert.equal(activeOf(renderPage(unboundHarness, unboundViews.SettingsPage, pageProps({ snapshot: unboundSnapshot }))), 'general', 'a disabled rail item cannot take the reader anywhere')
  assert.equal(unbound.root.scrollToCalls.length, scrollCallsBefore, 'a disabled rail item does not scroll')
  // The scrollspy may still mark a disabled section as the current location; it
  // simply cannot be clicked.
  FakeIntersectionObserver.latest().callback([{ target: unbound.root.node('dispatch'), isIntersecting: true }])
  const located = renderPage(unboundHarness, unboundViews.SettingsPage, pageProps({ snapshot: unboundSnapshot }))
  assert.equal(activeOf(located), 'dispatch', 'the scrollspy still says where the reader is')
  assert.equal(navOf(located, 'dispatch').props.disabled, true, 'the item is still not clickable')
  assert.equal(navOf(located, 'dispatch').props['aria-current'], 'location')
  saveCalls = 0
  unboundSave.props.onClick()
  assert.equal(saveCalls, 0, 'an unbound save never reaches the host')
  const unboundStatus = renderPage(unboundHarness, unboundViews.SettingsPage, pageProps({ snapshot: unboundSnapshot }))
  const refusal = find(unboundStatus, (node) => node.props && node.props['data-settings-status'] === 'error')
  assert.ok(refusal !== null && refusal !== undefined, 'the refusal is explained')
  assert.equal(refusal.props.children, 'settingsUnboundHint')
  console.log('PASS  unbound: banner, disabled project items and archive fields, sections still visible')
}

// ── the plugin bundle card mounts the SAME page (card mode) ───────────────
{
  let loads = 0
  const cardSnapshot = { project: '/repo', dispatch: dispatch, decisionPolicy: policy }
  const cardStore = {
    getSnapshot: function () {
      return cardSnapshot
    },
    subscribe: function () {
      return function () {}
    },
    load: async function () {
      loads += 1
    },
  }
  const locale = {
    subscribe: function () {
      return function () {}
    },
    bind: function (ns) {
      return function (key) {
        return ns + ':' + key
      }
    },
  }
  const cardHarness = createHarness('card-instance')
  cardHarness.begin('card')
  const cardViews = createSettingsViews({ React: cardHarness.React, h: h, SettingsForm: SettingsForm })
  const SettingsCard = cardViews.createSettingsCard({ store: cardStore, engineScope: scope, locale: locale, ns: 'tc' })
  const card = SettingsCard({})
  assert.equal(card.type, cardViews.SettingsPage, 'the card renders the same page component')
  assert.equal(card.props.mode, 'card')
  assert.equal(card.props.snapshot, cardSnapshot, 'the card reads the shared task store')
  assert.equal(card.props.store, cardStore)
  assert.equal(card.props.engineScope, scope, 'the card supplies the config scope')
  assert.equal(card.props.t('settingsPageTitle'), 'tc:settingsPageTitle', 'the card speaks the task center locale')
  assert.equal(loads, 1, 'opening the card asks the store for the current project')
  assert.equal(card.props.initialSection, 'engine', 'the card opens on the engine path its bundle has always configured')
}
console.log('PASS  plugins.bundle.config mounts the shared settings page in card mode')

// ── 40-tail wires that card into the slot (source AND shipped bundle) ─────
{
  const TAIL = readFileSync(new URL('../../client/src/40-tail.part', import.meta.url), 'utf8')
  const bundle = readFileSync(new URL('../../client/client.js', import.meta.url), 'utf8')
  assert.ok(/const SettingsCard = views\.createSettingsCard\(/.test(TAIL), 'the tail builds the card from the shared view')
  assert.ok(
    /ctx\.slots\.register\(\s*\{\s*name: 'plugins\.bundle\.config'[\s\S]*?\},\s*SettingsCard\s*,?\s*\)/.test(TAIL),
    'the slot receives that exact card component',
  )
  assert.ok(TAIL.includes('locale: TC_NS'), 'the card declares the registered task-center locale')
  assert.ok(!TAIL.includes('LOCALE_NS'), 'the dead standalone-form namespace is gone from the tail')
  assert.ok(TAIL.includes('views.createSettingsCard({ store: store, engineScope: scope, locale: ctx.locale, ns: TC_NS })'), 'the card is built over the shared store, config scope and locale')
  assert.ok(bundle.includes('const SettingsCard = views.createSettingsCard('), 'the bundle keeps the card factory wiring')
  assert.ok(bundle.includes("name: 'plugins.bundle.config'"), 'the bundle registers the bundle config slot')
  assert.ok(bundle.includes('views.createSettingsCard({ store: store, engineScope: scope, locale: ctx.locale, ns: TC_NS })'), 'the shipped bundle wires the same store/scope/locale into the card')
  assert.ok(!bundle.includes('godot-bridge-field'), 'the removed engine-form CSS is gone from the bundle')
  assert.ok(!bundle.includes('buildEngineForm'), 'the removed engine-form JSDoc is gone from the bundle')
  assert.ok(!bundle.includes("const FIELD = 'godotPath'"), 'the removed config-field constant is gone from the bundle')
  assert.ok(!bundle.includes("const LOCALE_NS = 'godotBridge'"), 'the removed standalone-form locale namespace is gone from the bundle')
  // T-263: the shipped bundle is rebuilt from the parts, scrollspy included.
  assert.ok(bundle.includes('IntersectionObserver'), 'the shipped bundle carries the scrollspy observer')
  assert.ok(bundle.includes('data-settings-scroll'), 'the shipped bundle keeps the scroll container contract')
  assert.ok(bundle.includes('archiveSlot'), 'the shipped bundle slots the page-owned archive section into the form')
}
console.log('PASS  40-tail + the shipped bundle wire plugins.bundle.config to the shared page')

// ── narrow screens keep the index as a top row over the continuous page ──
{
  const folded = HEAD.indexOf('@media (max-width:900px){.gbt-settingsbody{flex-direction:column}')
  assert.ok(folded >= 0, 'there is a narrow layout rule for the settings page')
  const rule = HEAD.slice(folded, folded + 460)
  assert.ok(rule.includes('.gbt-settingsnav{flex-direction:row'), 'the left rail becomes a horizontal index row')
  assert.ok(rule.includes('overflow-x:auto'), 'the folded index row scrolls horizontally')
  assert.ok(rule.includes('border-bottom'), 'the folded row keeps the separation line')
  assert.ok(rule.includes('.gbt-settingssection{padding:12px 0;scroll-margin-top:12px}'), 'the continuous sections tighten on narrow screens')
  // The continuous page: all sections visible, separated by one hairline.
  assert.ok(HEAD.includes('.gbt-settingssections{display:flex;flex-direction:column;width:100%;max-width:880px'), 'the right content is capped near 880px')
  assert.ok(HEAD.includes('.gbt-settingssection{display:flex;flex-direction:column;gap:12px;min-width:0;padding:14px 0;scroll-margin-top:16px}'), 'sections share one vertical rhythm')
  assert.ok(HEAD.includes('.gbt-settingssection + .gbt-settingssection{border-top:0.5px solid var(--dsw-alias-border-l4)}'), 'adjacent sections are separated by a hairline')
  assert.ok(HEAD.includes('.gbt-settingssection:first-child{padding-top:0}'), 'the first section does not add a leading gap')
  assert.ok(HEAD.includes('.gbt-settingssection[hidden]{display:none}'), 'the single-section seam still hides cleanly')
  // The footer save is project-scoped and says so: it does not include the
  // engine path staged in the engine section (a config-scope value).
  assert.ok(HEAD.includes("settingsSaved: '已保存派发、决策与归档设置'"), 'the zh saved copy names the project scope')
  assert.ok(HEAD.includes("settingsSaved: 'Saved dispatch, decision and archive settings'"), 'the en saved copy names the project scope')
}
console.log('PASS  a narrow viewport keeps the index row above the continuous page')

// ── the scrollspy primitives themselves ──────────────────────────────────
{
  const views = createSettingsViews({ React: createHarness().React, h: h, SettingsForm: SettingsForm })
  const spy = views.settingsScroll
  assert.equal(spy.SPY_TOP_OFFSET, 24)
  assert.equal(spy.SCROLL_INSET, 16)
  assert.ok(spy.SCROLL_LOCK_MS >= 300 && spy.SCROLL_LOCK_MS <= 900, 'the click lock is short but covers a smooth scroll')
  const keys = ['a', 'b', 'c']
  const nodes = keys.map((key) => ({
    key: key,
    top: 0,
    getAttribute: function (name) {
      return name === 'data-settings-section' ? key : null
    },
    getBoundingClientRect: function () {
      return { top: this.top }
    },
  }))
  assert.equal(spy.sectionKeyOf(nodes[1]), 'b')
  assert.equal(spy.sectionKeyOf(null), null)
  const root = {
    scrollTop: 0,
    clientHeight: 500,
    scrollHeight: 2000,
    getBoundingClientRect: function () {
      return { top: 0 }
    },
    querySelectorAll: function () {
      return nodes
    },
    scrollTo: function () {},
  }
  nodes[0].top = -900
  nodes[1].top = -100
  nodes[2].top = 600
  assert.equal(spy.activeSectionOf(root, nodes, keys), 'b', 'the last section whose top passed the reading line is active')
  nodes[0].top = 10
  nodes[1].top = 300
  nodes[2].top = 600
  assert.equal(spy.activeSectionOf(root, nodes, keys), 'a', 'the first section owns the line at the top')
  root.scrollTop = 1500
  assert.equal(spy.atBottomOf(root), true, 'the bottom is detected')
  assert.equal(spy.activeSectionOf(root, nodes, keys), 'c', 'at the bottom the last section is the one being read')
  root.scrollTop = 0
  root.scrollHeight = 500
  assert.equal(spy.atBottomOf(root), false, 'a page that fits has no meaningful bottom')
  // scrollToSection uses the container, not the outer page.
  root.scrollHeight = 2000
  nodes[2].top = 800
  nodes[2].scrollIntoView = function (options) {
    nodes[2].called = options
  }
  const scrolled = []
  root.scrollTo = function (options) {
    scrolled.push(options)
  }
  assert.equal(spy.scrollToSection(root, 'c', true), true)
  assert.deepEqual(scrolled[scrolled.length - 1], { top: 800 - 16, behavior: 'smooth' })
  assert.equal(nodes[2].called, undefined, 'the element scrollIntoView is only the fallback')
  assert.equal(spy.scrollToSection(root, 'missing', true), false)
  // prefers-reduced-motion turns the smooth click into a jump.
  const previousWindow = globalThis.window
  globalThis.window = { matchMedia: (query) => ({ matches: query === '(prefers-reduced-motion: reduce)' }) }
  try {
    assert.equal(spy.prefersReducedMotion(), true)
    const reduced = []
    root.scrollTo = (options) => reduced.push(options)
    assert.equal(spy.scrollToSection(root, 'c', true), true)
    assert.deepEqual(reduced[reduced.length - 1], { top: 800 - 16, behavior: 'auto' }, 'reduced motion jumps instead of animating')
  } finally {
    if (previousWindow === undefined) delete globalThis.window
    else globalThis.window = previousWindow
  }
  // A root without scrollTo falls back to scrolling the element itself.
  const fallbackRoot = { scrollTop: 0, clientHeight: 500, scrollHeight: 2000, getBoundingClientRect: function () { return { top: 0 } }, querySelectorAll: function () { return nodes } }
  nodes[0].scrollIntoView = function (options) {
    nodes[0].called = options
  }
  assert.equal(spy.scrollToSection(fallbackRoot, 'a', false), true)
  assert.deepEqual(nodes[0].called, { block: 'start', behavior: 'auto' })
  assert.equal(spy.sectionsOf(null).length, 0)
}
console.log('PASS  the scrollspy primitives pick the section under the reading line and scroll the container')

// ── T-242 / T-273: the archive section reads the REAL Host snapshot ───────
// T-273: plugin/task-center/archive.mjs is the single source. The snapshot's
// archiveSettings carries the stored values PLUS the server's defaults/limits
// (normaliseArchiveSettings), and the page renders and pre-checks from that view
// — it holds no copy of a default or a bound. The footer save drives BOTH halves
// (dispatch form + archive).
// The snapshot comes from tcSnapshot() in client/src/15-client-state.part — the
// SAME projection the shipped panel uses — because review round 1 proved a
// hand-built snapshot hides a projection that drops these fields.
{
  const realState = loadClientStateProjection()
  const projected = realState.tcSnapshot(
    {
      ok: true,
      full: true,
      project: '/repo',
      projectRoot: '/repo',
      seq: 5,
      tasks: [],
      counts: {},
      dispatch: dispatch,
      metadata: { split: true, light: true, deferred: [], errors: {} },
      boardSize: { bytes: 902000, limit: 32 * 1024 * 1024, percent: 2.7, level: 'ok', cards: 60, bytesPerCard: 15000, headroomCards: 1000, warning: null },
      // The exact payload the server builds: the stored settings plus its view
      // blocks. A client that kept its own copy would still pass the value checks
      // below, but the bounds/placeholder checks further down would not.
      archiveSettings: normaliseArchiveSettings({
        enabled: false,
        doneAfterDays: 21,
        keepDone: 40,
        maxBoardBytes: 4 * 1024 * 1024,
        lastSweepAt: '2026-11-25T10:20:00.000Z',
        lastSweep: { at: '2026-11-25T10:20:00.000Z', archived: 12, boardBytes: 900000 },
      }),
      archivedIndexCount: 12,
      archivedCount: 12,
      archiveRange: null,
    },
    'host',
    '',
  )
  assert.equal(projected.archiveSettings.enabled, false, 'the projection keeps the stored archive settings')
  assert.equal(projected.archiveSettings.defaults.doneAfterDays, ARCHIVE_DEFAULTS.doneAfterDays, 'the projection keeps the server defaults view')
  assert.equal(projected.archiveSettings.limits.keepDone.max, ARCHIVE_LIMITS.keepDone.max, 'the projection keeps the server bounds view')
  assert.equal(projected.archivedIndexCount, 12, 'the projection keeps the board index count')
  const archiveSnapshot = Object.assign({}, projected, { decisionPolicy: policy })
  const archiveHarness = createHarness()
  const archiveViews = newViews(archiveHarness)
  const archiveMounted = mount(archiveHarness, archiveViews, pageProps({ snapshot: archiveSnapshot }), SECTION_KEYS, { general: 16, dispatch: 400, retry: 800, decisions: 1200, archive: 2000, engine: 3000 })
  const archiveElement = archiveElementOf(archiveMounted.tree)
  assert.ok(archiveElement !== null && archiveElement !== undefined, 'the page mounts the archive section')
  assert.equal(archiveElement.props.active, undefined, 'the archive section is no longer hidden by the active theme')
  assert.equal(archiveElement.props.disabled, false, 'archive is editable while a project is bound')
  assert.ok(archiveElement.props.actions !== null && archiveElement.props.actions !== undefined, 'the archive publishes through the page actions slot')
  archiveHarness.begin('archive')
  const section = archiveElement.type(archiveElement.props)
  assert.equal(section.type, 'section')
  assert.equal(section.props['data-settings-section'], 'archive')
  assert.equal(section.props.hidden, undefined, 'the archive section is always visible')
  assert.equal(typeof section.props.id, 'string', 'the archive section has a stable id')
  assert.equal(JSON.stringify(section).includes('data-archive-active'), false, 'the tab-era active marker is gone')
  const statText = findAll(section, (node) => node.props && node.props['data-archive-stat'] !== undefined)
    .map((node) => node.props.children)
    .join(' | ')
  assert.ok(statText.includes('12'), 'the archived count is shown: ' + statText)
  assert.ok(statText.includes('0.86'), 'the board size is shown in MB: ' + statText)
  assert.ok(statText.includes('2026-11-25 10:20'), 'the last sweep is shown: ' + statText)
  const daysInput = find(section, (node) => node.props && node.props['data-archive-input'] === 'doneAfterDays')
  const keepInput = find(section, (node) => node.props && node.props['data-archive-input'] === 'keepDone')
  const bytesInput = find(section, (node) => node.props && node.props['data-archive-input'] === 'maxBoardBytes')
  const enabledInput = find(section, (node) => node.props && node.props['data-archive-input'] === 'enabled')
  assert.equal(String(daysInput.props.defaultValue), '21', 'the stored day threshold is shown')
  assert.equal(String(keepInput.props.defaultValue), '40', 'the stored keep count is shown')
  assert.equal(String(bytesInput.props.defaultValue), '4', 'the stored byte threshold is shown in MB')
  assert.equal(enabledInput.props.defaultChecked, false, 'a stored enabled:false renders UNCHECKED')
  assert.equal(daysInput.props.disabled, false, 'a bound archive field is editable')
  // T-273: the input range is the SERVER range, not a client constant.
  assert.equal(daysInput.props.min, ARCHIVE_LIMITS.doneAfterDays.min, 'the day range is the server range')
  assert.equal(daysInput.props.max, ARCHIVE_LIMITS.doneAfterDays.max, 'the day range is the server range')
  assert.equal(keepInput.props.max, ARCHIVE_LIMITS.keepDone.max, 'the keep range is the server range')
  assert.equal(bytesInput.props.min, ARCHIVE_LIMITS.maxBoardBytes.min / (1024 * 1024), 'the size range is the server range, in MB')
  assert.equal(bytesInput.props.max, ARCHIVE_LIMITS.maxBoardBytes.max / (1024 * 1024), 'the size range is the server range, in MB')
  assert.equal(daysInput.props['data-archive-unknown'], undefined, 'a stored value is not marked unknown')
  // No edit => no request.
  posts.length = 0
  let outcome = await archiveElement.props.actions.save()
  assert.deepEqual(outcome, { ok: true, changed: 0 })
  assert.equal(posts.length, 0, 'an untouched archive save asks the host for nothing')
  // A stored disabled archive is switched ON with one click (review round 1: the
  // first click used to emit a no-op {enabled:false} because the input rendered
  // the default true value).
  enabledInput.props.ref.current = { checked: true }
  outcome = await archiveElement.props.actions.save()
  assert.deepEqual(outcome, { ok: true, changed: 1 })
  assert.equal(posts.length, 1)
  assert.equal(posts[0].action, 'settings')
  assert.deepEqual(posts[0].body, { archive: { enabled: true } })
  // A moved numeric value is one archive patch on the existing settings action.
  posts.length = 0
  enabledInput.props.ref.current = { checked: false }
  daysInput.props.ref.current = { value: '30' }
  outcome = await archiveElement.props.actions.save()
  assert.deepEqual(outcome, { ok: true, changed: 1 })
  assert.deepEqual(posts[0].body, { archive: { doneAfterDays: 30 } })
  // T-273: an out-of-range value is refused BEFORE the host is asked, using the
  // bounds the SNAPSHOT carried (the panel has none of its own).
  const keepRefReset = keepInput.props.ref
  keepRefReset.current = { value: '999999' }
  posts.length = 0
  outcome = await archiveElement.props.actions.save()
  assert.equal(outcome.ok, false)
  assert.equal(outcome.error, 'invalidArchiveSetting')
  assert.equal(posts.length, 0, 'an invalid value never reaches the host')
  // The ONE footer save drives the form stub AND the archive patch.
  posts.length = 0
  saveCalls = 0
  saveOutcome = { ok: true }
  const bothTree = renderPage(archiveHarness, archiveViews.SettingsPage, pageProps({ snapshot: archiveSnapshot }))
  const bothElement = archiveElementOf(bothTree)
  archiveHarness.begin('archive')
  const bothSection = bothElement.type(bothElement.props)
  // The refs are the live input nodes (the harness keeps them, like the browser
  // keeps the DOM): undo the invalid probe above and stage one real edit.
  find(bothSection, (node) => node.props && node.props['data-archive-input'] === 'keepDone').props.ref.current = { value: '40' }
  find(bothSection, (node) => node.props && node.props['data-archive-input'] === 'doneAfterDays').props.ref.current = { value: '45' }
  find(bothTree, (node) => node.props && node.props['data-settings-save'] === 'true').props.onClick()
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(saveCalls, 1, 'the dispatch form save still runs')
  assert.equal(posts.length, 1, 'the archive save runs in the same footer action')
  assert.deepEqual(posts[0].body, { archive: { doneAfterDays: 45 } })
  const afterBoth = renderPage(archiveHarness, archiveViews.SettingsPage, pageProps({ snapshot: archiveSnapshot }))
  assert.equal(find(afterBoth, (node) => node.props && node.props['data-settings-status'] === 'saved').props.children, 'settingsSaved')
  console.log('PASS  T-242 the archive theme renders the REAL snapshot values and one footer save drives both halves')
}

// ── T-273: an older host that omits archive fields is shown as UNKNOWN ────
// The panel holds no default of its own. A field the host did not send renders
// blank (the placeholder may name the server default), is left out of a save,
// and — when the host sent no bounds — is not range-checked in the browser: the
// server's invalid-archive-setting refusal answers instead.
{
  const oldHost = { lastSweepAt: null, lastSweep: null }
  const snapshot = Object.assign({}, boundSnapshot, { project: '/repo', archiveSettings: oldHost, decisionPolicy: policy })
  const harness = createHarness()
  const views = newViews(harness)
  const mounted = mount(harness, views, pageProps({ snapshot: snapshot }))
  const element = archiveElementOf(mounted.tree)
  assert.ok(element !== null && element !== undefined, 'the page still mounts the archive section')
  harness.begin('archive')
  const section = element.type(element.props)
  const daysInput = find(section, (node) => node.props && node.props['data-archive-input'] === 'doneAfterDays')
  const keepInput = find(section, (node) => node.props && node.props['data-archive-input'] === 'keepDone')
  const enabledInput = find(section, (node) => node.props && node.props['data-archive-input'] === 'enabled')
  assert.equal(daysInput.props.defaultValue, '', 'an absent day threshold is blank, not 14')
  assert.equal(keepInput.props.defaultValue, '', 'an absent keep count is blank, not 50')
  assert.equal(daysInput.props['data-archive-unknown'], 'true', 'the unknown field is marked for the reader')
  assert.equal(enabledInput.props['data-archive-unknown'], 'true', 'an unknown switch is marked too')
  assert.equal(enabledInput.props.disabled, true, 'an unknown switch cannot be toggled into a fabricated value')
  assert.equal(daysInput.props.placeholder, 'settingsArchiveCountUnknown', 'with no server default the field says unknown')
  assert.equal(daysInput.props.min, undefined, 'without server bounds there is no client range')
  posts.length = 0
  let outcome = await element.props.actions.save()
  assert.deepEqual(outcome, { ok: true, changed: 0 }, 'an untouched unknown section saves nothing')
  assert.equal(posts.length, 0, 'no fabricated defaults were written')
  // A typed number is a real intent: it is sent, and without server bounds the
  // browser does not pretend to know the range.
  daysInput.props.ref.current = { value: '30' }
  keepInput.props.ref.current = { value: '999999' }
  outcome = await element.props.actions.save()
  assert.equal(outcome.ok, true, 'no client rule blocks the value when the host sent no bounds')
  assert.deepEqual(posts[0].body, { archive: { doneAfterDays: 30, keepDone: 999999 } }, 'only what the user typed is sent')
}

// The server default may stand in as the placeholder of a blank field.
{
  const defaultsOnly = { lastSweepAt: null, lastSweep: null, defaults: { doneAfterDays: 14, keepDone: 50, maxBoardBytes: 2 * 1024 * 1024 } }
  const snapshot = Object.assign({}, boundSnapshot, { project: '/repo', archiveSettings: defaultsOnly, decisionPolicy: policy })
  const harness = createHarness()
  const views = newViews(harness)
  const mounted = mount(harness, views, pageProps({ snapshot: snapshot }))
  const element = archiveElementOf(mounted.tree)
  harness.begin('archive')
  const section = element.type(element.props)
  const daysInput = find(section, (node) => node.props && node.props['data-archive-input'] === 'doneAfterDays')
  const bytesInput = find(section, (node) => node.props && node.props['data-archive-input'] === 'maxBoardBytes')
  assert.equal(daysInput.props.defaultValue, '', 'the value stays blank')
  assert.equal(daysInput.props.placeholder, '14', 'the blank field names the server default')
  assert.equal(bytesInput.props.placeholder, '2', 'the byte default is shown in MB')
  posts.length = 0
  const outcome = await element.props.actions.save()
  assert.deepEqual(outcome, { ok: true, changed: 0 }, 'a placeholder is not a value: nothing is saved')
  assert.equal(posts.length, 0)
}

// The panel's source carries no archive default or bound of its own.
{
  const pageSource = readFileSync(new URL('../../client/src/views/settings-page.cjs', import.meta.url), 'utf8')
  assert.ok(!pageSource.includes('ARCHIVE_DEFAULT_SETTINGS'), 'the client-side defaults copy is gone')
  assert.ok(!/ARCHIVE_(DAY|KEEP|BYTES)_LIMIT/.test(pageSource), 'the client-side bounds copy is gone')
  assert.ok(!pageSource.includes('3650') && !pageSource.includes('2000'), 'no archive bound is hardcoded in the page')
  assert.ok(pageSource.includes('settings.defaults') && pageSource.includes('settings.limits'), 'the section reads the server view')
}
console.log('PASS  T-273 archive defaults and bounds come from the server; an unknown field stays unknown')

console.log('PASS  SettingsPage is a continuous page with a scrollspy rail and a save/cancel footer');
