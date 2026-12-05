# The agent team

Three Claude Managed Agents keep this repo healthy. They run in Anthropic-hosted sandboxes
on a schedule and check out the repo. Two open pull requests and issues; the third reviews
every pull request. **They cannot merge:** no tool that merges is switched on for them (see
[Permissions](#permissions)). The reviewer is also told never to approve; that is a rule in its
instructions, not a technical limit (see "Approve vs. comment" below).

| Agent | Schedule (New York time) | Spend cap per run | Does |
|---|---|---|---|
| `agents/maintainer` | daily 4:15 AM | $5 | Fixes failing tests, feed-format changes, outdated packages, `agent-ok` issues |
| `agents/security-guard` | daily 5:45 AM | $3 | `npm audit`, secret leaks, prompt-injection tests, unsafe code; files `security` issues |
| `agents/code-reviewer` | daily 6:30 AM, 12:30 PM, 6:30 PM | $3 | Reviews every open pull request, including the other agents', and leaves a comment review with a verdict |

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
ant apply --dry-run -v agents/maintainer/agent.md agents/security-guard/agent.md agents/code-reviewer/agent.md environments/agent-sandbox.yaml vaults/github.yaml
```

```bash
ant apply agents/maintainer/agent.md agents/security-guard/agent.md agents/code-reviewer/agent.md environments/agent-sandbox.yaml vaults/github.yaml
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
Do this only after steps 3 and 5 have succeeded for **all three** agents. If `ant apply` refused
anything, stop here and leave approvals at 1.

- In the Console (Managed Agents -> Agents), open each agent's newest version: its GitHub tools
  are the ones named under [Permissions](#permissions) (17 for the maintainer and the security
  guard, 4 for the code reviewer), with no `merge_pull_request`.
- `npm run schedule-agents` was run after that `ant apply` and printed `updated` for all three
  schedules. A schedule keeps the version it was last updated with.

Then set the ruleset's required approvals to **0**. Put it back to 1 before any change that
widens an agent's GitHub tools, and lower it again only after re-applying and re-checking.

## Knowing what the agents did
- Every run is a session in the Console (platform.claude.com -> Managed Agents -> Sessions).
- Their work shows up as PRs from `maintainer/*` and `security/*` branches and issues labeled `security`.
- The code reviewer's work shows up as a review on each pull request that starts with
  "**Code reviewer** - reviewed at" and a commit SHA. It posts as `sfsourdoh-ai`, the agents' machine account.

## The code reviewer

**What triggers it.** A schedule, three times a day, plus `npm run schedule-agents -- --run code-reviewer`
when you want a review now. Each run it lists the open pull requests and reviews the ones that
have no review of its own at their current head commit (at most 2 per run, newest first), so a
new push gets a fresh review and an unchanged pull request is never reviewed twice.

A GitHub Action that starts a run on every pull request would be faster, but it needs an
Anthropic API key stored in CI, and a pull request can edit the workflow that reads it.
SECURITY.md section 2 allows no secrets in CI, so the reviewer polls instead. The cost is a
wait of up to six hours during the day, and overnight.

**How it reviews.** It borrows the method of formal verification, without the proof tools:
1. Write down what each changed function must guarantee (its *contract*: what it needs from
   callers, what it promises back).
2. Check every path through the code against that contract, including errors and timeouts, and
   check that loops and retries that are meant to finish must stop. (The watcher's polling
   loop is meant to run forever; for that, each pass must finish and the wait must be bounded.)
3. Check the project's *invariants*, the things that must stay true across every change. They
   are listed as I1-I8 in `agents/code-reviewer/agent.md` and come from SECURITY.md: every
   message passes the safety check, the safety check only gets stricter, an alert is announced
   once, agents and CI gain no power, and so on.
4. Try to break it: run boundary inputs, and for pure functions enumerate every combination of
   a few small inputs. A problem is reported as a blocker only with a counterexample it ran.

Every conclusion carries one of three labels: **proved by argument**, **checked by execution**
(over the inputs listed, so bounded), or **not checked**. This is careful reasoning plus bounded
testing. It is not a machine-checked proof, and the review says what it did not check.

**Approve vs. comment.** It always comments and never approves. Its reviews are posted as
`sfsourdoh-ai`, the agents' machine account. GitHub would accept that account's approval on your
pull requests, so an approval from it would count toward any approval the ruleset requires
without a person having read the change. Instead each review carries a verdict:
- **Changes needed:** a check fails, an invariant breaks, there is a confirmed counterexample,
  a behavior change has no test, or the description leaves out part of the diff.
- **Ready for a human reviewer:** it found none of those. That is not "merge it".

That rule is text in a prompt, so the tool config backs it up: every GitHub tool is switched
off for the reviewer except the four it needs to read pull requests and write reviews
(`REVIEW_PRS` in `scripts/security-check.mjs`). It has no tool to merge, push, create a branch,
or open an issue. The one gap the config cannot close is that the review tool itself accepts an
"approve" event and can resolve or unresolve review threads. Its instructions forbid both. An
approval alone merges nothing, and a separate GitHub account for the agents that is not allowed
to approve would close it.

For a pull request from a fork it runs no code at all and reviews by reading.

`npm run security` fails if the "never approve" or "never touch review threads" rule is changed,
or a GitHub tool outside those four is switched on.

**When to trust it.** Trust a blocker that comes with a counterexample: run it yourself and
watch it fail. Treat "ready for a human reviewer" as "the obvious things were checked", then read the
"Not checked" list, which is where your own review should start. For an agent's pull request,
still open the session in the Console and compare what it did with what it says it did.

## Permissions
- **Shell commands (`bash`) are always allowed.** The sandbox holds no secrets (the GitHub token
  lives in the vault and is added outside the sandbox) and its network only reaches npm, GitHub,
  the MTA feed, and two public read-only MTA data sources (the MTA's static schedule files at
  `rrgtfsfeeds.s3.amazonaws.com` and `data.ny.gov`). Under `auto`, the server refused `npm ci`, so the maintainer couldn't run tests.
- **GitHub tools are off unless named.** Each agent file switches GitHub's toolset off
  (`default_config: {enabled: false}`) and then switches tools on by name. The code reviewer gets 4:
listing and reading pull requests, writing a review, and adding a review comment (see
[The code reviewer](#the-code-reviewer) for what the review tool can still do). The maintainer and
the security guard get 17: reading files, commits,
  branches, issues and pull requests; creating a branch; pushing files to it; opening and editing a
  pull request; creating, editing, labelling and commenting on issues. Nothing that merges a pull
  request, deletes a file, branch or repository, changes a repository setting, or touches
  workflows or releases is on any list, so an agent cannot do those things whatever its instructions,
  an issue, or the feed says. Nothing that approves is on the maintainer's or the security guard's. `scripts/security-check.mjs` holds the list (`GITHUB_TOOL_ALLOWLIST`)
  and CI fails if an agent file strays from it. Tool names are GitHub's, from the
  [github-mcp-server README](https://github.com/github/github-mcp-server#tools); a name GitHub
  renames stops working silently, so if an agent suddenly can't open pull requests, check there first.
- **The tools that stay on are `auto`:** the server runs what it judges safe and blocks what it judges
  high-risk.
- **What the maintainer and the security guard can still do:** push to any branch except `main`, including the branch of a pull
  request someone else opened, and edit or close any issue or pull request. Read the whole diff
  right before you merge, and never switch on auto-merge for a pull request: an agent's later push
  to that branch would merge unread when CI passes. Keep the repository's **Allow auto-merge**
  setting off (step 1).

## Known gap: approvals nobody answers
Under `auto`, some calls can't be judged either way. When it can't decide, the session **pauses for a human**, and
since nobody is watching a scheduled run, it waits until the next day's run replaces it.
Fixing that (a webhook that notifies you or answers the pause) is a starter issue.
