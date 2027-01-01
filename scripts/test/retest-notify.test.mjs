import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { notifyRetestFailure } from '../../plugin/task-center/api.mjs'

const calls = []
const stageAgents = {
  async sendAssignee(task, text) {
    calls.push({ taskId: task.id, session: task.assignee.session, text })
    return { ok: true, agentId: task.assignee.session }
  },
}
const task = { id: 'T-9', assignee: { session: 'session-worker' } }
const check = { command: 'npm test', exitCode: 1, timedOut: false, tail: 'FAIL retest' }
const sent = await notifyRetestFailure(stageAgents, task, 'T-9', check)
assert.equal(sent.ok, true)
assert.equal(calls.length, 1)
assert.equal(calls[0].session, 'session-worker')
assert.ok(calls[0].text.includes('Host mechanical verification FAILED'))
assert.ok(calls[0].text.includes('FAIL retest'))

const missing = await notifyRetestFailure(null, task, 'T-9', check)
assert.equal(missing.ok, false)
assert.equal(missing.code, 'agent-runtime-unavailable')

// The branch must use the worker notification, never the merge-outcome mailbox:
// task.merge.status is still open on a host retest failure.
const source = readFileSync(new URL('../../plugin/task-center/merge-queue.mjs', import.meta.url), 'utf8')
const start = source.indexOf('if (retestFailed) {')
const end = source.indexOf('recorded.candidate = rebuilt', start)
assert.ok(start >= 0 && end > start, 'retest branch exists')
const block = source.slice(start, end)
assert.ok(block.includes('notifyRetestFailure'), 'retest failure notifies the assignee')
assert.ok(!block.includes('notifyMergeOutcome'), 'retest failure is not routed to merge outcome')

// T-257: the verdict no longer merges. passTest records + releases and returns
// mergePending; the host merge worker (mergeOne / autoMergePending) merges.
const verdicts = readFileSync(new URL('../../plugin/task-center/actions/test-verdicts.mjs', import.meta.url), 'utf8')
assert.equal(verdicts.indexOf('mergeTestedCandidate'), -1, 'passTest still calls the merge pipeline synchronously')
assert.ok(verdicts.includes('mergePending: true'), 'passTest does not report the merge as pending')

// T-257/T-259: a target-drift retest SETTLES the invalidated generation's tester
// BEFORE the reset write, so the new pending round is never opened behind a live
// old tester (the T-254 deliveredTo=null + live tester window). A live tester is
// kept and re-briefed by the coordinator; a gone one is released and proven gone.
const staleStart = source.indexOf("if (outcome.status === 'stale')")
const staleEnd = source.indexOf('recorded.merged = false', staleStart)
assert.ok(staleStart >= 0 && staleEnd > staleStart, 'the stale/retest branch exists')
const staleBlock = source.slice(staleStart, staleEnd)
const settleAt = staleBlock.indexOf('settleInvalidatedTester(')
const resetAt = staleBlock.indexOf('recordCandidate(')
assert.ok(settleAt >= 0, 'the retest branch never settles the invalidated tester')
assert.ok(resetAt > settleAt, 'the retest round is reset BEFORE the invalidated tester is settled')
assert.ok(staleBlock.includes('keepDeliveryId'), 'the retest does not bind the delivery it keeps')

console.log('PASS  host retest failure notifies the live worker session, not the merge mailbox')
console.log('PASS  passTest returns mergePending and the drift retest settles the old tester first')
