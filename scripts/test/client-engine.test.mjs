import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { setImmediate } from 'node:timers/promises'

const source = readFileSync(new URL('../../client/client.js', import.meta.url), 'utf8')
let definition, refresh, state = { status: 'loading' }
const slots = new Map(), errors = [], styles = new Set()
const React = {
  createElement: (type, props, ...children) => ({ type, props, children }),
  useCallback: fn => fn, useState: value => [value, () => {}],
  useSyncExternalStore: (_, read) => read(),
}
runInNewContext(source, {
  window: { __ModuleLoader__: { load(def) { definition = def } } },
  document: {
    createElement: () => ({ setAttribute() {}, remove() { styles.delete(this) } }),
    head: { appendChild(style) { styles.add(style) } },
  },
  console: { error(...args) { errors.push(args.join(' ')) } },
})
const tasks = {
  getSnapshot: () => state,
  subscribe(fn) { refresh = fn; return () => { refresh = null } },
  async set(key, value) {
    assert.equal(key, 'taskCenterEnabled')
    state = { status: 'ready', writable: true, value: { [key]: value } }
    await refresh()
    return true
  },
}
const engine = {}
function context() {
  const releases = []
  return {
    locale: { register: () => () => {}, bind: () => key => key },
    effect(fn) { releases.push(fn()) },
    inject(names, fn) { if (names.includes('configForms')) fn(this) },
    configForms: { get: key => key === 'task-center' ? tasks : engine },
    plugin(plugin) {
      const child = context()
      plugin.apply(child)
      return { dispose: () => child.dispose() }
    },
    slots: {
      inject(key, fn) { const off = fn(); releases.push(off); return off },
      register(spec, component) {
        assert.ok(!slots.has(spec.name), 'duplicate slot ' + spec.name)
        slots.set(spec.name, component)
        return () => slots.delete(spec.name)
      },
    },
    dispose() { for (const release of releases.reverse()) release?.() },
  }
}
assert.equal(definition.id, 'godot-bridge')
const plugin = definition.factory(name => { assert.equal(name, 'react'); return React })
const ctx = context()
plugin.apply(ctx)
await setImmediate()
assert.deepEqual(errors, [])
assert.equal(slots.size, 0)
await tasks.set('taskCenterEnabled', false)
assert.deepEqual(errors, [])
const card = () => slots.get('plugins.bundle.config')({})
assert.equal(slots.size, 1)
assert.equal(card().children[1].type().props.scope, engine)
const toggle = card().children[0]
const checkbox = toggle.type(toggle.props).children[0].children[0]
assert.equal(checkbox.props.checked, false)
await checkbox.props.onChange({ target: { checked: true } })
assert.deepEqual(errors, [])
assert.ok(slots.has('main') && slots.has('shell.overlay') && slots.has('sidebar.panellist'))
assert.equal(styles.size, 1)
await refresh()
await tasks.set('taskCenterEnabled', false)
assert.deepEqual(errors, [])
assert.deepEqual([...slots.keys()], ['plugins.bundle.config'])
assert.equal(styles.size, 0)
ctx.dispose()
assert.equal(refresh, null)
console.log('PASS  one bundle follows the setting, waits for initial config, removes task slots and keeps the engine card')
