# Issue tracker: GitHub

Issues and specs for this repo live as GitHub issues. Use the `gh` CLI for all operations.

## Repository

**All tracker operations target `JessMorgan/ai-pr-review` (the fork).** Always
pass `-R JessMorgan/ai-pr-review` on every `gh` tracker command — unconditionally,
not just "when ambiguous": this clone also carries an `upstream` remote, and
a bare `gh` command here empirically resolves to `houshuang/ai-pr-review`
(verified: `gh repo view --json nameWithOwner` → `houshuang/ai-pr-review`).
Never rely on ambient remote resolution.

**Hard rule: never create, label, comment on, close, or otherwise write to
`houshuang/ai-pr-review`.** It is an upstream to fetch from; do not push to it
and never use it as a request surface.

**Prerequisite: the Issues feature must be enabled on the fork.** If a tracker
command fails with `the 'JessMorgan/ai-pr-review' repository has disabled
issues`, report it and stop — enabling is a human admin action.

## Conventions

- **Create an issue**: `gh issue create -R JessMorgan/ai-pr-review --title "..." --body "..."`. Use a heredoc or `--body-file` for multi-line bodies.
- **Read an issue**: `gh issue view <number> -R JessMorgan/ai-pr-review --json number,title,body,labels,comments`
- **List issues**: `gh issue list -R JessMorgan/ai-pr-review --state open --json number,title,body,labels,comments --jq '[.[] | {number, title, body, labels: [.labels[].name], comments: [.comments[].body]}]'` with appropriate `--label` and `--state` filters.
- **Make an issue a sub-issue of a parent**: `gh issue create -R JessMorgan/ai-pr-review --parent <parent> ...`, or `gh issue edit <parent> -R JessMorgan/ai-pr-review --add-sub-issue <child>` afterwards (`gh` 2.94+). Older `gh`: `gh api --method POST repos/JessMorgan/ai-pr-review/issues/<parent>/sub_issues -F sub_issue_id=<child-db-id>` (database id, as in **Blocking** below). Without sub-issues, put `Part of #<parent>` at the top of the child body.
- **Comment on an issue**: `gh issue comment <number> -R JessMorgan/ai-pr-review --body "..."`
- **Apply / remove labels**: `gh issue edit <number> -R JessMorgan/ai-pr-review --add-label "..."` / `--remove-label "..."`
- **Close**: `gh issue close <number> -R JessMorgan/ai-pr-review --comment "..."`

## Pull requests as a triage surface

**PRs as a request surface: no.** _(Set to `yes` if this repo treats external PRs as feature requests; `/triage` reads this flag.)_

When set to `yes`, PRs run through the same labels and states as issues, using the `gh pr` equivalents (always with `-R JessMorgan/ai-pr-review`):

- **Read a PR**: `gh pr view <number> -R JessMorgan/ai-pr-review --comments` and `gh pr diff <number> -R JessMorgan/ai-pr-review` for the diff.
- **List external PRs for triage**: `gh api --paginate 'repos/JessMorgan/ai-pr-review/pulls?state=open' --jq '.[] | select(.author_association | IN("OWNER","MEMBER","COLLABORATOR") | not) | {number, title, author: .user.login, author_association, labels: [.labels[].name]}'`.
- **Comment / label / close**: `gh pr comment -R JessMorgan/ai-pr-review`, `gh pr edit -R JessMorgan/ai-pr-review --add-label`/`--remove-label`, `gh pr close -R JessMorgan/ai-pr-review`.

GitHub shares one number space across issues and PRs, so a bare `#42` may be either: resolve with `gh pr view 42 -R JessMorgan/ai-pr-review` and fall back to `gh issue view 42 -R JessMorgan/ai-pr-review`.

## When a skill says "publish to the issue tracker"

Create a GitHub issue **on `JessMorgan/ai-pr-review`** (always with `-R`).

## When a skill says "fetch the relevant ticket"

Read it as in **Read an issue** above.

## Wayfinding operations

Used by `/wayfinder`. The **map** is a single issue with **child** issues as tickets.

- **Map**: a single issue labelled `wayfinder:map`, holding the Notes / Decisions-so-far / Fog body. `gh issue create -R JessMorgan/ai-pr-review --label wayfinder:map`.
- **Child ticket**: an issue linked to the map as a GitHub sub-issue (see **Make an issue a sub-issue of a parent**). Where sub-issues aren't enabled, add the child to a task list in the map body and put `Part of #<map>` at the top of the child body. Labels: `wayfinder:<type>` (`research`/`prototype`/`grilling`/`task`). Once claimed, the ticket is assigned to the driving dev.
- **Blocking**: GitHub's **native issue dependencies**, the canonical, UI-visible representation. Add an edge with `gh api --method POST repos/JessMorgan/ai-pr-review/issues/<child>/dependencies/blocked_by -F issue_id=<blocker-db-id>`, where `<blocker-db-id>` is the blocker's numeric **database id** (`gh api repos/JessMorgan/ai-pr-review/issues/<n> --jq .id`, _not_ the `#number` or `node_id`). The REST issue object reports open blockers under `issue_dependencies_summary.blocked_by` (the live gate); via the `gh issue list/view --json` CLI the equivalent field is `blockedBy` (`{nodes, totalCount}`). Where dependencies aren't available, fall back to a `Blocked by: #<n>, #<n>` line at the top of the child body. A ticket is unblocked when every blocker is closed.
- **Frontier query**: list the map's open children and drop blocked/claimed ones:
  `gh issue list -R JessMorgan/ai-pr-review --state open --json number,title,labels,assignees,blockedBy --jq '[.[] | select([.labels[].name] | any(test("^wayfinder:(research|prototype|grilling|task)$"))) | select((.blockedBy.totalCount // 0) == 0) | select(.assignees | length == 0)]'`,
  restricted to the map's sub-issues/task list; first in map order wins. Where dependencies aren't available, treat an open issue in the child's `Blocked by:` line as blocked.
- **Claim**: `gh issue edit <n> -R JessMorgan/ai-pr-review --add-assignee @me`, the session's first write.
- **Resolve**: `gh issue comment <n> -R JessMorgan/ai-pr-review --body "<answer>"`, then `gh issue close <n> -R JessMorgan/ai-pr-review`, then append a context pointer (gist + link) to the map's Decisions-so-far.
