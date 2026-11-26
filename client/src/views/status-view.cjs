/**
 * Status view module.
 *
 * Extracted from the status fragment; React, h, the status/worktree UI state,
 * shared labels and the merge/activity helpers are injected by the build.
 */
function createStatusView(deps) {
	// T-155: the session filter survives a remount (view switch) like the other
	// panel UI state.
	const statusUi = { sessionFilter: 'all' }

	const React = deps.React
	const h = deps.h
	const statusUiState = deps.statusUiState
	const worktreeCleanupUi = deps.worktreeCleanupUi
	const actorDisplay = deps.actorDisplay
	const mergeActorOf = deps.mergeActorOf
	const roleKindLabel = deps.roleKindLabel
	const testSummaryText = deps.testSummaryText
	const tcAgentTreeOf = deps.tcAgentTreeOf
	const tcAgentStatusKey = deps.tcAgentStatusKey
	const tcAgo = deps.tcAgo
	const tcMergeOf = deps.tcMergeOf
	const tcSessionIdInfo = deps.tcSessionIdInfo
	const tcStageQueued = deps.tcStageQueued
	const copyToClipboard = deps.copyToClipboard

	function StatusView(props) {
		const t = props.t
		const snapshot = props.snapshot
		const now = props.now
		const store = props.store
		// Mirrored into a module store so a re-mount (view switch, polling) keeps
		// the toggle/menu state; the React state still drives the live render.
		const [showAllActivity, setShowAllActivity] = React.useState(statusUiState.showAll === true)
		const [openSession, setOpenSession] = React.useState(statusUiState.session)
		const [copied, setCopied] = React.useState(statusUiState.copied)
		// T-143: bump to re-render the worktree cleanup panel (state lives in the module store).
		const [, setCleanupTick] = React.useState(0)
		// T-249: the cleanup panel's requests outlive a view switch, so an answer can
		// land after the page unmounted. The ref is stable for the life of the mount:
		// the module state still advances, but a dead page never calls setState.
		const cleanupAlive = React.useRef(true)
		React.useEffect(function () {
			cleanupAlive.current = true
			return function () { cleanupAlive.current = false }
		}, [])
		const dispatch = snapshot.dispatch === undefined || snapshot.dispatch === null ? { state: 'paused' } : snapshot.dispatch
		const active = dispatch.state === 'running'
		const counts = snapshot.counts === undefined || snapshot.counts === null ? {} : snapshot.counts
		const archivedCount = Number.isFinite(snapshot.archivedCount) ? snapshot.archivedCount : 0
		const archiveRange = snapshot.archiveRange === undefined ? null : snapshot.archiveRange
		// T-243: the project/session scope. The history entry near the top reads the
		// same block the session table further down renders, so the entry can never
		// describe a different scope than the table under it.
		const scope = snapshot.scope !== null && snapshot.scope !== undefined && typeof snapshot.scope === 'object' ? snapshot.scope : null
		const sessionRows = scope !== null && Array.isArray(scope.sessionSummaries) ? scope.sessionSummaries.filter(function (row) { return row !== null && typeof row === 'object' }) : []
		const currentSession = scope !== null && typeof scope.panelSession === 'string' && scope.panelSession !== '' ? scope.panelSession : null
		// T-243: is there a history BEYOND this page? The hot scope already carries
		// the project's whole session count and its archived count, so the entry is
		// honest without a second request: more sessions than the hot page holds, or
		// any host-archived session, or any archived card, means the walk has rows.
		const archivedSessions = scope !== null && Number.isFinite(scope.archivedTotal) ? scope.archivedTotal : 0
		const recordedSessions = scope !== null && Number.isFinite(scope.total) ? scope.total : null
		const historyAvailable = archivedCount > 0 || archivedSessions > 0 || (scope !== null && scope.truncated === true)
		// How full the board FILE is: the status page warns at 50%/75% of the cap
		// long before the board would refuse to load at all.
		const boardSize = snapshot.boardSize === undefined || snapshot.boardSize === null ? null : snapshot.boardSize
		const boardSizeWarn = boardSize !== null && (boardSize.level === 'half' || boardSize.level === 'three-quarters')
		const tasks = Array.isArray(snapshot.tasks) ? snapshot.tasks : []
		// T-154: the merge queue is the MERGER's real reading (active/queued/last).
		// snapshot.queue is the DISPATCH queue (ready cards) and must never be shown
		// as merges; a host without a merger answers null, and that is not zero.
		const mergeQueue = snapshot.mergeQueue !== null && snapshot.mergeQueue !== undefined && typeof snapshot.mergeQueue === 'object' ? snapshot.mergeQueue : null
		const mergeQueued = mergeQueue !== null && Number.isFinite(mergeQueue.queued) ? mergeQueue.queued : null
		const mergeActive = mergeQueue !== null && Number.isFinite(mergeQueue.active) ? mergeQueue.active : null
		const scheduler = snapshot.scheduler === undefined || snapshot.scheduler === null ? null : snapshot.scheduler
		const running = tasks.filter(function (task) { return task.status === 'running' })
		const maxConcurrent = dispatch.maxConcurrent === undefined || dispatch.maxConcurrent === null ? 3 : dispatch.maxConcurrent
		const ready = counts.ready === undefined || counts.ready === null ? 0 : counts.ready
		const blocked = counts.blocked || 0
		// T-228: the status page owns the dispatch queue now. snapshot.queue is the
		// Host's READY list (what dispatch takes next); a pending card whose
		// dependency is not ready is the WAITING half. Both render as rows that
		// open the same task detail a board card opens.
		const queue = Array.isArray(snapshot.queue)
			? snapshot.queue.filter(function (task) { return task !== null && task !== undefined && typeof task === 'object' })
			: []
		const waitingQueue = tasks.filter(function (task) {
			if (task === null || task === undefined || task.status !== 'pending') return false
			const dependency = task.dependency === null || task.dependency === undefined ? null : task.dependency
			return dependency === null || dependency.state !== 'ready'
		})
		// T-236: ONE block. The store projects the inventory (/meta) and the lazy
		// probe (/worktrees) into it from the worktrees domain, so this page renders
		// rows that already carry their verdict — it never merges two answers and
		// never calls the endpoint itself.
		const worktrees = snapshot.worktrees
		const worktreeProbe = worktrees !== null && worktrees !== undefined && worktrees.probe !== null && typeof worktrees.probe === 'object' ? worktrees.probe : null
		const worktreeProbeState = worktreeProbe === null ? 'idle' : typeof worktreeProbe.status === 'string' ? worktreeProbe.status : 'idle'
		const activity = snapshot.activity
		// T-111: the sweep is telemetry, not an event.
		const lastSweep = snapshot.lastSweep !== null && snapshot.lastSweep !== undefined && typeof snapshot.lastSweep.at === 'string' ? snapshot.lastSweep : null
		const entries = activity !== null && activity !== undefined && Array.isArray(activity.entries) ? activity.entries : []
		// v3: the live execution tree is the only membership source. One resolver is
		// shared with the detail page: the tool writes @labels, the panel resolves
		// them against the root Agent plus its live children (unresolved ids stay
		// verbatim).
		const agentTree = tcAgentTreeOf(snapshot)
		const roster = []
		if (agentTree.root !== null) roster.push({ id: agentTree.root.id, name: agentTree.root.name, kind: agentTree.root.role })
		agentTree.members.forEach(function (member) { roster.push({ id: member.id, name: member.name, kind: member.role }) })
		function memberName(value, byName, fallbackKey) {
			return actorDisplay(value, byName, roster, t, fallbackKey)
		}
		// T-169: pauseSource is the audit vocabulary (user/preflight/scheduler/worktree);
		// legacy/null pause records must still render as a safe "unknown/legacy" label.
		function pauseSourceLabelOf(value) {
			if (value === 'user') return t('pauseSourceUser')
			if (value === 'preflight') return t('pauseSourcePreflight')
			if (value === 'scheduler') return t('pauseSourceScheduler')
			if (value === 'worktree') return t('pauseSourceWorktree')
			return t('pauseSourceLegacy')
		}
		function whyNotRunning() {
			if (active !== true) {
		const since = typeof dispatch.since === 'string' ? dispatch.since : null
		const by = typeof dispatch.by === 'string' && dispatch.by !== '' ? memberName(dispatch.by) : null
		// T-169: when the audit source is known, the dedicated source line names it
		// readably; do not echo the raw internal token (preflight/scheduler) here.
		const knownPauseSource = typeof dispatch.pauseSource === 'string' && ['user', 'preflight', 'scheduler', 'worktree', 'legacy'].indexOf(dispatch.pauseSource) >= 0
		const who = knownPauseSource ? null : by === null ? null : by
		if (since === null) return t('statusWhyPaused') + (who === null ? '' : '（' + t('statusPausedBy').replace('{by}', who) + '）')
		const clock = new Date(since).toTimeString().slice(0, 5)
		return t('statusWhyPaused') + '（' + clock + (who === null ? '' : ' ' + t('statusPausedBy').replace('{by}', who)) + '）'
			}
			if (ready === 0) return t('statusWhyNoReady')
			if (running.length >= maxConcurrent) return t('statusWhyFull')
			if (blocked > 0) return t('statusWhyBlocked').replace('{n}', String(blocked))
			return t('statusWhyRunning')
		}


		// ── the activity stream: the Host's board-derived timeline (T-111) ──
		// The Host derives these from each card's history + merge record, so they
		// survive a restart and a 5-second heartbeat cannot flush them. The panel
		// only formats them (time · event · object).
		function shortSha(value) {
			return typeof value === 'string' && value !== '' ? value.slice(0, 7) : ''
		}
		/**
		 * T-111: what one board transition MEANS — the same note-aware rule the
		 * Host applies. from/to alone fabricated a review-pass for every
		 * candidate build and a test-pass for every merge.
		 */
		function historyMeaning(from, to, note) {
			if (/^(?:merge request )?merged\b/.test(note)) return { kind: 'merge' }
			if (to === 'pending') {
		if (from === null) return { kind: 'create' }
		if (from === 'running' || from === 'blocked' || from === 'cancelled' || from === 'done') return { kind: 'retry' }
		return null
			}
			if (to === 'running') {
		if (from === 'reviewing') return { kind: 'review-reject' }
		if (from === 'testing') return { kind: 'test-fail' }
		if (from === 'pending' || from === null) return { kind: 'dispatch' }
		return null
			}
			if (to === 'reviewing') return from === 'reviewing' ? null : { kind: 'submit' }
			if (to === 'testing') {
		if (from === 'reviewing') return { kind: 'review-pass' }
		if (from === 'testing') return /^tests passed/.test(note) ? { kind: 'test-pass' } : null
		return null
			}
			if (to === 'blocked') return { kind: 'blocked' }
			if (to === 'cancelled') return { kind: 'cancel' }
			return null
		}
		const stream = []
		const derivedEvents =
			snapshot.activityEvents !== null && snapshot.activityEvents !== undefined && Array.isArray(snapshot.activityEvents.entries)
		? snapshot.activityEvents.entries
		: []
		if (snapshot.activityEvents !== null && snapshot.activityEvents !== undefined) {
		derivedEvents.forEach(function (event) {
			if (event === null || typeof event !== 'object' || typeof event.at !== 'string') return
			const task = tasks.filter(function (entry) { return String(entry.id) === String(event.taskId) })[0]
			if (task === undefined) return
			const assignee =
		typeof event.byName === 'string' && event.byName !== ''
			? memberName(event.by, event.byName)
			: task.assignee !== null && task.assignee !== undefined && typeof task.assignee.name === 'string'
				? memberName(task.assignee.name)
				: null
			const note = typeof event.detail === 'string' && event.detail !== '' ? event.detail : null
			const isMerge = event.kind === 'merge' || event.kind === 'merge-rejected'
			const mergeTarget = isMerge && typeof event.target === 'string' && event.target !== '' ? event.target : '—'
			const mergeSha = isMerge && typeof event.sha === 'string' && event.sha !== '' ? shortSha(event.sha) : ''
			const html = isMerge
		? task.id + ' · ' + task.title + ' → ' + mergeTarget + (mergeSha === '' ? '' : ' · ' + mergeSha)
		: eventText(
				event.kind,
				task,
				assignee,
				task.review === undefined ? null : task.review,
				task.test === undefined ? null : task.test,
				{ at: event.at, by: event.by, byName: event.byName },
				note,
				Number.isFinite(event.eventRound) ? event.eventRound : 0,
				typeof event.sha === 'string' ? event.sha : '',
			)
			stream.push({ key: 'evt-' + event.key, at: event.at, type: event.kind, taskId: task.id, html: html, raw: note })
		})
		} else {
			// Legacy Host (no derived timeline yet): fall back to the card's own history.
			tasks.forEach(function (task) {
		const hist = Array.isArray(task.history) ? task.history.slice().sort(function (left, right) { return new Date(left.at).getTime() - new Date(right.at).getTime() }) : []
		const merge = tcMergeOf(task)
		const mergeAt = merge !== null && typeof merge.at === 'string' ? merge.at : null
		let reviewRound = 0
		hist.forEach(function (entry) {
			const to = typeof entry.to === 'string' ? entry.to : ''
			const from = typeof entry.from === 'string' ? entry.from : null
			const assignee = task.assignee !== null && task.assignee !== undefined && typeof task.assignee.name === 'string' ? memberName(task.assignee.name) : null
			const note = typeof entry.note === 'string' && entry.note !== '' ? entry.note : null
			const meaning = historyMeaning(from, to, note === null ? '' : note)
			if (meaning === null) return
			const type = meaning.kind
			// A return to review opens a round: the first approval is round 1.
			if (type === 'submit') reviewRound += 1
			// The merge record is the richer row for this same merge.
			if (type === 'merge' && mergeAt !== null && entry.at === mergeAt) return
			const noteSha = (function () {
				const match = /@([0-9a-fA-F]{7,40})/.exec(note === null ? '' : note)
				return match === null ? '' : match[1].slice(0, 7)
			})()
			stream.push({
				key: 'hist-' + task.id + '-' + String(entry.at) + '-' + type,
				at: entry.at,
				type: type,
				taskId: task.id,
				html: eventText(type, task, assignee, task.review === undefined ? null : task.review, task.test === undefined ? null : task.test, entry, note, reviewRound, noteSha),
				raw: note,
			})
		})
		if (merge !== null && mergeAt !== null) {
			const commit = typeof merge.mergeCommit === 'string' && merge.mergeCommit !== '' ? shortSha(merge.mergeCommit) : ''
			const mergeActor = mergeActorOf(task)
			stream.push({
				key: 'merge-' + task.id,
				at: merge.at,
				type: 'merge',
				taskId: task.id,
				html: task.id + ' · ' + task.title + ' → ' + (typeof merge.target === 'string' ? merge.target : '—') + (commit === '' ? '' : ' · ' + commit) + (mergeActor === null ? '' : ' · ' + memberName(mergeActor.by, mergeActor.byName, 'statusActorHost')),
				raw: typeof merge.output === 'string' ? merge.output.split('\n')[0] : null,
			})
		}
			})
		}
		// Host-only events that never appear as a status transition.
		entries.forEach(function (entry, index) {
			const kind = String(entry.kind === undefined || entry.kind === null ? '' : entry.kind)
			if (kind === 'sweep' || kind === 'worktree-create' || kind === 'worktree-remove') return
			if (kind === 'review-end' || kind === 'test-end' || kind === 'review-start' || kind === 'test-start' || kind === 'merge' || kind === 'role-config' || kind === 'role-provision' || kind === 'role-replace') return
			if (kind !== 'host-check' && kind !== 'error' && kind !== 'host-action-timeout') return
			if (typeof entry.taskId === 'string' && stream.some(function (event) { return event.taskId === entry.taskId && event.type === 'test-fail' })) return
			stream.push({
		key: 'sys-' + String(index),
		at: entry.at,
		type: kind === 'host-check' ? 'host-check' : 'blocked',
		taskId: typeof entry.taskId === 'string' ? entry.taskId : '',
		html: (typeof entry.taskId === 'string' && entry.taskId !== '' ? entry.taskId + ' · ' : '') + t(kind === 'host-check' ? 'evtHostCheck' : 'evtError'),
		raw: typeof entry.detail === 'string' ? entry.detail : null,
			})
		})
		stream.sort(function (left, right) { return new Date(right.at).getTime() - new Date(left.at).getTime() })
		const recentStream = stream.slice(0, 30)
		// The header reads the SAME event stream as the activity card (never the
		// raw host ring alone); a heartbeat-only board says so instead of going blank.
		const newestEventAt = recentStream.length === 0 ? null : recentStream[0].at
		const newestEntryAt = entries.length === 0 ? null : entries[0].at
		let newestAt = newestEventAt
		if (newestEntryAt !== null && (newestAt === null || new Date(newestEntryAt).getTime() > new Date(newestAt).getTime())) newestAt = newestEntryAt
		const lastActivityText = newestAt !== null
			? t('statusLastActivity') + ' ' + tcAgo(newestAt, now)
			: lastSweep !== null ? t('statusLastActivity') + ' ' + tcAgo(lastSweep.at, now) + ' · ' + t('statusOnlyHeartbeats') : null
		function reviewWho(entry, review) {
			const fromEvent = entry !== null && entry !== undefined && typeof entry.by === 'string' && entry.by !== ''
			const value = fromEvent ? entry.by : review === null ? null : review.by
			const name = fromEvent ? entry.byName : review === null ? null : review.byName
			return value === null || value === undefined ? '' : ' · ' + memberName(value, name, 'actorRoleReviewer')
		}
		function eventText(type, task, assignee, review, test, entry, note, eventRound, noteSha) {
			// The row already renders the kind as a chip, so the description starts
			// with the subject and never repeats the verb.
			const subject = task.id + ' · ' + task.title
			if (type === 'create') return subject
			if (type === 'retry') return task.id
			if (type === 'dispatch') return task.id + (assignee === null ? '' : ' → ' + assignee)
			if (type === 'submit') return task.id + (noteSha === '' && shortSha(task.commit) === '' ? '' : ' · ' + (noteSha === '' ? shortSha(task.commit) : noteSha)) + ' · ' + t('detailFilesDeclared').replace('{n}', String(Array.isArray(task.writeFiles) ? task.writeFiles.length : 0))
			if (type === 'review-pass') return subject + ' · ' + t('evtOutcomePass') + reviewWho(entry, review) + ' · ' + t('detailRound').replace('{n}', String(eventRound))
			if (type === 'review-reject') return subject + ' · ' + t('evtOutcomeReject') + reviewWho(entry, review) + ' · ' + t('detailRound').replace('{n}', String(eventRound))
			if (type === 'test-pass') return task.id + ' · ' + (test === null ? '' : memberName(test.by, test.byName, 'actorRoleTester') + ' · ') + testSummaryText(test, review, t, 'passed')
			if (type === 'test-fail') return task.id + ' · ' + (test === null ? '' : memberName(test.by, test.byName, 'actorRoleTester') + ' · ') + testSummaryText(test, review, t, 'failed')
			if (type === 'blocked') return task.id
			if (type === 'cancel') return task.id
			return task.id
		}
		/**
		 * One row of the live tree. The Host reports a member's role, status and the
		 * task it is running; nothing is inferred from a roster slot. The root Agent
		 * has no status/task fields, so those cells read '—' instead of a guess.
		 */
		function agentRow(member, isRoot, index) {
			const name = typeof member.name === 'string' && member.name !== '' ? member.name : typeof member.id === 'string' ? member.id : String(index)
			const session = typeof member.id === 'string' && member.id !== '' ? member.id : ''
			const status = typeof member.status === 'string' && member.status !== '' ? member.status : null
			const taskId = typeof member.taskId === 'string' && member.taskId !== '' ? member.taskId : null
			const role = isRoot === true ? null : typeof member.role === 'string' && member.role !== '' ? member.role : null
			const roleText = isRoot === true ? t('agentRootRole') : role === null ? '—' : roleKindLabel(role, t)
			const statusText = status === null ? '—' : t(tcAgentStatusKey(status))
			const expanded = openSession === name
			const runningNow = isRoot === true || status === 'running'
			return h(
		'div',
		{ key: 'agent-' + name, className: 'gbt-deckagent', 'data-status-agent': name, 'data-status-agent-id': session, 'data-status-agent-role': isRoot === true ? 'root' : role === null ? '' : role, 'data-status-agent-status': status === null ? '' : status, 'data-status-agent-task': taskId === null ? '' : taskId, 'data-tone': runningNow ? 'live' : 'idle' },
		// T-228: one shared column set for the root Agent and every child —
		// 角色 / 名称 / 状态 / 任务 — so the tree reads as a table instead of
		// two different row shapes glued together.
		h('span', { className: 'gbt-deckagentrole', title: roleText }, roleText),
		h('span', { className: 'gbt-deckagentname' },
			h('i', { className: 'gbt-deckdot', 'data-on': runningNow ? 'true' : 'false', 'aria-hidden': 'true' }),
			h('b', { className: 'gbt-mono', title: name }, name),
		),
		h('span', { className: 'gbt-deckagentstatus', 'data-status': status === null ? '' : status, title: statusText }, statusText),
		h('span', { className: 'gbt-deckagenttask gbt-mono', title: taskId === null ? '' : taskId }, taskId === null ? '—' : taskId),
		h('button', { type: 'button', className: 'gbt-statusmore', 'data-action': 'status-session', 'data-agent': name, 'aria-expanded': expanded ? 'true' : 'false', onClick: function () { const next = expanded ? null : name; statusUiState.session = next; setOpenSession(next) } }, '⋯'),
		expanded
			? h(
			'div',
			{ className: 'gbt-decksession', 'data-status-session': name },
			h('span', { className: 'gbt-footnote' }, t('statusSession')),
			h('code', { className: 'gbt-mono' }, session === '' ? '—' : session),
			session === ''
				? null
				: h('button', { type: 'button', className: 'gbt-btn', 'data-action': 'copy-session', 'data-session': session, onClick: function () { void copyToClipboard(session).then(function (okopy) { const next = okopy === true ? session : 'failed'; statusUiState.copied = next; setCopied(next) }) } }, copied === session ? t('sessionCopied') : t('copySession')),
			)
			: null,
			)
		}
		// T-99: which session this panel speaks as, and where that identity came
		// from. The row is the visible half of the session story: "host" means the
		// panel follows the session with no parameter, "window" is the fallback.
		const panelSession = tcSessionIdInfo()
		const panelSessionLine = h(
			'div',
			{ className: 'gbt-statusscan', 'data-panel-session': panelSession.id, 'data-session-source': panelSession.source },
			t('panelSession') + ' ',
			h('code', { className: 'gbt-mono' }, panelSession.id),
			' · ',
			h('span', null, panelSession.source === 'host' ? t('sessionSourceHost') : panelSession.source === 'url' ? t('sessionSourceUrl') : t('sessionSourceWindow')),
		)
		const pauseSourceValue = typeof dispatch.pauseSource === 'string' && dispatch.pauseSource !== '' ? dispatch.pauseSource : 'unknown'
		const pauseReason = typeof dispatch.pauseReason === 'string' && dispatch.pauseReason.trim() !== '' ? dispatch.pauseReason : null
		const pauseAuditLine = active === true
			? null
			: h(
				'div',
				{ className: 'gbt-statuswhy gbt-pauseaudit', 'data-status-pause': 'true', 'data-pause-source': pauseSourceValue },
				h('span', null, t('statusPauseSourceLabel') + '：' + pauseSourceLabelOf(pauseSourceValue)),
				pauseReason === null ? null : h('span', { 'data-pause-reason': 'true' }, ' · ' + t('statusPauseReasonLabel') + '：' + pauseReason),
			)
		function deckMetric(key, value, label) {
			return h('div', { className: 'gbt-deckmetric', 'data-kv': key }, h('b', null, String(value)), h('span', null, label))
		}
		function deckPanelHead(eyebrow, title, meta) {
			return h('div', { className: 'gbt-deckpanelhead' }, h('span', { className: 'gbt-deckeyebrow' }, eyebrow), h('h2', null, title), meta === null || meta === undefined ? null : h('span', { className: 'gbt-deckpanelmeta' }, meta))
		}
		// T-228: one queue row shape for READY and WAITING. It reuses the panel's
		// existing row vocabulary (gbt-row / gbt-order / gbt-id / gbt-rowtitle /
		// gbt-chip) and the deck skin, and opens the task detail like a board card.
		function queueDependencyOf(task) {
			const dependency = task.dependency !== null && task.dependency !== undefined && typeof task.dependency === 'object' ? task.dependency : null
			const listOf = function (value) { return Array.isArray(value) ? value.join(', ') : '' }
			if (dependency !== null && dependency.state === 'broken') return { tone: 'blocked', text: t('brokenOn') + ' ' + listOf(dependency.brokenOn) }
			if (dependency !== null && dependency.state !== 'ready') return { tone: 'waiting', text: t('waitingOn') + ' ' + listOf(dependency.waitingOn) }
			const deps = Array.isArray(task.dependsOn) ? task.dependsOn : []
			return { tone: 'ready', text: deps.length === 0 ? t('noDeps') : '↳ ' + deps.join(', ') }
		}
		function queueRow(task, index, state) {
			const dependency = queueDependencyOf(task)
			const idText = task.id === undefined || task.id === null ? '—' : String(task.id)
			const titleText = typeof task.title === 'string' && task.title !== '' ? task.title : '—'
			const priority = Number.isFinite(task.priority) && task.priority !== 0 ? task.priority : null
			// T-228 review: the two summaries carry DIFFERENT lock shapes. The tasks
			// list (/state summaryOf) sends writeFileCount; the dispatch queue rows
			// (service.summary) send the writeFiles ARRAY and no count. Read both so a
			// READY row keeps its lock chip against a real Host (same fallback as
			// views/queue.cjs).
			const lockCount = Array.isArray(task.writeFiles) ? task.writeFiles.length : Number.isFinite(task.writeFileCount) ? task.writeFileCount : 0
			const open = function () { if (typeof props.onOpen === 'function') props.onOpen(idText) }
			return h(
				'div',
				{
					key: 'queue-' + state + '-' + idText,
					className: 'gbt-row gbt-deckqrow',
					role: 'button',
					tabIndex: 0,
					'data-queue-row': idText,
					'data-queue-state': state,
					'data-queue-dependency': dependency.tone,
					title: idText + ' · ' + titleText,
					onClick: open,
					onKeyDown: function (event) {
						const key = event === null || event === undefined ? '' : event.key
						if (key === 'Enter' || key === ' ') {
							event.preventDefault()
							open()
						}
					},
				},
				h('span', { className: 'gbt-order' }, String(index + 1)),
				h('span', { className: 'gbt-id' }, idText),
				h('div', { className: 'gbt-deckqmain' },
					h('div', { className: 'gbt-rowtitle' }, titleText),
					h('div', { className: 'gbt-cardmeta' },
						priority === null ? null : h('span', { className: 'gbt-chip' }, 'P' + String(priority)),
						h('span', { className: 'gbt-chip', 'data-tone': dependency.tone }, dependency.text),
						lockCount > 0 ? h('span', { className: 'gbt-chip', title: t('statusQueueLocks') }, '🔒 ' + String(lockCount)) : null,
					),
				),
			)
		}
		const queueCard = h(
			'section',
			{ className: 'gbt-statuscard gbt-deckqueue', 'data-status-card': 'queue' },
			h(
				'div',
				{ className: 'gbt-deckpanelhead' },
				h('span', { className: 'gbt-deckeyebrow' }, 'QUEUE / ' + String(queue.length + waitingQueue.length).padStart(2, '0')),
				h('h2', null, t('statusCardQueue')),
				h('span', { className: 'gbt-deckpanelmeta', 'data-queue-summary': 'true' }, String(queue.length) + ' ' + t('statusQueueReady') + ' · ' + String(waitingQueue.length) + ' ' + t('statusQueueWaiting')),
			),
			queue.length === 0 && waitingQueue.length === 0
				? h('div', { className: 'gbt-deckempty', 'data-queue-empty': 'all' }, t('statusQueueEmpty'))
				: h(
					'div',
					{ className: 'gbt-deckqbody', 'data-status-queue': 'true' },
					h('div', { className: 'gbt-deckqgroup', 'data-queue-section': 'ready' }, h('span', null, 'READY / ' + t('statusQueueReady')), h('b', null, String(queue.length))),
					queue.length === 0
						? h('div', { className: 'gbt-deckempty', 'data-queue-empty': 'ready' }, t('statusQueueNone'))
						: queue.map(function (task, index) { return queueRow(task, index, 'ready') }),
					h('div', { className: 'gbt-deckqgroup', 'data-queue-section': 'waiting' }, h('span', null, 'WAITING / ' + t('statusQueueWaiting')), h('b', null, String(waitingQueue.length))),
					waitingQueue.length === 0
						? h('div', { className: 'gbt-deckempty', 'data-queue-empty': 'waiting' }, t('statusQueueNoWaiting'))
						: waitingQueue.map(function (task, index) { return queueRow(task, index, 'waiting') }),
				),
		)
		const scanAgo = scheduler !== null && scheduler.lastTickAt !== null && scheduler.lastTickAt !== undefined ? tcAgo(scheduler.lastTickAt, now) : '—'
		const dispatchCard = h(
			'section',
			{ className: 'gbt-statuscard gbt-deckdispatch', 'data-status-card': 'dispatch' },
			h('div', { className: 'gbt-decklabel' }, h('span', null, 'DISPATCH'), h('span', { className: 'gbt-decklabelzh' }, t('statusCardDispatch')), h('em', { 'data-running': active ? 'true' : 'false' }, active ? t('running') : t('paused'))),
			h('div', { className: 'gbt-deckbig' }, String(running.length), h('small', null, ' / ' + String(maxConcurrent))),
			h('div', { className: 'gbt-deckbar' }, Array.from({ length: Math.max(1, Number(maxConcurrent) || 1) }, function (_, index) { return h('i', { key: 'bar-' + String(index), 'data-on': index < running.length ? 'true' : 'false' }) })),
			h('p', { className: 'gbt-decknote', 'data-status-why': 'true' }, whyNotRunning()),
			pauseAuditLine,
			h('div', { className: 'gbt-deckmetrics' },
				h('div', { className: 'gbt-deckmetric', 'data-kv': 'concurrent' }, h('b', null, String(running.length) + ' / ' + String(maxConcurrent)), h('span', null, t('statusConcurrent'))),
				// T-228: the ready count lives on the QUEUE card's head now; this card
				// stays the dispatch summary (running / capacity / merge / tasks / scan).
				h('div', { className: 'gbt-deckmetric', 'data-kv': 'merge-queue', 'data-merge-queue': mergeQueued === null ? 'unavailable' : 'ready', title: mergeActive === null ? '' : String(mergeActive) }, h('b', null, mergeQueued === null ? '—' : String(mergeQueued)), h('span', null, t('statusMergeQueue'))),
				h('div', { className: 'gbt-deckmetric', 'data-kv': 'tasks' }, h('b', null, String(tasks.length)), h('span', null, t('statusTasks'))),
				h('div', { className: 'gbt-deckmetric', 'data-kv': 'last-scan', 'data-status-scan': 'true' }, h('b', null, scanAgo), h('span', null, t('statusLastScan'))),
				Number.isFinite(counts.investigating) && counts.investigating > 0 ? h('div', { className: 'gbt-deckmetric', 'data-kv': 'investigating', 'data-kind': 'investigate' }, h('b', null, String(counts.investigating)), h('span', null, t('statusInvestigating'))) : null,
			),
			panelSessionLine,
			// T-243: the archive/history line. The archived-card count (with its range)
			// keeps its own entry, and the history drawer's entry sits beside it: the
			// drawer also walks SESSIONS, which grow with no archived card at all.
			historyAvailable
				? h(
					'div',
					{ className: 'gbt-deckscanline', 'data-status-archive': 'true', 'data-history-available': 'true' },
					archivedCount > 0
						? t('archiveLine').replace('{n}', String(archivedCount)).replace('{range}', archiveRange === null ? '—' : String(archiveRange.from).slice(0, 10) + ' → ' + String(archiveRange.to).slice(0, 10))
						: t('historyEntryLine').replace('{n}', recordedSessions === null ? '—' : String(recordedSessions)),
					' ',
					archivedCount > 0
						? h('button', { type: 'button', className: 'gbt-linkbtn', 'data-action': 'archive-open', onClick: function () { if (props.onOpenArchive !== undefined) props.onOpenArchive() } }, t('archiveOpen'))
						: null,
					' ',
					h(
						'button',
						{
							type: 'button',
							className: 'gbt-linkbtn',
							'data-action': 'history-open',
							'data-history-open': 'true',
							onClick: function () { if (typeof props.onOpenHistory === 'function') props.onOpenHistory() },
						},
						t('historyOpen'),
					),
				)
				: null,
			boardSizeWarn
				? h('div', { className: 'gbt-deckscanline', 'data-status-board-size': boardSize.level, 'data-board-bytes': String(boardSize.bytes), title: boardSize.warning === null ? '' : String(boardSize.warning) }, t('statusBoardSize').replace('{mb}', String(Math.round((boardSize.bytes / (1024 * 1024)) * 10) / 10)).replace('{limit}', String(Math.round(boardSize.limit / (1024 * 1024)))).replace('{percent}', String(boardSize.percent)).replace('{n}', boardSize.headroomCards === null ? '—' : String(boardSize.headroomCards)))
				: null,
		)
				const wtList = worktrees !== null && worktrees !== undefined && worktrees.available === true && Array.isArray(worktrees.worktrees) ? worktrees.worktrees : []
		const mainWt = wtList.filter(function (entry) { return entry.type === 'main' })[0]
		const activeWts = wtList.filter(function (entry) { return entry !== mainWt && entry.active === true })
		const staleWts = wtList.filter(function (entry) { return entry !== mainWt && entry.active !== true })
		const wtBaseOf = function (path) {
			const parts = String(path === undefined || path === null ? '' : path).split(/[\\/]/).filter(function (part) { return part !== '' })
			return parts.length === 0 ? String(path) : parts[parts.length - 1]
		}
		const wtTypeLabel = function (type) {
			const key = type === 'main' ? 'statusWtMain' : type === 'verify' ? 'statusWtVerify' : type === 'merge' ? 'statusWtMerge' : type === 'test' ? 'statusWtTest' : type === 'task' ? 'statusWtTask' : 'statusWtOther'
			return t(key)
		}
		const wtLabelOf = function (entry) { return typeof entry.taskId === 'string' && entry.taskId !== '' ? entry.taskId : wtBaseOf(entry.path) }
		const cleanupUi = worktreeCleanupUi
		const wtBump = function () {
			if (cleanupAlive.current !== true) return
			setCleanupTick(function (count) { return count + 1 })
		}
		const stalePaths = staleWts.map(function (entry) { return String(entry.path) })
		const staleSignature = stalePaths.join('|')
		// A send answers { ok, payload }: the payload of a REFUSED action still carries
		// the host's code, so a failure names the real reason instead of a generic one.
		const wtAnswerOf = function (outcome) {
			const answer = outcome !== null && outcome !== undefined && outcome.payload !== null && outcome.payload !== undefined && typeof outcome.payload === 'object' ? outcome.payload : null
			return {
				payload: answer !== null && answer.ok === true ? answer : null,
				code: answer !== null && typeof answer.code === 'string' ? answer.code : 'worktrees-cleanup-failed',
			}
		}
		/**
		 * Apply one preflight answer.
		 *
		 * `auto` marks the re-probe that follows a SUCCESSFUL cleanup (T-249). Manual and
		 * automatic differ in one way only: a manual preflight starts a new attempt and
		 * clears the previous action result, while the automatic one belongs to the
		 * cleanup result already on screen and keeps it. A failed automatic probe is
		 * stored AS the preflight outcome (`{ ok: false, code }`) instead of overwriting
		 * that result; the card renders it as the preflight error and the manual 预检
		 * button stays the retry.
		 */
		const wtApplyPreflight = function (outcome, auto) {
			const answer = wtAnswerOf(outcome)
			const payload = answer.payload
			const code = answer.code
			const automatic = auto === true
			cleanupUi.pending = false
			if (payload !== null && payload.ok === true) {
				cleanupUi.preflight = payload
				const selected = {}
				const candidates = Array.isArray(payload.candidates) ? payload.candidates : []
				candidates.forEach(function (candidate) { if (candidate.wouldRemove === true) selected[candidate.path] = true })
				cleanupUi.selected = selected
			} else {
				cleanupUi.selected = {}
				if (automatic === true) {
					// T-249: keep the cleanup result and name the failed re-probe instead.
					cleanupUi.preflight = { ok: false, code: code }
				} else {
					cleanupUi.preflight = null
					cleanupUi.result = { ok: false, code: code }
				}
			}
			wtBump()
		}
		/**
		 * Run the cleanup DRY RUN: it asks which stale checkouts COULD go and never
		 * removes anything. `{ auto: true }` is the post-cleanup re-probe (T-249); it
		 * keeps the result on screen and can never overlap another preflight.
		 */
		const wtRunPreflight = function (options) {
			if (cleanupUi.pending === true) return
			const automatic = options !== undefined && options !== null && options.auto === true
			cleanupUi.pending = true
			if (automatic !== true) cleanupUi.result = null
			wtBump()
			void store.send('worktreesCleanup', { dryRun: true }, { quiet: true }).then(function (outcome) {
				wtApplyPreflight(outcome, automatic)
			})
		}
		// T-146/T-236: the dirty/merged verdicts are LAZY. The WORKTREES DOMAIN owns
		// that read — it probes only the checkouts this card shows, answers a repeat
		// call from its 30 s cache when the cached answer covers those rows, and
		// single-flights the request. The page therefore never fires the endpoint
		// itself and never stores a second copy of the answer. A render never starts a
		// cleanup dry run; only a COMPLETED cleanup re-probes its own candidates
		// (T-249), which is an action's answer, not a page effect.
		React.useEffect(function () {
			if (stalePaths.length === 0) return
			if (typeof store.loadWorktrees !== 'function') return
			// T-247: stalePaths is the REQUEST body; staleSignature is only the change
			// key, so the same render's array goes straight to the domain instead of
			// being re-derived by splitting the key back apart.
			void store.loadWorktrees({ paths: stalePaths })
		}, [staleSignature])
		// T-236: the activity timeline is its own domain with its own 5 s cadence.
		// This page REGISTERS while mounted (the store ref-counts, so a remount never
		// doubles the cadence) and releases on the way out; the timeline itself is
		// never requested by a render.
		React.useEffect(function () {
			if (typeof store.startActivityPolling !== 'function') return undefined
			store.startActivityPolling()
			return function () {
				if (typeof store.stopActivityPolling === 'function') store.stopActivityPolling()
			}
		}, [])
		// T-249: a real cleanup kills the candidate set the card was showing, so every
		// surviving row would fall back to 请先预检. Re-probe those rows here: one
		// read-only dry run, never a delete, and skipped when nothing survived.
		const wtAutoPreflight = function (cleanup) {
			const removed = cleanup !== null && cleanup !== undefined && Array.isArray(cleanup.removed) ? cleanup.removed : []
			const removedPaths = removed.map(function (entry) {
				return String(entry !== null && typeof entry === 'object' && entry.path !== undefined ? entry.path : entry)
			})
			const remaining = stalePaths.filter(function (path) { return removedPaths.indexOf(path) < 0 })
			if (remaining.length === 0) return
			wtRunPreflight({ auto: true })
		}
		const wtExecute = function (paths, force) {
			if (cleanupUi.executing === true || cleanupUi.pending === true || Array.isArray(paths) === false || paths.length === 0) return
			const body = { dryRun: false, paths: paths }
			if (force === true) body.force = true
			cleanupUi.executing = true
			cleanupUi.result = null
			cleanupUi.forceConfirm = null
			wtBump()
			void store.send('worktreesCleanup', body, { quiet: true }).then(function (outcome) {
				cleanupUi.executing = false
				const answer = wtAnswerOf(outcome)
				const payload = answer.payload
				if (payload !== null) {
					cleanupUi.result = payload
					cleanupUi.preflight = null
					cleanupUi.selected = {}
					// T-236: the cleanup CHANGED the checkouts, so the worktrees domain is
					// re-probed explicitly (a blanket store.load() re-read the board, which
					// has nothing to do with the rows that just disappeared).
					if (typeof store.refreshWorktrees === 'function') void store.refreshWorktrees()
					wtAutoPreflight(payload)
				} else {
					cleanupUi.result = { ok: false, code: answer.code }
				}
				wtBump()
			})
		}
		/**
		 * T-236: the page's explicit refresh — force exactly the domains THIS page
		 * reads through the store: the activity timeline and the worktree probe.
		 *
		 * It is deliberately not load({ refresh: true }): the board keeps its own
		 * 2.5 s cadence and /meta its own TTL, and forcing them from here rebuilt a
		 * host inventory nobody asked for on every click.
		 *
		 * T-247 — ACCEPTED LIMIT: this click re-fetches, but it does not ask the host
		 * to re-run `git status` / `git branch --merged`. The /worktrees handler
		 * answers the dirty/merged verdict from its own probe cache while the cached
		 * entry is younger than 12 s (active checkout), 45 s (idle checkout) or 5 s
		 * (last probe failed); only its `force` input bypasses that, and the store's
		 * refresh does not send it. So a checkout modified seconds ago can still read
		 * as clean here. That is a deliberate host-side cost trade-off, not a page
		 * bug, and this page does not fake freshness around it: shortening or
		 * bypassing the cache is a host change and out of scope for this task.
		 */
		const refreshStatusDomains = function () {
			if (typeof store.refreshActivity === 'function') void store.refreshActivity()
			if (typeof store.refreshWorktrees === 'function') void store.refreshWorktrees()
		}
		const preflightCandidates = cleanupUi.preflight !== null && Array.isArray(cleanupUi.preflight.candidates) ? cleanupUi.preflight.candidates : []
		const candidateByPath = {}
		preflightCandidates.forEach(function (candidate) { if (typeof candidate.path === 'string') candidateByPath[candidate.path] = candidate })
		// T-236: "probed" is simply "the domain has a verdict for this checkout".
		// It rides on the row itself now instead of being patched in from a second
		// local probe answer.
		const effectiveStale = staleWts
		const safeCount = effectiveStale.filter(function (entry) { return entry.probed === true && entry.safe === true }).length
		const confirmCount = effectiveStale.filter(function (entry) { return entry.probed === true && entry.safe !== true }).length
		const activeCount = worktrees !== null && worktrees !== undefined && Number.isFinite(worktrees.active) ? worktrees.active : activeWts.length + (mainWt === undefined ? 0 : 1)
		const totalCount = worktrees !== null && worktrees !== undefined && Number.isFinite(worktrees.total) ? worktrees.total : wtList.length
		const selectedSafePaths = staleWts.filter(function (entry) {
			if (cleanupUi.selected[entry.path] !== true) return false
			const candidate = candidateByPath[entry.path]
			return candidate !== undefined ? candidate.why === 'safe' : entry.safe === true
		}).map(function (entry) { return entry.path })
		const cleanupBusy = cleanupUi.pending === true || cleanupUi.executing === true
		const previewRemovable = preflightCandidates.filter(function (candidate) { return candidate.wouldRemove === true })
		const cleanupResult = cleanupUi.result
		const wtReasonLabel = function (code) {
			const map = { unverified: 'statusWtReasonUnverified', 'outside-root': 'statusWtReasonOutsideRoot' }
			return map[code] === undefined ? t('statusWtReasonUnknown') : t(map[code])
		}
		const wtBadges = function (entry) {
			// T-146: dirty/merged arrive from the lazy probe, not /state.
			if (entry.probed !== true) {
		return h('span', { className: 'gbt-wtbadges', 'data-wt-probed': 'false' },
			h('span', { className: 'gbt-chip', 'data-tone': 'waiting' }, t(worktreeProbeState === 'loading' ? 'statusWtProbing' : worktreeProbeState === 'error' ? 'statusWtProbeFailed' : 'statusWtUnprobed')))
			}
			const dirty = entry.dirty === true
			const merged = entry.merged === true
			// T-143: gbt-chip carries the token-mapped data-tone colours
			// (ready -> success, waiting -> warn, blocked -> error); gbt-pill
			// only maps data-status, so state badges must not use it.
			return h('span', { className: 'gbt-wtbadges' },
		h('span', { className: 'gbt-chip', 'data-wt-state': entry.dirty === true ? 'dirty' : entry.dirty === false ? 'clean' : 'unknown', 'data-tone': dirty ? 'blocked' : 'ready' }, entry.dirty === false || entry.dirty === true ? t(dirty ? 'statusWtDirty' : 'statusWtClean') : '—'),
		h('span', { className: 'gbt-chip', 'data-wt-merge': entry.merged === true ? 'merged' : entry.merged === false ? 'unmerged' : 'unknown', 'data-tone': merged ? 'ready' : 'waiting' }, entry.merged === false || entry.merged === true ? t(merged ? 'statusWtMerged' : 'statusWtUnmerged') : '—'))
		}
		const wtRowBase = function (key, entry, rowMarker, stateText) {
			return h('div', { key: key, className: 'gbt-wtrow gbt-deckwtrow', 'data-worktree-row': rowMarker, 'data-wt-task': String(entry.taskId === undefined || entry.taskId === null ? '' : entry.taskId) },
		h('span', { className: 'gbt-wtlabel' }, h('b', null, wtLabelOf(entry)), h('span', { className: 'gbt-pill', 'data-wt-type': String(entry.type) }, wtTypeLabel(entry.type))),
		h('span', { className: 'gbt-wtpath gbt-mono', title: String(entry.path) }, wtBaseOf(entry.path)),
		h('span', { className: 'gbt-wtbranch gbt-mono', title: typeof entry.branch === 'string' ? entry.branch : '' }, typeof entry.branch === 'string' && entry.branch !== '' ? entry.branch : '—'),
		h('span', { className: 'gbt-wtsha gbt-mono' }, typeof entry.head === 'string' && entry.head !== '' ? entry.head.slice(0, 7) : '—'),
		stateText === undefined ? wtBadges(entry) : h('span', { className: 'gbt-chip', 'data-wt-active': 'true', 'data-tone': 'running' }, stateText))
		}
		const mainRow = mainWt === undefined ? null : wtRowBase('wt-main', mainWt, 'main', t('statusWtActiveState'))
		const activeRows = activeWts.map(function (entry) { return wtRowBase('wt-active-' + String(entry.path), entry, 'active', t('statusWtActiveState')) })
		const staleRows = staleWts.map(function (entry) {
			const effective = entry
			const candidate = candidateByPath[entry.path]
			const safeEligible = candidate !== undefined && candidate.why === 'safe'
			const forceEligible = candidate !== undefined && (candidate.why === 'dirty' || candidate.why === 'unmerged')
			const actionId = wtLabelOf(entry) + '@' + String(entry.path)
			let actions = null
			if (safeEligible) {
		actions = h('span', { className: 'gbt-wtactions' },
			h('input', { key: 'select', type: 'checkbox', 'data-worktree-select': entry.path, checked: cleanupUi.selected[entry.path] === true, disabled: cleanupBusy, onChange: function () { cleanupUi.selected[entry.path] = cleanupUi.selected[entry.path] !== true; wtBump() } }),
			h('button', { key: 'clean', type: 'button', className: 'gbt-btn', 'data-action': 'worktree-cleanup', 'data-path': entry.path, disabled: cleanupBusy, onClick: function () { wtExecute([entry.path], false) } }, t('statusWtCleanup')))
			} else if (forceEligible) {
		actions = cleanupUi.forceConfirm === entry.path
			? h('span', { className: 'gbt-wtactions' },
				h('button', { key: 'confirm', type: 'button', className: 'gbt-btn', 'data-variant': 'danger', 'data-action': 'worktree-force-cleanup-confirm', 'data-path': entry.path, disabled: cleanupBusy, onClick: function () { wtExecute([entry.path], true) } }, t('statusWtConfirmForce')),
				h('button', { key: 'cancel', type: 'button', className: 'gbt-btn', 'data-action': 'worktree-force-cleanup-cancel', 'data-path': entry.path, onClick: function () { cleanupUi.forceConfirm = null; wtBump() } }, t('statusWtCancel')))
			: h('span', { className: 'gbt-wtactions' },
				h('button', { key: 'force', type: 'button', className: 'gbt-btn', 'data-variant': 'danger', 'data-action': 'worktree-force-cleanup', 'data-path': entry.path, disabled: cleanupBusy, onClick: function () { cleanupUi.forceConfirm = entry.path; wtBump() } }, t('statusWtForceCleanup')))
			} else {
		actions = h('span', { className: 'gbt-wtactions' }, h('span', { className: 'gbt-statusnote' }, candidate !== undefined ? wtReasonLabel(String(candidate.why)) : effective.probed !== true ? t(worktreeProbeState === 'loading' ? 'statusWtProbing' : worktreeProbeState === 'error' ? 'statusWtProbeFailed' : 'statusWtUnprobed') : t('statusWtPreflightFirst')))
			}
			return h('div', { key: 'wt-stale-' + actionId, className: 'gbt-wtrow gbt-deckwtrow', 'data-worktree-stale': wtLabelOf(entry), 'data-path': entry.path, 'data-reason': String(effective.reason === undefined || effective.reason === null ? '' : effective.reason), 'data-wt-probed': effective.probed === true ? 'true' : 'false' },
		h('span', { className: 'gbt-wtlabel' }, h('b', null, wtLabelOf(entry)), h('span', { className: 'gbt-pill', 'data-wt-type': String(entry.type) }, wtTypeLabel(entry.type))),
		h('span', { className: 'gbt-wtpath gbt-mono', title: String(entry.path) }, wtBaseOf(entry.path)),
		h('span', { className: 'gbt-wtbranch gbt-mono', title: typeof entry.branch === 'string' ? entry.branch : '' }, typeof entry.branch === 'string' && entry.branch !== '' ? entry.branch : '—'),
		h('span', { className: 'gbt-wtsha gbt-mono' }, typeof effective.head === 'string' && effective.head !== '' ? effective.head.slice(0, 7) : '—'),
		wtBadges(effective),
		actions)
		})
		// T-249: a failed AUTOMATIC re-probe is stored as the last preflight outcome
		// ({ ok: false, code }) so the card can name it without destroying the cleanup
		// result beside it; the rows say 请先预检 and the manual button retries.
		const failedPreflight = cleanupUi.preflight !== null && cleanupUi.preflight.ok !== true && typeof cleanupUi.preflight.code === 'string' ? cleanupUi.preflight.code : null
		const preflightBlock = cleanupUi.preflight === null ? null
			: failedPreflight !== null
				? h('div', { className: 'gbt-wtresult', 'data-wt-preflight-error': failedPreflight },
					h('div', null, t('statusWtPreviewTitle') + ' · ' + t('error') + '：' + failedPreflight))
				: h('div', { className: 'gbt-wtpreview', 'data-wt-preflight': 'true' },
					h('div', { className: 'gbt-statusnote' }, t('statusWtPreviewTitle') + ' · ' + t('statusWtPreviewKept').replace('{n}', String(Array.isArray(cleanupUi.preflight.kept) ? cleanupUi.preflight.kept.length : 0))),
					previewRemovable.length === 0 ? h('div', { className: 'gbt-statusnote' }, t('statusWtPreviewNone')) : null,
					previewRemovable.map(function (candidate) { return h('div', { key: 'preview-' + String(candidate.path), className: 'gbt-wtpreviewrow gbt-mono', 'data-wt-preview-path': candidate.path }, wtBaseOf(candidate.path) + ' · ' + String(candidate.why)) }))
		const resultBlock = cleanupResult === null ? null : h('div', { className: 'gbt-wtresult', 'data-wt-result': cleanupResult.ok === true ? 'ok' : 'error' },
			cleanupResult.ok === true
		? h('div', null, t('statusWtResult') + '：' + t('statusWtRemoved') + ' ' + String(Array.isArray(cleanupResult.removed) ? cleanupResult.removed.length : 0) + ' · ' + t('statusWtKept') + ' ' + String(Array.isArray(cleanupResult.kept) ? cleanupResult.kept.length : 0) + ' · ' + t('statusWtFailed') + ' ' + String(Array.isArray(cleanupResult.failed) ? cleanupResult.failed.length : 0))
		: h('div', null, t('statusWtCleanupFailed') + '：' + String(cleanupResult.code === undefined || cleanupResult.code === null ? '' : cleanupResult.code)),
			cleanupResult.ok === true && Array.isArray(cleanupResult.failed)
		? cleanupResult.failed.map(function (entry) { return h('div', { key: 'failed-' + String(entry.path), className: 'gbt-wtpreviewrow gbt-mono' }, wtBaseOf(entry.path) + ' · ' + String(entry.code === undefined ? '' : entry.code)) })
		: null)
		const worktreesCard = h('section', { className: 'gbt-statuscard gbt-deckworktrees', 'data-status-card': 'worktrees' },
			h('div', { className: 'gbt-deckpanelhead' },
				h('span', { className: 'gbt-deckeyebrow' }, 'WORKTREES / ' + String(totalCount).padStart(2, '0')),
				h('h2', null, t('statusCardWorktrees')),
				h('span', { className: 'gbt-deckpanelmeta', 'data-wt-summary': 'true' }, String(totalCount) + ' ' + t('statusWtTotal') + ' · ' + String(activeCount) + ' ' + t('statusWtActive') + ' · ' + String(safeCount) + ' ' + t('statusWtSafe') + ' · ' + String(confirmCount) + ' ' + t('statusWtConfirm')),
			),
			worktrees === null || worktrees === undefined || worktrees.available !== true
				? h('div', { className: 'gbt-deckempty', 'data-wt-empty': worktreeProbeState }, worktrees !== null && worktrees !== undefined && worktrees.error === 'no-git-service' ? t('statusNoGit') : worktreeProbeState === 'loading' || snapshot.source === 'loading' ? t('statusWtLoading') : t('statusWorktreesUnavailable'))
				: h('div', { className: 'gbt-deckwtview' },
					h('div', { className: 'gbt-deckwtool' },
						h('button', { type: 'button', className: 'gbt-btn', 'data-action': 'worktree-preflight', disabled: cleanupUi.pending === true, onClick: function () { wtRunPreflight() } }, cleanupUi.pending === true ? t('statusWtPreflighting') : t('statusWtPreflight')),
						h('button', { type: 'button', className: 'gbt-btn', 'data-variant': 'primary', 'data-action': 'worktree-cleanup-safe', disabled: cleanupBusy || selectedSafePaths.length === 0, onClick: function () { wtExecute(selectedSafePaths, false) } }, t('statusWtCleanupSafe').replace('{n}', String(selectedSafePaths.length))),
						h('span', { className: 'gbt-deckwtoolmeta' }, String(staleWts.length) + ' ' + t('statusStaleWorktrees')),
					),
					h('div', { className: 'gbt-deckwtrows' },
						h('div', { className: 'gbt-deckwtgroup', 'data-wt-section': 'main' }, h('span', null, 'MAIN / ' + t('statusWtMain')), h('b', null, '1')),
						mainRow,
						activeWts.length === 0 ? null : h('div', { className: 'gbt-deckwtgroup', 'data-wt-section': 'active' }, h('span', null, 'ACTIVE / ' + t('statusWtActive')), h('b', null, String(activeWts.length))),
						activeRows,
						h('div', { className: 'gbt-deckwtgroup', 'data-wt-section': 'stale' }, h('span', null, 'STALE / ' + t('statusStaleWorktrees')), h('b', null, String(staleWts.length))),
						staleWts.length === 0 ? h('div', { className: 'gbt-deckempty' }, t('statusWtNoStale')) : h('div', { className: 'gbt-wtlines', 'data-wt-lines': 'true' }, staleRows),
					),
					preflightBlock,
					resultBlock,
				),
		)
		// v3: the executors card is the live execution tree — the root Agent plus
		// every live child the Host reports. No roster, no team readiness, no
		// leftover slot inventory. T-228: it is a four-column table (角色 / 名称 /
		// 状态 / 任务) sharing one row shape for the root and every child.
		const agentRows = []
		if (agentTree.root !== null) agentRows.push(agentRow(agentTree.root, true, -1))
		agentTree.members.forEach(function (member, index) { agentRows.push(agentRow(member, false, index)) })
		const liveCount = agentTree.root === null ? 0 : agentTree.members.length + 1
		const anyRunning = agentTree.root !== null || agentTree.members.some(function (member) { return member.status === 'running' })
		const agentsUnavailable = snapshot.agentTree === null || snapshot.agentTree === undefined || agentTree.available !== true
		const agentsCard = h(
			'section',
			{ className: 'gbt-statuscard gbt-deckexecutors', 'data-status-card': 'agents' },
			h(
				'div',
				{ className: 'gbt-deckpanelhead' },
				h('span', { className: 'gbt-deckeyebrow' }, 'AGENTS / ' + String(liveCount).padStart(2, '0')),
				h('h2', null, t('statusCardAgents')),
				h('span', { className: 'gbt-deckpanelmeta', 'data-agents-running': anyRunning ? 'true' : 'false' }, String(agentTree.members.length) + ' ' + t('agentsLive')),
			),
			agentsUnavailable
				? h('div', { className: 'gbt-deckempty', 'data-status-agents-empty': 'unavailable' }, t('statusAgentsUnavailable'))
				: agentTree.root === null
					? h('div', { className: 'gbt-deckempty', 'data-status-agents-empty': 'no-root' }, t('statusAgentsNoRoot'))
					: h(
						'div',
						{ className: 'gbt-deckagents', 'data-status-agents': 'true' },
						h(
							'div',
							{ className: 'gbt-deckagenthead', 'data-agent-columns': 'true' },
							h('span', null, t('agentRole')),
							h('span', null, t('agentColumnName')),
							h('span', null, t('agentStatus')),
							h('span', null, t('agentTask')),
							h('span', { 'aria-hidden': 'true' }, ''),
						),
						h(
							'div',
							{ className: 'gbt-deckagentrows' },
							agentRows,
							agentTree.members.length === 0 ? h('div', { className: 'gbt-statusnote', 'data-status-agents-empty': 'no-children' }, t('statusAgentsNoChildren')) : null,
						),
					),
		)
		const timeline = snapshot.activityEvents
		// Available when the Host sends the derived timeline OR (legacy Host) the ring.
		const activityAvailable =
			(timeline !== null && timeline !== undefined && timeline.available === true) ||
			(activity !== null && activity !== undefined && activity.available === true) ||
			recentStream.length > 0
		// The sweep is telemetry: one folded row with the last counts, never a stream entry.
		const sweepRows = showAllActivity && lastSweep !== null ? [lastSweep] : []
		const activityCard = h(
			'section',
			{ className: 'gbt-statuscard gbt-deckactivity', 'data-status-card': 'activity' },
			h('div', { className: 'gbt-deckpanelhead' }, h('span', { className: 'gbt-deckeyebrow' }, 'ACTIVITY / ' + String(recentStream.length).padStart(2, '0')), h('h2', null, t('statusCardActivity')), h('span', { className: 'gbt-deckpanelmeta' }, t('statusLatestActivity') + ' ' + String(recentStream.length) + ' ' + t('statusEventUnit'))),
			h(
		'div',
		{ className: 'gbt-deckactivitybody' },
		!activityAvailable
			? h('div', { className: 'gbt-statusnote' }, t('statusActivityUnavailable'))
			: recentStream.length === 0 && sweepRows.length === 0 && lastSweep === null
				? h('div', { className: 'gbt-statusnote' }, t('statusActivityEmpty'))
				: h('div', null,
			recentStream.map(function (event) {
				return h(
					'div',
					{ key: event.key, className: 'gbt-statusev gbt-deckarow', 'data-activity': event.type, 'data-activity-kind': event.type, 'data-activity-task': event.taskId, title: event.raw === null ? undefined : event.raw },
					h('span', { className: 'gbt-statusevtime gbt-mono' }, typeof event.at === 'string' ? new Date(event.at).toTimeString().slice(0, 5) : '—'),
					h('span', { className: 'gbt-statusevkind' }, activityLabel(event.type)),
					h('span', { className: 'gbt-statusevtext' }, event.html),
				)
			}),
			sweepRows.map(function (entry, index) {
				return h(
					'div',
					{ key: 'sweep-' + String(index), className: 'gbt-statusev', 'data-activity': 'sweep', 'data-activity-kind': 'sweep', title: t('statusSweepInterval') },
					h('span', { className: 'gbt-statusevtime gbt-mono' }, typeof entry.at === 'string' ? new Date(entry.at).toTimeString().slice(0, 5) : '—'),
					h('span', { className: 'gbt-statusevkind' }, t('statusEvtSweep')),
					h('span', { className: 'gbt-statusevtext' }, 'merged ' + String(entry.merged === undefined ? 0 : entry.merged) + ' · skipped ' + String(entry.skipped === undefined ? 0 : entry.skipped)),
				)
			}),
				),
		lastSweep === null
			? null
			: h(
			'div',
			{ className: 'gbt-statusfold' },
			h('span', null, (showAllActivity ? t('statusSweepsShown') : t('statusSweepFolded')) + ' · ' + t('statusSweepInterval') + '（merged ' + String(lastSweep !== null && lastSweep.merged !== undefined ? lastSweep.merged : 0) + ' · skipped ' + String(lastSweep !== null && lastSweep.skipped !== undefined ? lastSweep.skipped : 0) + '）'),
			h('button', { type: 'button', className: 'gbt-linkbtn', 'data-action': 'status-show-all', 'data-show-all': showAllActivity ? 'true' : 'false', onClick: function () { const next = !showAllActivity; statusUiState.showAll = next; setShowAllActivity(next) } }, showAllActivity ? t('statusShowReal') : t('statusShowAll')),
				),
			),
		)
		function activityLabel(type) {
			return t('evtLabel-' + type)
		}
		// T-155 §1/§8: every participating session, aggregated PER SESSION. There is
		// no "project team" and no primary session — the current chat session is only
		// highlighted. Stage-role readiness lives here (not in a global warning).
		const [sessionFilter, setSessionFilterState] = React.useState(statusUi.sessionFilter)
		const setSessionFilter = function (next) {
			statusUi.sessionFilter = next
			setSessionFilterState(next)
		}
		const visibleSessions = sessionFilter === 'all' ? sessionRows : sessionRows.filter(function (row) { return row.sessionId === sessionFilter })
		// T-228 review: the old ≥1800px SESSION / DETAIL card was built for the
		// three-column deck that no longer exists. It is REMOVED (not hidden): the
		// two-column layout has no home for it, and a display:none section would
		// still ship dead markup and labels. The sessions table stays the session
		// view; the filter above it still narrows the rows.
		const sessionShortText = function (value) {
			const text = typeof value === 'string' ? value : ''
			return text.indexOf('session-') === 0 ? text.slice(8, 16) : text.slice(0, 8)
		}
		const sessionStatusText = function (status) {
			return status === 'live' ? t('sessionsStatusLive') : status === 'stale' ? t('sessionsStatusStale') : t('sessionsStatusUnknown')
		}
		const sessionsCard = h(
			'section',
			{ className: 'gbt-statuscard gbt-decksessions', 'data-status-card': 'sessions' },
			h('div', { className: 'gbt-deckpanelhead' },
				h('span', { className: 'gbt-deckeyebrow' }, 'SESSIONS / ' + String(sessionRows.length).padStart(2, '0')),
				h('h2', null, t('sessionCardTitle')),
				h('span', { className: 'gbt-deckpanelmeta' }, String(visibleSessions.length) + ' / ' + String(sessionRows.length) + ' ' + t('sessionsLabel')),
				h('label', { className: 'gbt-deckfilter' }, t('sessionFilter'),
					h('select', { 'data-session-filter': 'true', value: sessionFilter, onChange: function (event) { setSessionFilter(event !== null && event !== undefined && event.target !== undefined ? String(event.target.value) : 'all') } },
						h('option', { value: 'all' }, t('sessionFilterAll')),
						sessionRows.map(function (row) { return h('option', { key: 'opt-' + String(row.sessionId), value: String(row.sessionId) }, sessionShortText(row.sessionId)) }),
					),
				),
			),
			h('div', { className: 'gbt-deckthead', 'data-session-columns': 'true' },
				h('span', null, t('sessionColSession')),
				h('span', { 'data-session-cards-label': 'true', title: t('sessionDetailCards') }, t('sessionColCards')),
				h('span', null, t('sessionColStatus')),
			),
			sessionRows.length === 0
				? h('div', { className: 'gbt-deckempty', 'data-sessions-empty': 'true' }, t('sessionsEmpty'))
				: h('div', { className: 'gbt-deckrows', 'data-sessions-list': 'true', title: t('sessionsHint') },
					visibleSessions.map(function (row, index) {
						const current = currentSession !== null && row.sessionId === currentSession
						const cards = row.cards !== null && row.cards !== undefined && typeof row.cards === 'object' ? row.cards : {}
						const owned = Number.isFinite(cards.owned) ? cards.owned : 0
						const activeCards = Number.isFinite(cards.active) ? cards.active : 0
						return h('div', {
							key: 'session-' + String(index),
							className: 'gbt-decksessionrow' + (current ? ' is-current' : ''),
							'data-session': String(row.sessionId),
							'data-current': current ? 'true' : 'false',
							'data-session-status': typeof row.status === 'string' ? row.status : 'unknown',
						},
							h('div', { className: 'gbt-decksessionname' },
								h('b', { className: 'gbt-mono' }, sessionShortText(row.sessionId)),
								current ? h('span', { className: 'gbt-decksession-current' }, t('sessionsCurrent')) : null,
							),
							h('span', { className: 'gbt-decknum', 'data-session-cards': 'true', title: t('sessionDetailCards') }, h('b', null, String(owned)), ' / ' + String(activeCards)),
							h('span', { className: 'gbt-deckstatus', 'data-session-status-pill': typeof row.status === 'string' ? row.status : 'unknown', 'data-status': typeof row.status === 'string' ? row.status : 'unknown' }, h('i', { className: 'gbt-deckdot', 'data-on': row.status === 'live' ? 'true' : 'false' }), sessionStatusText(row.status)),
						)
					}),
				),
		)

		return h(
			'div',
			{ className: 'gbt-statusview gbt-shiftdeck', 'data-status': 'cards' },
			h(
				'div',
				{ className: 'gbt-statustop gbt-deckhead', 'data-status-top': 'true' },
				// T-228: status is the second of three tabs now.
				h('span', { className: 'gbt-deckeyebrow' }, 'STATUS / 02'),
				h('h1', null, t('status')),
				h('span', { className: 'gbt-deckheadcrumb', title: lastActivityText === null ? '' : lastActivityText }, lastActivityText === null ? '' : lastActivityText),
				h('div', { className: 'gbt-statusactions' },
					h('span', { className: 'gbt-decklastscan' }, t('statusLastScan') + ' · ' + scanAgo),
					// T-236: this control forces exactly the domains THIS PAGE reads through
					// the store — the activity timeline and the worktree probe. It never
					// calls load() (the board has its own 2.5 s cadence) and never forces
					// /meta, so a refresh here cannot rebuild a host inventory nobody
					// asked for.
					h('button', { type: 'button', className: 'gbt-btn', 'data-action': 'status-refresh', onClick: function () { refreshStatusDomains() } }, '↻ ' + t('refresh')),
				),
			),
			h('div', { className: 'gbt-statusgrid gbt-deckgrid', 'data-status-grid': 'true' },
				// T-228: the left column is the execution rail — dispatch summary,
				// the ready/waiting queue rows, then the agent table. The right column
				// keeps the board inventory (sessions / worktrees / activity).
				h('aside', { className: 'gbt-deckrail' }, dispatchCard, queueCard, agentsCard),
				sessionsCard,
				worktreesCard,
				activityCard,
			),
		)
	}
	return StatusView
}

module.exports = { createStatusView }
