---
name: close-issue
description: Create a Codeberg PR for the current branch that links and closes the given issue, check off all completed tasks in the issue, then clean up (checkout main, pull, delete branch). Usage: /close-issue <issue-number>
argument-hint: <issue-number>
---

The user wants to ship the current branch as a PR and close issue `$ARGUMENTS`.

**Current context (auto-collected):**
- Branch: !`git branch --show-current`
- Commits on this branch (since main): !`git log origin/main..HEAD --oneline`
- Working tree status: !`git status --short --ignore-submodules=untracked`

---

Follow these steps. You may use tools freely in steps 1–3; step 4 is delegated to a cheaper agent.

### Step 1 — Validate preconditions

- `$ARGUMENTS` must be a positive integer (the issue number). If missing or invalid, ask the user and stop.
- The working tree must be clean (no uncommitted changes). If it is not, commit or stash first, then continue. Never stage `vendor/threema-desktop` or any `dev/config/` files.
- The branch must not be `main`. If it is, ask the user which branch to use.

### Step 2 — Fetch the issue

Load and call the Forgejo MCP tool to retrieve the issue:
  ToolSearch: select:mcp__forgejo-codeberg__get_issue_by_index
  owner: bstaeheli, repo: matrix-threema-bridge, index: $ARGUMENTS

Record the issue title, body, and label IDs (the `labels[].id` array from the response — may be empty).

### Step 3 — Draft the PR title and body

**PR title**: derive from the issue title or the most descriptive commit on this branch. Keep it short (≤72 chars). **Must follow [Conventional Commits](https://www.conventionalcommits.org/en/v1.0.0/):**

```
<type>(<scope>): <description>
```

Types: `feat` `fix` `docs` `style` `refactor` `perf` `test` `chore` `build` `ci` `revert`  
Scope is optional — use a short component name when it adds clarity (e.g. `bridge`, `dev`, `deploy`).  
Examples: `feat(bridge): add reaction mirroring` · `fix: correct AppService registration path` · `chore(dev): update pnpm lockfile`

**PR body**: write a brief summary (1–3 sentences) of what was done, then add:

```
Closes #$ARGUMENTS
```

Do not add "Co-Authored-By" or any AI attribution lines.

### Step 4 — Delegate all mechanical work to the pr-closer agent

Spawn the `pr-closer` subagent and pass it a self-contained prompt that includes:
- `BRANCH`: the current branch (from the auto-collected context above)
- `PR_TITLE`: the title you drafted
- `PR_BODY`: the body you drafted (verbatim, with the Closes link)
- `ISSUE_NUMBER`: $ARGUMENTS
- `ISSUE_BODY`: the full issue body text you retrieved in step 2
- `ISSUE_LABEL_IDS`: JSON array of label IDs from the issue (e.g. `[1760021]`), or `[]` if none

The agent will push the branch, create the PR, check off all tasks in the issue, switch to main, pull, and delete the branch.

### Step 5 — Report back to the user

Once the agent returns, relay:
- The PR URL
- Confirmation that the issue tasks were checked off
- Confirmation that main is up to date and the working branch is deleted
