# The agent team

Two Claude Managed Agents keep this repo healthy. They run in Anthropic-hosted sandboxes
on a schedule, check out the repo, and open pull requests and issues. **They cannot merge:** no tool that
merges is switched on for them (see [Permissions](#permissions)).

| Agent | Schedule (New York time) | Spend cap per run | Does |
|---|---|---|---|
| `agents/maintainer` | daily 4:15 AM | $5 | Fixes failing tests, feed-format changes, outdated packages, `agent-ok` issues |
| `agents/security-guard` | daily 5:45 AM | $3 | `npm audit`, secret leaks, prompt-injection tests, unsafe code; files `security` issues |

Agent definitions are version-controlled files synced with the `ant` CLI. Edit a file and
re-run `ant apply` to update an agent; the IDs live in `claude-lock.json` (commit it).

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

The agents act as `sfsourdoh-ai`, a machine account that belongs to the `sfsourdoh-agents`
organization and has Write on this repository only, so their pull requests show up as opened by it.
Your own pull requests are still opened by you, and GitHub won't let you approve your own. That is
why the ruleset ends up at 0 approvals. What keeps
an agent from merging is not this ruleset: with 0 approvals the agents' token could merge any pull
request whose CI is green. It is that the agents have no merge tool (see [Permissions](#permissions)).
So the order matters: approvals stay at 1 until the deployed agents and their schedules are known
to have no merge tool (step 6). An agent deployed before the tool list existed can still merge.
The ruleset still does two jobs: it refuses a direct push to `main`, and it makes `test` pass first.

The repository is private, and GitHub enforces a ruleset on a private repository only while the
organization is on GitHub Team or above. If the plan ever drops to Free, the ruleset stops being
enforced with no error, and the site served from `docs/` is unpublished. After any billing change,
open the ruleset and check that it is still enforced.

### 2. Create the agents' two GitHub tokens
Sign in to GitHub as the machine account `sfsourdoh-ai`. Settings -> Developer settings ->
Fine-grained tokens -> new token, twice. For both:
- Resource owner: **`sfsourdoh-agents`**, not the account itself
- Repository access: **only** `bronx-line-watch`
- Expiration: 90 days (put a reminder on your calendar).

**The write token**, for the vault (step 4):
- Permissions: Contents (read/write), Pull requests (read/write), Issues (read/write). Nothing else - no Workflows, no Administration.
- This token is able to merge a pull request (Contents write is all GitHub asks for). The agents can't use it that way because they have no merge tool, and they never see the token itself (step 4).

**The clone token**, for the schedules (step 5):
- Permissions: Contents (**read-only**). Nothing else.
- Anthropic uses it to put a checkout of the repo into each run. The agents never see this token either, but git commands and GitHub API calls they make from `bash` go out with its rights, and `bash` is always allowed. So it must not be able to write: with the write token here, an agent could push or merge from `bash`, past the tool list. `npm run schedule-agents` checks the token and refuses one that can write.

While the organization requires approval for fine-grained tokens (the default), each one waits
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
The repo is private, so the agents don't clone it: each run starts with a checkout already
mounted at `/workspace/bronx-line-watch`, which Anthropic makes with the clone token (step 5).

In the Claude Console (bronx-line-watch workspace) -> **Managed Agents -> Vaults ->
bronx-line-watch-github -> Add credential**:
- Type: **MCP server**, static bearer token
- MCP server URL: `https://api.githubcopilot.com/mcp/` (exactly, with the trailing slash)
- Token: the **write token** from step 2

### 5. Create the schedules (paused), test, then start them
The first time, and whenever you replace the clone token, the command needs it. Add one line to
`.env` (git ignores that file), run the command, then delete the line:

```
AGENTS_CLONE_TOKEN=<the clone token from step 2>
```

Anthropic keeps the token with each schedule and never shows it again. Run without that line, the
command leaves the stored token in place.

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

## Permissions
- **Shell commands (`bash`) are always allowed.** The sandbox holds no secrets (the write token
  lives in the vault, the clone token with the schedule, and both are added outside the sandbox) and its network only reaches npm, GitHub,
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
- **`bash` can reach GitHub, read-only.** Git commands and GitHub API calls made from the sandbox
  for this repository go out with the clone token's rights. That token can read the code and
  nothing else, so `git push` is refused. Never give the schedules a token that can write (step 2).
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
