import test from 'node:test'
import assert from 'node:assert/strict'
import { isFreshEnvironmentReading } from '../../plugin/task-center/environment.mjs'

const NOW = Date.parse('2026-11-30T08:30:00.000Z')
const project = 'j:/game'

function reading(checkedAt, extra) {
  return Object.assign({ project, checkedAt }, extra === undefined ? {} : extra)
}

test('a recent dispatcher reading is trusted', () => {
  assert.equal(isFreshEnvironmentReading(reading('2026-11-30T08:29:50.000Z'), project, NOW), true)
})

test('a stale reading is not trusted', () => {
  assert.equal(isFreshEnvironmentReading(reading('2026-11-29T12:00:00.000Z'), project, NOW), false)
})

test('another project is not trusted', () => {
  assert.equal(isFreshEnvironmentReading(reading('2026-11-30T08:29:50.000Z', { project: 'j:/other' }), project, NOW), false)
})

test('a future timestamp and an invalid timestamp are not trusted', () => {
  assert.equal(isFreshEnvironmentReading(reading('2026-11-30T08:31:00.000Z'), project, NOW), false)
  assert.equal(isFreshEnvironmentReading(reading('not-a-date'), project, NOW), false)
})

test('the max age is configurable', () => {
  assert.equal(isFreshEnvironmentReading(reading('2026-11-30T08:29:00.000Z'), project, NOW, 120000), true)
  assert.equal(isFreshEnvironmentReading(reading('2026-11-30T08:29:00.000Z'), project, NOW, 30000), false)
})
