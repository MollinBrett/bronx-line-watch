# The agent team

Two Claude Managed Agents keep this repo healthy. They run in Anthropic-hosted sandboxes
on a schedule, check out the repo, and open pull requests and issues. **They cannot merge:** no tool that
merges is switched on for them (see [Permissions](#permissions)).

| Agent | Schedule (New York time) | Spend cap per run | Does |
|---|---|---|---|
| `agents/maintainer` | daily 4:15 AM | $5 | Fixes failing tests, feed-format changes, outdated packages, `agent-ok` issues, and `security` findings one at a time |
| `agents/security-guard` | daily 5:45 AM | $3 | `npm audit`, secret leaks, prompt-injection tests, unsafe code; files `security` issues |

Agent definitions are version-controlled files synced with the `ant` CLI. Edit a file and
re-run `ant apply` to update an agent; the IDs live in `claude-lock.json` (commit it).

**Changing an agent takes two edits in one pull request.** The gate pins each agent file, and
`scripts/schedule-agents.ts`, by content (`PINNED_AGENT_FILES` in `scripts/security-check.mjs`).
Edit the file, run `npm run security`, and it fails with the new value to put on that file's
line. That is on purpose: a change to what an agent is told, or to its schedule or budget, can't
slip through as an ordinary edit. It always shows up as a change to the gate, which the pull
request has to explain. The commands in `package.json` and the ids in `claude-lock.json` are
pinned too (`PINNED_PACKAGE_SCRIPTS`, `LOCK_IDS`); `ant apply` changes versions and hashes in the
lockfile, never ids, so committing it after an apply needs no gate change.

## One-time setup

### 1. Protect `main`
GitHub -> Settings -> Rules -> Rulesets -> the ruleset for `main`:
- Require a pull request before merging, with **1 approval** for now (step 6 lowers it to 0)
- Require status checks to pass: `test`
- Block force pushes
- **No bypass list** (anyone on it, and any token of theirs, could push to `main` around the gate)

Also on GitHub -> Settings -> General -> Pull Requests: turn **Allow auto-merge off**. The agents
can push to a pull request's branch. With auto-merge switched on for that pull request, a commit
an agent pushes after you looked reaches `main` as soon as `test` passes, with nobody reading it.

**Pull requests are limited to collaborators.** The repo is public, but only people who have been
given access can open a pull request (the repository's `pull_request_creation_policy` is
`collaborators_only`). People without access can still open issues and comment.

The agents act as `sfsourdoh-ai`, a machine account that belongs to the `sfsourdoh-agents`
organization and has Write on this repository only, so their pull requests show up as opened by it.
Your own pull requests are still opened by you, and GitHub won't let you approve your own. That is
why the ruleset ends up at 0 approvals. What keeps
an agent from merging is not this ruleset: with 0 approvals the agents' token could merge any pull
request whose CI is green. It is that the agents have no merge tool (see [Permissions](#permissions)).
So the order matters: approvals stay at 1 until the deployed agents and their schedules are known
to have no merge tool (step 6). An agent deployed before the tool list existed can still merge.
The ruleset still does two jobs: it refuses a direct push to `main`, and it makes `test` pass first.

### 2. Create a GitHub token for the agents
Sign in to GitHub as the machine account `sfsourdoh-ai`, not as yourself: a token from your own
account would act as you. Settings -> Developer settings -> Fine-grained tokens -> new token:
- Resource owner: **`sfsourdoh-agents`**, not the account itself
- Repository access: **only** `bronx-line-watch`
- Permissions: Contents (read/write), Pull requests (read/write), Issues (read/write). Nothing else - no Workflows, no Administration.
- This token is able to merge a pull request (Contents write is all GitHub asks for). The agents can't use it that way because they have no merge tool, and they never see the token itself (step 4).
- Expiration: 90 days (put a reminder on your calendar).

While the organization requires approval for fine-grained tokens (the default), the token waits
until an owner approves it: organization Settings -> Personal access tokens -> Pending requests.

### 3. Create the agents, sandbox, and vault
Already done (IDs are in `claude-lock.json`). To change an agent later, edit its file and run,
from the repo root, with the `ant` CLI logged in to the bronx-line-watch workspace:

```bash
ant apply --dry-run -v agents/maintainer/agent.md agents/security-guard/agent.md environments/agent-sandbox.yaml vaults/github.yaml
```

```bash
ant apply agents/maintainer/agent.md agents/security-guard/agent.md environments/agent-sandbox.yaml vaults/github.yaml
```

Then **point the schedules at the new version** - each schedule is pinned to the agent version
that existed when it was created or last updated. Until you do, the scheduled runs keep the old
version's tools, whatever the file in the repo says:

```bash
npm run schedule-agents
```

Commit the updated `claude-lock.json` in a pull request.

### 4. Put the GitHub token in the vault (Console, no terminal)
The agents reach GitHub only through GitHub's MCP server, using the token from step 2. Anthropic
stores it and adds it to requests outside the sandbox, so the agents can use it but never read it.
The repo itself is public, so each agent clones it at the start of a run without a token.

In the Claude Console (bronx-line-watch workspace) -> **Managed Agents -> Vaults ->
bronx-line-watch-github -> Add credential**:
- Type: **MCP server**, static bearer token
- MCP server URL: `https://api.githubcopilot.com/mcp/` (exactly, with the trailing slash)
- Token: the fine-grained GitHub token

### 5. Create the schedules (paused), test, then start them
From the repo root, logged in with `ant` (or with `ANTHROPIC_API_KEY` for this workspace):

```bash
npm run schedule-agents
```

Try one run by hand and watch it in the Console (the command prints the link):

```bash
npm run schedule-agents -- --run maintainer
```

Happy with it? Start the schedules:

```bash
npm run schedule-agents -- --unpause
```

### 6. Check the deployed agents can't merge, then lower approvals to 0
Do this only after steps 3 and 5 have succeeded for **both** agents. If `ant apply` refused
anything, stop here and leave approvals at 1.

- In the Console (Managed Agents -> Agents), open each agent's newest version: its GitHub tools
  are the 17 named under [Permissions](#permissions), with no `merge_pull_request`.
- `npm run schedule-agents` was run after that `ant apply` and printed `updated` for both
  schedules. A schedule keeps the version it was last updated with.

Then set the ruleset's required approvals to **0**. Put it back to 1 before any change that
widens an agent's GitHub tools, and lower it again only after re-applying and re-checking.

## Knowing what the agents did
- Every run is a session in the Console (platform.claude.com -> Managed Agents -> Sessions).
- Their work shows up as PRs from `maintainer/*` and `security/*` branches and issues labeled `security`.

## When the maintainer fixes a security finding
The maintainer takes open `security` issues one at a time, oldest first, and opens each fix from a
`maintainer/fix-<issue>-<topic>` branch. It skips issues labeled `Angel` or `Brett` and ones titled
"URGENT:", and it starts no new fix while one of its fix pull requests is open, so it moves at the
speed you review. Its rules are in `agents/maintainer/agent.md`. Before you merge one:

- **Run `npm run eval`** on `main` and on the branch, and compare. The agent can't: it has no API key
  and is told never to spend credit. The eval puts Claude's real rewrites through the safety check, so
  a `safety:` line that is new on the branch means the fix blocks a text that should go out. A check
  that blocks real alerts pauses the watcher.
- **Read the test changes.** The only edit it may make to an existing test is `it.fails` to `it`, for
  the issue it is fixing. Any other change to an existing test is a reason to close the pull request.
- When it can't fix a finding inside its rules, it comments on the issue instead, starting with
  "Maintainer: can't fix this unattended". Those issues are waiting for Brett or Angel: it tries
  again only after one of them replies.

## Whose word the maintainer takes
Anyone can comment on a public repo, so the maintainer takes a reply, a decision or an approval only
when `MollinBrett` (Brett) or `agutierrez0` (Angel) wrote it. A comment from anyone else, a bot or
another agent included, is information to it: it can't approve a change, settle a question the
maintainer left for a person, or put an issue back in its queue. Labels still steer it, because only
people with access and the agents can apply one. The two account names are in
`agents/maintainer/agent.md`. Changing them changes that file's pin in the gate.

## Permissions
- **Shell commands (`bash`) are always allowed.** The sandbox holds no secrets (the GitHub token
  lives in the vault and is added outside the sandbox) and its network only reaches npm, GitHub,
  the MTA feed, and two public read-only MTA data sources (the MTA's static schedule files at
  `rrgtfsfeeds.s3.amazonaws.com` and `data.ny.gov`). Under `auto`, the server refused `npm ci`, so the maintainer couldn't run tests.
- **GitHub tools are off unless named.** Each agent file switches GitHub's toolset off
  (`default_config: {enabled: false}`) and then switches on 17 tools by name: reading files, commits,
  branches, issues and pull requests; creating a branch; pushing files to it; opening and editing a
  pull request; creating, editing, labelling and commenting on issues. Nothing that merges or approves
  a pull request, deletes a file, branch or repository, changes a repository setting, or touches
  workflows or releases is on the list, so an agent cannot do those things whatever its instructions,
  an issue, or the feed says. `scripts/security-check.mjs` holds the list (`GITHUB_TOOL_ALLOWLIST`)
  and CI fails if an agent file strays from it. Tool names are GitHub's, from the
  [github-mcp-server README](https://github.com/github/github-mcp-server#tools); a name GitHub
  renames stops working silently, so if an agent suddenly can't open pull requests, check there first.
- **The tools that stay on are `auto`:** the server runs what it judges safe and blocks what it judges
  high-risk.
- **What the agents can still do:** push to any branch except `main`, including the branch of a pull
  request someone else opened, and edit or close any issue or pull request. Read the whole diff
  right before you merge, and never switch on auto-merge for a pull request: an agent's later push
  to that branch would merge unread when CI passes. Keep the repository's **Allow auto-merge**
  setting off (step 1).

## Known gap: approvals nobody answers
Under `auto`, some calls can't be judged either way. When it can't decide, the session **pauses for a human**, and
since nobody is watching a scheduled run, it waits until the next day's run replaces it.
Fixing that (a webhook that notifies you or answers the pause) is a starter issue.
