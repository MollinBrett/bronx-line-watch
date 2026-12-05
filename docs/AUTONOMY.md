# Toward a self-running project, safely

The goal: over time, agents review pull requests, merge them, and ship to production with
less and less human involvement. We get there **gradually**, and only as fast as two things
allow:

1. **We can write down how decisions are made.** Each time a person does something
   repeatedly, we capture the decision as rules and rubrics, and then hand it to an agent or
   a script.
2. **The worst case stays small.** This isn't critical infrastructure. If something goes
   wrong, shutting the service down is always better than letting it do damage or run up a
   bill.

## 1. Turn reviews into rules

When Brett reviews a pull request, he isn't reading every word. He's checking that **nothing
was slipped in**: no surprise dependency, no new network destination, no weakened test,
nothing outside what the pull request says it does. That kind of review can be written down.

The loop:

1. **Notice where people spend time.** Keep a short running note of what you reviewed, what
   you actually checked, and how long it took.
2. **Write the decision down.** Split each check into:
   - **mechanical rules** that code can enforce, which go into `scripts/security-check.mjs` or
     `scripts/pr-checklist.mjs`, with a test that plants the bad change; and
   - **judgment calls** that need a model, which go into the review rubric
     (`docs/REVIEW-RUBRIC.md`) that the code-reviewer agent (#12) grades against. Started in #58.
3. **Run the agent in the shadow first.** It reviews alongside a person, and we compare the
   two. When they agree consistently, the agent can take over that kind of review.
4. **Repeat** with the next most time-consuming task.

## 2. The autonomy ladder

Each kind of change moves up one rung at a time, only after a track record at the rung
below. Anything touching rider safety, secrets, agents or CI stays near the bottom longest.

| Rung | Who approves and merges | Example |
|---|---|---|
| 0 | A person reviews every line | Changes to the safety check's allowlist, agent permissions, CI or the security rules, and new dependencies |
| 1 | A person approves after a reviewer's summary | Today, for most changes: Claude Code reviews, an independent agent reviews again, and a person says merge. The reviewer agent (#12) would take this over |
| 2 | Agent approves; a person can veto within a time window | Test-only changes; docs |
| 3 | Agent approves and merges; a person is told after | Dependency patches that pass the 7-day rule and every check |
| 4 | Fully automatic, including deploy | Only changes whose worst case is already capped (section 3) |

The first step up is #59: automatic merges for test-only pull requests.

To move a kind of change up a rung, we want: a written rubric for it, a period of the agent
agreeing with human reviews, and no incidents from that kind of change.

**Never automated:** changes to the safety check's allowlist, to agent permissions, to CI or
the security rules, and anything that adds a dependency. Those always get a person.

## 3. Limit the worst case

For each thing that could go wrong, there should be a hard limit that holds even if every
agent, every check, and every person fails at the same time.

Two kinds of protection appear below, and only one of them is a hard limit:

- A **cap** bounds the damage whatever else fails: a spend limit, a prepaid balance, a limit
  on texts per hour. Only a cap counts toward rung 4.
- A **safeguard** makes the bad thing less likely or shorter: the safety check, the CI gate,
  revoking a key. If it misses, nothing bounds the damage. A message that passes the safety
  check and is still harmful reaches every subscriber once, and the automatic pause never
  sees it.

| What could go wrong | Worst case today | The hard limit |
|---|---|---|
| A bug or loop calls Claude nonstop | Charges until someone notices | **Anthropic workspace spend limit** (hard cap, #54), plus per-run budgets on each agent ($5 / $3) |
| A bug texts every subscriber over and over (#40) | Twilio charges per segment, with no ceiling | **Twilio: auto-recharge off, small prepaid balance**, usage alerts (#54); in-app caps on texts per hour and per day (#56) |
| A bad or tricked message reaches riders | Scam link in a text or a public Telegram post | **No cap yet.** Safeguards: the safety check, and an automatic pause after several blocked messages in a row. One bad message that passes the check goes to everyone once |
| A leaked key | Someone else spends on our accounts | Cap: the spend limits. Safeguards: separate keys per place, revoke in a minute |
| A bad merge goes live | Auto-deploys to Render | **No cap.** Safeguards: no direct pushes to `main`, the CI gate, a review before every merge, and the kill switch |
| An agent misbehaves | Opens bad pull requests or issues | Caps: its per-run budget, and no GitHub tool that merges, approves, deletes or changes settings (the gate pins the list; see [agents.md](agents.md#permissions)). Its token alone would be able to merge |

### The kill switch

Like the hosting companies that used to just turn a hacked site off: **when in doubt, stop.**

- **In the app (shipped, #56):** a `PAUSED` setting stops all sending, and the app also
  **pauses itself** when it hits a limit (too many texts or Claude calls in an hour, too many
  safety blocks in a row) and sends an alert to a private Telegram chat. Turning it back on is
  a human decision. How to use it: README, "Pausing and resuming". Until the state file is on
  a persistent disk, a new deploy forgets a pause, so **Suspend** on Render is the sure way.
- **A guardian:** a watchdog agent or script that can only **stop** things (pause the
  watcher, pause the agents' schedules, alert people) and never start, deploy, or change code. (#57)
  Stop-only powers mean that if the guardian itself is wrong, the worst it can do is a
  temporary outage.
- **By hand, in five minutes,** see below.

### Shut everything down by hand

1. **Render:** open the bronx-line-watch service and choose **Suspend**. Sending stops immediately.
2. **Agents:** in the Claude Console, open **Managed Agents → Deployments** and pause both.
3. **Keys, if a leak is possible:** revoke the Anthropic key (Console → API Keys), regenerate the
   Telegram bot token (@BotFather → `/revoke`), and rotate the Twilio auth token. Then put the
   new values in Render.
4. **GitHub:** if the agents' token may be involved, revoke it. As an owner of `sfsourdoh-agents`: organization Settings → Personal access tokens → Active tokens. Or sign in as `sfsourdoh-ai` and delete it (Settings → Developer settings). Brett's Claude Code sessions share that account: if one of their `gh` sign-ins may be involved, revoke those too (Settings → Applications → Authorized OAuth Apps → GitHub CLI).

Practice this once (#55), so it's quick when it matters.
