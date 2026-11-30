# 贡献与分支模型

本仓库使用一个轻量的 Git Flow 变体，避免已发布代码、集成分支和生产修复挤在同一条分支上。

## 分支

| 分支 | 从哪切 | PR 目标 | 用途 | 生命周期 |
| --- | --- | --- | --- | --- |
| `main` | — | — | 已发布代码与 tag；只接受 `release/x.y.z` 和 `hotfix/x.y.z`。 | 永久 |
| `develop` | `main` | — | 下一个 minor 的集成分支；feature / fix / docs / chore 都合入这里。 | 永久 |
| `feature/<主题>` | `develop` | `develop` | 新功能。 | 短期 |
| `fix/<主题>` | `develop` | `develop` | 非紧急修复，进入下一个版本。 | 短期 |
| `docs/<主题>`、`chore/<主题>` | `develop` | `develop` | 文档、工具或维护。 | 短期 |
| `release/x.y.z` | `develop` | `main` | 发布冻结、发布说明和发布前修复；合并后在 `main` 打 tag。 | 发布后删除 |
| `hotfix/x.y.z` | `main` | `main` | 已发布版本的生产紧急修复；发布后回合并 `develop`。 | 发布后删除 |

feature 不允许直接向 `main` 开 PR。`main` 和 `develop` 都不允许直接 push，必须走受保护的 PR 检查。

## 发布节奏

1. `develop` 持续接收下一个 minor 的改动。
2. milestone 验收完成后，从 `develop` 切 `release/x.y.z`；之后只接收 release blocker 和发布元数据。
3. release PR 合入 `main`；合并后在 `main` 打 tag、发布版本，并把 `main` 回合并到 `develop`。
4. 已发布版本的生产补丁从 `main` 切 `hotfix/x.y.z`；先回 `main`，再回合并 `develop`。
5. `package.json` 和双语 CHANGELOG 在 release / hotfix 分支上递增，不在 feature 分支上改版本号。
6. 只从 `main` 上的提交发布；绝不在 feature 或 task 分支上打 tag。

节奏由 milestone 驱动，不强行按日历发版；但生产 regression 始终走 hotfix。

## PR 规则

- 按上表选择 base 分支。
- PR 模板里写清 source、base 和目标版本。
- 一个 PR 只做一件事，一个提交只解决一个关注点。
- 合并前必须通过 required checks，不允许用直接 push 绕过。

## 当前遗留分支

- `feat/task-center-v2` 是模型建立前的历史集成分支，不再作为新工作的目标。
- `fix/volatile-guard` 早于本模型，按 `0.3.1` hotfix 例外处理：base 是 `main`。
- `release/0.3.0` 已合并并打 tag，可以清理。
