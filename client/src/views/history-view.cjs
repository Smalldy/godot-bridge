/**
 * History drawer view module (T-243).
 *
 * Two read-only tabs over the Host's history reads:
 *
 *   sessions  one page of /meta?scope=history&includeArchived=true (loadSessions)
 *   archived  one page of /list?archived=1                            (store.listTasks)
 *
 * The drawer NEVER polls: page 1 is requested when it opens (or a tab is shown
 * for the first time), and every later page only from the explicit "load more"
 * button. Each tab owns its own cursor, so switching tabs cannot consume the
 * other tab's page position, and closing the drawer leaves the board/active
 * lists untouched — this view only reads, it never writes.
 *
 * React, h, the session-page reader and the label helpers are injected by the
 * build, so the module is Node-testable without a browser.
 */
function createHistoryView(deps) {
	const React = deps.React
	const h = deps.h
	const loadSessions = deps.loadSessions
	const tcAgo = deps.tcAgo
	const tcMergeOf = deps.tcMergeOf
	const tcMergeLabel = deps.tcMergeLabel
	const tcMergeTone = deps.tcMergeTone

	// One page is 20 rows on BOTH tabs, so "load more" means the same thing
	// everywhere the human meets it.
	const PAGE_LIMIT = 20
	const TAB_KEYS = ['sessions', 'archived']
	const STATUS_KEYS = {
		pending: 'statusPending',
		running: 'statusRunning',
		reviewing: 'statusReviewing',
		testing: 'statusTesting',
		done: 'statusDone',
		blocked: 'statusBlocked',
		cancelled: 'statusCancelled',
	}

	function blankTab() {
		return { items: [], next: null, total: null, loaded: false, loading: false, error: false, failedMore: false, token: 0 }
	}

	// The two cursors live here so a re-render (a poll elsewhere, a theme flip)
	// keeps the pages it already has; the panel resets it before every open, so a
	// reopened drawer never continues a walk against a project that changed.
	const historyUi = { tab: 'sessions', sessions: blankTab(), archived: blankTab() }

	/** A fresh drawer: session tab first, nothing cached, no cursor carried over. */
	function historyReset() {
		historyUi.tab = 'sessions'
		historyUi.sessions = blankTab()
		historyUi.archived = blankTab()
	}

	function isRecord(value) {
		return value !== null && value !== undefined && typeof value === 'object' && Array.isArray(value) === false
	}

	function textOf(value) {
		return typeof value === 'string' && value !== '' ? value : null
	}

	/**
	 * A session page: the /meta history scope. The Host DEFERS summaries here
	 * (that is what keeps paging cheap at any history size), so a row carries the
	 * session's identity and its recorded activity — status and card counts come
	 * from the panel's own live summaries, and are '—' when the panel has none.
	 */
	function sessionPage(payload) {
		if (isRecord(payload) !== true || payload.ok !== true) return null
		const meta = isRecord(payload.meta) ? payload.meta : null
		const scope = meta !== null && isRecord(meta.scope) ? meta.scope : null
		if (scope === null) return null
		const rows = Array.isArray(scope.sessions) ? scope.sessions.filter(isRecord) : []
		return {
			items: rows
				.map(function (row) {
					const id = textOf(row.sessionId)
					if (id === null) return null
					return {
						id: id,
						archived: row.archived === true,
						lastSeenAt: textOf(row.lastSeenAt),
					}
				})
				.filter(function (row) { return row !== null }),
			next: textOf(scope.nextCursor),
			// The project's whole participant count, so the header can say "3 / 26".
			total: Number.isFinite(scope.total) ? scope.total : null,
		}
	}

	/** An archived-card page: the same TaskSummary shape the board renders. */
	function archivedPage(payload) {
		if (isRecord(payload) !== true || payload.ok !== true) return null
		const rows = Array.isArray(payload.tasks) ? payload.tasks.filter(isRecord) : []
		return {
			items: rows
				.map(function (task) {
					// The archived list IS the archive; the (already set) flag is not needed
					// on the row, and the summary is rendered exactly as the Host sent it.
					return textOf(task.id) === null ? null : task
				})
				.filter(function (task) { return task !== null }),
			next: textOf(payload.nextCursor),
			// /list?archived=1 pages the archive and does not repeat its total; the
			// drawer therefore says how many rows it has loaded, not a guess.
			total: null,
		}
	}

	/** When a card was finished: its merge record first, then its own done row. */
	function doneAtOf(task) {
		const merge = typeof tcMergeOf === 'function' ? tcMergeOf(task) : null
		if (merge !== null && typeof merge.at === 'string' && merge.at !== '') return merge.at
		const events = Array.isArray(task.events) ? task.events : []
		for (let index = events.length - 1; index >= 0; index -= 1) {
			const entry = events[index]
			if (isRecord(entry) && entry.to === 'done' && typeof entry.at === 'string' && entry.at !== '') return entry.at
		}
		return textOf(task.updatedAt)
	}

	function HistoryView(props) {
		const t = props.t
		const store = props.store
		const now = props.now
		const project = textOf(props.project)
		// The panel's live session summaries, indexed once per render. The history
		// page defers summaries, so this is the ONLY source for a row's live status
		// and card counts; a row the panel does not know stays '—', never a guess.
		const liveById = new Map()
		const liveRows = Array.isArray(props.liveSessions) ? props.liveSessions : []
		for (const row of liveRows) {
			if (isRecord(row) && typeof row.sessionId === 'string' && row.sessionId !== '') liveById.set(row.sessionId, row)
		}
		const [, setTick] = React.useState(0)
		function bump() {
			setTick(function (value) { return value + 1 })
		}
		const [tab, setTabState] = React.useState(historyUi.tab)
		const [openFailed, setOpenFailed] = React.useState(false)
		function setTab(next) {
			if (TAB_KEYS.indexOf(next) < 0 || next === historyUi.tab) return
			historyUi.tab = next
			// 'load more' is a per-tab failure; a tab switch starts the other tab's
			// own state cleanly instead of carrying the previous banner over. The
			// 'no workspace service' note belongs to a session click, not a tab.
			historyUi[next].failedMore = false
			setOpenFailed(false)
			setTabState(next)
		}
		const state = historyUi[tab]

		function applyPage(key, page, reset, token) {
			const target = historyUi[key]
			if (target.token !== token) return
			target.loading = false
			if (page === null) {
				// Page 1 failing is a whole-tab error; a later page failing keeps the
				// rows the human already has and reports the failure under them.
				if (reset === true) {
					target.error = true
					target.loaded = false
				} else {
					target.failedMore = true
				}
				bump()
				return
			}
			const seen = new Map()
			if (reset !== true) {
				for (const row of target.items) seen.set(row.id, true)
			}
			const incoming = page.items.filter(function (row) { return seen.has(row.id) !== true })
			target.items = reset === true ? incoming : target.items.concat(incoming)
			target.next = page.next
			target.total = page.total
			target.loaded = true
			target.error = false
			target.failedMore = false
			bump()
		}

		/** One request for one tab: page 1 when reset, the tab's own cursor otherwise. */
		function request(key, reset) {
			const target = historyUi[key]
			if (target.loading === true) return
			const cursor = reset === true ? null : target.next
			const token = target.token + 1
			target.token = token
			target.loading = true
			target.error = false
			target.failedMore = false
			bump()
			let flight = null
			try {
				if (key === 'archived') {
					flight = store !== null && store !== undefined && typeof store.listTasks === 'function' ? store.listTasks({ archived: true, limit: PAGE_LIMIT, cursor: cursor }) : null
				} else {
					flight = typeof loadSessions === 'function' ? loadSessions({ project: project, cursor: cursor, limit: PAGE_LIMIT }) : null
				}
			} catch (error) {
				flight = null
			}
			const settle = function (payload) {
				if (target.token !== token) return
				applyPage(key, key === 'archived' ? archivedPage(payload) : sessionPage(payload), reset, token)
			}
			if (flight === null || flight === undefined) {
				settle(null)
				return
			}
			void Promise.resolve(flight).then(settle, function () { settle(null) })
		}

		// The ONLY automatic read: the drawer mounted (or the human switched to a tab
		// it has not loaded). No interval, no poll — the history page is a snapshot
		// the human asked for, and a re-render must never fire another request.
		React.useEffect(function () {
			const target = historyUi[historyUi.tab]
			if (target.loaded === true || target.loading === true || target.error === true) return
			request(historyUi.tab, true)
		}, [tab])

		const loading = state.loading
		const next = state.next
		function retry() {
			request(tab, true)
		}
		function loadMore() {
			if (next === null || loading === true) return
			request(tab, false)
		}

		function sessionStatusOf(row, live) {
			if (row.archived === true) return { text: t('historySessionArchived'), tone: 'waiting' }
			if (live !== undefined && live.status === 'live') return { text: t('sessionsStatusLive'), tone: 'ready' }
			if (live !== undefined && live.status === 'stale') return { text: t('sessionsStatusStale'), tone: 'waiting' }
			if (live !== undefined && live.status === 'unknown') return { text: t('sessionsStatusUnknown'), tone: 'waiting' }
			return { text: '—', tone: null }
		}

		function sessionRow(row) {
			const live = liveById.get(row.id)
			const status = sessionStatusOf(row, live)
			const cards = isRecord(live) && isRecord(live.cards) ? live.cards : null
			const owned = cards !== null && Number.isFinite(cards.owned) ? cards.owned : null
			const activeCards = cards !== null && Number.isFinite(cards.active) ? cards.active : null
			return h(
				'button',
				{
					key: 'history-session-' + row.id,
					type: 'button',
					className: 'gbt-donerow gbt-historyrow',
					'data-history-tab': 'sessions',
					'data-history-session': row.id,
					'data-history-session-archived': row.archived === true ? 'true' : 'false',
					title: row.id,
					onClick: function () {
						if (typeof props.onOpenSession !== 'function') return
						// The panel answers false when this shell has no workspace service;
						// the drawer then says so instead of looking like a dead button. A
						// true answer means the panel already left this drawer.
						if (props.onOpenSession(row.id) === false) setOpenFailed(true)
					},
				},
				h('span', { className: 'gbt-hcell gbt-mono' }, row.id),
				status.tone === null
					? h('span', { className: 'gbt-hnum' }, status.text)
					: h('span', { className: 'gbt-chip', 'data-tone': status.tone, 'data-history-status': status.tone }, status.text),
				h('span', { className: 'gbt-hnum' }, row.lastSeenAt === null ? '—' : tcAgo(row.lastSeenAt, now)),
				h('span', { className: 'gbt-hnum' }, owned === null ? '—' : String(owned) + ' / ' + String(activeCards === null ? 0 : activeCards)),
			)
		}

		function archivedRow(task) {
			const merge = typeof tcMergeOf === 'function' ? tcMergeOf(task) : null
			const status = textOf(task.status)
			const statusKey = status === null ? null : STATUS_KEYS[status]
			const doneAt = doneAtOf(task)
			return h(
				'button',
				{
					key: 'history-archived-' + task.id,
					type: 'button',
					className: 'gbt-donerow gbt-historyrow',
					'data-history-tab': 'archived',
					'data-history-archived-card': task.id,
					title: task.id + ' · ' + (typeof task.title === 'string' ? task.title : ''),
					onClick: function () {
						if (typeof props.onOpenTask === 'function') props.onOpenTask(task.id)
					},
				},
				h('span', { className: 'gbt-id' }, task.id),
				h('span', { className: 'gbt-hcell' }, typeof task.title === 'string' && task.title !== '' ? task.title : '—'),
				h('span', { className: 'gbt-chip', 'data-tone': status === 'done' ? 'ready' : 'waiting' }, statusKey === null ? '—' : t(statusKey)),
				h('span', { className: 'gbt-hnum' }, doneAt === null ? '—' : String(doneAt).slice(0, 10)),
				merge === null
					? h('span', { className: 'gbt-hnum' }, '—')
					: h('span', { className: 'gbt-chip', 'data-tone': tcMergeTone(merge.status), 'data-history-merge': String(merge.status) }, tcMergeLabel(merge.status, t)),
			)
		}

		const columnsOf = {
			sessions: [t('historyColSession'), t('historyColStatus'), t('historyColLastActive'), t('historyColCards')],
			archived: [t('historyColCard'), t('historyColTitle'), t('historyColStatus'), t('historyColDoneAt'), t('historyColMerge')],
		}

		function listBody() {
			const rows = tab === 'sessions' ? state.items.map(sessionRow) : state.items.map(archivedRow)
			if (state.error === true && state.items.length === 0) {
				return h(
					'div',
					{ className: 'gbt-donelist', 'data-history-error': tab },
					h('div', { className: 'gbt-banner' }, t('historyLoadError')),
					h('div', null, h('button', { type: 'button', className: 'gbt-btn', 'data-action': 'history-retry', onClick: retry }, t('historyRetry'))),
				)
			}
			if (loading === true && state.items.length === 0) {
				return h(
					'div',
					{ className: 'gbt-donelist', 'data-history-loading': tab },
					Array.from({ length: 6 }).map(function (value, index) {
						return h('div', { key: 'history-skel-' + String(index), className: 'gbt-skel' })
					}),
				)
			}
			if (state.items.length === 0) {
				return h('div', { className: 'gbt-donelist' }, h('div', { className: 'gbt-empty', 'data-history-empty': tab }, tab === 'sessions' ? t('historySessionsEmpty') : t('historyArchivedEmpty')))
			}
			return h(
				'div',
				{ className: 'gbt-donelist', style: { overflow: 'auto', flex: '1', minHeight: 0 } },
				h(
					'div',
					{ className: 'gbt-historyhead', 'data-history-tab': tab },
					columnsOf[tab].map(function (label, index) {
						return h('span', { key: 'history-col-' + String(index) }, label)
					}),
				),
				rows,
				state.failedMore === true ? h('div', { className: 'gbt-banner', 'data-history-more-error': tab }, t('historyLoadError')) : null,
				next === null
					? null
					: h(
						'div',
						{ className: 'gbt-historyfoot' },
						h('button', { type: 'button', className: 'gbt-btn', 'data-action': 'history-more', 'data-history-more': tab, disabled: loading, onClick: loadMore }, loading ? t('historyLoading') : t('historyLoadMore')),
					),
			)
		}

		const tabs = TAB_KEYS.map(function (key) {
			return h(
				'button',
				{
					key: 'history-tab-' + key,
					type: 'button',
					role: 'tab',
					className: 'gbt-seg',
					'data-history-tab': key,
					'aria-selected': key === tab ? 'true' : 'false',
					onClick: function () { setTab(key) },
				},
				key === 'sessions' ? t('historyTabSessions') : t('historyTabArchived'),
			)
		})

		return h(
			'div',
			{ className: 'gbt-detailoverlay', 'data-history-overlay': 'true', 'data-history-tab': tab },
			h('div', { className: 'gbt-detailmask', onClick: props.onClose }),
			h(
				'div',
				{ className: 'gbt-detailpanel', role: 'dialog', 'aria-modal': 'true', 'aria-label': t('historyTitle'), 'data-history-panel': tab },
				h(
					'div',
					{ className: 'gbt-drawerhead' },
					h('strong', null, t('historyTitle')),
					h('span', { className: 'gbt-muted', 'data-history-count': 'true', style: { flex: '1', minWidth: '0' } }, ' · ' + t('historyLoaded').replace('{n}', String(state.items.length)) + (state.total === null ? '' : ' / ' + String(state.total))),
					h('button', { type: 'button', className: 'gbt-iconbtn', 'data-action': 'history-close', 'aria-label': t('close'), onClick: props.onClose }, '×'),
				),
				h(
					'div',
					{ className: 'gbt-drawerbody', style: { display: 'flex', flexDirection: 'column' } },
					h('div', { className: 'gbt-segmented gbt-historytabs', role: 'tablist', 'data-history-tabs': 'true', 'aria-label': t('historyTitle') }, tabs),
					openFailed === true ? h('div', { className: 'gbt-banner', 'data-history-session-failed': 'true' }, t('historySessionOpenFailed')) : null,
					listBody(),
				),
			),
		)
	}

	return { HistoryView: HistoryView, historyReset: historyReset }
}

module.exports = { createHistoryView }
