/**
 * How the agents get the code now that the repository is private (docs/agents.md, steps 2 and 5).
 *
 * An agent can't clone a private repository from its sandbox, which holds no credentials. Each
 * run gets a checkout mounted instead: Anthropic clones it with the "clone token" and keeps that
 * token outside the sandbox. But git commands and GitHub API calls an agent makes from bash
 * still go out with that token's rights, and bash is always allowed. So the clone token must be
 * read-only. If it could write, an agent could push or merge from bash, past the list of GitHub
 * tools that the gate pins. cloneTokenProblem() is the check for that.
 *
 * Kept apart from schedule-agents.ts so it can be tested without calling Anthropic or GitHub.
 */
import type Anthropic from "@anthropic-ai/sdk";

export const REPO = "sfsourdoh-agents/bronx-line-watch";
export const REPO_URL = `https://github.com/${REPO}`;
/** Where the checkout appears in the sandbox. Both agent files tell the agent to start here. */
export const MOUNT_PATH = "/workspace/bronx-line-watch";

const GITHUB_API = "https://api.github.com";
const TIMEOUT_MS = 15_000;

/** The resource that mounts the repository into every run of a schedule. */
export function repoMount(cloneToken: string): Anthropic.Beta.BetaManagedAgentsGitHubRepositoryResourceParams[] {
  return [{ type: "github_repository", url: REPO_URL, mount_path: MOUNT_PATH, authorization_token: cloneToken }];
}

/** Whether a schedule already mounts the repository. Anthropic never sends the token back. */
export function mountsRepo(resources: readonly { type: string; url?: string | null }[] | null | undefined): boolean {
  return (resources ?? []).some(
    (r) => r.type === "github_repository" && (r.url ?? "").toLowerCase().replace(/\.git$/, "").replace(/\/+$/, "") === REPO_URL.toLowerCase(),
  );
}

/** What a clone token must not be able to do. Each is tried with a request that can't succeed. */
const WRITE_CHECKS = [
  { what: "push to the repository", path: "/git/refs", body: { ref: "refs/heads/clone-token-check", sha: "0".repeat(40) } },
  { what: "open or change pull requests", path: "/pulls", body: {} },
  { what: "open or change issues", path: "/issues", body: {} },
] as const;

/**
 * Why this token must not be used as the clone token, or null if it is safe: it can read the
 * repository and can write nothing there.
 *
 * Each write check asks GitHub for something invalid (a branch at a commit that doesn't exist,
 * a pull request and an issue with no fields), so nothing is created whatever the token can do.
 * GitHub checks permission before it looks at the request: a token that may not write is
 * refused (403, or 404), and one that may gets as far as "invalid" (422). Any other answer is
 * treated as unsafe, so if GitHub ever answers differently this fails closed.
 */
export async function cloneTokenProblem(token: string, fetchFn: typeof fetch = fetch): Promise<string | null> {
  const call = (path: string, init: RequestInit = {}) =>
    fetchFn(`${GITHUB_API}/repos/${REPO}${path}`, {
      ...init,
      headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "content-type": "application/json" },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });

  const read = await call("");
  if (read.status !== 200) {
    return `GitHub answered ${read.status} when it was used to read ${REPO}. It needs Contents: Read-only on that repository, and an organization owner has to approve it`;
  }
  for (const check of WRITE_CHECKS) {
    const res = await call(check.path, { method: "POST", body: JSON.stringify(check.body) });
    if (res.status === 403 || res.status === 404) continue;
    if (res.status === 422 || res.ok) return `it can ${check.what}. Make one with Contents: Read-only and no other permission`;
    return `GitHub answered ${res.status} when asked whether it can ${check.what}, so it can't be shown to be read-only`;
  }
  return null;
}
