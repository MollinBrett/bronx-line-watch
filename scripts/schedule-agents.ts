/**
 * Creates (or updates) the scheduled deployments that run the maintenance agents.
 * Run after `ant apply` has created the agents, environment, and vault (see docs/agents.md).
 *
 *   npm run schedule-agents                                         # create/update, left PAUSED
 *   npm run schedule-agents -- --run maintainer                    # one manual test run now
 *   npm run schedule-agents -- --unpause                           # start the schedules
 *
 * The repo is private, so an agent can't clone it from its sandbox. Each run gets a checkout
 * mounted instead (scripts/agent-repo.ts), cloned by Anthropic with the clone token. Set
 * AGENTS_CLONE_TOKEN for the run that first mounts the repo, and again to replace the token;
 * without it an update leaves the stored token alone. The token is checked first: one that
 * can write is refused, because bash in the sandbox can reach GitHub with its rights.
 *
 * All GitHub writes (branches, PRs, issues) still go through the GitHub MCP server,
 * authenticated by the other token, which lives only in the vault.
 */
import Anthropic from "@anthropic-ai/sdk";
import { readFile } from "node:fs/promises";
import { cloneTokenProblem, mountsRepo, repoMount } from "./agent-repo.js";

const TIMEZONE = "America/New_York";

const SCHEDULES = {
  maintainer: {
    agentFile: "./agents/maintainer/agent.md",
    cron: "15 4 * * *", // 4:15 AM daily - outside the 1-3 AM daylight-saving window
    budgetCents: "500", // hard cap per run: $5.00
    kickoff: "Run your nightly maintenance pass.",
  },
  "security-guard": {
    agentFile: "./agents/security-guard/agent.md",
    cron: "45 5 * * *",
    budgetCents: "300",
    kickoff: "Run your daily security review.",
  },
} as const;
type Name = keyof typeof SCHEDULES;

const client = new Anthropic();
const lock = JSON.parse(await readFile("claude-lock.json", "utf8")) as {
  resources: Record<string, { id: string }>;
};
function idFor(path: string): string {
  const id = lock.resources[path]?.id;
  if (!id) throw new Error(`${path} is not in claude-lock.json - run ant apply first (docs/agents.md)`);
  return id;
}
const deploymentName = (name: Name) => `bronx-line-watch-${name}`;

async function existing(): Promise<Map<string, { id: string; mounted: boolean }>> {
  const byName = new Map<string, { id: string; mounted: boolean }>();
  for await (const d of client.beta.deployments.list()) byName.set(d.name, { id: d.id, mounted: mountsRepo(d.resources) });
  return byName;
}

const args = process.argv.slice(2);
const current = await existing();

if (args[0] === "--run") {
  const name = args[1] as Name;
  const id = current.get(deploymentName(name))?.id;
  if (!id) throw new Error(`No deployment for "${args[1]}". Names: ${Object.keys(SCHEDULES).join(", ")}`);
  const run = await client.beta.deployments.run(id);
  console.log(`Started ${name}: https://platform.claude.com/workspaces/default/sessions/${run.session_id}`);
} else if (args[0] === "--unpause") {
  for (const name of Object.keys(SCHEDULES) as Name[]) {
    const id = current.get(deploymentName(name))?.id;
    if (id) console.log(`${name}: ${(await client.beta.deployments.unpause(id)).status}`);
  }
} else {
  const environment_id = idFor("./environments/agent-sandbox.yaml");
  const vault_id = idFor("./vaults/github.yaml");
  const names = Object.keys(SCHEDULES) as Name[];

  // Settle the clone token before changing anything, so a refusal leaves both schedules as they were.
  const cloneToken = process.env.AGENTS_CLONE_TOKEN?.trim() || undefined;
  if (cloneToken) {
    const problem = await cloneTokenProblem(cloneToken);
    if (problem) throw new Error(`AGENTS_CLONE_TOKEN can't be used as the clone token: ${problem} (docs/agents.md, step 2).`);
  } else {
    const without = names.filter((name) => !current.get(deploymentName(name))?.mounted);
    if (without.length) {
      throw new Error(`${without.join(" and ")}: no checkout of the repo is mounted yet, and the repo is private. Set AGENTS_CLONE_TOKEN for this run (docs/agents.md, step 5).`);
    }
  }

  for (const name of names) {
    const s = SCHEDULES[name];
    const body = {
      agent: idFor(s.agentFile),
      environment_id,
      vault_ids: [vault_id],
      schedule: { type: "cron" as const, expression: s.cron, timezone: TIMEZONE },
      budget: { type: "limit" as const, max_list_cost: { amount: s.budgetCents, currency: "USD" as const } },
      initial_events: [
        { type: "user.message" as const, content: [{ type: "text" as const, text: s.kickoff }] },
      ],
      // Left out when no token was given: an update then keeps the mount and token it already has.
      ...(cloneToken ? { resources: repoMount(cloneToken) } : {}),
    };
    const id = current.get(deploymentName(name))?.id;
    if (id) {
      await client.beta.deployments.update(id, body);
      console.log(`${name}: updated ${id} (clone token ${cloneToken ? "replaced" : "unchanged"})`);
    } else {
      const d = await client.beta.deployments.create({ name: deploymentName(name), ...body });
      await client.beta.deployments.pause(d.id);
      console.log(`${name}: created ${d.id} (paused). Next: npm run schedule-agents -- --run ${name}`);
    }
  }
}
