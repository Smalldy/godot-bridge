import { CLOSED_STATUSES } from './schema.mjs'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { writePolicyFor } from './state.mjs'
import { failure, messageOf } from './api-result.mjs'
import * as model from './service.mjs'

export function createDecisionRequests({
  sessionIdOf, ensureDir, ctx, taskInput, checkTarget, preflightRefusal, decisionStore,
  withDecisionPolicy, emitActivity, readBoardOrFail, effectiveDecisionEvent, notifyAgent,
}) {
  // ── T-196: action preflight decisions ─────────────────────────────────────
  // Every Agent-initiated create/start/reopen/delete/cancel asks the human first
  // through the durable DecisionRequest store (T-195). The panel (role 'user') IS
  // the human, so its own calls run straight through; an Agent's call writes the
  // pending question and answers immediately with the decision view. When the
  // human answers — or the deadline passes and the default is safe — the host
  // executes the STORED action in one step and sends the outcome back to the
  // asking Agent as a message.
  const ACTION_DECISION_GATED = ['create', 'start', 'reopen', 'delete', 'cancel']

  const ACTION_DECISION_TIMEOUT_MS = { create: 120000, start: 300000, reopen: 120000, delete: 120000, cancel: 120000 }

  // which policy event each gated action belongs to, and which option
  // means "let the action run". In notify/silent mode the host applies the
  // configured default: the proceed option runs the action, anything else
  // declines it — a policy is never allowed to turn a decline into a deletion.
  const ACTION_DECISION_EVENTS = { create: 'create', start: 'dispatch', reopen: 'reopen', delete: 'delete', cancel: 'cancel' }

  const ACTION_DECISION_PROCEED = { create: 'create', start: 'approve', reopen: 'reopen', delete: 'delete', cancel: 'confirm' }

  const ACTION_DECISION_LABELS = { create: '创建任务', start: '派发批准', reopen: '重新打开', delete: '删除任务', cancel: '取消任务' }

  const ACTION_DECISION_TREE_LIMIT = 40

  /**
   * Every LIVE card that (transitively) depends on `id`, in DFS order.
   *
   * Closed (done/cancelled) dependents are excluded: they are not "affected" by
   * a cancel, and listing them in a purge would suggest deleting history. Note
   * that model.deleteTask still unlinks them; that pre-existing behaviour is
   * outside this panel's impact count on purpose.
   */
  function decisionDownstreamOf(board, id) {
    const rows = []
    const seen = new Set([String(id)])
    const childrenOf = (parentId) =>
      board.tasks.filter((task) => {
        if (CLOSED_STATUSES.indexOf(task.status) >= 0) return false
        if (!Array.isArray(task.dependsOn)) return false
        if (seen.has(String(task.id))) return false
        return task.dependsOn.map((dependency) => String(dependency)).indexOf(String(parentId)) >= 0
      })
    const walk = (parentId, prefix, depth) => {
      const children = childrenOf(parentId)
      children.forEach((task, index) => {
        const last = index === children.length - 1
        seen.add(String(task.id))
        rows.push({
          id: String(task.id),
          title: typeof task.title === 'string' ? task.title : '',
          status: typeof task.status === 'string' ? task.status : '',
          depth: depth,
          line: prefix + (last ? '└─ ' : '├─ ') + String(task.id),
        })
        walk(task.id, prefix + (last ? '   ' : '│  '), depth + 1)
      })
    }
    walk(String(id), '', 0)
    return rows
  }

  /** The packet's dependency tree, or "无". */
  function decisionTreeText(id, rows) {
    if (rows.length === 0) return '无'
    const lines = [String(id)]
    for (const row of rows.slice(0, ACTION_DECISION_TREE_LIMIT)) lines.push(row.line)
    if (rows.length > ACTION_DECISION_TREE_LIMIT) lines.push('…（还有 ' + String(rows.length - ACTION_DECISION_TREE_LIMIT) + ' 张）')
    return lines.join('\n')
  }

  /** Do two id lists name exactly the same card set? (order-insensitive) */
  function sameDecisionIds(left, right) {
    const a = (Array.isArray(left) ? left : []).map(String).sort()
    const b = (Array.isArray(right) ? right : []).map(String).sort()
    if (a.length !== b.length) return false
    for (let index = 0; index < a.length; index += 1) if (a[index] !== b[index]) return false
    return true
  }

  /** Who asked, so the answer can be delivered back to that Session. */
  function decisionRequester(context) {
    const sessionId = sessionIdOf(context)
    const agent = context !== undefined && context !== null && typeof context.agent === 'object' && context.agent !== null ? context.agent : null
    return {
      by: context !== undefined && context !== null && typeof context.by === 'string' && context.by !== '' ? context.by : '@unknown',
      sessionId: sessionId,
      name: agent !== null && typeof agent.name === 'string' && agent.name !== '' ? agent.name : null,
    }
  }

  function decisionNoteOf(source) {
    return source !== undefined && source !== null && typeof source.note === 'string' && source.note.trim() !== '' ? source.note.trim() : null
  }

  /**
   * T-196 review: the decision PAYLOAD is capped at 8 KB, but a card's spec and
   * acceptance are legitimately much larger. The gated action's input therefore
   * lives in a content-addressed file beside the board
   * (.agents/decision-inputs/<sha256>.json) and the decision payload carries the
   * compact reference. Content addressing makes retries reuse one file.
   */
  const DECISION_INPUT_DIR = '.agents/decision-inputs'

  const DECISION_INPUT_REF = /^\.agents\/decision-inputs\/[a-f0-9]{32}\.json$/

  function decisionInputHash(text) {
    return createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 32)
  }

  /** Clip one DISPLAY field so a huge card cannot overflow the 4000-char body. */
  function decisionClip(value, limit) {
    const text = typeof value === 'string' ? value.trim() : ''
    if (text === '') return ''
    return text.length <= limit ? text : text.slice(0, limit) + '…'
  }

  /** Persist an action input and return its project-relative reference. */
  async function writeDecisionInput(projectPath, input) {
    const text = JSON.stringify(input === undefined || input === null ? {} : input)
    const hash = decisionInputHash(text)
    const ref = DECISION_INPUT_DIR + '/' + hash + '.json'
    const targetPath = join(projectPath, '.agents', 'decision-inputs', hash + '.json')
    try {
      if (ensureDir !== null) await Promise.resolve(ensureDir(join(projectPath, '.agents', 'decision-inputs')))
      const target = await ctx.fs.resolve(targetPath, { cwd: projectPath })
      const existing = await ctx.fs.stat(target)
      if (existing !== undefined) return { ok: true, ref: ref, hash: hash, bytes: Buffer.byteLength(text, 'utf8') }
      try {
        await ctx.fs.writeText(target, text + '\n', { kind: 'createIfAbsent' }, undefined, writePolicyFor(projectPath))
      } catch (error) {
        // A concurrent identical write (same content-addressed name) is a win.
        const raced = await ctx.fs.stat(target)
        if (raced === undefined) return failure('decision-input-unwritable', 'could not store the decision input: ' + messageOf(error))
      }
      return { ok: true, ref: ref, hash: hash, bytes: Buffer.byteLength(text, 'utf8') }
    } catch (error) {
      return failure('decision-input-unwritable', 'could not store the decision input: ' + messageOf(error))
    }
  }

  /** Read one stored action input back by reference (validated, no traversal). */
  async function readDecisionInput(projectPath, ref) {
    if (typeof ref !== 'string' || DECISION_INPUT_REF.test(ref) !== true) {
      return failure('decision-input-invalid', 'the decision input reference ' + JSON.stringify(ref) + ' is not a stored decision input')
    }
    try {
      const target = await ctx.fs.resolve(join(projectPath, ref), { cwd: projectPath })
      const info = await ctx.fs.stat(target)
      if (info === undefined) return failure('decision-input-missing', 'the stored decision input ' + ref + ' is gone; ask again')
      const text = await ctx.fs.readText(target)
      const parsed = JSON.parse(text)
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return failure('decision-input-invalid', 'the stored decision input is not an object')
      return { ok: true, input: parsed }
    } catch (error) {
      return failure('decision-input-unreadable', 'the stored decision input ' + ref + ' could not be read: ' + messageOf(error))
    }
  }

  /** The input a stored ACTION decision executes with (legacy inline or ref). */
  async function decisionInputOf(projectPath, payload) {
    if (payload === null || payload === undefined) return failure('decision-input-missing', 'the decision carries no action input')
    if (payload.input !== undefined && payload.input !== null) return { ok: true, input: payload.input }
    if (typeof payload.inputRef === 'string' && payload.inputRef !== '') return await readDecisionInput(projectPath, payload.inputRef)
    return failure('decision-input-missing', 'the decision carries no action input')
  }

  /**
   * Validate the action against the live board and build its question. A null
   * plan means "nothing to ask" (a running dispatcher). A refusal is returned
   * BEFORE the question, so the human is never asked to confirm the impossible.
   */
  async function planActionDecision(action, source, context, projectPath, board, now) {
    if (action === 'create') {
      const built = taskInput(projectPath, source)
      if (built.ok !== true) return built
      if (built.input.target !== undefined) {
        const checked = await checkTarget(projectPath, built.input.target)
        if (checked.ok !== true) return checked
        built.input.target = checked.target
      }
      // Preview on the live board WITHOUT writing it: the copy shows the id the
      // create would allocate, and an invalid create refuses before asking.
      const preview = model.createTask(board, built.input, now, context.by)
      if (preview.ok !== true) return preview
      const task = preview.task
      const inputText = JSON.stringify(built.input)
      const deps = decisionClip((Array.isArray(task.dependsOn) ? task.dependsOn : []).join(', '), 300)
      const files = decisionClip((Array.isArray(task.writeFiles) ? task.writeFiles : []).join(', '), 300)
      const acceptance = decisionClip(typeof task.acceptance === 'string' ? task.acceptance : '', 600)
      // The body is DISPLAY, so a huge card is clipped here; the full input lives
      // in the content-addressed file (see writeDecisionInput) and is what the
      // answer executes.
      const body = [
        '任务：' + decisionClip(task.title, 160),
        '类型：' + String(task.kind),
        '目标：' + (task.target === null || task.target === undefined ? '默认' : String(task.target)),
        '依赖：' + (deps === '' ? '无' : deps),
        '写入文件：' + (files === '' ? '无' : files),
        '验收：' + (acceptance === '' ? '未填写' : acceptance),
      ].join('\n')
      return {
        ok: true,
        action: action,
        key: 'create:' + decisionInputHash(inputText),
        title: '创建任务 ' + String(task.id) + '？',
        body: body.length > 3900 ? body.slice(0, 3900) + '…' : body,
        options: [
          { id: 'create', label: '创建任务', description: '写入任务板并加入待办队列', default: true },
          { id: 'cancel', label: '取消创建', description: '不写入任务板，向 Agent 返回修改建议' },
        ],
        defaultOption: 'create',
        highRisk: false,
        taskId: null,
        previewId: String(task.id),
        payload: { input: built.input, previewId: String(task.id) },
      }
    }

    if (action === 'start') {
      // A running dispatcher answers alreadyRunning; there is nothing to ask.
      if (board.dispatch.state === 'running') return null
      // Do not ask the human to approve a dispatch the readiness gate would
      // refuse: the same preflight runs here, BEFORE the question exists.
      const unavailable = await preflightRefusal(projectPath, { sessionId: sessionIdOf(context) })
      if (unavailable !== null) return unavailable
      const running = board.tasks.filter((task) => task.status === 'running').length
      const max = Number.isFinite(board.dispatch.maxConcurrent) ? board.dispatch.maxConcurrent : 0
      const ready = model.readyTasks(board)
      const readyIds = ready.slice(0, 20).map((task) => String(task.id))
      const scope = ready.length === 1 ? String(ready[0].id) : ready.length === 0 ? '待办队列' : String(ready.length) + ' 张卡'
      return {
        ok: true,
        action: action,
        key: 'start',
        title: '派发 ' + scope + '？',
        body: '任务已就绪，等待批准。\n当前并发：' + String(running) + '/' + String(max) + '\n待执行：' + (readyIds.length === 0 ? '无' : readyIds.join(', ')),
        options: [
          { id: 'approve', label: '批准派发', description: '按当前并发立刻开始派发' },
          { id: 'hold', label: '暂不派发', description: '保持待办，稍后决定', default: true },
          { id: 'withdraw', label: '取消申请', description: '撤回这次派发申请' },
        ],
        defaultOption: 'hold',
        highRisk: false,
        taskId: null,
        payload: {},
      }
    }

    const id = String(source === undefined || source === null || source.id === undefined || source.id === null ? '' : source.id).trim()
    if (id === '') return failure('missing-id', action + ' needs a task id')
    const task = model.findTask(board, id)
    if (task === undefined) return failure('unknown-task', 'no task with id ' + id)
    const note = decisionNoteOf(source)

    if (action === 'reopen') {
      // Pure validation on the live board: only done/cancelled/blocked cards are
      // reopened, so an impossible reopen never becomes a question.
      const validated = model.reopenTask(board, id, now, context.by, note === null ? undefined : note)
      if (validated.ok !== true) return validated
      return {
        ok: true,
        action: action,
        key: 'reopen:' + id,
        title: '重新打开 ' + id + '？',
        body: '当前状态：' + String(task.status) + '。重新打开会回到待办、清空 review/test 现场并由 scheduler 重新派发',
        // Default: 重新打开 — packet §3.6 is the ruling; the §5 summary table's
        // 保持关闭 entry was stale and is being corrected. The decision policy
        // can still override this default per event.
        options: [
          { id: 'reopen', label: '重新打开', description: '回到待办，清空 review/test 后重新派发', default: true },
          { id: 'keep', label: '保持关闭', description: '不改动这张卡' },
        ],
        defaultOption: 'reopen',
        highRisk: false,
        taskId: id,
        payload: { input: note === null ? {} : { note: note } },
      }
    }

    if (action === 'delete') {
      // force:true is the "the card exists and is not running" proof; the
      // dependency question is what the panel is FOR, not a refusal.
      const validated = model.deleteTask(board, id, now, context.by, { force: true })
      if (validated.ok !== true) return validated
      const rows = decisionDownstreamOf(board, id)
      return {
        ok: true,
        action: action,
        key: 'delete:' + id,
        title: '删除 ' + id + '？',
        body: ['任务：' + String(task.title), '状态：' + String(task.status), '被依赖：' + String(rows.length) + ' 张卡', '下游：', decisionTreeText(id, rows)].join('\n'),
        options: [
          { id: 'keep', label: '保留', description: '不做任何改动', default: true },
          // T-198 fixed guard: a timeout NEVER deletes. `auto:false` is independent
          // of `danger` (which also asks for the DELETE word when downstream
          // cards exist), so even a policy default could not auto-delete.
          { id: 'delete', label: '删除', description: '从任务板移除；下游卡的依赖会被解除', danger: rows.length > 0, auto: false },
        ],
        defaultOption: 'keep',
        highRisk: rows.length > 0,
        taskId: id,
        payload: {
          input: { force: true },
          downstream: rows.map((row) => ({ id: row.id, title: row.title, status: row.status })),
        },
      }
    }

    if (action === 'cancel') {
      const validated = model.cancelTask(board, id, now, context.by, note === null ? undefined : note)
      if (validated.ok !== true) return validated
      const rows = decisionDownstreamOf(board, id)
      const body =
        '当前状态：' + String(task.status) + '。取消后终止当前 worker/reviewer/tester，下游 ' + String(rows.length) + ' 张卡进入阻塞/需重新评估' +
        (rows.length === 0 ? '' : '\n下游：\n' + decisionTreeText(id, rows))
      return {
        ok: true,
        action: action,
        key: 'cancel:' + id,
        title: '取消 ' + id + '？',
        body: body,
        options: [
          { id: 'return', label: '返回', description: '保留这张卡继续工作', default: true },
          { id: 'confirm', label: '确认取消', description: '任务进入取消终态' },
        ],
        defaultOption: 'return',
        highRisk: false,
        taskId: id,
        payload: {
          input: note === null ? {} : { note: note },
          downstream: rows.map((row) => ({ id: row.id, title: row.title, status: row.status })),
        },
      }
    }

    return null
  }

  /** One pending question per (action, target): a retry returns the same request. */
  async function requestActionDecision(projectPath, plan, context, board) {
    const pending = await decisionStore.pending(projectPath)
    if (pending.ok !== true) return pending
    const existing = pending.pending.filter((decision) => {
      const payload = decision.payload
      return payload !== null && payload !== undefined && payload.action === plan.action && payload.key === plan.key
    })[0]
    if (existing !== undefined) return { ok: true, decision: withDecisionPolicy(existing), created: false }
    // A create preview cannot write the board, so two pending creates would both
    // predict T-<seq>. Count the ones already queued so the panel shows two
    // distinct ids; the real id is still allocated at execution time.
    if (plan.action === 'create' && plan.previewId !== undefined && pending.pending.length > 0) {
      const queued = pending.pending.filter((decision) => decision.payload !== null && decision.payload !== undefined && decision.payload.action === 'create').length
      if (queued > 0 && board !== undefined && board !== null && Number.isFinite(board.seq)) {
        plan.title = '创建任务 T-' + String(board.seq + queued) + '？'
      }
    }
    const payload = Object.assign(
      {
        action: plan.action,
        key: plan.key,
        // The executor addresses the card through the payload; the request's
        // own taskId is only the panel's subtitle/shortcut.
        taskId: plan.taskId === null || plan.taskId === undefined ? null : String(plan.taskId),
        requester: decisionRequester(context),
      },
      plan.payload,
    )
    // The create input (spec/acceptance/verify/...) is far larger than a payload
    // may be; store it beside the board and keep a compact reference instead.
    if (plan.action === 'create') {
      const stored = await writeDecisionInput(projectPath, payload.input)
      if (stored.ok !== true) return stored
      delete payload.input
      payload.inputRef = stored.ref
      payload.inputBytes = stored.bytes
    }
    const requested = await decisionStore.request(
      projectPath,
      {
        eventKey: plan.action === 'start' ? 'dispatch' : plan.action,
        taskId: plan.taskId === null || plan.taskId === undefined ? null : String(plan.taskId),
        eventLabel: ACTION_DECISION_LABELS[plan.action] || plan.action,
        title: plan.title,
        body: plan.body,
        options: plan.options,
        defaultOption: plan.defaultOption,
        highRisk: plan.highRisk === true,
        timeoutMs: Number.isFinite(plan.timeoutMs) ? plan.timeoutMs : ACTION_DECISION_TIMEOUT_MS[plan.action],
        payload: payload,
      },
      { by: context.by },
    )
    if (requested.ok !== true) return requested
    return { ok: true, decision: withDecisionPolicy(requested.decision), created: requested.created === true }
  }

  /**
   * The gate. Returns null when the action may run (panel calls, or a start with
   * a running dispatcher), the plan's validation refusal, or the answer that
   * carries the pending DecisionRequest. start keeps its historical
   * 'needs-consent' code so existing sessions keep handling it as "wait".
   */
  /**
   * apply the configured default WITHOUT a modal (notify/silent).
   * Returns null when the action may run, or a typed \`policy-default\` refusal
   * when the configured default declines it. A destructive option is never a
   * policy default (the schema refuses it) and a fixed-ask event never gets here.
   */
  async function policyActionDefault(action, plan, policy, eventKey) {
    const options = Array.isArray(plan.options) ? plan.options : []
    const configured = options.filter((option) => option.id === policy.defaultOption)[0]
    const fallback = options.filter((option) => option.id === plan.defaultOption)[0]
    const chosen = configured !== undefined && configured.danger !== true && configured.auto !== false ? configured : fallback
    const optionId = chosen === undefined ? String(policy.defaultOption) : chosen.id
    const label = chosen === undefined ? String(policy.defaultOption) : chosen.label
    const proceed = ACTION_DECISION_PROCEED[action] === optionId
    const taskId = plan.taskId === null || plan.taskId === undefined ? null : String(plan.taskId)
    // notify writes a policy notice; silent writes the AUDIT row only. Both are
    // truthful records of what the host did without asking.
    if (policy.mode === 'notify' || policy.mode === 'silent') {
      emitActivity(
        null,
        policy.mode === 'notify' ? 'decision-policy' : 'decision-audit',
        '按策略自动处置（' + eventKey + ' / ' + policy.mode + '）：' + label + (proceed === true ? '；已执行' : '；未执行'),
        taskId,
        'host',
      )
    }
    if (proceed === true) return null
    const refusal = failure(
      'policy-default',
      '决策策略（' + eventKey + '）按默认选项「' + label + '」自动处置，本次 ' + action + ' 未执行。Ask the user to change it in 关键决策设置 if it should run.',
    )
    refusal.policy = { event: eventKey, mode: policy.mode, option: optionId }
    return refusal
  }

  /**
   * the ONE explicit "this action is waiting for the user" contract.
   *
   * create/start/reopen/delete/cancel are questions first. The asking Agent must
   * never have to guess from an opaque error or an empty object: the answer names
   * the pending decision, says the caller must STOP and wait, and marks itself
   * not-retryable. `start` keeps its historical `needs-consent` code (existing
   * sessions already handle it as "wait"), while `status` is the same
   * `needs-decision` for all five actions.
   */
  function decisionWaitFailure(action, decision, extra) {
    const view = withDecisionPolicy(decision)
    const decisionId = view !== null && view !== undefined && view.id !== undefined && view.id !== null ? String(view.id) : null
    const code = action === 'start' ? 'needs-consent' : 'needs-decision'
    const label = view !== null && view !== undefined && typeof view.title === 'string' && view.title !== '' ? view.title : String(action)
    const message =
      'Waiting for the user: decision ' + String(decisionId) + ' "' + label + '" is pending in the task center panel. ' +
      'Do not retry this ' + String(action) + '; a repeat returns this SAME pending decision and never creates a second card or decision. ' +
      'The host executes the answer and sends you the result as a message.'
    const next = {
      code: 'await-decision',
      action: action,
      decisionId: decisionId,
      waitForUser: true,
      retryable: false,
      message: 'Stop and wait for the user to answer decision ' + String(decisionId) + ' in the task center panel.',
    }
    return failure(
      code,
      message,
      Object.assign(
        {
          status: 'needs-decision',
          waitForUser: true,
          retryable: false,
          decisionId: decisionId,
          decision: view,
          decisions: view === null || view === undefined ? [] : [view],
          next: next,
        },
        extra === undefined ? {} : extra,
      ),
    )
  }

  async function actionDecisionGate(action, source, context, projectPath, now) {
    if (ACTION_DECISION_GATED.indexOf(action) < 0) return null
    if (context === undefined || context === null || context.role !== 'agent') return null
    const read = await readBoardOrFail(projectPath)
    if (read.failed !== undefined) return read.failed
    const plan = await planActionDecision(action, source, context, projectPath, read.board, now)
    if (plan === null) return null
    if (plan.ok !== true) return plan
    // the event policy decides whether this action asks at all, and which
    // default/timeout the question carries.
    const eventKey = ACTION_DECISION_EVENTS[action]
    const policy = eventKey === undefined ? undefined : await effectiveDecisionEvent(projectPath, eventKey)
    if (policy !== undefined && policy.mode !== 'ask') {
      return await policyActionDefault(action, plan, policy, eventKey)
    }
    if (policy !== undefined) {
      if (Array.isArray(plan.options) && plan.options.some((option) => option.id === policy.defaultOption)) plan.defaultOption = policy.defaultOption
      if (Number.isFinite(policy.timeoutSeconds)) plan.timeoutMs = policy.timeoutSeconds * 1000
    }
    const requested = await requestActionDecision(projectPath, plan, context, read.board)
    if (requested.ok !== true) return requested
    const extra = {}
    if (action === 'start') {
      const decision = requested.decision
      extra.request = { id: decision.id, by: decision.createdBy, at: decision.createdAt, note: 'start needs the approval of the user' }
    }
    return decisionWaitFailure(action, requested.decision, extra)
  }

  function decisionOutcomeCode(outcome) {
    if (outcome === null || outcome === undefined) return null
    if (outcome.ok === true) return null
    return typeof outcome.code === 'string' ? outcome.code : 'failed'
  }

  function decisionOutcomeMessage(outcome) {
    if (outcome === null || outcome === undefined || outcome.ok === true) return null
    return typeof outcome.message === 'string' ? outcome.message : null
  }

  /** Deliver one execution outcome to the Agent that asked, in its own Session. */
  async function deliverDecisionResult(decision, payload, text) {
    if (typeof text !== 'string' || text === '') return false
    const requester = payload !== null && payload !== undefined && payload.requester !== null && payload.requester !== undefined ? payload.requester : null
    const sessionId = requester !== null && typeof requester.sessionId === 'string' && requester.sessionId !== '' ? requester.sessionId : null
    if (sessionId === null) return false
    return await notifyAgent(null, sessionId, text)
  }

  /**
   * The second stage: the destructive dependency-tree confirmation.
   *
   * The question is recomputed from the LIVE board every time. A pending
   * question is reused ONLY while it still names exactly this tree; a stale one
   * is cancelled (host-side) so a human can never confirm a tree that no longer
   * exists — the purge re-checks the id set anyway, but two competing bodies in
   * the queue would be its own hazard.
   */
  async function requestDeleteTreeDecision(projectPath, payload, by) {
    const id = typeof payload.taskId === 'string' && payload.taskId !== '' ? payload.taskId : ''
    const read = await readBoardOrFail(projectPath)
    if (read.failed !== undefined) return read.failed
    if (id !== '' && model.findTask(read.board, id) === undefined) return failure('unknown-task', 'no task with id ' + id)
    const rows = id === '' ? [] : decisionDownstreamOf(read.board, id)
    const ids = id === '' ? [] : [id].concat(rows.map((row) => row.id))
    const total = ids.length
    const requester = payload.requester === null || payload.requester === undefined ? null : payload.requester
    const pending = await decisionStore.pending(projectPath)
    if (pending.ok !== true) return pending
    for (const decision of pending.pending) {
      const body = decision.payload
      if (body === null || body === undefined || body.action !== 'delete-tree' || String(body.taskId) !== String(id)) continue
      if (sameDecisionIds(body.ids, ids) && body.total === total) return { ok: true, decision: withDecisionPolicy(decision), created: false }
      await decisionStore.cancel(projectPath, { id: decision.id, note: 'the dependency tree changed; superseded by a fresh confirmation' }, { by: by })
    }
    const requested = await decisionStore.request(
      projectPath,
      {
        eventKey: 'delete-tree',
        taskId: id === '' ? null : id,
        eventLabel: '删除依赖树',
        title: '确认删除依赖树？',
        body: '将永久删除本卡及所有链式下游，共 ' + String(total) + ' 张：\n\n' + decisionTreeText(id, rows) + '\n\n该操作不可恢复。',
        options: [
          { id: 'return', label: '返回', description: '不做任何删除', default: true },
          { id: 'purge', label: '永久删除 ' + String(total) + ' 张卡', description: '本卡与全部链式下游，不可恢复', danger: true },
        ],
        defaultOption: 'return',
        highRisk: true,
        timeoutMs: ACTION_DECISION_TIMEOUT_MS.delete,
        payload: {
          action: 'delete-tree',
          key: 'delete-tree:' + id,
          taskId: id,
          total: total,
          ids: ids,
          requester: requester,
        },
      },
      { by: by },
    )
    if (requested.ok !== true) return requested
    return { ok: true, decision: withDecisionPolicy(requested.decision), created: requested.created === true }
  }

  return {
    actionDecisionGate, decisionDownstreamOf, sameDecisionIds, requestDeleteTreeDecision,
    decisionInputOf, decisionOutcomeCode, decisionOutcomeMessage, deliverDecisionResult,
  }
}
