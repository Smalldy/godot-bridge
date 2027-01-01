import assert from 'node:assert/strict'
import test from 'node:test'
import { createMaintenance } from '../../plugin/task-center/maintenance.mjs'

function fixture(options) {
  return createMaintenance({
    state: { memory: { maintenanceByProject: new Map() } }, clock: Date.now,
    maybeArchive: async () => ({ ok: true }),
    reconcileOrphanTestRounds: async () => ({ ok: true }),
    readBoardOrFail: async () => ({ board: { tasks: [{ id: 'T-1', waitingReason: 'awaiting-tester' }] } }),
    ...options,
  })
}

test('concurrent passes join per project, and stage recovery runs with auto merge off', async () => {
  const calls = []
  const { maintainProject: maintain } = fixture({
    mergeReady: null,
    recoverWaiting: async (project, board, context, rebuilt, started, allowMerge) => {
      calls.push(project)
      assert.equal(allowMerge, false)
    },
  })
  const first = maintain('A')
  assert.equal(first, maintain('A/.'))
  const second = maintain('B')
  assert.equal((await first).disabled, true)
  await second
  assert.deepEqual(calls.sort(), ['A', 'B'])
  await maintain('A')
  assert.equal(calls.length, 3)
})

test('one recovery pass shares attempted cards with the merge queue, even when archive fails', async () => {
  let attempts = 0
  const { maintainProject: maintain } = fixture({
    maybeArchive: async () => { throw Error('disk full') },
    recoverWaiting: async (project, board, context, rebuilt) => { attempts++; rebuilt.add('T-1') },
    mergeReady: async (project, context, rebuilt) => {
      assert.ok(rebuilt.has('T-1'))
      return { ok: true, merged: ['T-2'], skipped: [] }
    },
  })
  const result = await maintain('A')
  assert.equal(attempts, 1)
  assert.equal(result.archive.code, 'archive-failed')
  assert.deepEqual(result.merged, ['T-2'])
})

test('shutdown while waiting for a lease prevents work and releases late claims', async () => {
  const { createRig } = await import('./support/fixtures.mjs')
  let finish, released = 0
  const pending = new Promise(resolve => { finish = resolve })
  const leaseGate = { claim: () => pending, releaseAll: async () => { released++ } }
  const { project, scheduler, api } = createRig({ leaseGate })
  const maintenance = api.maintainProject(project)
  const dispatch = scheduler.kick(project)
  const shutdown = scheduler.dispose(api.stopMaintenance())
  assert.equal(released, 0)
  finish({ leader: true })
  await shutdown
  assert.equal((await maintenance).skipped, 'disposed')
  assert.equal((await dispatch).skipped, 'disposed')
  assert.equal((await scheduler.kick(project)).skipped, 'disposed')
  assert.equal((await api.maintainProject(project)).skipped, 'disposed')
  assert.equal(released, 1)
})
