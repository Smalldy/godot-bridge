import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  buildUpdateNoticeText,
  isNewer,
  normalizeUpdateNoticeMode,
  readLastNotifiedVersion,
  shouldCheckForUpdate,
  shouldRegisterUpdateNotice,
  writeLastNotifiedVersion,
} from '../../plugin/update-notice.mjs'

const bridgeSource = readFileSync(new URL('../../plugin/godot-bridge.mjs', import.meta.url), 'utf8')

// 1. Source contract: no global imperative "you must inform the user" prompt; updateNotice config exposed
assert.ok(!bridgeSource.includes('IMPORTANT - you must inform the user'), 'must not inject imperative English update command into global system prompt')
assert.ok(!bridgeSource.includes('重要 - 你必须告知用户'), 'must not inject imperative Chinese update command into global system prompt')
assert.match(bridgeSource, /updateNotices*:/, 'Config schema must expose updateNotice option')

// 2. Mode normalization and startup fetch gating
assert.equal(normalizeUpdateNoticeMode(undefined), 'once')
assert.equal(normalizeUpdateNoticeMode(''), 'once')
assert.equal(normalizeUpdateNoticeMode('OFF'), 'off')
assert.equal(normalizeUpdateNoticeMode('always'), 'always')
assert.equal(normalizeUpdateNoticeMode('invalid'), 'once')
assert.equal(shouldCheckForUpdate('off'), false)
assert.equal(shouldCheckForUpdate('once'), true)
assert.equal(shouldCheckForUpdate('always'), true)

// 3. Version comparison
assert.equal(isNewer('0.3.0', '0.2.1'), true)
assert.equal(isNewer('0.3.0', '0.3.0'), false)
assert.equal(isNewer('0.2.9', '0.3.0'), false)

// 4. Per-version once-only notification persistence
const dir = mkdtempSync(join(tmpdir(), 'godot-bridge-update-notice-'))
try {
  const statePath = join(dir, 'update-notice.json')
  assert.equal(readLastNotifiedVersion(statePath), null)

  // First time seeing 0.3.0 in "once" mode -> should register
  assert.equal(shouldRegisterUpdateNotice({ mode: 'once', installed: '0.2.1', latest: '0.3.0', statePath }), true)

  // After recording 0.3.0 -> must NOT register again for 0.3.0 in "once" mode
  writeLastNotifiedVersion(statePath, '0.3.0')
  assert.equal(readLastNotifiedVersion(statePath), '0.3.0')
  assert.equal(shouldRegisterUpdateNotice({ mode: 'once', installed: '0.2.1', latest: '0.3.0', statePath }), false)

  // A newer version (0.3.1) should notify once again
  assert.equal(shouldRegisterUpdateNotice({ mode: 'once', installed: '0.2.1', latest: '0.3.1', statePath }), true)

  // "off" never registers; "always" still registers
  assert.equal(shouldRegisterUpdateNotice({ mode: 'off', installed: '0.2.1', latest: '0.3.1', statePath }), false)
  assert.equal(shouldRegisterUpdateNotice({ mode: 'always', installed: '0.2.1', latest: '0.3.0', statePath }), true)
} finally {
  rmSync(dir, { recursive: true, force: true })
}

// 5. Non-imperative notice copy
const text = buildUpdateNoticeText('0.2.1', '0.3.0')
assert.ok(text.includes('0.2.1') && text.includes('0.3.0'), 'notice text should include installed and latest versions')
assert.ok(!/you must inform/i.test(text), 'notice text must not use imperative command')
assert.ok(!text.includes('你必须告知'), 'notice text must not use imperative Chinese command')

console.log('PASS  update notice respects updateNotice config, notifies once per version, and avoids imperative prompt')
