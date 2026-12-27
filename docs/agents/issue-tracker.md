# Issue tracker: GitHub

Issues and specs for this repo live as GitHub issues in `bstaeheli/matrix-threema-bridge`. Use the `gh` CLI for all operations.

Everything written to the repo or the tracker is in English, with no AI attribution, no Claude session links and no personal data.

## Conventions

- **Create an issue**: `gh issue create --title "..." --body "..."`. Use a heredoc for multi-line bodies.
- **Read an issue**: `gh issue view <number> --json number,title,body,state,labels,assignees,comments`
- **List issues**: `gh issue list --state open --json number,title,body,labels,comments --jq '[.[] | {number, title, body, labels: [.labels[].name], comments: [.comments[].body]}]'` with appropriate `--label` and `--state` filters.
- **Comment on an issue**: `gh issue comment <number> --body "..."`
- **Update title / body / assignee**: `gh issue edit <number> --title "..."` / `--body-file <file>` / `--add-assignee @me`
- **Apply / remove labels**: `gh issue edit <number> --add-label "..."` / `--remove-label "..."`
- **Close**: `gh issue close <number> --comment "..."`

Infer the repo from `git remote -v`; `gh` does this automatically when run inside a clone.

Older `gh` releases (such as 2.46 from Debian) fail with a "Projects (classic) is being deprecated" error on `gh issue view` and `gh pr view` without `--json`, and possibly on the `edit` commands. Use `--json` for reading, and `gh api --method PATCH repos/{owner}/{repo}/issues/<number>` if an edit fails.

## Pull requests

Direct pushes to `main` are disabled: create a branch, open a PR, squash-merge.

- **Create**: `gh pr create --base main --title "..." --body "..."`. The title must follow Conventional Commits; link the issue with `Closes #<number>` in the body.
- **Wait for the checks**: `gh pr checks <number> --watch`
- **Merge**: `gh pr merge <number> --squash`

## Pull requests as a triage surface

**PRs as a request surface: no.** _(Set to `yes` if this repo treats external PRs as feature requests; `/triage` reads this flag.)_

When set to `yes`, PRs run through the same labels and states as issues, using the `gh pr` equivalents:

- **Read a PR**: `gh pr view <number> --json number,title,body,state,labels,author,comments` and `gh pr diff <number>` for the diff.
- **List external PRs for triage**: `gh api 'repos/{owner}/{repo}/pulls?state=open' --jq '.[] | {number, title, author: .user.login, author_association}'` then keep only `author_association` of `CONTRIBUTOR`, `FIRST_TIME_CONTRIBUTOR`, `FIRST_TIMER` or `NONE` (drop `OWNER`/`MEMBER`/`COLLABORATOR`).
- **Comment / label / close**: `gh pr comment`, `gh pr edit --add-label`/`--remove-label`, `gh pr close`.

Issues and PRs share one number space, so a bare `#42` may be either: resolve with `gh pr view 42 --json number,title` and fall back to `gh issue view 42 --json number,title`.

## When a skill says "publish to the issue tracker"

Create a GitHub issue with `gh issue create`.

## When a skill says "fetch the relevant ticket"

Run `gh issue view <number> --json number,title,body,state,labels,assignees,comments`.

## Wayfinding operations

Used by `/wayfinder`. The **map** is a single issue with **child** issues as tickets.

- **Map**: a single issue labelled `wayfinder:map`, holding the Notes / Decisions-so-far / Fog body. `gh issue create --label wayfinder:map`.
- **Child ticket**: an issue linked to the map as a GitHub sub-issue: `gh api --method POST repos/{owner}/{repo}/issues/<map>/sub_issues -F sub_issue_id=<child-db-id>`. Labels: `wayfinder:<type>` (`research`/`prototype`/`grilling`/`task`). Once claimed, the ticket is assigned to the driving dev.
- **Blocking**: GitHub's native issue dependencies. Add an edge with `gh api --method POST repos/{owner}/{repo}/issues/<child>/dependencies/blocked_by -F issue_id=<blocker-db-id>`. GitHub reports open blockers in `issue_dependencies_summary.blocked_by`. A ticket is unblocked when every blocker is closed.
- **Database ids**: both calls above take the numeric database id (`gh api repos/{owner}/{repo}/issues/<n> --jq .id`), not the `#number` or `node_id`.
- **Frontier query**: list the map's open children, drop any with an open blocker or an assignee; first in map order wins.
- **Claim**: `gh issue edit <n> --add-assignee @me`, the session's first write.
- **Resolve**: `gh issue comment <n> --body "<answer>"`, then `gh issue close <n>`, then append a context pointer (gist + link) to the map's Decisions-so-far.
