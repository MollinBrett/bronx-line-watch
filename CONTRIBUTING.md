# Contributing

Humans and agents follow the same rules here.

## Workflow
- Branch from `main`, open a pull request, wait for CI to pass, and a person merges it. No approving review is required. Nobody pushes to `main` directly - not people, not agents - and the agents have no tool that merges.
- Agent branches are prefixed: `maintainer/...`, `security/...`.
- The code reviewer agent comments on every pull request, with a verdict. It is advice: it never approves, and its "ready for a human reviewer" does not replace a person reading the diff before merging.
- CI must pass: the security gate, type check and tests. Run it all locally with `npm run check`.
- Read [SECURITY.md](SECURITY.md) before changing dependencies, prompts, the safety check, agents, or CI.

## Code
- TypeScript, ES modules, Node 22+. Keep dependencies to a minimum - every package is someone else's code running with our secrets.
- Every behavior change comes with a test. Tests never call real APIs; mock the Claude client like `test/rewrite.test.ts` does.
- Network calls always have a timeout.
- Never log secrets or full phone numbers.

## Things that cost money or reach people
- `npm run eval` calls Claude (roughly $0.05-0.15 per run today). Run it when you change the prompt, model, or effort, and paste the before/after pass rate in your PR.
- `npm start` with Twilio configured texts real phones.

## Issue labels
- `Angel` - reserved for Angel to learn from. Agents skip these.
- `agent-ok` - small and clearly specified; the maintainer agent may pick it up.
- `security` - filed by the security guard or anyone else.
