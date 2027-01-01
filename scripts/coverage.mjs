// Native V8 coverage of the loaded plugin and client modules, including the
// child processes of our suite runner. Unloaded files are outside this metric.
import { spawnSync } from 'node:child_process'

const min = Number(process.env.GBT_COVERAGE_MIN ?? 85)
if (!Number.isFinite(min) || min < 0 || min > 100) throw Error('Invalid GBT_COVERAGE_MIN')
const result = spawnSync(process.execPath, [
  '--test', '--experimental-test-coverage', '--test-concurrency=1',
  '--test-coverage-include=plugin/**/*.mjs', '--test-coverage-include=client/src/**/*.cjs',
  '--test-coverage-lines=' + min, 'scripts/test/run.mjs',
], { stdio: 'inherit' })
if (result.error) throw result.error
process.exitCode = result.status ?? 1
