# Contributing and branch model

This repository uses a small Git Flow variant so that released code, integration work, and production fixes do not compete for the same branch.

## Branches

| Branch | Cut from | PR base | Purpose | Lifetime |
| --- | --- | --- | --- | --- |
| `main` | — | — | Released code and tags. Only `release/x.y.z` and `hotfix/x.y.z` PRs merge here. | Permanent |
| `develop` | `main` | — | Integration branch for the next minor. Feature, fix, docs and chore PRs target it. | Permanent |
| `feature/<topic>` | `develop` | `develop` | A new capability. | Short-lived |
| `fix/<topic>` | `develop` | `develop` | A non-urgent correction for the next release. | Short-lived |
| `docs/<topic>`, `chore/<topic>` | `develop` | `develop` | Documentation, tooling or maintenance. | Short-lived |
| `release/x.y.z` | `develop` | `main` | Release stabilization and release notes. Tag it on `main` after merge. | Deleted after release |
| `hotfix/x.y.z` | `main` | `main` | Urgent production fix for an already released line. Back-merge into `develop` after release. | Deleted after release |

Do not open feature PRs against `main`. Do not push directly to `main` or `develop`; both are protected by PR checks.

## Release rhythm

1. `develop` stays open for the next minor.
2. When a milestone is acceptance-complete, cut `release/x.y.z` from `develop`. From that point only release blockers and release metadata go in.
3. Open the release PR to `main`. After it merges, tag `main`, publish the release, and back-merge `main` into `develop`.
4. A patch for a shipped line is a `hotfix/x.y.z` cut from `main`. It goes back to `main` first, then into `develop`.
5. Bump `package.json` and both changelogs on the release or hotfix branch, never on a feature branch.
6. Publish only from a commit on `main`; never tag a feature or task branch.

The cadence is milestone-driven rather than calendar-driven. A release can wait for a milestone, but a production regression always gets a hotfix path.

## Pull requests

- Use the base branch from the table above.
- State the source branch, base branch, and intended release in the PR template.
- Keep one topic per PR and one commit per concern.
- Required checks must pass before merge; do not bypass them with a direct push.

## Current legacy branches

- `feat/task-center-v2` is a historical integration branch from before this model. Do not target it for new work.
- `fix/volatile-guard` predates this model and is treated as the `0.3.1` hotfix exception: its base is `main`.
- `release/0.3.0` is merged and tagged; delete it when convenient.
