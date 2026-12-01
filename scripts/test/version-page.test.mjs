// Regression coverage for the C-direction version manager prototype.
// Run: node --test scripts/test/version-page.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'

const HTML_PATH = fileURLToPath(new URL('../../prototype/version-manager.html', import.meta.url))
const html = readFileSync(HTML_PATH, 'utf8')

function inlineScript(id) {
  const pattern = new RegExp('<script id="' + id + '">([\\s\\S]*?)</script>')
  const match = html.match(pattern)
  assert.ok(match, 'the page ships the #' + id + ' inline script')
  return match[1]
}

const modelSource = inlineScript('version-model')
const uiSource = inlineScript('version-ui')
const model = runInNewContext(modelSource + '\n;VersionModel', {})

function visibleText(source) {
  return source
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&[a-z]+;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

test('the prototype is a self-contained page with the four-column workflow shell', () => {
  assert.match(html, /<html lang="zh-CN">/)
  assert.match(html, /<meta name="viewport" content="width=device-width,initial-scale=1">/)
  assert.equal((html.match(/<section class="col" data-stage="(?:planned|dev|frozen|released)"/g) || []).length, 4)
  for (const stage of ['planned', 'dev', 'frozen', 'released']) {
    assert.match(html, new RegExp('id="col-' + stage + '"'), 'column body #col-' + stage)
  }
  assert.match(html, /id="inspector"/)
  assert.match(html, /id="btn-create-version"/)
  assert.match(html, /id="btn-create-branch"/)
  assert.match(html, /id="btn-advanced"/)
  assert.match(html, /id="dialog-version"/)
  assert.match(html, /id="dialog-branch"/)
  assert.match(html, /id="dialog-preview"/)
  assert.match(html, /id="git-drawer"/)
  assert.match(html, /id="drawer-layer"/)
  assert.equal(/<script[^>]+src=/i.test(html), false, 'no external script')
  assert.equal(/<link[^>]+href=/i.test(html), false, 'no external stylesheet')
  assert.equal(/https?:\/\//i.test(html), false, 'no remote URLs')
})

test('the page carries the form controls and the user-facing copy the workflow needs', () => {
  for (const id of ['version-number', 'version-date', 'version-scope', 'branch-name', 'branch-commit', 'branch-target', 'preview-confirm', 'preview-ack', 'preview-ack-wrap', 'preview-ack-label', 'drawer-close']) {
    assert.match(html, new RegExp('id="' + id + '"'), 'control #' + id)
  }
  for (const label of ['for="version-number"', 'for="version-date"', 'for="version-scope"', 'for="branch-name"', 'for="branch-commit"', 'for="branch-target"']) {
    assert.ok(html.includes(label), 'label ' + label)
  }
  const text = visibleText(html)
  for (const phrase of ['计划', '开发', '冻结', '已发布', '创建版本', '创建分支', '高级 Git 详情']) {
    assert.ok(text.includes(phrase), 'visible copy includes ' + phrase)
  }
  for (const banned of ['示例', '仅保存在本机', '原型', '演示数据', '模拟数据', '占位', 'Lorem', 'mock']) {
    assert.equal(text.includes(banned), false, 'visible copy avoids production note: ' + banned)
  }
  assert.match(html, /@media \(prefers-reduced-motion:reduce\)/)
  assert.match(html, /aria-live="polite"/)
  assert.match(html, /<br>冻结只锁定截止提交/, 'the lede breaks into two balanced lines')
  assert.match(html, /id="preview-ack-label"/)
})

test('both inline scripts compile and the layout pins the four columns inside the viewport', () => {
  assert.doesNotThrow(() => new Function(modelSource), 'the model script parses')
  assert.doesNotThrow(() => new Function(uiSource), 'the UI script parses')
  assert.match(html, /grid-template-columns:repeat\(4,minmax\(0,1fr\)\)/)
  assert.match(html, /\.workspace\{[^}]*grid-template-columns:minmax\(0,1fr\) 336px/)
  assert.match(html, /min-width:0/)
})

test('the initial model has the planned, frozen and released versions plus three branches', () => {
  const state = model.createInitialState()
  assert.equal(state.versions.length, 3)
  const planned = model.versionById(state, 'v0.5.0')
  const frozen = model.versionById(state, 'v0.4.0')
  const released = model.versionById(state, 'v0.3.0')
  assert.equal(planned.status, 'planned')
  assert.equal(planned.cutoff, null, 'planned versions do not bind a commit')
  assert.equal(frozen.status, 'frozen')
  assert.equal(frozen.cutoff, 'c91d2a')
  assert.equal(released.status, 'released')
  assert.equal(released.tag, 'v0.3.0')
  assert.equal(frozen.checks.find((check) => check.key === 'changelog').hint, '0.4.0')
  assert.equal(released.checks.find((check) => check.key === 'changelog').hint, '0.3.0', 'the released record carries its own changelog version')
  assert.equal(state.branches.length, 3)
  assert.equal(model.activeBranches(state).length, 2)
  assert.equal(model.branchById(state, 'feature-inventory').status, 'merged')
  assert.equal(model.branchById(state, 'fix-save-corruption').from, 'a13f90', 'each branch keeps its own fromCommit')
  assert.deepEqual(JSON.parse(JSON.stringify(model.summary(state).counts)), { planned: 1, dev: 2, frozen: 1, released: 1 })
  assert.equal(model.summary(state).current.number, 'v0.4.0')
  assert.equal(model.summary(state).next.number, 'v0.5.0')
})

test('the freeze preview states the cutoff and the commit boundary without mutating state', () => {
  const state = model.createInitialState()
  const preview = model.buildFreezePreview(state, 'v0.5.0')
  assert.equal(preview.ok, true)
  assert.equal(preview.action.type, 'freeze')
  assert.equal(preview.action.cutoff, '8e41b7')
  const copy = preview.facts.concat(preview.steps, [preview.warning]).join(' ')
  assert.match(copy, /8e41b7/)
  assert.match(copy, /之后的提交不再自动计入/)
  assert.equal(model.versionById(state, 'v0.5.0').status, 'planned', 'preview alone changes nothing')
  assert.equal(model.buildFreezePreview(state, 'v0.4.0').ok, false, 'a frozen version cannot freeze twice')
  const frozen = model.freezeVersion(state, 'v0.5.0', preview.action.cutoff)
  assert.equal(frozen.ok, true)
  assert.equal(frozen.version.status, 'frozen')
  assert.equal(frozen.version.cutoff, '8e41b7')
  assert.equal(model.releaseProgress(frozen.version).done, 0)
  assert.equal(model.releaseProgress(frozen.version).total, 6)
  assert.equal(frozen.version.checks.find((check) => check.key === 'changelog').hint, '0.5.0', 'the frozen checks follow the version number')
})

test('the release preview names the tag, warns about unmerged branches and requires acknowledgement', () => {
  const state = model.createInitialState()
  const preview = model.buildReleasePreview(state, 'v0.4.0')
  assert.equal(preview.ok, true)
  assert.equal(preview.action.type, 'release')
  const copy = preview.facts.concat(preview.steps, [preview.warning]).join(' ')
  assert.match(copy, /tag v0\.4\.0/)
  assert.match(copy, /已发布/)
  assert.equal(preview.requiresAcknowledgement, true, 'an unmerged target branch needs explicit acknowledgement')
  assert.equal(preview.unmerged.length, 1)
  assert.equal(preview.unmerged[0].name, 'fix-save-corruption')
  assert.match(preview.warning, /fix-save-corruption/)
  assert.match(preview.warning, /不会进入 v0\.4\.0/)
  assert.equal(preview.facts.find((fact) => fact.label === '未合并').value, 'fix-save-corruption')
  assert.match(preview.acknowledgementLabel, /fix-save-corruption/)
  assert.match(preview.steps.join(' '), /不进入本次发布/)
  assert.equal(model.versionById(state, 'v0.4.0').status, 'frozen', 'preview alone changes nothing')
  assert.equal(model.buildReleasePreview(state, 'v0.5.0').ok, false, 'a planned version cannot release')
  const blocked = model.releaseVersion(state, 'v0.4.0', '2026-12-02')
  assert.equal(blocked.ok, false, 'the model refuses a release that excludes an unmerged branch')
  assert.equal(blocked.needsAcknowledgement, true)
  assert.equal(model.versionById(state, 'v0.4.0').status, 'frozen')
  const released = model.releaseVersion(state, 'v0.4.0', '2026-12-02', { acknowledgeUnmerged: true })
  assert.equal(released.ok, true)
  assert.equal(released.version.status, 'released')
  assert.equal(released.version.tag, 'v0.4.0')
  assert.equal(released.version.releasedAt, '2026-12-02')
  assert.equal(model.releaseProgress(released.version).done, 6)
  assert.equal(model.buildReleasePreview(state, 'v0.4.0').ok, false, 'a released version cannot release twice')
})

test('a released target reports the stranded branch honestly and refuses the merge', () => {
  const state = model.createInitialState()
  const released = model.releaseVersion(state, 'v0.4.0', '2026-12-02', { acknowledgeUnmerged: true })
  assert.equal(released.ok, true)
  const stranded = model.branchById(state, 'fix-save-corruption')
  assert.equal(stranded.status, 'active')
  assert.equal(stranded.target, 'v0.4.0')
  const targetCheck = model.branchChecks(state, stranded).find((check) => check.label === '目标版本状态')
  assert.equal(targetCheck.done, false)
  assert.match(targetCheck.hint, /已发布/)
  const merge = model.buildMergePreview(state, 'fix-save-corruption')
  assert.equal(merge.ok, false, 'a branch cannot merge into a released target')
  assert.match(merge.error, /已发布/)
  assert.equal(model.releaseVersion(state, 'v0.4.0', '2026-12-02', { acknowledgeUnmerged: true }).ok, false)
})

test('creating a version validates the number and date and appends it to the plan', () => {
  const state = model.createInitialState()
  assert.equal(model.validateVersionInput({ number: '0.6.0', targetDate: '2027-03-01' }, state).ok, false)
  assert.equal(model.validateVersionInput({ number: 'v0.6.0', targetDate: '2027-02-30' }, state).ok, false)
  assert.equal(model.createVersion(state, { number: 'v0.5.0', targetDate: '2027-03-01' }).ok, false, 'duplicate number is refused')
  const created = model.createVersion(state, { number: 'v0.6.0', targetDate: '2027-03-01', scope: '天气系统' })
  assert.equal(created.ok, true)
  assert.equal(created.version.status, 'planned')
  assert.equal(created.version.cutoff, null)
  assert.equal(created.version.cards, 0)
  assert.equal(model.versionById(state, 'v0.6.0').scope, '天气系统')
  assert.equal(model.versionsByStatus(state, 'planned').length, 2)
  assert.equal(state.selected.id, 'v0.6.0')
  assert.equal(model.summary(state).next.number, 'v0.5.0', 'the earlier target date stays next')
})

test('creating a branch validates name, source commit and target version, then records the fromCommit', () => {
  const state = model.createInitialState()
  assert.equal(model.validateBranchInput({ name: 'Feature Weather', from: '8e41b7', target: 'v0.5.0' }, state).ok, false)
  assert.match(model.validateBranchInput({ name: 'ab', from: '8e41b7', target: 'v0.5.0' }, state).errors.name, /3–40/, 'the hint matches the three-character minimum')
  assert.equal(model.validateBranchInput({ name: 'feature-weather', from: 'ffffff', target: 'v0.5.0' }, state).ok, false)
  assert.equal(model.validateBranchInput({ name: 'feature-weather', from: '8e41b7', target: 'v0.3.0' }, state).ok, false, 'released target is refused')
  const created = model.createBranch(state, { name: 'feature-weather', from: '8e41b7', target: 'v0.5.0' })
  assert.equal(created.ok, true)
  assert.equal(created.branch.status, 'active')
  assert.equal(created.branch.from, '8e41b7')
  assert.equal(created.branch.target, 'v0.5.0')
  assert.equal(model.branchById(state, 'feature-weather').commits, 0)
  assert.equal(state.selected.type, 'branch')
  assert.equal(model.activeBranches(state).length, 3)
  assert.equal(model.createBranch(state, { name: 'feature-weather', from: '8e41b7', target: 'v0.5.0' }).ok, false, 'duplicate name is refused')
})

test('merging is previewed first and only allowed into a frozen version', () => {
  const state = model.createInitialState()
  const preview = model.buildMergePreview(state, 'fix-save-corruption')
  assert.equal(preview.ok, true)
  assert.equal(preview.action.type, 'merge')
  assert.match(preview.steps.join(' '), /3 个提交/)
  assert.equal(model.buildMergePreview(state, 'feature-boss-room').ok, false, 'planned target waits for freeze')
  assert.equal(model.branchById(state, 'fix-save-corruption').status, 'active', 'preview alone changes nothing')
  const merged = model.mergeBranch(state, 'fix-save-corruption')
  assert.equal(merged.ok, true)
  assert.equal(merged.branch.status, 'merged')
  assert.equal(merged.branch.mergedInto, 'v0.4.0')
  assert.ok(model.mergedBranchesFor(state, model.versionById(state, 'v0.4.0')).some((branch) => branch.name === 'fix-save-corruption'))
  assert.equal(model.activeBranches(state).length, 1)
})

test('selection and the advanced Git graph stay coherent', () => {
  const state = model.createInitialState()
  assert.equal(model.select(state, 'branch', 'fix-save-corruption').ok, true)
  assert.equal(state.selected.type, 'branch')
  assert.equal(state.selected.id, 'fix-save-corruption')
  assert.equal(model.select(state, 'version', 'v9.9.9').ok, false)
  const graph = model.getGitGraph(state)
  assert.equal(graph.branches.map((branch) => branch.name).join(','), 'main,develop,release/0.4')
  assert.equal(graph.branches.map((branch) => branch.head).join(','), '7f2a1c,8e41b7,c91d2a')
  assert.ok(graph.commits.length >= 4)
  assert.ok(graph.commits.some((commit) => commit.hash === 'c91d2a'))
})

test('the UI script wires the cards, dialogs, preview and drawer entry points', () => {
  assert.match(uiSource, /data-select="version:/)
  assert.match(uiSource, /data-select="branch:/)
  assert.match(uiSource, /data-action="' \+ action\.name/)
  assert.match(uiSource, /showModal\(\)/)
  assert.match(uiSource, /dialog-version/)
  assert.match(uiSource, /dialog-branch/)
  assert.match(uiSource, /dialog-preview/)
  assert.match(uiSource, /preview-confirm/)
  assert.match(uiSource, /preview-ack/)
  assert.match(uiSource, /requiresAcknowledgement/)
  assert.match(uiSource, /acknowledgeUnmerged/)
  assert.match(uiSource, /已发布，不能合并；请为新版本创建分支/)
  assert.match(uiSource, /drawer-layer/)
  assert.match(uiSource, /buildFreezePreview/)
  assert.match(uiSource, /buildReleasePreview/)
  assert.match(uiSource, /buildMergePreview/)
  assert.match(uiSource, /onBoardKeydown/)
  assert.match(uiSource, /classList\.remove\('booting'\)/)
  assert.match(html, /class="toast" id="toast" role="status" aria-live="polite"/)
  assert.match(html, /aria-modal="true"/)
})

console.log('PASS  version manager prototype: structure, model and operation entry points')
