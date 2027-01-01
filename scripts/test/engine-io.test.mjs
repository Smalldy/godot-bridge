import test from 'node:test'
import assert from 'node:assert/strict'
import { projectFiles } from '../../plugin/project-files.mjs'
import { setSetting, editPresets } from '../../plugin/project-config.mjs'
import { runHeadless } from '../../plugin/headless.mjs'

test('stale edits replay on fresh text, while unreadable files never get written', async () => {
  const calls = []
  const fs = {
    resolve: path => path,
    stat: () => ({ version: calls.length }),
    readText: () => calls.length ? 'new' : 'old',
    writeText(name, text, expected) {
      calls.push([text, expected])
      if (calls.length === 1) throw Object.assign(Error('stale'), { code: 'FS_STALE_VERSION' })
    },
  }
  const files = projectFiles(fs)
  const edit = () => files.edit('.', 'project.godot', text => ({ text: text + '!' }))
  await edit()
  assert.deepEqual(calls, [
    ['old!', { kind: 'replaceIfVersion', version: 0 }],
    ['new!', { kind: 'replaceIfVersion', version: 1 }],
  ])
  await assert.rejects(files.create('.', 'project.godot', 'replace'), /exists/)
  fs.readText = () => { throw Object.assign(Error('denied'), { code: 'EACCES' }) }
  await assert.rejects(edit(), /denied/)
  assert.equal(calls.length, 2)
  fs.readText = () => 'fresh'
  await edit()
  assert.equal(calls.length, 3)
})

test('edits preserve CRLF, comments and opaque Godot values', () => {
  const source = '[input]\r\njump={\r\n"events": [Object(InputEventKey,"physical_keycode":32)]\r\n} ; keep\r\nother=";[]"\r\n'
  assert.equal(setSetting(source, 'input', 'jump', '{}'), '[input]\r\njump={} ; keep\r\nother=";[]"\r\n')
  assert.throws(() => setSetting('[input]\nbroken={', 'input', 'new', '{}'), /Incomplete/)
})

test('deleting a middle preset renumbers its successors and their options only', () => {
  const preset = (id, name) => `[preset.${id}]\r\nname="${name}"\r\nplatform="Web"\r\n[preset.${id}.options]\r\ncustom="${name}"\r\n`
  const other = '[other]\r\nkey=42\r\n'
  const { text } = editPresets(preset(0,'A') + preset(1,'B') + preset(2,'C') + other, {action:'remove', name:'B'})
  assert.equal(text, preset(0,'A') + preset(1,'C') + other)
})

test('timeouts and cancellation return even if process termination never settles', async () => {
  const never = new Promise(() => {})
  let attempts = 0
  const subprocess = { spawn: () => ({ done: never, terminate() { attempts++; return never } }) }
  const abort = new AbortController()
  const call = deadline => runHeadless(subprocess, 'godot', '.', [], abort.signal, deadline)
  const timed = await call(5)
  assert.equal(timed.timedOut, true)
  assert.equal(timed.exitCode, null)
  const pending = call(5000)
  abort.abort()
  assert.equal((await pending).cancelled, true)
  assert.equal(attempts, 2)
})
