// Run with the project root as cwd. Set GODOT_BIN to a real Godot console executable for engine checks.
// Uses fake project writes for plugin edits. Real Godot is confined to fresh temporary project fixtures.
import { register } from 'node:module'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { rmSync, writeFileSync, mkdtempSync, mkdirSync, statSync, existsSync } from 'node:fs'
import assert from 'node:assert/strict'
import test from 'node:test'
const url = file => pathToFileURL(resolve(dirname(fileURLToPath(import.meta.url)), '../..', file))
register(url('scripts/test/stubs/hooks.mjs'))
const { apply } = await import(url('plugin/godot-bridge.mjs'))
const { createRig, createFakeTaskAgents, createTask, seedBoard } = await import(url('scripts/test/support/fixtures.mjs'))
const engine = process.env.GODOT_BIN
const scratch = mkdtempSync(join(tmpdir(),'gb-review-'))
test.after(() => rmSync(scratch, {recursive:true, force:true}))
const engineOptions = { skip: !engine && 'Set GODOT_BIN for real engine tests' }
const env = {...process.env, APPDATA:scratch, LOCALAPPDATA:scratch, XDG_DATA_HOME:scratch, XDG_CONFIG_HOME:scratch, XDG_CACHE_HOME:scratch}
const config = 'project.godot', presets = 'export_presets.cfg'
function fixture(files = {}, project = scratch) {
  const tools = new Map()
  apply({effect:fn=>fn(),inject(){},tools:{register:t=>tools.set(t.name,t)},fs:{
    resolve:name=>name,stat:name=>Object.hasOwn(files,name)?{version:'original'}:null,
    readText:name=>files[name], writeText:(name,text)=>{files[name]=text},
  },subprocess:{spawn({argv,cwd}){
    if(!engine || argv[0]!==engine || cwd!==project) throw Error('Unexpected process')
    const result=spawnSync(engine,argv.slice(1),{cwd,env,encoding:'utf8',timeout:30000,windowsHide:true})
    if(result.error) throw result.error
    return {done:Promise.resolve({exitCode:result.status}),collected:{stdout:{readFrom:()=>({text:result.stdout})},stderr:{readFrom:()=>({text:result.stderr})}}}
  }}},{})
  return (name,args)=>tools.get('godot_'+name).execute({project_path:project,...args},{agent:{session:'review'}})
}
test('removing State keeps GlobalState intact', async()=>{
  const files={[config]:'[autoload]\nGlobalState="*res://gs.gd"\nState="*res://s.gd"\n'}
  const result=await fixture(files)('manage_autoloads',{action:'remove',name:'State'})
  assert.equal(result.success,true)
  assert.match(files[config],/^GlobalState="\*res:\/\/gs.gd"$/m)
  assert.doesNotMatch(files[config],/^State=/m)
})
test('removing a multiline action removes its whole value but keeps the next action',async()=>{
  const files={[config]:'[input]\njump={\n"deadzone": 0.5,\n"events": []\n}\nrun={"events":[]}\n'}
  const result=await fixture(files)('manage_input_map',{action:'remove',action_name:'jump'})
  assert.equal(result.success,true)
  assert.match(files[config],/^run=/m)
  assert.doesNotMatch(files[config],/jump=|deadzone|^\}/m)
})
test('removing the second preset preserves the first and leaves no orphan options',async()=>{
  const files={[presets]:'[preset.0]\nname="Desktop"\nplatform="Windows Desktop"\n[preset.0.options]\na=1\n[preset.1]\nname="Web"\nplatform="Web"\n[preset.1.options]\na=2\n'}
  const result=await fixture(files)('manage_export_presets',{action:'remove',name:'Web'})
  assert.equal(result.success,true)
  assert.match(files[presets],/name="Desktop"/)
  assert.match(files[presets],/a=1/)
  assert.doesNotMatch(files[presets],/name="Web"|a=2|preset\.1/)
})
test('two successful concurrent edits must both persist',async()=>{
  const files={[config]:'[application]\nconfig/name="original"\n'}
  const call=fixture(files)
  const results=await Promise.all(['config/name','run/main_scene'].map((key,i)=>call('set_project_setting',{section:'application',key,value:i?'res://main.tscn':'updated'})))
  for (const result of results) assert.equal(result.success,true)
  assert.match(files[config],/config\/name="updated"/)
  assert.match(files[config],/run\/main_scene="res:\/\/main.tscn"/)
})
test('a light snapshot of project B cannot release a running task lock in A',async()=>{
  const project=join(scratch,'Alpha'), other=join(scratch,'Beta')
  const rig=createRig({project,taskAgents:createFakeTaskAgents()})
  try {
    await createTask(rig,{title:'project isolation',spec:'change player',acceptance:['tests pass'],writeFiles:['scripts/player.gd']})
    assert.equal((await rig.action('start')).ok,true)
    await rig.settle()
    const alpha=()=>rig.api.snapshot(project,{light:true,sessionId:'session-lead'})
    const first=await alpha()
    assert.equal(first.tasks[0].status,'running')
    assert.ok(first.locks.length>0)
    seedBoard(rig.fs,other,JSON.stringify({version:1,seq:0,tasks:[]}))
    rig.state.setSessionRoot('session-b',other)
    assert.equal((await rig.api.snapshot(other,{light:true,sessionId:'session-b'})).ok,true)
    const last=await alpha()
    assert.equal(last.tasks[0].status,'running')
    assert.deepEqual(last.locks.map(l=>l.path),first.locks.map(l=>l.path))
  } finally { rig.scheduler.dispose() }
})
function projectDir(name){const folder=join(scratch,name);mkdirSync(folder);writeFileSync(join(folder,config),'config_version=5\n[application]\nconfig/name="Review"\n');writeFileSync(join(folder,'good.gd'),'extends Node\n');writeFileSync(join(folder,'bad.gd'),'func broken( :\n');return folder}
test('a missing GDScript never validates as valid',engineOptions,async()=>{
  const call=fixture({},projectDir('compile'))
  const check=script_path=>call('validate_script',{godot_path:engine,script_path})
  assert.equal((await check('good.gd')).valid,true)
  assert.equal((await check('bad.gd')).valid,false)
  const missing=await check('missing.gd')
  assert.ok(missing.valid===false || missing.error, 'missing.gd returned valid=true')
})
test('a preset created by the plugin can export a non-empty pack without missing fields',engineOptions,async()=>{
  const project=projectDir('pack'), files={}
  const result=await fixture(files,project)('manage_export_presets',{action:'add',name:'Demo',platform:'Windows Desktop'})
  assert.equal(result.success,true)
  writeFileSync(join(project,presets),files[presets])
  const output=join(scratch,'fixture.pck')
  const run=spawnSync(engine,['--headless','--path',project,'--export-pack','Demo',output],{cwd:project,env,encoding:'utf8',timeout:30000,windowsHide:true})
  assert.equal(run.status,0,String(run.stderr).slice(0,300))
  assert.ok(existsSync(output)&&statSync(output).size>0)
  assert.doesNotMatch(run.stderr,/ERROR:.*(section|preset|key)/i)
})
import { createLeaseGate } from '../../plugin/task-center/lease-gate.mjs'
import { createLeaseRegistry } from '../../plugin/task-center/lease-registry.mjs'
import { acquire, renewTask } from '../../plugin/task-center/locks.mjs'

test('a second host skips dispatch and background writes until the first releases its lease', async () => {
  const project = join(scratch, 'Shared')
  const file = join(project, '.agents', 'leader-leases.json')
  const gate = owner => createLeaseGate({ owner, leases: createLeaseRegistry({ file, bootId: owner, pid: process.pid }) })
  const first = gate('one'), second = gate('two')
  const rig = createRig({ project, leaseGate: second })
  try {
    assert.equal((await first.claim(project)).leader, true)
    assert.equal((await rig.settle()).skipped, 'not-leader')
    assert.equal((await rig.api.autoMergePending(project)).skipped, 'not-leader')
    await first.releaseAll()
    assert.notEqual((await rig.settle()).skipped, 'not-leader')
    assert.notEqual((await rig.api.autoMergePending(project)).skipped, 'not-leader')
  } finally {
    await first.releaseAll()
    await second.releaseAll()
    rig.scheduler.dispose()
  }
})

test('same task id and file path in two projects have independent renewal and cancellation', async () => {
  const rig = createRig({ project: join(scratch, 'First'), taskAgents: createFakeTaskAgents() })
  try {
    const task = await createTask(rig, { title:'isolation', spec:'edit', acceptance:['verified'], writeFiles:['player.gd'] })
    await rig.action('start')
    await rig.settle()
    const first = rig.state.locksFor(rig.project)
    const second = rig.state.locksFor(join(scratch, 'Second'))
    const paths = Object.keys(first.locks)
    assert.ok(paths.length)
    second.locks = acquire(second.locks, paths, { taskId: task.id }, Date.now(), 5000).locks
    const before = structuredClone(second.locks)
    first.locks = renewTask(first.locks, task.id, Date.now(), 60000).locks
    assert.deepEqual(second.locks, before)
    assert.equal((await rig.action('cancel', { id: task.id })).ok, true)
    assert.equal(Object.keys(first.locks).length, 0)
    assert.deepEqual(second.locks, before)
  } finally { rig.scheduler.dispose() }
})

test('a vanished owner cannot start dispatch or take file locks', async () => {
  const agents = createFakeTaskAgents()
  const rig = createRig({ project: join(scratch, 'Gone'), taskAgents: agents })
  try {
    await createTask(rig, { title:'lost session', spec:'edit', acceptance:['verified'], writeFiles:['player.gd'] })
    agents.rootFor = () => null
    const result = await rig.action('start')
    assert.equal(result.code, 'not-ready')
    assert.deepEqual(Object.keys(rig.state.locksFor(rig.project).locks), [])
  } finally { rig.scheduler.dispose() }
})
