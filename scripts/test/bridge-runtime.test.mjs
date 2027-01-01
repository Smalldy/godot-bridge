import assert from 'node:assert/strict'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { register } from 'node:module'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
register('./stubs/hooks.mjs', import.meta.url)
const { apply, inject, Config } = await import('../../plugin/godot-bridge.mjs')

function fixture(config = {}) {
  const tools = new Map()
  const peers = new Map()
  const commands = []
  const runtime = { checks: 0, starts: 0, exit: 0, write: false, stopError: false }
  function result(text, exitCode = 0) {
    return { done: Promise.resolve({ exitCode }), collected: { stdout: { readFrom: () => ({ text }) } } }
  }
  const ctx = {
    effect: (fn) => fn(), inject() {},
    sandboxPolicy: { resolve: () => ({ workspaceRoot: runtime.workspace }) },
    tools: { register: (tool) => tools.set(tool.name, tool) },
    fs: { resolve: (path) => path, stat: name => name === 'project.godot' ? {version:'v1'} : null, readText: () => '[application]', writeText() {} },
    subprocess: {
      resolveExecutable: async () => 'node',
      spawn({ argv, env, signal }) {
        if (argv[1] === '--headless') {
          if (runtime.write) writeFileSync(argv.at(-1), 'build')
          return result('', runtime.exit)
        }
        if (env?.GODOT_BRIDGE_TOKEN) {
          runtime.starts++
          const port = Number(env.GODOT_BRIDGE_PORT)
          peers.set(port, { pid: 123, success: true, project_abs: resolve('one'), token: env.GODOT_BRIDGE_TOKEN })
          return { pid: 123, terminate() {}, waitForExit() { if (runtime.stopError) throw Error('still running') } }
        }
        if (argv[2].includes('fetch(')) {
          runtime.checks++
          runtime.signal = signal
          // Run the actual node -e script against an isolated, offline fetch.
          let text = ''
          const done = runInNewContext(argv[2], {
            fetch: runtime.fetch ?? (async () => Response.json({version: '99.0.0'})), SyntaxError,
            process: { argv: ['node', argv[3]], stdout: { write(chunk) { text += chunk } } },
          }).then(() => ({ exitCode: runtime.exit }))
          return { done, collected: { stdout: { readFrom: () => ({ text }) } } }
        }
        if (argv[2].includes('mkdirSync')) return result('')
        const port = Number(argv.at(-1))
        const command = argv[3]
        commands.push([command, port])
        const peer = peers.get(port)
        return result(JSON.stringify(!peer ? { error: 'offline' } : command === 'get_instance_info' ? peer : { success: true, port }))
      },
    },
  }
  apply(ctx, config)
  const call = (name, args = {}, session = 'A') => tools.get('godot_' + name).execute(args, { agent: { session } })
  return { tools, call, runtime, peers, commands }
}

test('activation needs neither timer nor global prompt and never checks versions on boot', async () => {
  assert.equal(inject.includes('timer') || inject.includes('systemPrompt'), false)
  assert.equal(Config.updateNotice, 'manual')
  const config = {}
  const { call, runtime, tools } = fixture(config)
  assert.equal(tools.size, 17)
  const initial = await call('ping')
  assert.equal(initial.update_status, 'not_checked')
  assert.equal(initial.update_available, null)
  assert.equal(runtime.checks, 0)
  const checked = await call('ping', { check_update: true })
  assert.equal(checked.update_status, 'available')
  assert.equal(checked.update_available, true)
  assert.equal(checked.latest_version, '99.0.0')
  assert.deepEqual(await call('ping'), initial)
  config.updateNotice = {get: () => 'off'}
  const disabled = await call('ping', { check_update: true })
  assert.equal(disabled.update_status, 'disabled')
  assert.equal(disabled.latest_version, null)
  assert.equal(disabled.update_available, null)
  assert.equal(runtime.checks, 1)
})

test('failed checks preserve the game probe and never claim to be up to date', async () => {
  const { call, runtime, peers } = fixture()
  peers.set(9090, { success: true })
  const probe = await call('ping')
  assert.equal(probe.game_running, true)
  const check = () => call('ping', { check_update: true })
  for (const [status, fetch] of [
    ['unreachable', async () => { throw new TypeError('connection lost') }],
    ['unavailable', async () => new Response('', { status: 503 })],
    ['invalid_response', async () => new Response('bad json')],
    ['invalid_response', async () => Response.json({ version: '1.0.0broken' })],
  ]) {
    runtime.fetch = fetch
    assert.deepEqual(await check(), { ...probe, update_status: status })
  }
  runtime.fetch = async () => Response.json({version: probe.plugin_version})
  runtime.exit = 1
  assert.deepEqual(await check(), { ...probe, update_status: 'unavailable' })
  runtime.exit = 0
  assert.deepEqual(await check(), { ...probe, update_status: 'current', latest_version: probe.plugin_version, update_available: false })
})

test('concurrent checks share one five-second deadline even if the child ignores abort', async t => {
  const { call, runtime } = fixture()
  runtime.fetch = () => new Promise(() => {})
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const check = () => call('ping', { check_update: true })
  const pending = Promise.all([check(), check()])
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(runtime.checks, 1)
  assert.equal((await call('ping')).update_status, 'not_checked')
  t.mock.timers.tick(4999)
  assert.equal(runtime.signal.aborted, false)
  t.mock.timers.tick(1)
  for (const result of await pending) {
    assert.equal(result.update_status, 'timeout')
    assert.equal(result.update_available, null)
  }
  assert.equal(runtime.signal.aborted, true)
  runtime.fetch = undefined
  assert.equal((await check()).update_status, 'available')
  assert.equal(runtime.checks, 2)
  t.mock.timers.tick(5000)
  assert.equal(runtime.signal.aborted, false)
})

test('export requires both a zero exit and newly written output', async (t) => {
  const project = mkdtempSync(join(tmpdir(), 'gb-export-'))
  t.after(() => rmSync(project, {recursive: true, force: true}))
  const {call, runtime} = fixture()
  const args = {godot_path: 'godot', project_path: project, preset_name: 'export', output_path: join(project, 'out.pck')}
  runtime.exit = 1
  assert.equal((await call('export_project', args)).success, false)
  runtime.exit = 0
  assert.equal((await call('export_project', args)).success, false)
  runtime.write = true
  assert.equal((await call('export_project', args)).success, true)
  runtime.write = false
  assert.equal((await call('export_project', args)).success, false)
})

test('session ports stay separate and a project or PID mismatch stops before the command', async () => {
  const {call, peers, commands, runtime} = fixture()
  runtime.workspace = resolve('workspace')
  for (const [project, port, session] of [['one', 9090, 'A'], ['two', 9092, 'B']]) {
    peers.set(port, {success: true, pid: port, project_abs: resolve(project)})
    const started = await call('run_project', {godot_path:'godot', project_path: resolve(project), port}, session)
    assert.equal(started.external, true, JSON.stringify(started))
  }
  const [a,b] = await Promise.all([call('command', {command:'get_scene_tree'}), call('screenshot', {}, 'B')])
  assert.equal(a.port, 9090)
  assert.equal(b.port, 9092)
  assert.equal((await call('stop_project')).stopped, false)
  assert.ok((await call('command', {command:'pause', project_path:'two'})).error)
  runtime.workspace = resolve('other')
  assert.ok((await call('command', {command:'pause'})).error)
  runtime.workspace = resolve('workspace')
  peers.get(9090).pid++
  assert.ok((await call('command', {command:'pause'})).error)
  assert.equal(commands.some(([name]) => name === 'pause'), false)
})

test('failed stops retain the managed handle and block duplicate launches', async () => {
  const {call, runtime} = fixture()
  const args = {godot_path:'godot', project_path:'one'}
  const started = await call('run_project', args)
  assert.equal(started.game_ready, true, JSON.stringify(started))
  runtime.stopError = true
  assert.equal((await call('stop_project')).stopped, false)
  assert.equal((await call('run_project', args)).stopped, false)
  assert.equal(runtime.starts, 1)
  runtime.stopError = false
  assert.equal((await call('stop_project')).stopped, true)
})
