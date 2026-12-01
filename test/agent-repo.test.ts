import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { MOUNT_PATH, REPO, REPO_URL, cloneTokenProblem, mountsRepo, repoMount } from "../scripts/agent-repo.js";

// The clone token is the one credential whose rights bash in the sandbox can use (the write
// token is only ever used by the GitHub tools). These tests pin that a token which can write
// anything is refused before it is stored with a schedule. No real request is made.

type Call = { url: string; method: string; auth: string | null; body: unknown };

/** A stand-in for fetch: answers the read with `read`, and each write check by its path. */
function github(read: number, writes: Record<string, number>) {
  const calls: Call[] = [];
  const fetchFn = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = String(input);
    const method = init.method ?? "GET";
    calls.push({ url, method, auth: new Headers(init.headers).get("authorization"), body: init.body ? JSON.parse(String(init.body)) : undefined });
    const path = url.replace(`https://api.github.com/repos/${REPO}`, "");
    return new Response("{}", { status: method === "GET" ? read : (writes[path] ?? 403) });
  }) as typeof fetch;
  return { fetchFn, calls };
}

describe("cloneTokenProblem", () => {
  it("accepts a token that can read the repo and is refused every write", async () => {
    const { fetchFn, calls } = github(200, {});
    expect(await cloneTokenProblem("test-token", fetchFn)).toBeNull();
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      `GET https://api.github.com/repos/${REPO}`,
      `POST https://api.github.com/repos/${REPO}/git/refs`,
      `POST https://api.github.com/repos/${REPO}/pulls`,
      `POST https://api.github.com/repos/${REPO}/issues`,
    ]);
    expect(calls.every((c) => c.auth === "Bearer test-token")).toBe(true);
  });

  it("treats a 404 on a write the same as a 403", async () => {
    const { fetchFn } = github(200, { "/git/refs": 404, "/pulls": 404, "/issues": 404 });
    expect(await cloneTokenProblem("test-token", fetchFn)).toBeNull();
  });

  it("refuses a token that can push", async () => {
    const { fetchFn, calls } = github(200, { "/git/refs": 422 });
    expect(await cloneTokenProblem("test-token", fetchFn)).toContain("it can push to the repository");
    expect(calls).toHaveLength(2); // stops at the first write it could make
  });

  it("refuses a token that can only write pull requests, or only issues", async () => {
    expect(await cloneTokenProblem("test-token", github(200, { "/pulls": 422 }).fetchFn)).toContain("pull requests");
    expect(await cloneTokenProblem("test-token", github(200, { "/issues": 422 }).fetchFn)).toContain("issues");
  });

  it("refuses when a write is accepted outright", async () => {
    expect(await cloneTokenProblem("test-token", github(200, { "/issues": 201 }).fetchFn)).toContain("issues");
  });

  it("refuses when GitHub's answer says neither yes nor no", async () => {
    for (const status of [401, 429, 500, 503]) {
      expect(await cloneTokenProblem("test-token", github(200, { "/git/refs": status }).fetchFn)).toContain(`answered ${status}`);
    }
  });

  it("refuses a token that can't read the repo, without trying any write", async () => {
    for (const status of [401, 403, 404]) {
      const { fetchFn, calls } = github(status, {});
      expect(await cloneTokenProblem("test-token", fetchFn)).toContain(`answered ${status}`);
      expect(calls).toHaveLength(1);
    }
  });

  it("only ever asks for things that can't be created", async () => {
    const { fetchFn, calls } = github(200, {});
    await cloneTokenProblem("test-token", fetchFn);
    const [, ref, pull, issue] = calls;
    expect(ref?.body).toEqual({ ref: "refs/heads/clone-token-check", sha: "0000000000000000000000000000000000000000" });
    expect(pull?.body).toEqual({});
    expect(issue?.body).toEqual({});
  });

  it("never puts the token in the message it returns", async () => {
    const secret = "secret-value-that-must-not-be-printed";
    const cases: Record<string, number>[] = [{ "/git/refs": 422 }, { "/pulls": 500 }];
    for (const writes of cases) {
      expect(await cloneTokenProblem(secret, github(200, writes).fetchFn)).not.toContain(secret);
    }
    expect(await cloneTokenProblem(secret, github(404, {}).fetchFn)).not.toContain(secret);
  });
});

describe("repoMount and mountsRepo", () => {
  it("mounts this repository where the agent files expect it", () => {
    expect(repoMount("test-token")).toEqual([
      { type: "github_repository", url: REPO_URL, mount_path: MOUNT_PATH, authorization_token: "test-token" },
    ]);
    expect(REPO_URL).toBe("https://github.com/sfsourdoh-agents/bronx-line-watch");
    expect(MOUNT_PATH).toBe("/workspace/bronx-line-watch");
  });

  it("recognises a schedule that already mounts the repository", () => {
    expect(mountsRepo([{ type: "github_repository", url: REPO_URL }])).toBe(true);
    expect(mountsRepo([{ type: "github_repository", url: `${REPO_URL}.git` }])).toBe(true);
    expect(mountsRepo([{ type: "github_repository", url: "https://GitHub.com/SFSourdoh-Agents/Bronx-Line-Watch/" }])).toBe(true);
  });

  it("does not count another repository, a file, or nothing at all", () => {
    expect(mountsRepo([{ type: "github_repository", url: "https://github.com/someone-else/bronx-line-watch" }])).toBe(false);
    expect(mountsRepo([{ type: "file" }, { type: "memory_store" }])).toBe(false);
    expect(mountsRepo([])).toBe(false);
    expect(mountsRepo(undefined)).toBe(false);
    expect(mountsRepo(null)).toBe(false);
  });

  it("names the same mount path in both agent files", async () => {
    for (const f of ["agents/maintainer/agent.md", "agents/security-guard/agent.md"]) {
      const text = await readFile(new URL(`../${f}`, import.meta.url), "utf8");
      expect(text).toContain(`cd ${MOUNT_PATH} && git pull --ff-only`);
      expect(text).toContain(`\`${REPO}\``);
      expect(text).not.toContain("git clone");
    }
  });
});
