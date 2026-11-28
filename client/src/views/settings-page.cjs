/**
 * Settings page view module.
 *
 * T-205 turns the old "dispatch settings" modal into a real settings page: a
 * page title (设置), a fixed left navigation (常规 / 派发 / 重试 / 关键决策 /
 * Godot 引擎), an independently scrolling right column and a footer that holds
 * the save/cancel actions. The task center's settings entry and the plugin
 * bundle card (plugins.bundle.config) BOTH render this page - the card only
 * supplies the data the page needs (the shared task store, the config scope for
 * the engine path, the theme preference), so the two entry points cannot drift.
 *
 * Data scope: the page always reflects the CURRENT task-center project from the
 * snapshot (never a last-active one): an unbound session renders the
 * "未绑定项目" banner and disables the project-scoped themes (派发 / 重试 /
 * 关键决策), while the engine path (a config-scope value) stays editable.
 *
 * T-263: the page is ONE CONTINUOUS long page, not a tabbed pane. Every
 * section is visible at once (SettingsForm renders section 'all', the
 * page-owned archive section is slotted between 关键决策 and Godot 引擎), the
 * left rail is a scrollspy index, and clicking an item scrolls the right
 * column to that section instead of switching what is shown:
 *   - the rail's active item follows the section under the reading line
 *     (IntersectionObserver over the scroll container, with a scroll-event
 *     fallback when the runtime has no observer);
 *   - a click smooth-scrolls to the section and briefly locks the observer so
 *     the in-flight animation cannot bounce the highlight through the sections
 *     it passes;
 *   - entering the page scrolls to initialSection (the bundle card still opens
 *     on its engine path) instead of always starting at the top.
 * Opening a page still must not lose drafts: nothing is unmounted, the save
 * action is owned by SettingsForm (it holds the input refs and the drafts); it
 * publishes itself into a page-owned actions object on every render, so the
 * footer always calls THIS page's save closure (a second mounted page cannot
 * hijack it).
 *
 * Narrow layouts: CSS folds the left rail into a horizontal index row above
 * the content (see TC_CSS, max-width 900px); the DOM order already reads
 * nav-first and the continuous sections simply keep flowing below it.
 */
function createSettingsViews(deps) {
	const React = deps.React
	const h = deps.h
	const SettingsForm = deps.SettingsForm

	// T-263: the scrollspy mounts with the page. A layout effect applies
	// initialSection before the first paint (the bundle card opens on its engine
	// section, and a visible jump to the bottom would be a flash); a runtime
	// without useLayoutEffect keeps the passive effect.
	const useMountEffect = typeof React.useLayoutEffect === 'function' ? React.useLayoutEffect : React.useEffect

	// The theme rail, in reading order. projectScoped themes write into the task
	// center project, so they are disabled while nothing is bound.
	// T-242: 'archive' is a PAGE-owned section (the done-card archive knobs); it
	// is rendered here, not by SettingsForm, because those settings are not
	// dispatch and have their own stats block.
	const SECTIONS = [
		{ key: 'general', labelKey: 'settingsNavGeneral', projectScoped: false },
		{ key: 'dispatch', labelKey: 'settingsNavDispatch', projectScoped: true },
		{ key: 'retry', labelKey: 'settingsNavRetry', projectScoped: true },
		{ key: 'decisions', labelKey: 'settingsNavDecisions', projectScoped: true },
		{ key: 'archive', labelKey: 'settingsNavArchive', projectScoped: true },
		{ key: 'engine', labelKey: 'settingsNavEngine', projectScoped: false },
	]

	const THEME_KEY = 'gbt-theme'

	function isRecord(value) {
		return value !== null && value !== undefined && typeof value === 'object' && !Array.isArray(value)
	}

	/** The browser theme preference; a storage denial still lets the page render. */
	function readThemePreference() {
		try {
			const raw =
				typeof window !== 'undefined' && window !== null && window.localStorage !== undefined && typeof window.localStorage.getItem === 'function'
					? window.localStorage.getItem(THEME_KEY)
					: null
			return raw === 'console' ? 'console' : 'dsh'
		} catch (error) {
			return 'dsh'
		}
	}

	function writeThemePreference(value) {
		try {
			if (typeof window !== 'undefined' && window !== null && window.localStorage !== undefined && typeof window.localStorage.setItem === 'function') {
				window.localStorage.setItem(THEME_KEY, value)
			}
		} catch (error) {
			/* the in-memory theme still applies */
		}
	}

	function resolveSection(value) {
		if (typeof value !== 'string') return 'general'
		return SECTIONS.some(function (entry) { return entry.key === value }) ? value : 'general'
	}

	// ── T-263: the scrollspy primitives ──────────────────────────────────────
	// The rail is an index over a scrolling document. The page reads DOM nodes
	// rather than React refs per section, because the sections are rendered by
	// two owners (SettingsForm + the page-owned archive section) and DOM order is
	// the reading order the user actually scrolls through.
	/** How far below the container top a section counts as "being read". */
	const SPY_TOP_OFFSET = 24
	/** Where a clicked section comes to rest inside the scroll container. */
	const SCROLL_INSET = 16
	/** Upper bound a click may keep the observer quiet (the target usually
	 * arrives sooner and releases it). */
	const SCROLL_LOCK_MS = 800

	/** Respect the reader's motion preference for the click-to-section animation. */
	function prefersReducedMotion() {
		try {
			return (
				typeof window !== 'undefined' &&
				window !== null &&
				typeof window.matchMedia === 'function' &&
				window.matchMedia('(prefers-reduced-motion: reduce)').matches === true
			)
		} catch (error) {
			return false
		}
	}

	/** data-settings-section of a section node, or null. */
	function sectionKeyOf(node) {
		if (node === null || node === undefined || typeof node.getAttribute !== 'function') return null
		const key = node.getAttribute('data-settings-section')
		return typeof key === 'string' && key !== '' ? key : null
	}

	/** Every settings section inside the scroll container, in reading order. */
	function sectionsOf(root) {
		if (root === null || root === undefined || typeof root.querySelectorAll !== 'function') return []
		const found = root.querySelectorAll('[data-settings-section]')
		if (found === null || found === undefined || typeof found.length !== 'number') return []
		const list = []
		for (let index = 0; index < found.length; index++) list.push(found[index])
		return list
	}

	/** True when the scroll container is at (or within 2px of) its bottom. */
	function atBottomOf(root) {
		if (root === null || root === undefined) return false
		const scrollTop = Number(root.scrollTop)
		const clientHeight = Number(root.clientHeight)
		const scrollHeight = Number(root.scrollHeight)
		if (!Number.isFinite(scrollTop) || !Number.isFinite(clientHeight) || !Number.isFinite(scrollHeight)) return false
		// A page that fits entirely never "reaches the bottom" in a meaningful way.
		if (scrollHeight <= clientHeight + 1) return false
		return scrollTop + clientHeight >= scrollHeight - 2
	}

	/**
	 * The section under the reading line, measured from the live layout. This is
	 * the fallback for runtimes without IntersectionObserver; the observer path
	 * gets the same answer from a thin rootMargin band and does not need layout
	 * reads on every scroll tick.
	 */
	function activeSectionOf(root, nodes, keys) {
		if (nodes.length === 0) return null
		if (atBottomOf(root) === true) return keys[keys.length - 1]
		const rect = root !== null && root !== undefined && typeof root.getBoundingClientRect === 'function' ? root.getBoundingClientRect() : null
		const rootTop = rect === null || rect === undefined ? 0 : rect.top
		let best = keys[0]
		for (let index = 0; index < nodes.length; index++) {
			const nodeRect =
				nodes[index] !== null && nodes[index] !== undefined && typeof nodes[index].getBoundingClientRect === 'function' ? nodes[index].getBoundingClientRect() : null
			if (nodeRect === null || nodeRect === undefined) continue
			if (nodeRect.top - rootTop <= SPY_TOP_OFFSET) best = keys[index]
			else break
		}
		return best
	}

	/**
	 * Scroll the container so the named section's top sits at the reading inset.
	 * Scrolling the container (instead of element.scrollIntoView) keeps the outer
	 * panel still, and it is also what makes the smooth click feel local.
	 */
	function scrollToSection(root, key, smooth) {
		if (root === null || root === undefined) return false
		let node = null
		for (const candidate of sectionsOf(root)) {
			if (sectionKeyOf(candidate) === key) {
				node = candidate
				break
			}
		}
		if (node === null) return false
		const behavior = smooth === true && prefersReducedMotion() !== true ? 'smooth' : 'auto'
		if (typeof root.scrollTo === 'function' && typeof root.getBoundingClientRect === 'function' && typeof node.getBoundingClientRect === 'function') {
			const rootRect = root.getBoundingClientRect()
			const nodeRect = node.getBoundingClientRect()
			const current = Number(root.scrollTop)
			const top = (Number.isFinite(current) ? current : 0) + (nodeRect.top - rootRect.top) - SCROLL_INSET
			try {
				root.scrollTo({ top: Math.max(0, top), behavior: behavior })
				return true
			} catch (error) {
				/* fall through to the element API */
			}
		}
		if (typeof node.scrollIntoView === 'function') {
			node.scrollIntoView({ block: 'start', behavior: behavior })
			return true
		}
		return false
	}

	// ── T-242 / T-273: the done-card archive section ──────────────────────────
	// The page owns this section (not SettingsForm): the archive knobs are project
	// settings with a stats block of their own, and they are saved through the
	// same 'settings' action the form uses.
	//
	// T-273 — the server is the ONLY source of the archive numbers. archive.mjs
	// normalises the stored settings into the snapshot's archiveSettings and adds
	// the built-in `defaults` and the accepted `limits` there; this module holds
	// no copy of either. A field the host did not send is UNKNOWN: the input
	// renders blank (its placeholder only names the server default), it is left
	// out of a save, and the range check simply does not run — the server refuses
	// an out-of-range value with invalid-archive-setting, which is mapped back to
	// the same localized message. Nothing here is ever filled with a guessed
	// number.

	/** The numeric archive knobs, in reading order. */
	const ARCHIVE_NUMBER_FIELDS = ['doneAfterDays', 'keepDone', 'maxBoardBytes']

	function archiveSettingsOf(raw) {
		const source = isRecord(raw) ? raw : {}
		// The stored number as-is, or null when the host sent none. No clamping and
		// no default here: the server already normalised the value, and inventing
		// one would be the second source this task removed.
		const numberOrNull = function (value) {
			if (value === undefined || value === null) return null
			const number = Number(value)
			return Number.isFinite(number) ? number : null
		}
		return {
			enabled: typeof source.enabled === 'boolean' ? source.enabled : null,
			doneAfterDays: numberOrNull(source.doneAfterDays),
			keepDone: numberOrNull(source.keepDone),
			maxBoardBytes: numberOrNull(source.maxBoardBytes),
			// The server's view blocks (archive.mjs normaliseArchiveSettings). Null
			// for an older host: then the panel shows unknown and does not pre-check.
			defaults: isRecord(source.defaults) ? source.defaults : null,
			limits: isRecord(source.limits) ? source.limits : null,
			lastSweepAt: typeof source.lastSweepAt === 'string' ? source.lastSweepAt : null,
			lastSweep: isRecord(source.lastSweep) ? source.lastSweep : null,
		}
	}

	/** A byte count as MB text (two decimals at most), or null when unknown. */
	function megabytesOf(bytes) {
		if (!Number.isFinite(bytes)) return null
		return String(Math.round((bytes / (1024 * 1024)) * 100) / 100)
	}

	/**
	 * The archive section. It PUMPS its save into the page-owned actions slot
	 * like SettingsForm does, so the one footer drives both from a single render
	 * (and a second mounted page cannot hijack it).
	 */
	function ArchiveSection(props) {
		const t = props.t
		// Only the archive FACTS are handed in (never the whole snapshot): the page
		// must not leak the project object of another surface into this section.
		const settings = archiveSettingsOf(props.settings)
		const boardSize = props.boardSize !== null && props.boardSize !== undefined && typeof props.boardSize === 'object' ? props.boardSize : null
		// T-263: the archive section is always visible on the continuous page; while
		// nothing is bound it stays readable but its project-scoped fields are
		// disabled, exactly like the form's project sections.
		const disabled = props.disabled === true
		const sectionId = typeof props.sectionId === 'string' && props.sectionId !== '' ? props.sectionId : undefined
		const enabledRef = React.useRef(null)
		const daysRef = React.useRef(null)
		const keepRef = React.useRef(null)
		const bytesRef = React.useRef(null)

		/** An input's text, trimmed: '' is "the user typed nothing". */
		function valueOf(ref) {
			const node = ref !== null && ref !== undefined ? ref.current : null
			if (node === null || node === undefined) return ''
			return String(node.value === undefined || node.value === null ? '' : node.value).trim()
		}

		/** The value one knob's input would save, or undefined for "unchanged". */
		function typedValue(key) {
			const raw = key === 'maxBoardBytes' ? valueOf(bytesRef) : key === 'keepDone' ? valueOf(keepRef) : valueOf(daysRef)
			// T-273: an empty field means the host sent no value (unknown) or the user
			// did not touch it. Either way it is omitted from the save, never replaced
			// with a client-side default — the server keeps its stored value.
			if (raw === '') return undefined
			const number = Number(raw)
			if (!Number.isFinite(number)) return Number.NaN
			// The panel edits MB; the wire format is bytes.
			if (key === 'maxBoardBytes') return Math.round(number * 1024 * 1024)
			return Math.floor(number)
		}

		/** Only the values the user really moved, so a save without edits is free. */
		function changedPatch() {
			const patch = {}
			// A known switch is compared with the input; an UNKNOWN one (an older host
			// sent no archive settings) is rendered disabled, so it can never send a
			// fabricated true/false.
			const node = enabledRef.current
			if (settings.enabled !== null && node !== null && node !== undefined && (node.checked === true) !== settings.enabled) {
				patch.enabled = node.checked === true
			}
			for (const key of ARCHIVE_NUMBER_FIELDS) {
				const value = typedValue(key)
				if (value === undefined) continue
				if (!Number.isFinite(value)) {
					patch[key] = Number.NaN
					continue
				}
				if (settings[key] !== null && value === settings[key]) continue
				patch[key] = value
			}
			return patch
		}

		/**
		 * The server's range for one knob, or null when the host sent none. The
		 * bounds are NOT copied here: when they are unknown the panel skips the
		 * pre-check and the server's invalid-archive-setting refusal answers.
		 */
		function limitOf(key) {
			if (settings.limits === null) return null
			const entry = settings.limits[key]
			if (!isRecord(entry) || !Number.isFinite(entry.min) || !Number.isFinite(entry.max)) return null
			return { min: entry.min, max: entry.max }
		}

		function valid(patch) {
			for (const key of ARCHIVE_NUMBER_FIELDS) {
				if (patch[key] === undefined) continue
				if (!Number.isInteger(patch[key])) return false
				const limit = limitOf(key)
				if (limit !== null && (patch[key] < limit.min || patch[key] > limit.max)) return false
			}
			return true
		}

		/** Resolves { ok, error?, changed } — the page shows the outcome. */
		function save() {
			const patch = changedPatch()
			if (!valid(patch)) return Promise.resolve({ ok: false, error: t('invalidArchiveSetting') })
			if (Object.keys(patch).length === 0) return Promise.resolve({ ok: true, changed: 0 })
			const store = props.store
			if (store === null || store === undefined || typeof store.send !== 'function') return Promise.resolve({ ok: true, changed: 0 })
			return Promise.resolve(store.send('settings', { archive: patch })).then(
				function (result) {
					if (result !== null && result !== undefined && result.ok === true) return { ok: true, changed: Object.keys(patch).length }
					const payload = result !== null && result !== undefined ? result.payload : null
					const code = payload !== null && payload !== undefined && typeof payload.code === 'string' ? payload.code : ''
					return { ok: false, error: code === 'invalid-archive-setting' ? t('invalidArchiveSetting') : t('error') }
				},
				function () {
					return { ok: false, error: t('error') }
				},
			)
		}
		if (props.actions !== null && props.actions !== undefined && typeof props.actions === 'object') props.actions.save = save

		const archivedCount = Number.isFinite(props.archivedCount)
			? Math.floor(props.archivedCount)
			: Number.isFinite(props.archivedIndexCount)
				? Math.floor(props.archivedIndexCount)
				: null
		const boardBytes = boardSize !== null ? megabytesOf(boardSize.bytes) : null
		const boardLimit = boardSize !== null ? megabytesOf(boardSize.limit) : null
		const movedLast = settings.lastSweep !== null && Number.isFinite(settings.lastSweep.archived) ? Math.floor(settings.lastSweep.archived) : 0
		const stats = [
			t('settingsArchiveArchivedCount') + ': ' + (archivedCount === null ? t('settingsArchiveCountUnknown') : String(archivedCount)),
			t('settingsArchiveBoardSize') + ': ' + (boardBytes === null ? t('settingsArchiveCountUnknown') : boardBytes + ' MB' + (boardLimit === null ? '' : ' / ' + boardLimit + ' MB')),
			t('settingsArchiveLastSweep') +
				': ' +
				(settings.lastSweepAt === null
					? t('settingsArchiveNeverSwept')
					: settings.lastSweepAt.slice(0, 16).replace('T', ' ') + ' · ' + t('settingsArchiveSweepMoved') + ' ' + String(movedLast)),
		]

		function field(labelKey, hintKey, input) {
			return h('div', { className: 'gbt-field' }, h('label', null, t(labelKey)), input, h('p', { className: 'gbt-settingsnote' }, t(hintKey)))
		}

		/** Byte knobs are edited in MB here; the wire format is bytes. */
		function unitOf(key) {
			return key === 'maxBoardBytes' ? 1024 * 1024 : 1
		}

		/** The server's min/max for one knob, in this input's unit. */
		function boundOf(key, edge) {
			const limit = limitOf(key)
			return limit === null ? undefined : limit[edge] / unitOf(key)
		}

		/** The server default for one knob, in this input's unit, or null. */
		function defaultTextOf(key) {
			if (settings.defaults === null) return null
			const value = settings.defaults[key]
			if (!Number.isFinite(value)) return null
			return key === 'maxBoardBytes' ? megabytesOf(value) : String(Math.floor(value))
		}

		/** The stored value in this input's unit; '' when the host sent none. */
		function storedTextOf(key) {
			if (settings[key] === null) return ''
			const text = key === 'maxBoardBytes' ? megabytesOf(settings[key]) : String(Math.floor(settings[key]))
			return text === null ? '' : text
		}

		/** A blank field's grey text: the server default, else "unknown". */
		function placeholderOf(key) {
			const text = defaultTextOf(key)
			return text === null ? t('settingsArchiveCountUnknown') : text
		}

		return h(
			'section',
			{
				id: sectionId,
				className: 'gbt-settingssection',
				'data-settings-section': 'archive',
			},
			h(
				'div',
				{ className: 'gbt-settingsgroup', 'data-settings-group': 'archive' },
				h('div', { className: 'gbt-settingsgrouphead' }, t('settingsArchiveGroup')),
				h('p', { className: 'gbt-settingsnote' }, t('settingsArchiveHint')),
				h(
					'div',
					{ className: 'gbt-settingsinline', 'data-archive-stats': 'true' },
					stats.map(function (text, index) {
						return h('span', { key: 'archive-stat-' + String(index), className: 'gbt-chip', 'data-archive-stat': String(index) }, text)
					}),
				),
				h(
					'label',
					{ className: 'gbt-policyguard', 'data-archive-field': 'enabled' },
					h('input', {
						type: 'checkbox',
						ref: enabledRef,
						defaultChecked: settings.enabled === true,
						// T-273: an unknown switch is not editable — rendering it unchecked
						// would claim "off", and a save could then write a fabrication.
						disabled: disabled || settings.enabled === null,
						title: settings.enabled === null ? t('settingsArchiveCountUnknown') : undefined,
						'data-archive-input': 'enabled',
						'data-archive-unknown': settings.enabled === null ? 'true' : undefined,
					}),
					t('settingsArchiveEnabled'),
				),
				h('p', { className: 'gbt-settingsnote' }, t('settingsArchiveEnabledHint')),
				field(
					'settingsArchiveDoneAfterDays',
					'settingsArchiveDoneAfterDaysHint',
					h('input', {
						className: 'gbt-input',
						type: 'number',
						min: boundOf('doneAfterDays', 'min'),
						max: boundOf('doneAfterDays', 'max'),
						step: 1,
						ref: daysRef,
						defaultValue: storedTextOf('doneAfterDays'),
						placeholder: settings.doneAfterDays === null ? placeholderOf('doneAfterDays') : undefined,
						disabled: disabled,
						'data-archive-input': 'doneAfterDays',
						'data-archive-unknown': settings.doneAfterDays === null ? 'true' : undefined,
					}),
				),
				field(
					'settingsArchiveKeepDone',
					'settingsArchiveKeepDoneHint',
					h('input', {
						className: 'gbt-input',
						type: 'number',
						min: boundOf('keepDone', 'min'),
						max: boundOf('keepDone', 'max'),
						step: 1,
						ref: keepRef,
						defaultValue: storedTextOf('keepDone'),
						placeholder: settings.keepDone === null ? placeholderOf('keepDone') : undefined,
						disabled: disabled,
						'data-archive-input': 'keepDone',
						'data-archive-unknown': settings.keepDone === null ? 'true' : undefined,
					}),
				),
				field(
					'settingsArchiveMaxBoardBytes',
					'settingsArchiveMaxBoardBytesHint',
					h('input', {
						className: 'gbt-input',
						type: 'number',
						min: boundOf('maxBoardBytes', 'min'),
						max: boundOf('maxBoardBytes', 'max'),
						step: 0.5,
						ref: bytesRef,
						defaultValue: storedTextOf('maxBoardBytes'),
						placeholder: settings.maxBoardBytes === null ? placeholderOf('maxBoardBytes') : undefined,
						disabled: disabled,
						'data-archive-input': 'maxBoardBytes',
						'data-archive-unknown': settings.maxBoardBytes === null ? 'true' : undefined,
					}),
				),
			),
		)
	}

	/**
	 * The page. Every data input is a prop so the same component can be mounted
	 * by the task center panel and by the plugin bundle card.
	 */
	function SettingsPage(props) {
		const t = props.t
		const snapshot = props.snapshot !== null && props.snapshot !== undefined && typeof props.snapshot === 'object' ? props.snapshot : {}
		const mode = props.mode === 'card' ? 'card' : 'panel'
		const theme = props.theme === 'console' ? 'console' : 'dsh'
		const store = props.store === undefined ? null : props.store
		// The page never looks for a last-active project: the snapshot's project is
		// the one the task center acts on, and null is the honest "unbound" state.
		const project = typeof snapshot.project === 'string' && snapshot.project !== '' ? snapshot.project : null
		const unbound = project === null
		// T-263: a per-mount id namespaces this page's section ids. A second mounted
		// page (the plugin card) must not duplicate an id, exactly like the engine
		// input id below.
		const instanceId = React.useId()
		const archiveSectionId = 'gbt-settings-section-' + String(instanceId).replace(/[^A-Za-z0-9_-]+/g, '') + '-archive'
		// A per-page actions slot: the mounted form publishes its save into THIS
		// object, so a second mounted page (the plugin card) cannot hijack the
		// footer of the first one.
		const actionsRef = React.useRef(null)
		if (actionsRef.current === null || actionsRef.current === undefined) actionsRef.current = { save: null }
		// T-242: the archive section publishes into its own slot, so the footer can
		// drive BOTH saves (dispatch form + archive knobs) without either hijacking
		// the other.
		const archiveRef = React.useRef(null)
		if (archiveRef.current === null || archiveRef.current === undefined) archiveRef.current = { save: null }
		// T-263: the scroll container the index watches, the pending click target
		// (the observer stays quiet until that section arrives, with a deadline as
		// the safety net), and the one-shot "open on initialSection" latch.
		const scrollRef = React.useRef(null)
		const pendingRef = React.useRef(null)
		const openedRef = React.useRef(false)
		const [section, setSection] = React.useState(resolveSection(props.initialSection))
		const [status, setStatus] = React.useState(null)
		const active = resolveSection(section)
		const dispatch = snapshot.dispatch === null || snapshot.dispatch === undefined ? {} : snapshot.dispatch
		const policy = snapshot.decisionPolicy === undefined ? null : snapshot.decisionPolicy

		/** Click on the rail: mark it, scroll there, and keep the spy quiet meanwhile. */
		function choose(next) {
			const key = resolveSection(next)
			const entry = SECTIONS.filter(function (candidate) { return candidate.key === key })[0]
			// A disabled (project-scoped, unbound) item cannot take the reader anywhere;
			// its section is still on the page, it just is not editable.
			if (unbound === true && entry !== undefined && entry.projectScoped === true) return
			setSection(key)
			pendingRef.current = { key: key, until: Date.now() + SCROLL_LOCK_MS }
			scrollToSection(scrollRef.current, key, true)
		}

		// T-263: the scrollspy. IntersectionObserver is the primary mechanism: a thin
		// band across the reading line means a section enters the band exactly when
		// its top passes the line and leaves when its bottom does, so the highlighted
		// item follows the text. Runtimes without the observer fall back to a scroll
		// listener that measures the live layout.
		useMountEffect(function () {
			const root = scrollRef.current
			if (root === null || root === undefined) return undefined
			// Entering the page lands on initialSection (the bundle card still opens on
			// its engine path) instead of always at the top.
			if (openedRef.current !== true) {
				openedRef.current = true
				scrollToSection(root, resolveSection(props.initialSection), false)
			}
			const nodes = sectionsOf(root)
			const keys = []
			for (const node of nodes) {
				const key = sectionKeyOf(node)
				if (key !== null) keys.push(key)
			}
			if (keys.length === 0) return undefined
			const last = keys[keys.length - 1]
			const visible = new Set()

			function firstVisible() {
				for (const key of keys) if (visible.has(key)) return key
				return null
			}

			function apply(key) {
				if (key === null || key === undefined) return
				setSection(function (current) {
					return current === key ? current : resolveSection(key)
				})
			}

			/**
			 * Drop the click lock once its target is on the reading line (or once
			 * the deadline expires, e.g. the reader scrolled somewhere else).
			 * measured is the layout-based winner for runtimes without an observer.
			 */
			function releasePending(measured) {
				const pending = pendingRef.current
				if (pending === null || pending === undefined) return
				const arrived = measured !== undefined && measured !== null ? measured === pending.key : visible.has(pending.key) === true
				if (arrived === true || (pending.key === last && atBottomOf(root) === true) || Date.now() >= pending.until) pendingRef.current = null
			}

			function locked() {
				return pendingRef.current !== null && pendingRef.current !== undefined
			}

			const cleanups = []
			const Observer = typeof IntersectionObserver === 'function' ? IntersectionObserver : null
			// A container without a measurable height cannot carry a rootMargin band;
			// fall through to the layout-measuring scroll listener instead of never
			// highlighting anything.
			const height = Number(root.clientHeight)
			const observing = Observer !== null && Number.isFinite(height) && height > SPY_TOP_OFFSET + 8
			let observer = null
			if (observing) {
				const bottomInset = Math.max(2, height - SPY_TOP_OFFSET - 2)
				try {
					observer = new Observer(
						function (entries) {
							if (entries === null || entries === undefined || typeof entries.length !== 'number') return
							for (let index = 0; index < entries.length; index++) {
								const entry = entries[index]
								if (entry === null || entry === undefined) continue
								const key = sectionKeyOf(entry.target)
								if (key === null) continue
								if (entry.isIntersecting === true) visible.add(key)
								else visible.delete(key)
							}
							releasePending()
							if (locked()) return
							// The last section of a short page may never reach the reading line;
							// at the bottom it is what the reader is looking at.
							if (atBottomOf(root) === true) {
								apply(last)
								return
							}
							apply(firstVisible())
						},
						{
							root: root,
							rootMargin: '-' + String(SPY_TOP_OFFSET) + 'px 0px -' + String(bottomInset) + 'px 0px',
							threshold: [0],
						},
					)
					for (const node of nodes) {
						if (typeof observer.observe === 'function') observer.observe(node)
					}
				} catch (error) {
					observer = null
				}
				if (observer !== null) {
					cleanups.push(function () {
						if (typeof observer.disconnect === 'function') observer.disconnect()
					})
				}
			}

			function onScroll() {
				if (observing && observer !== null) {
					releasePending()
					if (locked()) return
					if (atBottomOf(root) === true) {
						apply(last)
						return
					}
					apply(firstVisible())
					return
				}
				const measured = activeSectionOf(root, nodes, keys)
				releasePending(measured)
				if (locked()) return
				apply(measured)
			}

			if (typeof root.addEventListener === 'function') {
				try {
					root.addEventListener('scroll', onScroll, { passive: true })
					cleanups.push(function () {
						if (typeof root.removeEventListener === 'function') root.removeEventListener('scroll', onScroll)
					})
				} catch (error) {
					/* a root without events still honours the initial section */
				}
			}

			return function () {
				for (const cleanup of cleanups) if (typeof cleanup === 'function') cleanup()
			}
		}, [])

		function save() {
			if (unbound === true) {
				setStatus({ kind: 'error', text: t('settingsUnboundHint') })
				return
			}
			const actions = actionsRef.current
			const archive = archiveRef.current
			// T-242: ONE footer save writes the dispatch/decision settings AND the
			// archive knobs. Either may decline to send (nothing changed); a refusal
			// from either is shown in the footer and reported first.
			const pending = []
			if (actions !== null && actions !== undefined && typeof actions.save === 'function') pending.push(actions.save())
			if (archive !== null && archive !== undefined && typeof archive.save === 'function') pending.push(archive.save())
			const running = pending.filter(function (entry) {
				return entry !== null && entry !== undefined && typeof entry.then === 'function'
			})
			if (running.length === 0) return
			return Promise.all(running).then(function (outcomes) {
				for (const outcome of outcomes) {
					if (outcome === null || outcome === undefined || outcome.ok === true) continue
					const text = typeof outcome.error === 'string' && outcome.error !== '' ? outcome.error : t('error')
					setStatus({ kind: 'error', text: text })
					return { ok: false, error: text }
				}
				setStatus({ kind: 'saved' })
				return { ok: true }
			})
		}

		const nav = h(
			'nav',
			{ className: 'gbt-settingsnav', 'data-settings-nav': 'true', role: 'navigation', 'aria-label': t('settingsNavLabel') },
			SECTIONS.map(function (entry) {
				const disabled = unbound === true && entry.projectScoped === true
				const current = active === entry.key
				return h(
					'button',
					{
						key: entry.key,
						type: 'button',
						className: 'gbt-settingsnavitem',
						'data-settings-nav': entry.key,
						'data-active': current ? 'true' : 'false',
						// T-263: the rail marks a location in one long page, it no longer
						// switches pages. A disabled project item can still be current (the
						// reader is scrolled into its read-only section); it just cannot be
						// clicked.
						'aria-current': current ? 'location' : undefined,
						disabled: disabled,
						onClick: function () {
							choose(entry.key)
						},
					},
					t(entry.labelKey),
				)
			}),
		)

		const head = h(
			'header',
			{ className: 'gbt-settingshead', 'data-settings-head': 'true' },
			h(
				'div',
				{ className: 'gbt-settingsheadtext' },
				h('h1', { className: 'gbt-settingspagetitle', 'data-settings-title': 'true' }, t('settingsPageTitle')),
				h(
					'p',
					{ className: 'gbt-settingssub' },
					unbound === true
						? t('settingsUnbound')
						: h('span', null, t('settingsProjectScope'), ' · ', h('b', { className: 'gbt-mono', title: project }, project)),
				),
			),
			mode === 'panel' && typeof props.onClose === 'function'
				? h(
						'button',
						{ type: 'button', className: 'gbt-iconbtn', 'data-action': 'settings-back', title: t('close'), 'aria-label': t('close'), onClick: props.onClose },
						'×',
					)
				: null,
		)

		const unboundBanner =
			unbound === true
				? h(
						'div',
						{ className: 'gbt-settingsunbound', 'data-settings-unbound': 'true', role: 'status' },
						h('b', null, t('settingsUnbound')),
						h('span', null, ' · ' + t('settingsUnboundHint')),
					)
				: null

		const statusText = status === null ? '' : status.kind === 'saved' ? t('settingsSaved') : String(status.text)

		const footer = h(
			'footer',
			{ className: 'gbt-settingsfooter', 'data-settings-footer': 'true' },
			h('p', { className: 'gbt-settingsstatus', 'data-settings-status': status === null ? '' : status.kind, role: 'status', 'aria-live': 'polite' }, statusText),
			h('button', { type: 'button', className: 'gbt-btn', 'data-variant': 'primary', 'data-settings-save': 'true', disabled: unbound === true, onClick: save }, t('apply')),
			typeof props.onClose === 'function'
				? h('button', { type: 'button', className: 'gbt-btn', 'data-settings-cancel': 'true', onClick: props.onClose }, t('cancel'))
				: null,
		)

		// T-263: the archive section is page-owned but must sit between 关键决策 and
		// Godot 引擎 in the continuous reading order, so the form receives the
		// rendered section through archiveSlot.
		const archive = h(ArchiveSection, {
			t: t,
			settings: snapshot.archiveSettings,
			archivedCount: snapshot.archivedCount,
			archivedIndexCount: snapshot.archivedIndexCount,
			boardSize: snapshot.boardSize,
			store: store,
			disabled: unbound,
			sectionId: archiveSectionId,
			actions: archiveRef.current,
		})

		const form = h(SettingsForm, {
			t: t,
			actions: actionsRef.current,
			dispatch: dispatch,
			policy: policy,
			theme: theme,
			onThemeChange: props.onThemeChange,
			// 'all': every section is visible at once; the rail only scrolls.
			section: 'all',
			archiveSlot: archive,
			unbound: unbound,
			engineScope: props.engineScope === undefined ? null : props.engineScope,
			store: store,
		})

		return h(
			'div',
			{
				className: 'gbt-settingspage' + (mode === 'card' ? ' gbt-root' : ''),
				'data-settings-page': 'true',
				'data-settings-mode': mode,
				'data-settings-active': active,
				'data-settings-bound': unbound === true ? 'false' : 'true',
				'data-tc-theme': theme,
			},
			head,
			unboundBanner,
			h(
				'div',
				{ className: 'gbt-settingsbody' },
				nav,
				h(
					'div',
					{ className: 'gbt-settingspane' },
					// One scroll container, one continuous document: the form's five
					// sections plus the page-owned archive section (handed to the form
					// through archiveSlot) are all rendered, all the time.
					h('div', { className: 'gbt-settingsscroll', 'data-settings-scroll': 'true', ref: scrollRef }, form),
					footer,
				),
			),
		)
	}

	/**
	 * The plugin bundle card: the SAME page, mounted from plugins.bundle.config.
	 * It resolves the shared task store (the current project, no last-active
	 * fallback) and the engine path's config scope, and keeps the browser theme
	 * preference; nothing else is card-specific.
	 */
	function createSettingsCard(cardDeps) {
		const opts = cardDeps === undefined || cardDeps === null ? {} : cardDeps
		const store = opts.store
		const engineScope = opts.engineScope === undefined ? null : opts.engineScope
		const locale = opts.locale
		const ns = typeof opts.ns === 'string' && opts.ns !== '' ? opts.ns : 'godotBridgeTaskCenter'

		function useTranslate() {
			const force = React.useReducer(function (count) { return count + 1 }, 0)[1]
			React.useEffect(function () {
				return locale.subscribe(force)
			}, [])
			return locale.bind(ns)
		}

		function SettingsCard() {
			const t = useTranslate()
			const snapshot = React.useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
			const [theme, setTheme] = React.useState(readThemePreference)
			// The host asks for one page load when the card opens; the panel keeps
			// polling, the card does not subscribe to a timer of its own.
			React.useEffect(function () {
				void store.load()
			}, [])
			function onThemeChange(next) {
				const value = next === 'console' ? 'console' : 'dsh'
				writeThemePreference(value)
				setTheme(value)
			}
			return h(SettingsPage, {
				t: t,
				mode: 'card',
				// The bundle card has always configured the engine path, so it opens
				// on that theme; the rest of the page stays one click away.
				initialSection: 'engine',
				snapshot: snapshot,
				store: store,
				engineScope: engineScope,
				theme: theme,
				onThemeChange: onThemeChange,
			})
		}

		return SettingsCard
	}

	// The scrollspy primitives are exported for the focused tests; the bundle only
	// consumes SettingsPage / createSettingsCard.
	return {
		SettingsPage: SettingsPage,
		createSettingsCard: createSettingsCard,
		settingsScroll: {
			SPY_TOP_OFFSET: SPY_TOP_OFFSET,
			SCROLL_INSET: SCROLL_INSET,
			SCROLL_LOCK_MS: SCROLL_LOCK_MS,
			sectionKeyOf: sectionKeyOf,
			sectionsOf: sectionsOf,
			atBottomOf: atBottomOf,
			activeSectionOf: activeSectionOf,
			scrollToSection: scrollToSection,
			prefersReducedMotion: prefersReducedMotion,
		},
	}
}

module.exports = { createSettingsViews }
