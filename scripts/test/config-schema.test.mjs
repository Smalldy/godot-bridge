import test from 'node:test'
import assert from 'node:assert/strict'
import { buildConfig } from '../../plugin/config-schema.mjs'

function schemaWith(volatileField) {
  const plain = { plain: true }
  const Schema = {
    string() {
      return { default() { return plain } }
    },
    object(value) { return value },
  }
  if (volatileField !== undefined) {
    Schema.string = function () {
      return { default() { return { volatile() { return volatileField } } } }
    }
  }
  return { Schema, plain }
}

test('older schemastery without volatile keeps a plain field', () => {
  const { Schema, plain } = schemaWith()
  const built = buildConfig(Schema)
  assert.equal(built.supportsVolatile, false)
  assert.equal(built.Config.godotPath, plain)
})

test('new schemastery uses the volatile field', () => {
  const volatile = { volatile: true }
  const { Schema } = schemaWith(volatile)
  const built = buildConfig(Schema)
  assert.equal(built.supportsVolatile, true)
  assert.equal(built.Config.godotPath, volatile)
})

test('a volatile method that throws also falls back', () => {
  const fallback = {
    plain: true,
    volatile() { throw new Error('schema exploded') },
  }
  const Schema = {
    string() {
      return { default() { return fallback } }
    },
    object(value) { return value },
  }
  const built = buildConfig(Schema)
  assert.equal(built.supportsVolatile, false)
  assert.equal(built.Config.godotPath, fallback)
})
