# 任务中心深入实现

任务中心的状态机、看板 schema、动作 API、角色、派发器与 harness 细节。

### 项目、会话与共享看板

看板是**项目共享**的；Team 属于**会话**。没有主会话/选中会话——每个参与会话都有自己的团队、自己的卡（`task.ownerSession`）和自己的活跃度，面板把它们并排列出（当前对话会话只高亮）。

- **按 ownerSession 派发**：卡只交给拥有它的会话的团队（`ownerSession`）；阶段角色（reviewer/tester）也为该会话 provision。`dispatchReady`（Lead + worker）才拦 `create`/`start`；缺 reviewer/tester 是阶段事实，不阻止建卡/启动。
- **进入时的 handoff**：`onboard` 先在补团队之前盘点项目的会话与进行中卡。别的会话有进行中卡时回答 `stage: "handoff"`，默认**不接管**；用户选择 `resume-owning-session`、`join-project-read-only` 或 `takeover-active-tasks`（只有旧会话 stale/unknown 且旧执行者已停才可接管；不消耗尝试、保留旧 worktree）。决定持久化在看板上，旧会话回来看到新 owner 的只读事实。
- **唯一的工作区切换**：面板只有一个工作区作用域条（看板工作区 vs 当前对话工作区）。不一致且当前对话工作区是有效项目时自动跟随（spinner → 新 board 淡入）；未接入的工作区显示 setup 卡而不是切换；切换失败保留旧 board 并在条内显示可读错误。`prefers-reduced-motion` 用短淡入代替 spinner。别的会话的团队只是信息（提供「复制会话 ID」），绝不触发第二次项目切换。
- **聚合视图**：状态、执行者、角色页按会话列出每个参与会话的团队、卡数与就绪度，并提供会话筛选。`dispatchReady`/`stageReady` 来自这些按会话的行，而不是把所有会话并成一个团队。
- **合并队列 vs 派发队列**：状态卡读取 merger 的真实 `mergeQueue`（`{ active, queued, chains, last }`，无 merger 为 `null`）；`snapshot.queue` 是派发队列（ready 卡），绝不当合并队列显示。
### 执行流程

每个任务都在自己的 git worktree 中执行——`<项目>/.worktrees/<taskId>-<attempt>`，分支 `task/<taskId>-<attempt>`，在任务被 claim 时创建。任务绝不会派发到共享工作区；项目无法承载 worktree 时，派发会直接拒绝开始。每个任务都走同一条阶段机——`pending → running → reviewing → testing → done`，以 `blocked`/`cancelled` 作为出口：

1. **执行**：assignee 只在该 checkout 内修改文件，在那里运行项目测试，并可加载角色 profile 声明的技能。
2. **提交**：`submit` 在 worktree 内提交、记录 base..head diff，并把任务推进到 REVIEW。submit 不是完成。
3. **评审**：宿主准备 reviewer 角色（只读、独立上下文），并发送每轮 brief——spec 与验收标准、diff、声明 vs 实际文件、worker 证据、评审清单，以及宿主已经采集好的机械证据（git 统计的声明/实际文件，加上上一轮的 `verify` 结果），让 reviewer 做判断而不是为了核清单再跑一遍测试。`approveReview` 进入 TESTING；`requestChanges` 带着具体原因退回 running。连续 3 轮未通过则阻塞；评审超时由下面的看门狗处理。
4. **测试**：评审通过时，以当前 target head + 任务分支构建一次性候选 `<项目>/.worktrees/test-<id>`（分支 `test/<id>`）。**在任何 tester 介入之前**，宿主机先在候选里执行任务声明的 `verify` 命令（见下文「宿主机械验证」）：绿了才进入 TESTING，并把基线结果写进 tester 的 brief；红了由宿主直接判失败，不会产生 tester 轮次。tester 在候选里完成验收并记录 `passTest` 或 `failTest`（含证据）；失败会带着证据退回 running。brief 会明确写着：宿主基线**不是** tester 的结论，tester 必须自己设计并执行脚本覆盖不到的探针，证据分【宿主基线】与【我的探针】两段；怀疑 flaky 或环境差异时可以说明理由复跑，也可以跑别的套件——宿主那次是下限，不是上限。
5. **合并**：测试通过后由宿主的串行合并队列（每 5 秒扫描）合并——每个任务只有一个被接受的候选，在一次性 `merge-<id>` worktree 中整合，且最多合并一次。若 verdict 之后 target head 又移动，则从新 head 重建候选、**在新树上重跑宿主机械验证**，并重开测试轮，绝不合并过期树。
6. **异常**：冲突或 target 移动会标记该申请并通知 owner，target 分支保持不变。`mergeRequest` / `rejectMerge` / `refreshMerge` 仍保留给用户或 `merger` 队友，用于手动整合、审计或修复。

- **任务板**：`<项目>/.agents/tasks.json`。schema v2；读到 v1 会自动迁移（旧状态映射到当前词表、`blockedBy` 变成 `dependsOn`、旧 claim 被释放）。重复 id、非法条目、未来版本会被拒绝而不是覆盖。建议把该文件加入项目 `.gitignore`（它是运行态，不是源码）。
- **内部动作 API（工具作者参考；用户不需要直接调用）**：`task_center` 工具与 `POST /godot-bridge/task-center/action` 共用同一套动作：`create / update / delete / list / get / board / start / pause / approveStart / rejectStart / cancelStartRequest / settings / tick / submit / report / approveReview / requestChanges / passTest / failTest / mergeRequest / refreshMerge / rejectMerge / cancel / reopen / block / unblock / retry / locks / openProject / rolesList / rolesPreview / rolesCreate / rolesUpdate / rolesDelete / rolesBind / rolesDrain / rolesReplace / rolesReset / skillsCatalog / harnessStart / harnessStatus / harnessSmoke / harnessRestart / harnessStop`。`verify` 不是动作而是任务字段：`create` / `update` 可带，工具侧暴露为对象参数（`null` 清除）。
- **运行时技能与常驻规则**：激活该行会向宿主技能目录注册 `godot-bridge-task-center-init`。正文只是入口/路由（Lead 边界、`onboard`、next 表、最小工作流）。细节章节是 `plugin/task-center/skills/` 下的普通资源文件（`cards.md`、`run.md`、`gates.md`、`reference.md`），通过 `resourceBase` 按需读取；它们不是技能，所以技能目录里只有 init。`reference.md` 由 `npm run build:skills` 从动作注册表生成，不会与 API 漂移。另有五条常驻硬规则随系统提示注入：第一动作是 `onboard`；`start` 只是需要用户批准的申请；评审/测试结论只属于对应角色；任务工作只在任务 worktree 里、绝不提交到 target；不要手改 `.agents/tasks.json`。`task_center` 工具描述刻意收敛为指向该技能的短路由。宿主没有技能注册表或系统提示服务时两者都静默跳过，工具、路由与调度照常可用。
- **依赖**：`B.dependsOn = [A]` 表示 A 完成**且已合并**后才派发 B。就绪任务按 `priority` 降序、创建时间升序取。`A <- B <- C`、`D`、`E <- F` 会先派发 A、D、E；A 完成后派发 B，E 完成后派发 F。
- **派发**：开始/暂停是项目级状态（持久化在板子里）。GUI 只暴露**最大并发**：最多同时跑这么多个任务；执行者上限自动设为并发 + 1，没有空闲执行者时会自动新建，连续失败 3 次后任务阻塞（高级调用仍可用 `settings` 覆盖）。每次派发先 claim（60 分钟租约；assignee 任何活动都会续租，另有固定节奏的宿主心跳）再交给 Agent Teams：优先 `sendMessage` 给空闲成员，否则 `spawnTeammate`。
- **租约与 liveness**：运行中的任务持有 **60 分钟租约**。assignee 的任意一次 `task_center` 调用都会**无条件续租**，且每轮调度都有宿主心跳按固定 5 分钟节奏续租，因此长时间工具运行不会丢 claim。失效租约按 **liveness** 判定而非只看时钟：holder 仍活着就保住任务（单次尝试 4 小时硬上限），只有 session 消失/failed 才在中断后交接。同一任务绝不会有两条活跃 agent；交接时若上一尝试留有 commit，则 adopt 其 worktree 与分支。看板暴露 `leaseRemaining`/`leaseReminder`，并记录 `lease-extended`/`lease-handover`/`attempt-adopt` 事件。
- **宿主重启退还尝试（`interruptions` 与 `attempts` 两条轴）**：claim 被发现属于上一个宿主进程（重启/插件重载）时，那是基础设施事件，不是执行者失败。`interruptDispatch` 会**退还**这次 claim 记下的 attempt（`attempts` 回到 claim 之前的值），只累加独立的 `interruptions` 计数、退休执行者台账里的那条记录，并写一条 `interrupted by worker lost (host restart); attempt refunded` 历史——所以开发宿主重载五次也不会把健康的卡弄成阻塞。真正的失败（投递错误、超时、坏提交）仍照旧消耗 `maxAttempts`；提交成功或一次真失败都会把中断连击清零。**连续** 5 次中断且始终没有提交，才会以 `interrupted-too-often` 阻塞，避免无限重试。`get` / `board` 暴露 `interruptions`、有界的 `executors` 台账和 `liveExecutors`；重派发会先中断/退休上一个执行者再 claim——若旧执行者仍活着且停不下来，本轮以 `already-dispatched` 跳过并留一条历史，所以一张卡永远不会同时有两个活执行者。重试时会**优先复用**上一次那个干净且没有提交的 worktree（脏工作区绝不继承），而 attempt 槽位（`attempts + interruptions + 1`）保证退还之后执行者名字与 checkout 路径不会撞车。
- **角色**：`<项目>/.agents/roles.json`（version 1；规范化的 `worker`/`reviewer`/`tester` profile 始终存在）。一个 profile 指定三种固定角色之一、阶段绑定（implement / review / test）、1–8 个实例、允许的权限、fresh 或 fork 上下文、要加载的技能，以及一个 prompt **模板**。宿主通过活着的 Lead 自动补齐缺失的阶段角色、替换死亡或超时的实例；reviewer 与 tester 是只读独立上下文，worker 永远不能裁决自己的任务。
  - 三个内置 profile 是**不可改**的（可读的默认提示词随插件发布；直接编辑会返回 `builtin-profile-immutable`）。要改行为就 **Fork** 一份：Fork 出来的是有名字的**草稿副本**，保存时一次性创建 profile、绑定阶段并替换在跑实例。面板里不再有单独的「绑定/应用/替换」词汇：只有一个「当前使用」选择器和一次保存；删掉正在使用的副本会立即回落到内置默认。
  - 编辑器是两栏：左栏是**原始提示词**（自定义 profile 可编辑；内置 profile 只读并提示 Fork），右栏是宿主真正会注入的文本，通过 `rolesPreview` 由真实 brief 生成器产出，绝不是面板自造的文案。身份行负责 profile 选择与「当前使用」；实例数与技能在同一张卡里，技能选择器读 `skillsCatalog`。`rolesList` / `rolesPreview` / `rolesCreate` / `rolesUpdate` / `rolesDelete` / `rolesBind` / `rolesDrain` / `rolesReplace` / `rolesReset` 通过动作 API 提供同样的操作。所有角色管理与 `skillsCatalog` 都是**仅限用户**（工具枚举中隐藏，对 agent 直接拒绝）。
  - 模板可注入 `{{TASK_ID}}`、`{{TASK_TITLE}}`、`{{SPEC}}`、`{{COMPLETIONS_DEF}}`、`{{GIT_INFO}}`、`{{PROJECT}}`、`{{LEAD}}`、`{{ROLE}}`、`{{STAGE}}`。出现其它 `{{NAME}}` 时保存会被 `invalid-role-variable` 拒绝并列出允许变量；空模板合法。固定头部、任务数据、职责/权限边界/结论格式都由宿主生成，绝不是模板输出。
- **文件锁（只有自动锁）**：任务用 `writeFiles` 声明要写的文件；调度器在派发前原子获取全部锁，任务完成/阻塞/取消/租约交接时释放。**没有手动加锁动作**：agent 既不能加锁也不能解锁，面板也没有「文件锁」页签；`locks` 只作为只读诊断动作保留（持有任务/Agent，以及会等待该路径的就绪任务）。路径规范化为项目相对路径，目录锁会与子路径冲突。
- **瞬时环境窗口（主树偶尔脏不会停掉整个项目）**：任务工作树是从主检出切出来的，而合并流水线**就在主检出里**做目标分支的合并，因此「主树是干净的」在合并进行中会短暂不成立。这个窗口不再暂停派发：撞上的那张卡本轮跳过（tick 结果里是 `skipped: environment-dirty` 并附原因），别的卡照常派发，下一轮自动重试。只有**持续**失败（5 次 / 30 秒）才把卡标为 `waitingReason: dirty-worktree`（git 原因写在 `waitingDetail`）；一旦主树重新干净，标记与计数自动清除，不需要再手动 `start`。快照里有 `environment: { clean, code, message, checkedAt, transient, retrying, escalated }`，面板据此显示**主树是否干净 + 最近一次检查时间**；过性的脏窗口是信息提示（「受影响的卡本轮跳过，会自动重试」），只有升级后才是警示——合并期间的瞬时态绝不会显示「dispatch paused until the environment is fixed」。同理，窗口内允许启动派发；只有真正的环境问题（没有 git runner、不是仓库、worktree add 反复失败）才会暂停。
- **派发就绪，而不是单一团队（T-110/T-154）**：卡只会交给拥有它的会话的团队（`ownerSession`），所以 create/start 以 `dispatchReady`（Lead + worker）为门禁。没有可派发团队时 `create` 与 `start` 返回 `no-team-for-project`，拒绝里带 `nextStep: { code: "bootstrap-team", instruction }`——工具信封会把它透传出去，于是调用它的会话自己读到该做什么并照做：为这个项目建 Lead + worker（reviewer/tester 到阶段再补——提交后的评审、进入测试时的测试，不在这里创建），再重试原动作。`board` 与 `/state` 在团队建好之前每次回答都重复同一个 `nextStep`，面板显示按会话的团队胶囊，并在 `dispatchReady` 为 false 时显示等待 worker 的说明（缺 reviewer/tester 只在状态/角色页显示，不做全局警告）。就绪门禁与 T-87 各项同级新增 `team` 项：报告团队缺失并拦下 `start`，但**不会**把项目关掉——面板必须能打开项目才讲得清怎么初始化。快照：`team: { ok, lead, source: session|none, members }`。两条明确的非目标：插件**不**向别的会话塞消息（DSH 没有跨会话投递，叫醒一个不归我们管的会话只会造出一个不知道自己在管什么的 agent），也**不**默认自建 agent（`ctx.agents.create` 只是最后手段，不是主路径）。没有团队服务的 profile 保持原来的「只用看板」行为。同一个项目可以同时存在多个会话级 team：宿主只把卡交给「拥有它的那个会话」的 team。阶段角色按 `(角色, ownerSession)` 分别 provision，liveness、中断、角色面板与环境探测也都跟随卡片所属会话/项目——所以旧 team 永远收不到别的会话的 brief，别的 team 里的同名成员也不会被判死或中断。
- **宿主机械验证（`verify`）**：任务可在 `create` / `update` 时声明 `verify: { command, timeoutMs? }`（`task_center` 工具暴露为对象参数，`null` 清除）。`command` 是 shell 字符串——可以链式（`npm run verify && npm run e2e`），由宿主通过不受沙箱约束的 subprocess 服务在候选 checkout 里原样执行，上限 `timeoutMs`（默认 10 分钟）。结果写在任务的 `test.hostCheck`（`command`、`exitCode`、`timedOut`、`durationMs`、≤4 KB 的输出 `tail`、`at`）。退出码 0 正常进入 TESTING，基线随 tester brief 一起发出；非 0 或超时则是**宿主记录的失败测试**（`by: host`，证据 = 命令 + 退出码 + tail）：任务回 running、不产生 tester 轮次、候选被丢弃、owner 收到通知，且永远进不了合并队列。畸形声明会以 `invalid-verify` 拒绝，而不是被静默丢弃。未声明 `verify` 的任务保持历史流程（tester 自己跑套件）。
- **GUI**：五个页签——**看板**（七列：就绪、等待、进行中、评审中、测试中、完成、阻塞）、**队列**、**执行者**、**状态**、**角色**。页签本身不再带计数，数字放在看板表头。执行者页显示 Lead、上限、忙/闲/启动中/失败计数以及每个 WorkAgent 的当前任务；状态、执行者、角色页按会话聚合每个参与会话的团队、卡数与 `dispatchReady`/`stageReady`，并提供会话筛选；看板卡片带 `ownerSession` 徽标。**状态页**顶部是一句话状态（派发状态、未完成的工作、正在落地什么）与派发控件，下面是会话聚合卡加派发、工作树、执行者三张卡——再下方是整宽的**活动流**：每条事件都是一句面板语言的可读描述（派发、提交、评审轮、测试轮、合并、宿主检查、租约事件），不再是裸 kind；事件行显示宿主写入的成员名（`byName`，用户显示为「你」），不再依赖运行时名单——解析不出的 id 按该行的角色词回落（执行者 / 评审者 / 测试者 / 合并者）再接 label（没有角色词的旧记录才退化为「成员 <label>」）；状态页头部「最近活动」与这张卡同源，取同一事件流的最新时间（只有心跳的板子会明说，而不是空白）。测试事件是**结构化摘要**——通过/失败 · exit N · Ns——不再夹带证据全文，且每行按**事件自身的裁决**显示：fail-then-pass 的历史里，早先的失败行仍显示失败（哪怕任务当前测试记录已是 passed）。**任务详情**是宽浮层，按*容器*宽度自适应：内容区 ≥900 px 时两栏（约 996 px 窗口及以上，所以 1024 px 窗口仍是较窄的两栏），内容 700–900 px 为紧凑形态，更窄单栏；浮层本身在视口 <900 px 时全屏。详情带阶段条（派发 → 实现 → 评审 → 测试 → 合并）与轮次/完成时间、「现在做到哪了」、摘要列，并把关键事件与最近一次打回原因前置；某一轮测试的证据全文放在「查看全文」开关后面。角色页就是上面那张两栏角色上下文编辑器。Agent 的 start 申请显示为带「批准并开始 / 拒绝」的横幅。2.5 秒轮询宿主快照。
- **工作区作用域（面板跟随会话）**：浏览器没有 pin 时，面板**不发送** project，由服务端解析会话工作区（向上找到最近的 git 项目）并把 ProjectRef 回答给面板——新浏览器永远不需要手填路径。标题旁显示来源徽标：**会话**（工作区向上解析）、**手动**（本浏览器或调用方 pin 的路径）、**注册表**。项目弹窗里有**「使用当前项目」**。面板只有**一个**工作区作用域条：看板工作区与当前对话工作区不一致且后者是有效项目时自动跟随（spinner → 新 board 淡入），pin 随宿主绑定一起移动；未接入的工作区显示 setup 卡（重新检查 / 打开其他项目）而不是切换；切换失败保留旧 board 并在条内显示可读错误。别的会话的团队只是信息（复制会话 ID），绝不触发第二次项目切换。手动填写仍然可用（远程/非会话工作区的项目），来源标为「手动」。
- **面板会话身份（面板怎么知道自己是哪个会话）**：面板以「宿主正在显示的那个会话」的身份工作。它读宿主自己的服务——`uiWorkspace.selection`（持久化为 `dsh.sessions.current`，主会话切换时写入），以 `uiSession.current`（主视图绑定）为第二来源——并把这个 id 放进 `/state`、`/list`、`/task` 与每个动作体；这正是工具路径拿到的 `agent.id`。因此面板**不需要** URL 参数、**不需要**手填路径就能跟随会话，切换会话也会立即跟上（选择变化触发刷新，而不是等下一次轮询）。降级路径是明确的、绝不猜：页面 URL 显式的 `?session=` 优先；拿不到宿主身份时按窗口自造一个 id（sessionStorage）并在界面上说明；空的选择**不会**被当成「最近活跃会话」，也没有全局槽位可借。状态页始终显示该 id 与来源（宿主 / URL / 本窗口）。
- **同意**：agent 调 `start` 只写入 `dispatch.request`，不会启动调度器；面板显示申请，只有用户的 `approveStart` 才真正开始。`pause` 双方都可直接调；`settings` 仅用户可改。
- **项目注册表（重启恢复）**：宿主驱动过的项目记在 JSON 注册表里，重启后不需要面板调用就能继续驱动。**用户目录**副本是 `~/.dsh/godot-bridge/projects.json`（每个用户一份，首次写入时自动建目录）。workspace-write 沙箱会拒绝该路径，因此写入会**降级**到 `<project>/.agents/projects.json`（板子自己的策略允许）；两个位置都会被读取并按项目 id 合并（`lastSeenAt` 新的胜出）。持久化失败不再被吞掉：`board` / `openProject` 的返回值带 `registry: { ok, location, path, error, attempts }`（快照同名字段），插件行也会记一条 warning——「没持久化」因此可见，而不是静默丢掉多项目驱动与重启恢复。两个位置都不可写时返回可读的 `registry-unwritable` 并列出两次尝试，不会崩溃。
- **超时与宿主动作看门狗**：看门狗量的是**沉默时间，而不是墙上时间**——reviewer/tester 每一次可识别的 `task_center` 调用都会续上该阶段的活动时钟（只存内存：宿主重启可能让一个本来就已经沉默的轮次直接阻塞）。评审沉默 10 分钟提醒一次、20 分钟发「即将阻塞」通知，再过 2 分钟宽限才阻塞待人工处理；测试轮 10 分钟提醒、20 分钟 + 同样宽限阻塞，因此正好踩线的结论不会被丢掉；连续 3 轮评审未通过同样阻塞。每个异步宿主动作（候选构建、候选合并、merge request、角色准备、通知）上限 2 分钟：卡住的动作用 `queue-timeout`/`action-timeout` 返回，被放弃单元的迟到写入会被拒绝，因此一个挂起的 await 无法永久占住动作或合并队列。`passTest` 触发的合并会等足声明的 `verify` 预算，因为 target 移动时会重建候选并重跑该检查。
- **离开 running 就停掉执行者**：任务被取消、阻塞、撤回开始申请、租约丢失或被超时策略阻塞时，宿主会通过 Agent Teams 的 `interrupt` 边（以 Lead 身份调用）中断正在处理它的队友。`interrupt` 在**下一个 step 边界**生效——它让执行者在开始下一步之前停下，所以是「尽快停」，不是「掐断正在执行的工具调用」。只对仍处于 `running` 的成员发送（空闲成员、没有 assignee 的任务跳过），同一任务/状态/成员最多一次；中断后释放该任务的文件锁，并给执行者留一条可读的 inbox 消息（「… 已取消/被阻塞，请停止并丢弃未提交改动」）。软的一半在后面兜底：只要任务还是 cancelled/blocked，持有过它的执行者——通过保留下来的 last owner（`lastAssignee`，因为 cancel/block 会清空 live assignee）识别——自己的 `task_center` 调用（`get`、`submit`、裁决类动作等）都会以 `task-cancelled` / `task-blocked` 被拒绝并提示「立即停止当前工作」；其他 agent 和用户仍可读取或修复该任务。
- **worktree 健壮性**：每次 `git worktree add` 使用独立的 180 秒超时（不与通用的 git 与子进程预算共用）；超时或失败会回滚它可能登记的一切（worktree 条目、分支、锁、已 prune 的元数据），失败后重试一次，且同一仓库内的创建串行执行，两个任务不会争抢同一份 worktree 元数据。
- **安全**：HTTP 写动作要求 `application/json` 且校验同源 `Origin`；`?project=` 只是读提示，切换项目走 `openProject`（校验目录存在）。

### 调查卡（`kind: 'investigate'`）

卡不一定都是改代码。**开发卡**走上面的 worktree → 评审 → 测试 → 合并流水线；**调查卡**回答一个问题，交付一份**报告**，没有评审、测试、合并。让 Agent 创建调查卡即可；Agent 侧调用示例如下（用户不需要输入）：

```js
// Agent 侧调用，用户不需要输入。
task_center {
  action: "create",
  title: "加载器为什么慢？",
  kind: "investigate",
  spec: "测量启动加载器的耗时。",
  acceptance: "给出原因和一组测量。",
}
```

派发时从 target head 切一个 **detached scratch** checkout（没有任务分支；`writeFiles` 只是提示，不会加锁），宿主固定 brief 里写明：只调查，不要 commit、不要 submit、不要 merge；需要第二份 checkout 时只允许 `.worktrees/probe-<id>-*`，并且每个路径都要写进报告 artifacts。卡由 Agent 提交报告收尾（Agent 侧调用，用户不需要输入）：

```js
// Agent 侧调用，用户不需要输入。
task_center {
  action: "report",
  id: "T-42",
  summary: "加载器卡在读配置文件。",
  body: "# 发现\n\n第一帧之前要等配置文件读完。",
  evidence: [{ command: "node --cpu-prof loader.mjs", exitCode: 0, outputTail: "总计 1200ms" }],
  artifacts: [".worktrees/probe-T-42-a"],
}
```

`summary` 是结论（≤4 KB）；`body` 是给人看的完整报告（板内 ≤64 KB，全文写到 `.agents/reports/<id>.md`）；`evidence` 最多 20 条 `{ command, exitCode, outputTail }`（每条尾部 ≤4 KB）；`artifacts` 只存路径。report 会清租约、强制删除 scratch 与全部 `probe-<id>-*`，并且绝不创建 merge request——scratch 里误留的提交会记成 `probeCommits` 后丢弃。`submit` 返回 `investigation-report-only`，评审/测试/合并动作返回 `not-a-dev-task`。面板会给这种卡加**调查**标记和类型筛选，进行中列显示「调查中 N」；详情只有 **执行 → 交付** 阶段脊并展示报告（summary、body、证据表、artifacts），队列与执行者页不会为它出现 reviewer/tester 槽位。

- **跨平台测试备注（skill 资源）**：`scripts/test/skill-resources.test.mjs` 在比较生成的 skill 资源前会**先把 CRLF 归一为 LF**。Windows 上 `core.autocrlf=true` 的工作树里 `plugin/task-center/skills/reference.md` 可能是 CRLF，而 `buildReferenceContent` 输出 LF——这属于行尾差异，不是内容差异，测试必须保持通过。手写资源文本要与生成器保持一致，改动作后重跑 `npm run build:skills`。
