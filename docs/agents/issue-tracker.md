# Issue tracker: Codeberg (Forgejo)

Issues and specs for this repo live as Codeberg issues in `bstaeheli/matrix-threema-bridge`. Use the Forgejo MCP tools (`mcp__forgejo__*`) with owner `bstaeheli` and repo `matrix-threema-bridge`. Do not use `gh`.

Everything written to the repo or the tracker is in English, with no AI attribution, no Claude session links and no personal data.

## Conventions

- **Create an issue**: `mcp__forgejo__create_issue`
- **Read an issue**: `mcp__forgejo__get_issue_by_index` and `mcp__forgejo__list_issue_comments`
- **List issues**: `mcp__forgejo__list_repo_issues`
- **Comment on an issue**: `mcp__forgejo__create_issue_comment`
- **Update title / body / assignee**: `mcp__forgejo__update_issue`
- **Close**: comment first if needed, then `mcp__forgejo__issue_state_change`
- **List labels**: `mcp__forgejo__list_repo_labels` with `include_org_labels=false`
- **Apply / remove labels**: the MCP label tools return 403, so use the REST API (below)

### REST API calls

For what the MCP server cannot do, call the API with `curl`, using the token from the git credential store. Run this from the repo directory and never print the token (no `set -x`, no `curl -v`).

```sh
TOKEN=$(printf 'protocol=https\nhost=codeberg.org\n\n' | git credential fill | sed -n 's/^password=//p')
API=https://codeberg.org/api/v1/repos/bstaeheli/matrix-threema-bridge

# Add labels (names or IDs)
curl -sS --fail-with-body -X POST -H "Authorization: token $TOKEN" -H 'Content-Type: application/json' \
  -d '{"labels":["needs-triage"]}' "$API/issues/<n>/labels"

# Remove one label (ID or name)
curl -sS --fail-with-body -X DELETE -H "Authorization: token $TOKEN" "$API/issues/<n>/labels/<label>"
```

## Pull requests

Direct pushes to `main` are disabled: create a branch, open a PR, squash-merge. If the MCP merge returns 405, merge through the API, with `TOKEN` and `API` as above:

```sh
curl -sS --fail-with-body -X POST -H "Authorization: token $TOKEN" -H 'Content-Type: application/json' \
  -d '{"Do":"squash"}' "$API/pulls/<n>/merge"
```

## Pull requests as a triage surface

**PRs as a request surface: no.** _(Set to `yes` if this repo treats external PRs as feature requests; `/triage` reads this flag.)_

When set to `yes`, PRs run through the same labels and states as issues, using the Forgejo MCP pull request tools (`get_pull_request_by_index`, `get_pull_request_diff`, `list_repo_pull_requests`, `update_pull_request`). Comments and labels use the issue endpoints.

Issues and PRs share one number space, so a bare `#42` may be either: resolve it with `get_pull_request_by_index` and fall back to `get_issue_by_index`.

## When a skill says "publish to the issue tracker"

Create a Codeberg issue with `mcp__forgejo__create_issue`.

## When a skill says "fetch the relevant ticket"

Run `mcp__forgejo__get_issue_by_index` and `mcp__forgejo__list_issue_comments`.

## Wayfinding operations

Used by `/wayfinder`. The **map** is a single issue with **child** issues as tickets.

- **Map**: a single issue labelled `wayfinder:map`, holding the Notes / Decisions-so-far / Fog body.
- **Child ticket**: Forgejo has no sub-issues, so add the child to a task list in the map body and put `Part of #<map>` at the top of the child body. Labels: `wayfinder:<type>` (`research`/`prototype`/`grilling`/`task`). Once claimed, the ticket is assigned to the driving dev.
- **Blocking**: Forgejo's native issue dependencies. Add an edge with `POST $API/issues/<child>/dependencies` and the JSON body `{"owner":"bstaeheli","repo":"matrix-threema-bridge","index":<blocker>}`. List blockers with `GET $API/issues/<child>/dependencies`. An issue with open dependencies cannot be closed.
- **Frontier query**: list the map's open children (from its task list), drop any with an open blocker or an assignee; first in map order wins.
- **Claim**: assign the ticket with `mcp__forgejo__update_issue`, the session's first write.
- **Resolve**: comment with the answer, close the ticket, then append a context pointer (gist + link) to the map's Decisions-so-far.
