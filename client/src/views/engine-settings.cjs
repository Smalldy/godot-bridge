// Shared by the stand-alone engine card and the task center settings page.
const engineCopy = {
	zh: {
		save: '保存',
		taskToggle: '启用任务中心',
		taskToggleHint: '关闭前请先等待运行中的任务结束。关闭后保留任务记录，停止后台派发并隐藏任务面板。',
		taskToggleFailed: '未能保存任务中心设置，请检查当前配置是否可写。',
		settingsEngineLabel: 'Godot 可执行文件路径',
		settingsUpdatesAllowed: '允许手动检查更新',
		settingsCheckUpdate: '检查更新',
		settingsUpdateChecking: '正在检查…',
		settingsUpdateCurrent: '已是最新版本',
		settingsUpdateUnreachable: '无法连接更新服务，请检查网络后重试。',
		settingsUpdateTimeout: '检查更新超时，请稍后重试。',
		settingsUpdateUnavailable: '更新服务暂时不可用，请稍后重试。',
		settingsUpdateInvalid: '无法识别版本信息，请稍后重试。',
		settingsUpdateAvailable: '有新版本',
		settingsEngineHint: '指向真实 Godot exe 的完整路径（不要用版本管理器 shim）。保存会写入本 profile 的 cordis.patch.yml 中 tool-godot-bridge 那一行并立即生效；该值按原样使用，请确认文件存在。',
		settingsEngineSaving: '保存中…',
		settingsEngineSaved: '已保存。新的 godot_* 调用将使用该路径。',
		settingsEngineFailed: '本部署没有接受该值；已保存的路径未改变。',
		settingsEngineReset: '恢复默认',
		settingsEngineOverridden: '本 profile 已设置',
		settingsEngineReadOnly: '本部署的设置为只读。',
		settingsEngineUnavailable: '该插件当前未加载，暂时无法编辑它的配置。',
	},
	en: {
		save: 'Save',
		taskToggle: 'Enable Task Center',
		taskToggleHint: 'Let running tasks finish before switching off. Disabling Task Center keeps task records, stops dispatch and hides the panel.',
		taskToggleFailed: 'Could not save the Task Center setting. Check that this profile is writable.',
		settingsEngineLabel: 'Godot engine path',
		settingsUpdatesAllowed: 'Allow manual update checks',
		settingsCheckUpdate: 'Check for updates',
		settingsUpdateChecking: 'Checking…',
		settingsUpdateCurrent: 'Up to date',
		settingsUpdateUnreachable: 'Could not reach the update service. Check your connection and try again.',
		settingsUpdateTimeout: 'The update check timed out. Try again later.',
		settingsUpdateUnavailable: 'The update service is unavailable. Try again later.',
		settingsUpdateInvalid: 'Could not read the version information. Try again later.',
		settingsUpdateAvailable: 'New version',
		settingsEngineHint: 'Full path to the real Godot executable (never a version-manager shim). Saving writes it to the tool-godot-bridge row of this profile’s cordis.patch.yml and it applies immediately; the path is used as typed, so make sure it exists.',
		settingsEngineSaving: 'Saving…',
		settingsEngineSaved: 'Saved. New godot_* calls use this path.',
		settingsEngineFailed: 'The deployment did not accept this value; the stored path is unchanged.',
		settingsEngineReset: 'Reset to default',
		settingsEngineOverridden: 'Set in this profile',
		settingsEngineReadOnly: 'This deployment stores settings read-only.',
		settingsEngineUnavailable: 'This plugin is not loaded, so its configuration cannot be edited right now.',
	},
}

function createEngineSection(deps) {
	const { React, h } = deps
	const ENGINE_FIELD = 'godotPath'
	/** The host's plain text for the value a config scope projects. */
	function textOf(value) {
		return typeof value === 'string' ? value : ''
	}

	/**
	 * The engine-path section: the same config scope the plugin settings card
	 * has always edited, rendered in the page instead of in the card's own form.
	 */
	function EngineSection(props) {
		const t = props.t
		const scope = props.scope === undefined ? null : props.scope
		const inputId = typeof props.inputId === 'string' && props.inputId !== '' ? props.inputId : 'godot-bridge-engine-path'
		const input = React.useRef(null)
		const [busy, setBusy] = React.useState(false)
		const [update, setUpdate] = React.useState(null)
		const [dirty, setDirty] = React.useState(false)
		const [outcome, setOutcome] = React.useState(null)
		const [seenRevision, setSeenRevision] = React.useState(undefined)
		// A save's own answer must survive the revision bump it causes: the host
		// folds the new value in (moving revision) before this component reads
		// the accepted flag back.
		const keepOutcome = React.useRef(false)
		const subscribe = React.useMemo(
			function () {
				return function (listener) {
					if (scope === null || typeof scope.subscribe !== 'function') return function () {}
					return scope.subscribe(listener)
				}
			},
			[scope],
		)
		const read = React.useMemo(
			function () {
				return function () {
					return scope === null || typeof scope.getSnapshot !== 'function' ? null : scope.getSnapshot()
				}
			},
			[scope],
		)
		const state = React.useSyncExternalStore(subscribe, read, read)

		if (scope === null || scope === undefined) {
			return h('p', { className: 'gbt-settingsnote', 'data-settings-engine': 'unavailable', role: 'status' }, t('settingsEngineUnavailable'))
		}
		if (state === undefined || state === null || state.status === 'unavailable') {
			return h('p', { className: 'gbt-settingsnote', 'data-settings-engine': 'unavailable', role: 'status' }, t('settingsEngineUnavailable'))
		}
		// The settings document has not arrived yet; showing "unavailable" here
		// would be a lie, and the section fills in on its own.
		if (state.status !== 'ready') return null

		const revision = state.revision
		// A host revision means the document moved under us: the staged draft is
		// stale, so the next render starts from the stored value again.
		if (seenRevision !== revision) {
			setSeenRevision(revision)
			setDirty(false)
			if (keepOutcome.current) keepOutcome.current = false
			else setOutcome(null)
		}

		const updatesOff = state.value?.updateNotice === 'off'
		const checking = update?.label === 'settingsUpdateChecking'
		async function checkVersion() {
			if (updatesOff || checking) return
			setUpdate({ label: 'settingsUpdateChecking' })
			const controller = new AbortController()
			const timer = setTimeout(() => controller.abort(), 5000)
			try {
				const response = await fetch('https://raw.githubusercontent.com/' + deps.updateRepo + '/main/package.json', {
					signal: controller.signal, credentials: 'omit', cache: 'no-store',
				})
				if (!response.ok) return setUpdate({ label: 'settingsUpdateUnavailable' })
				const latest = (await response.json())?.version
				const valid = value => typeof value === 'string' && /^\d+\.\d+\.\d+$/.test(value) && value.split('.').every(n => Number.isSafeInteger(Number(n)))
				if (!valid(latest) || !valid(deps.version)) return setUpdate({ label: 'settingsUpdateInvalid' })
				const installed = deps.version.split('.').map(Number)
				const delta = latest.split('.').map((part, i) => Number(part) - installed[i]).find(n => n !== 0)
				setUpdate(delta > 0 ? { label: 'settingsUpdateAvailable', latest } : { label: 'settingsUpdateCurrent' })
			} catch (error) {
				if (controller.signal.aborted) setUpdate({ label: 'settingsUpdateTimeout' })
				else if (error instanceof SyntaxError) setUpdate({ label: 'settingsUpdateInvalid' })
				else setUpdate({ label: 'settingsUpdateUnreachable' })
			} finally {
				clearTimeout(timer)
			}
		}

		const projected = state.value === undefined || state.value === null ? undefined : state.value[ENGINE_FIELD]
		const value = textOf(projected)
		const overridden = state.user !== undefined && state.user !== null && Object.hasOwn(state.user, ENGINE_FIELD)
		const writable = state.writable === true

		/** Queue one field write and report whether the host accepted it. */
		function commit(write) {
			setBusy(true)
			setOutcome(null)
			return Promise.resolve()
				.then(function () {
					return write()
				})
				.then(
					function (accepted) {
						const ok = accepted === true
						if (ok) keepOutcome.current = true
						setBusy(false)
						setOutcome(ok ? 'saved' : 'failed')
						return ok
					},
					function () {
						setBusy(false)
						setOutcome('failed')
						return false
					},
				)
		}

		/** Store what the input holds; an empty draft clears the profile override. */
		function save() {
			const node = input.current
			const next = node === null || node === undefined ? '' : String(node.value === undefined || node.value === null ? '' : node.value)
			if (next === '') return commit(function () { return scope.unset(ENGINE_FIELD) })
			return commit(function () { return scope.set(ENGINE_FIELD, next) })
		}

		return h(
			'div',
			{ 'data-settings-engine': 'ready', 'data-settings-engine-overridden': overridden ? 'true' : 'false' },
			h('div', { className: 'gbt-settingsinline' },
				h('label', null, h('input', {
					type: 'checkbox', checked: !updatesOff, disabled: busy || dirty || !writable || checking,
					'data-update-enabled': 'true',
					onChange: function (event) {
						const mode = event.target.checked ? 'manual' : 'off'
						setUpdate(null)
						return commit(() => scope.set('updateNotice', mode))
					},
				}), t('settingsUpdatesAllowed')),
				h('button', { type: 'button', className: 'gbt-btn', 'data-update-check': 'true', disabled: updatesOff || busy || checking, onClick: checkVersion }, t('settingsCheckUpdate')),
				updatesOff || !update ? null : h('span', { role: 'status' },
					t(update.label) + (update.latest ? ' ' + update.latest : '')),
			),
			writable ? null : h('p', { className: 'gbt-settingsnote', role: 'status' }, t('settingsEngineReadOnly')),
			h(
				'div',
				{ className: 'gbt-field' },
				h(
					'div',
					{ className: 'gbt-settingsinline', style: { justifyContent: 'space-between' } },
					h('label', { htmlFor: inputId }, t('settingsEngineLabel')),
					overridden ? h('span', { className: 'gbt-chip' }, t('settingsEngineOverridden')) : null,
				),
				h('input', {
					id: inputId,
					className: 'gbt-input',
					key: 'revision-' + String(revision),
					ref: input,
					type: 'text',
					defaultValue: value,
					disabled: !writable || busy,
					spellCheck: false,
					autoComplete: 'off',
					'data-settings-engine-input': 'true',
					onInput: function () {
						setDirty(true)
						setOutcome(null)
					},
				}),
				h('p', { className: 'gbt-settingsnote' }, t('settingsEngineHint')),
			),
			h(
				'div',
				{ className: 'gbt-settingsinline' },
				h(
					'button',
					{
						type: 'button',
						className: 'gbt-btn',
						'data-variant': 'primary',
						'data-settings-engine-save': 'true',
						disabled: !writable || busy || !dirty,
						onClick: save,
					},
					busy ? t('settingsEngineSaving') : t('save'),
				),
				overridden
					? h(
							'button',
							{
								type: 'button',
								className: 'gbt-btn',
								'data-settings-engine-reset': 'true',
								disabled: !writable || busy,
								onClick: function () {
									return commit(function () { return scope.unset(ENGINE_FIELD) })
								},
							},
							t('settingsEngineReset'),
						)
					: null,
				outcome === null
					? null
					: h(
							'p',
							{ className: 'gbt-settingsnote', 'data-settings-engine-status': outcome, role: 'status' },
							outcome === 'saved' ? t('settingsEngineSaved') : t('settingsEngineFailed'),
						),
			),
		)
	}

	return EngineSection
}

function createTaskCenterSwitch(React, h) {
	return function TaskCenterSwitch({ scope, t }) {
		const [saving, setSaving] = React.useState(false)
		const [failed, setFailed] = React.useState(false)
		const subscribe = React.useCallback(listener => scope.subscribe(listener), [scope])
		const state = React.useSyncExternalStore(subscribe, () => scope.getSnapshot())
		if (state.status !== 'ready') return null
		async function change(event) {
			const checked = event.target.checked
			setSaving(true)
			try {
				setFailed((await scope.set('taskCenterEnabled', checked)) !== true)
			} catch {
				setFailed(true)
			} finally {
				setSaving(false)
			}
		}
		return h('div', { style: { marginBottom: '1em' } },
			h('label', null, h('input', {
				type: 'checkbox', checked: state.value?.taskCenterEnabled !== false,
				disabled: saving || !state.writable, onChange: change,
			}), ' ', t('taskToggle')),
			h('p', null, t('taskToggleHint')),
			failed && h('p', { role: 'alert' }, t('taskToggleFailed')),
		)
	}
}

module.exports = { createEngineSection, createTaskCenterSwitch, engineCopy }
