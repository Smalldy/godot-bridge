import assert from 'node:assert/strict'
import { register } from 'node:module'
import test from 'node:test'
register('./stubs/hooks.mjs', import.meta.url)
const { apply, Config } = await import('../../plugin/task-center/index.mjs')

test('disabled activation is lazy and repeated profile updates own one task runtime', async () => {
  assert.equal(Config.taskCenterEnabled, true)
  const config = { taskCenterEnabled: false }
  const effects = [], tools = new Set(), routes = new Set(), timers = new Set()
  const registerItem = items => item => { items.add(item); return () => items.delete(item) }
  const previous = { setInterval, clearInterval }
  globalThis.setInterval = fn => { timers.add(fn); return fn }
  globalThis.clearInterval = fn => timers.delete(fn)
  let refresh, mounts = 0
  const host = {
    on(event, listener) { assert.equal(event, 'loader/volatile-update'); refresh = listener; return () => { refresh = null } },
    effect(fn) { effects.push(fn()) },
    plugin(row) {
      mounts++
      const disposers = []
      row.apply({
        fs: { resolve: path => path, stat: async () => undefined },
        tools: { register: registerItem(tools) }, webServer: { register: registerItem(routes) },
        effect(fn) { const release = fn(); if (typeof release === 'function') disposers.push(release) },
        on() { return () => {} }, get() {}, inject() {},
      })
      return { async dispose() { for (const release of disposers.reverse()) await release() } }
    },
  }
  try {
    await apply(host, config)
    assert.equal(mounts, 0)
    for (const enabled of [true, false, true, false]) {
      config.taskCenterEnabled = enabled
      await Promise.all([refresh(), refresh()])
      assert.deepEqual([tools.size, routes.size, timers.size], enabled ? [1,8,1] : [0,0,0])
    }
    assert.equal(mounts, 2)
  } finally {
    for (const dispose of effects) dispose()
    Object.assign(globalThis, previous)
  }
  assert.equal(refresh, null)
})
