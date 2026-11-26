#!/usr/bin/env node
// Build the browser half from client/src into client/client.js.
//
// The bundle is one classic script: the DSH module loader wraps a factory.
// Pure selectors and the Host-backed store are CommonJS modules so they can be
// unit-tested; this script inlines them into the factory scope with tiny
// wrappers. Everything else is still a .part fragment.
import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const SRC = join(ROOT, 'client', 'src')
const OUT = join(ROOT, 'client', 'client.js')
const VIEW_PARTS = [
  '30-views-core.part',
  '31-views-queue.part',
  '32-views-roles.part',
  '33-views-status.part',
  '34-views-detail.part',
  '35-views-forms.part',
  '36-views-shell.part',
]
const REQUIRED = ['00-head.part', '15-client-state.part'].concat(VIEW_PARTS).concat(['40-tail.part'])

const present = readdirSync(SRC).filter((name) => name.endsWith('.part')).sort()
const missing = REQUIRED.filter((name) => present.indexOf(name) < 0)
if (missing.length > 0) {
  console.error('build:client: missing part(s): ' + missing.join(', '))
  process.exit(1)
}

function read(name) {
  return readFileSync(join(SRC, name), 'utf8')
}

function exportedNames(source, label) {
  const match = source.match(/module\.exports\s*=\s*\{([\s\S]*?)\}/)
  if (match === null) {
    console.error('build:client: ' + label + ' has no module.exports')
    process.exit(1)
  }
  return match[1]
    .split(',')
    .map((name) => name.trim())
    .filter((name) => name.length > 0)
}

const selectors = read('selectors.cjs')
const selectorNames = exportedNames(selectors, 'selectors.cjs')
const selectorWrapper =
  '\nconst { ' +
  selectorNames.join(', ') +
  ' } = (function () {\n' +
  '\tconst module = { exports: {} }\n' +
  '\t;(function (module, exports) {\n' +
  selectors +
  '\n\t})(module, module.exports)\n' +
  '\treturn module.exports\n' +
  '})()\n'

const store = read('store.cjs')
const storeNames = exportedNames(store, 'store.cjs')
const depsMatch = store.match(/const \{([\s\S]*?)\} = deps/)
if (depsMatch === null) {
  console.error('build:client: store.cjs has no deps destructure')
  process.exit(1)
}
const storeDeps = depsMatch[1]
  .split(',')
  .map((name) => name.trim())
  .filter((name) => name.length > 0)
const storeWrapper =
  '\nconst createTaskStore = (function () {\n' +
  '\tconst module = { exports: {} }\n' +
  '\t;(function (module, exports) {\n' +
  store +
  '\n\t})(module, module.exports)\n' +
  '\tconst factory = module.exports.createTaskStore\n' +
  '\treturn function (t) {\n' +
  '\t\treturn factory(t, {\n' +
  storeDeps.map((name) => '\t\t\t' + name + ': ' + name + ',').join('\n') +
  '\n\t\t})\n' +
  '\t}\n' +
  '})()\n'

// T-209: the agent sidebar view is its own module because it owns the host's
// optional sidebar services; the card/detail receive only the tiny handle below.
const agentSidebarView = read('views/agent-sidebar.cjs')
const agentSidebarWrapper =
  '\n\t\tconst agentSidebarModule = (function () {\n' +
  '\t\t\tconst module = { exports: {} }\n' +
  '\t\t\t;(function (module, exports) {\n' +
  agentSidebarView +
  '\n\t\t\t})(module, module.exports)\n' +
  '\t\t\treturn module.exports\n' +
  '\t\t})()\n' +
  '\t\tconst createAgentSidebarView = agentSidebarModule.createAgentSidebar\n' +
  '\t\tconst AGENT_TAB_NS = agentSidebarModule.AGENT_TAB_NS\n' +
  '\t\tconst AGENT_TAB_COPY = agentSidebarModule.AGENT_TAB_COPY\n' +
  '\t\tconst AGENT_TAB_CSS = agentSidebarModule.AGENT_TAB_CSS\n' +
  '\t\tconst agentSidebar = {\n' +
  '\t\t\tsessionOf: agentSidebarModule.agentSessionOf,\n' +
  '\t\t\tavailable: agentSidebarModule.available,\n' +
  '\t\t\topen: agentSidebarModule.openIn,\n' +
  '\t\t\tlabel: agentSidebarModule.label,\n' +
  '\t\t}\n'

const taskCard = read('views/task-card.cjs')
const taskCardWrapper =
  '\t\t\tconst TaskCard = (function () {\n' +
  '\t\t\t\tconst module = { exports: {} }\n' +
  '\t\t\t\t;(function (module, exports) {\n' +
  taskCard +
  '\n\t\t\t\t})(module, module.exports)\n' +
  '\t\t\t\tconst factory = module.exports.createTaskCard\n' +
  '\t\t\t\treturn factory({\n' +
  '\t\t\t\t\tReact: React,\n' +
  '\t\t\t\t\th: h,\n' +
  '\t\t\t\t\ttcBaseName: tcBaseName,\n' +
  '\t\t\t\t\ttcIsInvestigation: tcIsInvestigation,\n' +
  '\t\t\t\t\ttcKindOf: tcKindOf,\n' +
  '\t\t\t\t\ttcLease: tcLease,\n' +
  '\t\t\t\t\ttcMergeLabel: tcMergeLabel,\n' +
  '\t\t\t\t\ttcMergeOf: tcMergeOf,\n' +
  '\t\t\t\t\ttcMergeTone: tcMergeTone,\n' +
  '\t\t\t\t\ttcPhaseLabel: tcPhaseLabel,\n' +
  '\t\t\t\t\ttcPhaseTone: tcPhaseTone,\n' +
  '\t\t\t\t\ttcReviewLabel: tcReviewLabel,\n' +
  '\t\t\t\t\ttcReviewOf: tcReviewOf,\n' +
  '\t\t\t\t\ttcReviewTone: tcReviewTone,\n' +
  '\t\t\t\t\ttcRound: tcRound,\n' +
  '\t\t\t\t\ttcStageQueued: tcStageQueued,\n' +
  '\t\t\t\t\ttcTestLabel: tcTestLabel,\n' +
  '\t\t\t\t\ttcTestOf: tcTestOf,\n' +
  '\t\t\t\t\ttcTestTone: tcTestTone,\n' +
  '\t\t\t\t\ttoneForDependency: toneForDependency,\n' +
  '\t\t\t\t\twaitingChip: waitingChip,\n' +
  '\t\t\t\t\tagentSidebar: agentSidebar,\n' +
  '\t\t\t\t})\n' +
  '\t\t\t})()\n'
const column = read('views/column.cjs')
const columnWrapper =
  '\t\t\tconst Column = (function () {\n' +
  '\t\t\t\tconst module = { exports: {} }\n' +
  '\t\t\t\t;(function (module, exports) {\n' +
  column +
  '\n\t\t\t\t})(module, module.exports)\n' +
  '\t\t\t\tconst factory = module.exports.createColumn\n' +
  '\t\t\t\treturn factory({ h: h, TaskCard: TaskCard })\n' +
  '\t\t\t})()\n'
const board = read('views/board.cjs')
const boardWrapper =
  '\t\t\tconst Board = (function () {\n' +
  '\t\t\t\tconst module = { exports: {} }\n' +
  '\t\t\t\t;(function (module, exports) {\n' +
  board +
  '\n\t\t\t\t})(module, module.exports)\n' +
  '\t\t\t\tconst factory = module.exports.createBoard\n' +
  '\t\t\t\treturn factory({\n' +
  '\t\t\t\t\tReact: React,\n' +
  '\t\t\t\t\th: h,\n' +
  '\t\t\t\t\tTaskCard: TaskCard,\n' +
  '\t\t\t\t\tColumn: Column,\n' +
  '\t\t\t\t\ttcTime: tcTime,\n' +
  '\t\t\t\t\ttcKindOf: tcKindOf,\n' +
  '\t\t\t\t\ttcFirstNonEmptyColumn: tcFirstNonEmptyColumn,\n' +
  '\t\t\t\t\ttcColumnCollapsed: tcColumnCollapsed,\n' +
  '\t\t\t\t\ttcWriteColumnCollapsed: tcWriteColumnCollapsed,\n' +
  '\t\t\t\t\tDONE_COLUMN_PREVIEW: DONE_COLUMN_PREVIEW,\n' +
  '\t\t\t\t\tboardUiState: boardUiState,\n' +
  '\t\t\t\t})\n' +
  '\t\t\t})()\n'
const doneAll = read('views/done-all-drawer.cjs')
const doneAllWrapper =
  '\t\t\tconst DoneAllDrawer = (function () {\n' +
  '\t\t\t\tconst module = { exports: {} }\n' +
  '\t\t\t\t;(function (module, exports) {\n' +
  doneAll +
  '\n\t\t\t\t})(module, module.exports)\n' +
  '\t\t\t\tconst factory = module.exports.createDoneAllDrawer\n' +
  '\t\t\t\treturn factory({ React: React, h: h, doneAllState: doneAllState, tcDayKey: tcDayKey })\n' +
  '\t\t\t})()\n'
const queue = read('views/queue.cjs')
const queueWrapper =
  '\t\t\tconst { QueueRow, QueueView } = (function () {\n' +
  '\t\t\t\tconst module = { exports: {} }\n' +
  '\t\t\t\t;(function (module, exports) {\n' +
  queue +
  '\n\t\t\t\t})(module, module.exports)\n' +
  '\t\t\t\tconst factory = module.exports.createQueueViews\n' +
  '\t\t\t\treturn factory({ h: h })\n' +
  '\t\t\t})()\n'
const workers = read('views/workers.cjs')
const workersWrapper =
  '\t\t\tconst WorkersView = (function () {\n' +
  '\t\t\t\tconst module = { exports: {} }\n' +
  '\t\t\t\t;(function (module, exports) {\n' +
  workers +
  '\n\t\t\t\t})(module, module.exports)\n' +
  '\t\t\t\tconst factory = module.exports.createWorkersView\n' +
  '\t\t\t\treturn factory({ React: React, h: h, tcBaseName: tcBaseName, tcAgentTreeOf: tcAgentTreeOf, AgentRow: AgentRow, copyToClipboard: copyToClipboard })\n' +
  '\t\t\t})()\n'
const agentRow = read('views/agent-row.cjs')
const agentRowWrapper =
  '\t\t\tconst AgentRow = (function () {\n' +
  '\t\t\t\tconst module = { exports: {} }\n' +
  '\t\t\t\t;(function (module, exports) {\n' +
  agentRow +
  '\n\t\t\t\t})(module, module.exports)\n' +
  '\t\t\t\tconst factory = module.exports.createAgentRow\n' +
  '\t\t\t\treturn factory({ h: h, roleKindLabel: roleKindLabel, tcAgentStatusKey: tcAgentStatusKey })\n' +
  '\t\t\t})()\n'
const roleCreateForm = read('views/role-create-form.cjs')
const roleCreateFormWrapper =
  '\t\t\tconst RoleCreateForm = (function () {\n' +
  '\t\t\t\tconst module = { exports: {} }\n' +
  '\t\t\t\t;(function (module, exports) {\n' +
  roleCreateForm +
  '\n\t\t\t\t})(module, module.exports)\n' +
  '\t\t\t\tconst factory = module.exports.createRoleCreateForm\n' +
  '\t\t\t\treturn factory({ React: React, h: h, tcSplitList: tcSplitList, roleKindLabel: roleKindLabel })\n' +
  '\t\t\t})()\n'
const rolesView = read('views/roles-view.cjs')
const rolesViewWrapper =
  '\t\t\tconst RolesView = (function () {\n' +
  '\t\t\t\tconst module = { exports: {} }\n' +
  '\t\t\t\t;(function (module, exports) {\n' +
  rolesView +
  '\n\t\t\t\t})(module, module.exports)\n' +
  '\t\t\t\tconst factory = module.exports.createRolesView\n' +
  '\t\t\t\treturn factory({ React: React, h: h, RolesEditor: RolesEditor, tcAgentTreeOf: tcAgentTreeOf })\n' +
  '\t\t\t})()\n'
const rolesEditor = read('views/roles-editor.cjs')
const rolesEditorWrapper =
  '\t\t\tconst RolesEditor = (function () {\n' +
  '\t\t\t\tconst module = { exports: {} }\n' +
  '\t\t\t\t;(function (module, exports) {\n' +
  rolesEditor +
  '\n\t\t\t\t})(module, module.exports)\n' +
  '\t\t\t\tconst factory = module.exports.createRolesEditor\n' +
  '\t\t\t\treturn factory({\n' +
  '\t\t\t\t\tReact: React,\n' +
  '\t\t\t\t\th: h,\n' +
  '\t\t\t\t\troleResultBanner: roleResultBanner,\n' +
  '\t\t\t\t\ttableWrap: tableWrap,\n' +
  '\t\t\t\t\troleBoundProfile: roleBoundProfile,\n' +
  '\t\t\t\t\troleSelectableProfiles: roleSelectableProfiles,\n' +
  '\t\t\t\t\troleProfileCopy: roleProfileCopy,\n' +
  '\t\t\t\t\tRoleCreateForm: RoleCreateForm,\n' +
  '\t\t\t\t\troleErrorText: roleErrorText,\n' +
  '\t\t\t\t\troleKindLabel: roleKindLabel,\n' +
  '\t\t\t\t\ttcSplitList: tcSplitList,\n' +
  '\t\t\t\t\troleEditorState: roleEditorState,\n' +
  '\t\t\t\t\tROLE_EDITOR_KINDS: ROLE_EDITOR_KINDS,\n' +
  '\t\t\t\t\tROLE_EDITOR_STAGES: ROLE_EDITOR_STAGES,\n' +
  '\t\t\t\t\tcopyToClipboard: copyToClipboard,\n' +
  '\t\t\t\t})\n' +
  '\t\t\t})()\n'
const statusView = read('views/status-view.cjs')
const statusViewWrapper =
  '\t\t\tconst StatusView = (function () {\n' +
  '\t\t\t\tconst module = { exports: {} }\n' +
  '\t\t\t\t;(function (module, exports) {\n' +
  statusView +
  '\n\t\t\t\t})(module, module.exports)\n' +
  '\t\t\t\tconst factory = module.exports.createStatusView\n' +
  '\t\t\t\treturn factory({\n' +
  '\t\t\t\t\tReact: React,\n' +
  '\t\t\t\t\th: h,\n' +
  '\t\t\t\t\tstatusUiState: statusUiState,\n' +
  '\t\t\t\t\tworktreeCleanupUi: worktreeCleanupUi,\n' +
  '\t\t\t\t\tactorDisplay: actorDisplay,\n' +
  '\t\t\t\t\tmergeActorOf: mergeActorOf,\n' +
  '\t\t\t\t\troleKindLabel: roleKindLabel,\n' +
  '\t\t\t\t\ttcAgentTreeOf: tcAgentTreeOf,\n' +
  '\t\t\t\t\ttcAgentStatusKey: tcAgentStatusKey,\n' +
  '\t\t\t\t\ttestSummaryText: testSummaryText,\n' +
  '\t\t\t\t\ttcAgo: tcAgo,\n' +
  '\t\t\t\t\ttcMergeOf: tcMergeOf,\n' +
  '\t\t\t\t\ttcSessionIdInfo: tcSessionIdInfo,\n' +
  '\t\t\t\t\ttcStageQueued: tcStageQueued,\n' +
  '\t\t\t\t\tcopyToClipboard: copyToClipboard,\n' +
  '\t\t\t\t})\n' +
  '\t\t\t})()\n'
const detailView = read('views/detail-view.cjs')
const detailViewWrapper =
  '\t\t\tconst DetailView = (function () {\n' +
  '\t\t\t\tconst module = { exports: {} }\n' +
  '\t\t\t\t;(function (module, exports) {\n' +
  detailView +
  '\n\t\t\t\t})(module, module.exports)\n' +
  '\t\t\t\tconst factory = module.exports.createDetailView\n' +
  '\t\t\t\treturn factory({\n' +
  '\t\t\t\t\tReact: React,\n' +
  '\t\t\t\t\th: h,\n' +
  '\t\t\t\t\tdetailUiState: detailUiState,\n' +
  '\t\t\t\t\tactorDisplay: actorDisplay,\n' +
  '\t\t\t\t\tmergeActorOf: mergeActorOf,\n' +
  '\t\t\t\t\ttcAgentTreeOf: tcAgentTreeOf,\n' +
  '\t\t\t\t\ttestSummaryText: testSummaryText,\n' +
  '\t\t\t\t\ttoneForDependency: toneForDependency,\n' +
  '\t\t\t\t\twaitingChip: waitingChip,\n' +
  '\t\t\t\t\ttcAgo: tcAgo,\n' +
  '\t\t\t\t\ttcIsInvestigation: tcIsInvestigation,\n' +
  '\t\t\t\t\ttcMergeLabel: tcMergeLabel,\n' +
  '\t\t\t\t\ttcMergeOf: tcMergeOf,\n' +
  '\t\t\t\t\ttcPhaseLabel: tcPhaseLabel,\n' +
  '\t\t\t\t\ttcReportBlocks: tcReportBlocks,\n' +
  '\t\t\t\t\ttcReviewLabel: tcReviewLabel,\n' +
  '\t\t\t\t\ttcReviewOf: tcReviewOf,\n' +
  '\t\t\t\t\ttcRound: tcRound,\n' +
  '\t\t\t\t\ttcStatusKey: tcStatusKey,\n' +
  '\t\t\t\t\ttcTestLabel: tcTestLabel,\n' +
  '\t\t\t\t\ttcTestOf: tcTestOf,\n' +
  '\t\t\t\t\tagentSidebar: agentSidebar,\n' +
  '\t\t\t\t})\n' +
  '\t\t\t})()\n'
const taskForm = read('views/task-form.cjs')
const taskFormWrapper =
  '\t\t\tconst TaskForm = (function () {\n' +
  '\t\t\t\tconst module = { exports: {} }\n' +
  '\t\t\t\t;(function (module, exports) {\n' +
  taskForm +
  '\n\t\t\t\t})(module, module.exports)\n' +
  '\t\t\t\tconst factory = module.exports.createTaskForm\n' +
  '\t\t\t\treturn factory({\n' +
  '\t\t\t\t\tReact: React,\n' +
  '\t\t\t\t\th: h,\n' +
  '\t\t\t\t\tModal: Modal,\n' +
  '\t\t\t\t\ttcParseList: tcParseList,\n' +
  '\t\t\t\t\ttcParseFiles: tcParseFiles,\n' +
  '\t\t\t\t\ttcErrorMessage: tcErrorMessage,\n' +
  '\t\t\t\t\tstore: store,\n' +
  '\t\t\t\t})\n' +
  '\t\t\t})()\n'
const settingsForm = read('views/settings-form.cjs')
const settingsFormWrapper =
  '\t\t\tconst SettingsForm = (function () {\n' +
  '\t\t\t\tconst module = { exports: {} }\n' +
  '\t\t\t\t;(function (module, exports) {\n' +
  settingsForm +
  '\n\t\t\t\t})(module, module.exports)\n' +
  '\t\t\t\tconst factory = module.exports.createSettingsForm\n' +
  '\t\t\t\treturn factory({\n' +
  '\t\t\t\t\tReact: React,\n' +
  '\t\t\t\t\th: h,\n' +
  '\t\t\t\t\tstore: store,\n' +
  '\t\t\t\t})\n' +
  '\t\t\t})()\n'
const settingsPage = read('views/settings-page.cjs')
const settingsPageWrapper =
  '\t\t\tconst settingsViews = (function () {\n' +
  '\t\t\t\tconst module = { exports: {} }\n' +
  '\t\t\t\t;(function (module, exports) {\n' +
  settingsPage +
  '\n\t\t\t\t})(module, module.exports)\n' +
  '\t\t\t\treturn module.exports.createSettingsViews({ React: React, h: h, SettingsForm: SettingsForm })\n' +
  '\t\t\t})()\n' +
  '\t\t\tconst SettingsPage = settingsViews.SettingsPage\n' +
  '\t\t\tconst createSettingsCard = settingsViews.createSettingsCard\n'
const projectForm = read('views/project-form.cjs')
const projectFormWrapper =
  '\t\t\tconst ProjectForm = (function () {\n' +
  '\t\t\t\tconst module = { exports: {} }\n' +
  '\t\t\t\t;(function (module, exports) {\n' +
  projectForm +
  '\n\t\t\t\t})(module, module.exports)\n' +
  '\t\t\t\tconst factory = module.exports.createProjectForm\n' +
  '\t\t\t\treturn factory({\n' +
  '\t\t\t\t\tReact: React,\n' +
  '\t\t\t\t\th: h,\n' +
  '\t\t\t\t\tModal: Modal,\n' +
  '\t\t\t\t\tprojectFormState: projectFormState,\n' +
  '\t\t\t\t\tstore: store,\n' +
  '\t\t\t\t\ttcErrorMessage: tcErrorMessage,\n' +
  '\t\t\t\t})\n' +
  '\t\t\t})()\n'
const decisionModal = read('views/decision-modal.cjs')
const decisionModalWrapper =
  '\t\t\tconst DecisionModal = (function () {\n' +
  '\t\t\t\tconst module = { exports: {} }\n' +
  '\t\t\t\t;(function (module, exports) {\n' +
  decisionModal +
  '\n\t\t\t\t})(module, module.exports)\n' +
  '\t\t\t\tconst factory = module.exports.createDecisionModal\n' +
  '\t\t\t\treturn factory({ React: React, h: h })\n' +
  '\t\t\t})()\n'
const decisionOverlay = read('views/decision-overlay.cjs')
const decisionOverlayWrapper =
  '\t\t\tconst DecisionOverlay = (function () {\n' +
  '\t\t\t\tconst module = { exports: {} }\n' +
  '\t\t\t\t;(function (module, exports) {\n' +
  decisionOverlay +
  '\n\t\t\t\t})(module, module.exports)\n' +
  '\t\t\t\tconst factory = module.exports.createDecisionOverlay\n' +
  '\t\t\t\treturn factory({\n' +
  '\t\t\t\t\tReact: React,\n' +
  '\t\t\t\t\th: h,\n' +
  '\t\t\t\t\tDecisionModal: DecisionModal,\n' +
  '\t\t\t\t\tstore: store,\n' +
  '\t\t\t\t\tuseTranslate: useTranslate,\n' +
  '\t\t\t\t\tuseSnapshot: useSnapshot,\n' +
  '\t\t\t\t\ttcErrorMessage: tcErrorMessage,\n' +
  '\t\t\t\t})\n' +
  '\t\t\t})()\n'
const glyph = read('views/glyph.cjs')
const glyphWrapper =
  '\t\t\tconst Glyph = (function () {\n' +
  '\t\t\t\tconst module = { exports: {} }\n' +
  '\t\t\t\t;(function (module, exports) {\n' +
  glyph +
  '\n\t\t\t\t})(module, module.exports)\n' +
  '\t\t\t\tconst factory = module.exports.createGlyph\n' +
  '\t\t\t\treturn factory({ h: h })\n' +
  '\t\t\t})()\n'
// T-243: the history drawer is its own module so it can be unit-tested without
// the panel. Its ONE Host read (the paged /meta history scope) is the
// tcHistorySessionsPage helper the head part defines, so a view module never
// builds a route by itself.
const historyView = read('views/history-view.cjs')
const historyViewWrapper =
  '\t\t\tconst historyViewModule = (function () {\n' +
  '\t\t\t\tconst module = { exports: {} }\n' +
  '\t\t\t\t;(function (module, exports) {\n' +
  historyView +
  '\n\t\t\t\t})(module, module.exports)\n' +
  '\t\t\t\treturn module.exports\n' +
  '\t\t\t})()\n' +
  '\t\t\tconst historyViews = historyViewModule.createHistoryView({\n' +
  '\t\t\t\tReact: React,\n' +
  '\t\t\t\th: h,\n' +
  '\t\t\t\tloadSessions: tcHistorySessionsPage,\n' +
  '\t\t\t\ttcAgo: tcAgo,\n' +
  '\t\t\t\ttcMergeOf: tcMergeOf,\n' +
  '\t\t\t\ttcMergeLabel: tcMergeLabel,\n' +
  '\t\t\t\ttcMergeTone: tcMergeTone,\n' +
  '\t\t\t})\n' +
  '\t\t\tconst HistoryView = historyViews.HistoryView\n' +
  '\t\t\tconst historyReset = historyViews.historyReset\n'
const taskCenter = read('views/task-center.cjs')
const taskCenterWrapper =
  '\t\t\tconst TaskCenter = (function () {\n' +
  '\t\t\t\tconst module = { exports: {} }\n' +
  '\t\t\t\t;(function (module, exports) {\n' +
  taskCenter +
  '\n\t\t\t\t})(module, module.exports)\n' +
  '\t\t\t\tconst factory = module.exports.createTaskCenter\n' +
  '\t\t\t\treturn factory({\n' +
  '\t\t\t\t\tReact: React,\n' +
  '\t\t\t\t\th: h,\n' +
  '\t\t\t\t\tBoard: Board,\n' +
  '\t\t\t\t\tQueueView: QueueView,\n' +
  '\t\t\t\t\tWorkersView: WorkersView,\n' +
  '\t\t\t\t\tStatusView: StatusView,\n' +
  '\t\t\t\t\tRolesView: RolesView,\n' +
  '\t\t\t\t\tDetailView: DetailView,\n' +
  '\t\t\t\t\tDoneAllDrawer: DoneAllDrawer,\n' +
  // T-243: the status page's history entry mounts this drawer; the panel also
  // gets the cursor reset and the one Host call a session row makes.
  '\t\t\t\t\tHistoryView: HistoryView,\n' +
  '\t\t\t\t\thistoryReset: historyReset,\n' +
  '\t\t\t\t\topenSessionConversation: tcOpenSessionConversation,\n' +
  '\t\t\t\t\tTaskForm: TaskForm,\n' +
  '\t\t\t\t\tSettingsPage: SettingsPage,\n' +
  // T-205: the engine-path section writes the bundle's config scope. apply()
  // registers that scope through configForms; this reader is called at render
  // time, so the panel page always sees the current service (null if absent).
  '\t\t\t\t\tengineScopeOf: function () {\n' +
  '\t\t\t\t\t\ttry {\n' +
  '\t\t\t\t\t\t\tconst context = tcHostContext\n' +
  '\t\t\t\t\t\t\tconst service = context !== null && context !== undefined && typeof context.get === \'function\' ? context.get(\'configForms\') : null\n' +
  '\t\t\t\t\t\t\tconst forms = service !== null && service !== undefined && service.configForms !== undefined && service.configForms !== null ? service.configForms : service\n' +
  '\t\t\t\t\t\t\treturn forms !== null && forms !== undefined && typeof forms.get === \'function\' ? forms.get(ENTRY_NS) : null\n' +
  '\t\t\t\t\t\t} catch (error) {\n' +
  '\t\t\t\t\t\t\treturn null\n' +
  '\t\t\t\t\t\t}\n' +
  '\t\t\t\t\t},\n' +
  '\t\t\t\t\tProjectForm: ProjectForm,\n' +
  '\t\t\t\t\tDecisionModal: DecisionModal,\n' +
  '\t\t\t\t\tuseTranslate: useTranslate,\n' +
  '\t\t\t\t\tuseSnapshot: useSnapshot,\n' +
  '\t\t\t\t\tuseNow: useNow,\n' +
  '\t\t\t\t\tpanelState: panelState,\n' +
  '\t\t\t\t\tprojectFormState: projectFormState,\n' +
  '\t\t\t\t\tdoneAllReset: doneAllReset,\n' +
  '\t\t\t\t\tprojectMismatchOf: projectMismatchOf,\n' +
  '\t\t\t\t\tprojectSourceKey: projectSourceKey,\n' +
  '\t\t\t\t\tprojectSourceLabel: projectSourceLabel,\n' +
  '\t\t\t\t\ttcAgo: tcAgo,\n' +
  '\t\t\t\t\ttcAgentTreeOf: tcAgentTreeOf,\n' +
  '\t\t\t\t\ttcAgentStatusKey: tcAgentStatusKey,\n' +
  '\t\t\t\t\troleKindLabel: roleKindLabel,\n' +
  '\t\t\t\t\tcopyToClipboard: copyToClipboard,\n' +
  '\t\t\t\t\tstore: store,\n' +
  '\t\t\t\t})\n' +
  '\t\t\t})()\n'
const viewsCore = read('30-views-core.part')
  .replace(/\t+\/\* TASK_CARD_MODULE \*\//, taskCardWrapper)
  .replace(/\t+\/\* COLUMN_MODULE \*\//, columnWrapper)
  .replace(/\t+\/\* BOARD_MODULE \*\//, boardWrapper)

const bundle =
  read('00-head.part') +
  selectorWrapper +
  read('15-client-state.part') +
  storeWrapper +
  agentSidebarWrapper +
  VIEW_PARTS.map((name) => {
    if (name === '30-views-core.part') return viewsCore
    if (name === '32-views-roles.part') return read(name).replace(/\t+\/\* ROLE_CREATE_FORM_MODULE \*\//, roleCreateFormWrapper).replace(/\t+\/\* ROLES_EDITOR_MODULE \*\//, rolesEditorWrapper).replace(/\t+\/\* ROLES_VIEW_MODULE \*\//, rolesViewWrapper).replace(/\t+\/\* STATUS_VIEW_MODULE \*\//, statusViewWrapper)
    if (name === '34-views-detail.part') return read(name).replace(/\t+\/\* DETAIL_VIEW_MODULE \*\//, detailViewWrapper)
    if (name === '35-views-forms.part') return read(name).replace(/\t+\/\* TASK_FORM_MODULE \*\//, taskFormWrapper).replace(/\t+\/\* SETTINGS_FORM_MODULE \*\//, settingsFormWrapper).replace(/\t+\/\* SETTINGS_PAGE_MODULE \*\//, settingsPageWrapper).replace(/\t+\/\* PROJECT_FORM_MODULE \*\//, projectFormWrapper)
    if (name === '36-views-shell.part') return read(name).replace(/\t+\/\* GLYPH_MODULE \*\//, glyphWrapper).replace(/\t+\/\* TASK_CENTER_MODULE \*\//, historyViewWrapper + decisionModalWrapper + taskCenterWrapper).replace(/\t+\/\* DECISION_OVERLAY_MODULE \*\//, decisionOverlayWrapper)
    return read(name)
  }).join('').replace(/\t+\/\* DONE_ALL_MODULE \*\//, doneAllWrapper).replace(/\t+\/\* QUEUE_VIEWS_MODULE \*\//, queueWrapper).replace(/\t+\/\* AGENT_ROW_MODULE \*\//, agentRowWrapper).replace(/\t+\/\* WORKERS_VIEW_MODULE \*\//, workersWrapper) +
  read('40-tail.part')

const check = process.argv.indexOf('--check') >= 0
if (check) {
  const current = readFileSync(OUT, 'utf8')
  if (current !== bundle) {
    console.error('build:client: client/client.js is out of date; run npm run build:client')
    process.exit(1)
  }
  console.log('build:client: client/client.js is up to date (' + String(bundle.length) + ' chars)')
} else {
  writeFileSync(OUT, bundle)
  console.log('build:client: wrote client/client.js (' + String(bundle.length) + ' chars)')
}
