# Internals

Implementation notes for candidate drift, service access, member lists, Lead resolution, the isolated harness, and the bridge internals.

### Candidate drift: automatic vs. manual

The candidate is built at review time, but the merge happens after the tests; the target usually advances in between. The host sweep (not the worker) handles drift:

- **Base-only drift** (target moved, the branch head still equals the verified commit): the sweep rebuilds the candidate against the current target head and merges it directly. Evidence records "only the base changed, diff identical to the verified commit"; **no new review or test round** is created.
- **Build-time conflict**: a candidate that conflicts with the target is no longer thrown back as candidate-conflict. The card is marked candidate-stale with the conflicted file list and rebuilt automatically; a second conflict becomes needs-rebase (file list kept) and waits for the worker/Lead, while other cards keep running.
- **Changed content** (the branch moved past the verified commit): the drift is never merged blindly. The card is marked candidate-stale ("diff changed") and refreshMerge re-opens review, so review + tests run again.
- **Known boundary**: automatic drift detection only recognises real hex commit bases; synthetic labels such as "base-sha" in fixtures or hand-written boards keep the historical behaviour. Real repositories always carry hex commits.
- The conflicted files are kept in the task's waitingDetail, so the panel can show exactly why a card is waiting.

### Service access rules (Cordis activation guard)

Cordis THROWS when a plugin reads a service it did not declare in `inject`. A bare `ctx.agent` read once killed the whole task-center row (tool missing, routes 404) while every test stayed green, because the test context was a plain object. The rules:

- **Declared services** (`inject = ['fs', 'sandboxPolicy', 'tools', 'webServer']`) may be read directly.
- **Every other service** is read through `ctx.get(name)` or the guarded `optionalContextValue` helper (try/catch), and `serviceOf(injected, name)` also guards its property read.
- **Optional identity** (`agent`, `sessionId`, `session`) is never injected: the guarded helper returns `null` when the host cannot provide it, instead of dragging the row down.
- Optional feature services (`skills`, `systemPrompt`, `agents`, `agentTeams`, `subagents`, `subprocess`) are requested with `ctx.inject([name], ...)` or `ctx.get(name)` and only used when present.
- **Tests use a strict ctx** (`createStrictCtx` in `scripts/test/support/fixtures.mjs`): reading an undeclared property throws the same Cordis message, so this class of bug fails in the suite.
- **Activation failures are diagnostics, not silence**: apply errors and load failures are appended to `~/.dsh/godot-bridge/activation-error.log` (override with `GODOT_BRIDGE_ACTIVATION_LOG`) and reported through `ctx.logger.error`.

### Three member lists: which one the panel renders

- `team.members` — the **requesting session's own team** (Lead + roster, with `project`, `projectRoot` and `matchesSession` relative to the requesting session's project). The panel member table, the roles view and the drawer name resolution read THIS list.
- `teams` — host-wide diagnostic inventory of every Lead/roster slot. Rows whose slot project is not the requesting session's project carry `matchesSession: false` and render as "leftover instance (from X)".
- `agents.inventory` — host-wide, read-only agent list (`id/name/role/session/project/matchesSession`). Display-only; it is never mixed into the member table.

`agents.members` stays as a compatibility alias of the session-scoped member list, but new panel code should use `team.members`.

### Lead resolution: session or explicit `resolveAnyLead`

Authority code (dispatch, verdicts, merge, role provisioning) must resolve a Lead with `resolveLead(ctx, { sessionId })`. A bare `resolveLead(ctx)` throws on purpose: "the first Lead" silently picked the wrong team twice and broke dispatch and verdicts.

- `resolveLead(ctx, { sessionId })` — the only authority form; resolves inside that session's team.
- `resolveAnyLead(ctx)` — explicit **read-only / display / preflight** lookup (worker-pool inventory, preview names, diagnostics). It must never gate a permission, a dispatch or a verdict.
- A static test scans `plugin/task-center/*.mjs` and fails on any bare `resolveLead(ctx)`, printing file and line.

## Developer smoke testing

The developer test manager lives in `scripts/lib/harness.mjs`. Configure the local DSH source with `DSH_TEST_HARNESS_SOURCE` or `dshSource` in `.agents/test-harness.json`. Packages exclude the manager and the default tool omits `harness*` actions.

## How it works

```
DSH session
  └─ godot-bridge (Host plugin)
       ├─ godot_run_project ──────► subprocess.spawn(Godot -d --path <project>)
       ├─ godot_get_debug_output ─► collect-mode output (incremental offsets)
       └─ godot_command / godot_screenshot / godot_ping
            └─ subprocess.spawn(node -e <bridge> <command> <paramsJson>)
                 └─ TCP 127.0.0.1:9090 ◄── in-game McpInteractionServer autoload
```

- The in-game protocol (`{command, params, id}` + newline) is **identical** to godot-mcp, so the game side and any existing workflows keep working.
- Each command spawns a one-shot `node -e` bridge that connects, sends one line, prints the first response line, and exits. The game server is single-connection/single-command (`_busy`), so short-lived connections are a perfect fit.
- Spawning uses the harness's raw `subprocess` service (not the sandboxed shell executor), so Godot can write its `user://` files without the DSH file sandbox killing it (see Pitfalls).
