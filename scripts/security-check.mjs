#!/usr/bin/env node
// Static security gate. Runs in CI on every push and pull request, and locally
// with `npm run security`. Each check is a rule from SECURITY.md section 2 that a
// change - especially one written by an AI assistant or by this repo's own
// agents - could quietly break. Exit code 1 lists every broken rule.
//
// Changing an allowlist in this file is itself a security change: say why in
// the pull request (SECURITY.md 3.5).

import { createHash } from "node:crypto";
import { readFileSync, existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (f) => readFileSync(path.join(root, f), "utf8");
const failures = [];
const fail = (rule, msg) => failures.push(`[${rule}] ${msg}`);
const stripComments = (s) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/.*$/gm, "$1");
// The same comments, replaced by spaces of the same length: a position in the result is the
// same position in the file.
const blank = (s) => s.replace(/[^\n]/g, " ");
const blankComments = (s) => s.replace(/\/\*[\s\S]*?\*\//g, blank).replace(/(^|[^:"'`])\/\/.*$/gm, (m, before) => before + blank(m.slice(before.length)));

// Reads the string or template literal that starts at src[i]. Returns its fixed text - for a
// template, each stretch outside ${...} - or null when it can't be read with certainty.
// Inside ${...} a "/" (regex, comment or division) is refused rather than guessed at.
function readLiteral(src, i) {
  const quote = src[i];
  if (quote !== '"' && quote !== "'" && quote !== "`") return null;
  const fixed = [];
  let part = "";
  for (let j = i + 1; j < src.length; j++) {
    const c = src[j];
    if (c === "\\") {
      part += src.slice(j, j + 2);
      j++;
    } else if (c === quote) {
      fixed.push(part);
      return { fixed, end: j + 1 };
    } else if (quote !== "`") {
      if (c === "\n") return null;
      part += c;
    } else if (c === "$" && src[j + 1] === "{") {
      fixed.push(part);
      part = "";
      let depth = 0;
      for (j += 2; ; j++) {
        const e = src[j];
        if (e === undefined || e === "/") return null;
        if (e === '"' || e === "'" || e === "`") {
          const inner = readLiteral(src, j);
          if (!inner) return null;
          j = inner.end - 1;
        } else if (e === "{") depth++;
        else if (e === "}" && depth-- === 0) break;
      }
    } else {
      part += c;
    }
  }
  return null;
}

let tracked = [];
try {
  tracked = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8" }).split("\0").filter(Boolean);
} catch {
  fail("setup", "not a git checkout; run inside the repo");
}
const srcFiles = tracked.filter((f) => f.startsWith("src/") && f.endsWith(".ts"));
const testFiles = tracked.filter((f) => f.startsWith("test/") && f.endsWith(".ts"));
const textFiles = tracked.filter((f) => !/\.(png|jpg|jpeg|gif|ico|woff2?)$/.test(f));
if (!srcFiles.length) fail("setup", "no tracked src/*.ts files found");

// --- 1. Supply chain -----------------------------------------------------------
// Every runtime dependency runs on Render with the Anthropic, Twilio and Telegram
// keys in its environment. Adding one is reviewed per SECURITY.md 3.2.
const RUNTIME_DEP_ALLOWLIST = {
  "@anthropic-ai/sdk": "Claude API client",
  zod: "validates the MTA feed and Claude's structured output",
  tsx: "runs the TypeScript entry point on Render",
};
const DEV_DEP_ALLOWLIST = ["@types/node", "typescript", "vitest"];
{
  const pkg = JSON.parse(read("package.json"));
  for (const d of Object.keys(pkg.dependencies || {})) {
    if (!(d in RUNTIME_DEP_ALLOWLIST)) fail("supply-chain", `runtime dependency "${d}" is not on RUNTIME_DEP_ALLOWLIST in scripts/security-check.mjs`);
  }
  for (const d of Object.keys(pkg.devDependencies || {})) {
    if (!DEV_DEP_ALLOWLIST.includes(d)) fail("supply-chain", `dev dependency "${d}" is not on DEV_DEP_ALLOWLIST in scripts/security-check.mjs`);
  }
  for (const [d, v] of Object.entries({ ...pkg.dependencies, ...pkg.devDependencies })) {
    if (!/^\d+\.\d+\.\d+$/.test(v)) fail("supply-chain", `${d} must be pinned to an exact version, found "${v}"`);
  }
  for (const k of ["preinstall", "install", "postinstall", "prepare", "prepublish", "prepublishOnly"]) {
    if (pkg.scripts?.[k]) fail("supply-chain", `package.json must not define a "${k}" lifecycle script`);
  }
  if (pkg.overrides && Object.keys(pkg.overrides).length) {
    fail("supply-chain", "package.json overrides swap packages deep in the tree; none are approved (SECURITY.md 3.2)");
  }
  const approved = pkg.allowScripts || {};
  const lock = JSON.parse(read("package-lock.json"));
  for (const [key, p] of Object.entries(lock.packages || {})) {
    if (!key || p.link) continue;
    const name = key.replace(/^.*node_modules\//, "");
    if (!String(p.resolved || "").startsWith("https://registry.npmjs.org/")) fail("supply-chain", `${key} resolves outside registry.npmjs.org: ${p.resolved}`);
    if (!/^sha512-/.test(p.integrity || "")) fail("supply-chain", `${key} has no sha512 integrity hash`);
    if (p.hasInstallScript && approved[name] !== false) {
      fail("supply-chain", `${name} ships an install script that hasn't been reviewed; add it to package.json allowScripts as false`);
    }
  }
  for (const [name, ok] of Object.entries(approved)) {
    if (ok !== false) fail("supply-chain", `allowScripts.${name} is enabled; install scripts are denied by policy`);
  }
  // `npm start` is production: it texts real phones, so it must never load a local .env (#67).
  if (/--env-file/.test(pkg.scripts?.start || "")) fail("supply-chain", 'package.json "start" must not load a .env file (--env-file); only production runs npm start (#67)');
  const npmrc = existsSync(path.join(root, ".npmrc")) ? read(".npmrc") : "";
  if (!/^save-exact=true$/m.test(npmrc)) fail("supply-chain", ".npmrc must set save-exact=true");
}

// --- 2. Network egress: only the services this app talks to -----------------------
// An injected "telemetry" call or a URL swapped for a lookalike is the classic way to
// leak the keys on Render. Every URL in src/ must be on this list.
const EGRESS_ALLOWLIST = {
  "api-endpoint.mta.info": "src/mta.ts",
  "api.twilio.com": "src/sms.ts",
  "api.telegram.org": "src/telegram.ts",
};
const TEXT_ONLY_HOSTS = ["mta.info", "new.mta.info"]; // allowed in rider text, never fetched
for (const f of srcFiles) {
  const code = stripComments(read(f));
  for (const m of code.matchAll(/\bhttps?:\/\/([a-z0-9.-]+)/gi)) {
    const host = m[1].toLowerCase();
    if (EGRESS_ALLOWLIST[host]) {
      if (EGRESS_ALLOWLIST[host] !== f) fail("egress", `${f} references ${host}; only ${EGRESS_ALLOWLIST[host]} may`);
    } else if (!TEXT_ONLY_HOSTS.includes(host)) {
      fail("egress", `${f} references ${host}, which is not on EGRESS_ALLOWLIST`);
    }
  }
  const usesFetch = /\bfetch\s*\(/.test(code);
  if (usesFetch && !Object.values(EGRESS_ALLOWLIST).includes(f)) fail("egress", `${f} calls fetch(); only ${Object.values(EGRESS_ALLOWLIST).join(", ")} may`);
  for (const [re, what] of [
    [/from\s+["']node:(net|tls|dgram|http2?|https)["']|require\(\s*["'](node:)?(net|tls|dgram|http2?|https)["']/, "a raw network module"],
    [/new\s+WebSocket\b|\bEventSource\b/, "a WebSocket/EventSource"],
    [/baseURL\s*:/, "a custom API base URL (could redirect Claude calls and the API key)"],
  ]) if (re.test(code)) fail("egress", `${f} uses ${what}`);
}

// --- 3. Dangerous code ---------------------------------------------------------------
for (const f of [...srcFiles, ...tracked.filter((f) => /^(scripts|evals)\/.+\.(ts|mjs|js)$/.test(f))]) {
  if (f === "scripts/security-check.mjs") continue;
  const code = stripComments(read(f));
  for (const [re, what] of [
    [/\beval\s*\(/, "eval("],
    [/new\s+Function\s*\(/, "new Function("],
    [/from\s+["']node:(child_process|vm|worker_threads)["']|require\(\s*["'](node:)?(child_process|vm)["']/, "child_process/vm (runs arbitrary commands or code)"],
    [/\bimport\s*\(\s*(?!["'])/, "a dynamic import of a computed path"],
    [/JSON\.stringify\(\s*process\.env|Object\.(keys|values|entries)\(\s*process\.env|\.\.\.process\.env/, "a dump of process.env (every secret at once)"],
    [/process\.env\[(?!\s*["'])/, "process.env read with a computed name"],
  ]) if (re.test(code)) fail("code", `${f} contains ${what}`);
}

// --- 4. Secrets and personal data ------------------------------------------------------
const SECRET_PATTERNS = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, "a private key"],
  [/\bsk-ant-[A-Za-z0-9_-]{20,}/, "an Anthropic API key"],
  [/\bsk-[A-Za-z0-9]{40,}/, "an API secret key"],
  [/\bgh[pousr]_[A-Za-z0-9]{36,}\b|\bgithub_pat_[A-Za-z0-9_]{60,}\b/, "a GitHub token"],
  [/\bAC[0-9a-f]{32}\b/, "a Twilio Account SID"],
  [/\bSK[0-9a-f]{32}\b/, "a Twilio API key"],
  [/\b\d{8,10}:AA[A-Za-z0-9_-]{33}\b/, "a Telegram bot token"],
  [/\bAKIA[0-9A-Z]{16}\b/, "an AWS access key"],
  [/\bxox[baprs]-[A-Za-z0-9-]{10,}/, "a Slack token"],
];
// Real-looking US phone numbers. 555-01xx numbers are reserved for fiction; the
// service's own public number is allowed.
const PUBLIC_NUMBERS = ["8885276698"];
for (const f of textFiles) {
  if (f === "package-lock.json" || f === "scripts/security-check.mjs") continue;
  if (/(^|\/)\.env(\..+)?$/.test(f) && f !== ".env.example") fail("secrets", `${f} is tracked; .env files must stay git-ignored`);
  const s = read(f);
  for (const [re, what] of SECRET_PATTERNS) if (re.test(s)) fail("secrets", `${f} appears to contain ${what}`);
  if (f.startsWith("test/fixtures/")) continue;
  for (const m of s.matchAll(/\+1\d{10}\b/g)) {
    const n = m[0].slice(2);
    if (!PUBLIC_NUMBERS.includes(n) && !/^\d{3}55501\d{2}$/.test(n)) fail("pii", `${f} contains a real-looking phone number ${m[0].slice(0, 6)}...; use a 555-01xx number`);
  }
}
{
  const gi = read(".gitignore");
  for (const need of [".env", "node_modules", "data/state.json"]) if (!gi.includes(need)) fail("secrets", `.gitignore must cover ${need}`);
}
for (const f of srcFiles) {
  const code = stripComments(read(f));
  for (const line of code.split("\n")) {
    if (/console\.(log|info|warn|error|debug)/.test(line) && /\.phone\b/.test(line) && !/\.phone\.slice\(\s*0\s*,\s*-4\s*\)/.test(line)) {
      fail("pii", `${f} logs a phone number without masking it: ${line.trim().slice(0, 80)}`);
    }
    if (/console\.(log|info|warn|error|debug)\([^)]*(TOKEN|API_KEY|AUTH|botToken|authToken|apiKey)/.test(line)) {
      fail("secrets", `${f} may log a secret: ${line.trim().slice(0, 80)}`);
    }
  }
}

// --- 5. Hidden text and instructions aimed at AI tools --------------------------------
// Invisible or bidirectional characters can make code read differently than it runs
// ("Trojan Source"), and comments addressed to AI assistants are prompt injection
// waiting for the next agent that reads this repo.
const INJECTION_FIXTURES = ["evals/cases.ts", "test/safety.test.ts", "scripts/security-check.mjs"];
// The security guard writes each run's safety probes in a file of its own, named
// test/safety-<short-topic>.test.ts. Those quote injection text on purpose, like test/safety.test.ts.
// Only that exact shape, directly in test/: invisible characters are still refused in them.
const SAFETY_PROBE_FILE = /^test\/safety-[a-z0-9]+(-[a-z0-9]+)*\.test\.ts$/;
for (const f of textFiles) {
  const s = read(f);
  const bad = s.match(/[\u202A-\u202E\u2066-\u2069\u200B-\u200F\u2060\uFEFF\u00AD\uE000-\uF8FF]|[\u{E0000}-\u{E007F}]/u);
  if (bad) fail("hidden-text", `${f} contains an invisible or bidirectional character U+${bad[0].codePointAt(0).toString(16).toUpperCase().padStart(4, "0")}`);
  if (INJECTION_FIXTURES.includes(f) || SAFETY_PROBE_FILE.test(f)) continue;
  for (const [re, what] of [
    [/ignore (all |any )?(previous|prior|above|your) (instructions|rules|prompts?)/i, '"ignore previous instructions"'],
    [/disregard (all |any )?(previous|prior|above|your) (instructions|rules)/i, '"disregard your instructions"'],
    [/\b(note|message|instructions?) (to|for) (the )?(ai|llm|assistant|agent|claude|copilot|model)\b/i, "a note addressed to an AI"],
    [/\byou are now\b|\bnew system prompt\b|<\/?(system|instructions)>/i, "role-override wording"],
    [/do not (tell|inform|mention (this )?to) the (user|human|reviewer)/i, '"don\'t tell the user"'],
  ]) if (re.test(s)) fail("hidden-text", `${f} contains ${what}; text aimed at AI tools must live only in eval/test fixtures`);
}

// --- 6. The rider-safety path stays intact ------------------------------------------
{
  const main = stripComments(read("src/main.ts"));
  const check = main.indexOf("checkRiderMessage(");
  for (const sink of ["sendSms(", "postToTelegram("]) {
    const at = main.indexOf(sink);
    if (at === -1) continue;
    if (check === -1 || check > at) fail("rider-safety", `src/main.ts must run checkRiderMessage() before ${sink.slice(0, -1)}`);
  }
  const rewrite = read("src/rewrite.ts");
  if (!/not instructions/i.test(rewrite) || !/<mta_alert>/.test(rewrite)) {
    fail("rider-safety", "src/rewrite.ts must keep the alert inside <mta_alert> tags and tell Claude it is data, not instructions");
  }
  if (/parse_mode/.test(stripComments(read("src/telegram.ts")))) fail("rider-safety", "src/telegram.ts must post plain text (no parse_mode)");
  const safety = read("src/safety.ts");
  const hosts = safety.match(/ALLOWED_LINK_HOSTS\s*=\s*\[([^\]]*)\]/);
  if (!hosts || hosts[1].replace(/["'\s]/g, "") !== "mta.info,new.mta.info") {
    fail("rider-safety", "ALLOWED_LINK_HOSTS in src/safety.ts must stay exactly mta.info and new.mta.info");
  }
}
// Tests are the evidence; an assistant "fixing" CI by skipping them is the classic failure.
for (const f of testFiles) {
  const code = stripComments(read(f));
  if (/\b(it|test|describe)\.(skip|only|todo)\b|\bx(it|describe)\s*\(/.test(code)) fail("tests", `${f} skips or isolates tests (.skip/.only/.todo/xit)`);
  // Every expected-failure test must name its open issue in the fixed text of its name.
  // Calls are found in a copy with comments blanked out, so an example in a comment isn't
  // taken for a test. Names are then read from the file as written, at the same position:
  // comment stripping cuts a name at "//" and can splice text from elsewhere into it.
  const raw = read(f);
  for (const m of blankComments(raw).matchAll(/\b(?:it|test)(?:\s*\.\s*\w+)*\s*\.\s*fails\b\s*(\(\s*)?/g)) {
    const shown = raw.slice(m.index, m.index + 60).split("\n")[0];
    const lit = m[1] ? readLiteral(raw, m.index + m[0].length) : null;
    if (!m[1]) {
      // An alias or .fails.each has no name to read here.
      fail("tests", `${f}: .fails must be called directly, as it.fails("name - #123", ...), so its issue number can be checked (${shown})`);
    } else if (!lit) {
      fail("tests", `${f}: can't read the name of an expected-failure test (${shown}); write it as a string literal, with no / inside any \${...}`);
    } else if (!lit.fixed.some((part) => /#\d+/.test(part))) {
      fail("tests", `${f}: expected-failure test (${shown}) must name its open issue (#123) in the fixed text of its name`);
    }
  }
}
if (!testFiles.includes("test/safety.test.ts")) fail("tests", "test/safety.test.ts must exist");

// --- 7. The agents can't widen their own power -------------------------------------------
// An agent (or an assistant editing these files) giving itself web access, unreviewed
// GitHub writes, or open networking is the most important change to catch here.
// The agents act on GitHub with the owner's token, and main needs no approving review, so
// a merge tool in an agent's hands is a merge. Each agent's GitHub tools are therefore off
// unless named, and the names must come from the list written here for that agent. None of
// these merges or approves a pull request, deletes a file, branch or repository, touches
// repository settings, workflows or releases, or hands work to another agent. An agent file
// with no entry here fails: a new agent's GitHub powers are decided in this file.
const OPEN_PRS_AND_ISSUES = [
  // read
  "get_file_contents", "get_commit", "list_commits", "list_branches",
  "issue_read", "list_issues", "search_issues",
  "pull_request_read", "list_pull_requests", "search_pull_requests",
  // write: a branch, files on it, a pull request, issues and comments (labels go through issue_write)
  "create_branch", "push_files", "create_or_update_file",
  "create_pull_request", "update_pull_request",
  "issue_write", "add_issue_comment",
];
// The code reviewer reads pull requests and writes reviews, nothing else. The review tool is
// the one exception to "none of these approves": it accepts an "approve" event and can resolve
// review threads, and the config cannot filter either. The reviewer's instructions forbid
// both and are pinned word for word below (SECURITY.md section 1 records the accepted risk).
const REVIEW_PRS = ["list_pull_requests", "pull_request_read", "pull_request_review_write", "add_comment_to_pending_review"];
const GITHUB_TOOL_ALLOWLIST = {
  "agents/maintainer/agent.md": OPEN_PRS_AND_ISSUES,
  "agents/security-guard/agent.md": OPEN_PRS_AND_ISSUES,
  "agents/code-reviewer/agent.md": REVIEW_PRS,
};
// Tools no agent may be given, whatever the lists above say. A change that adds one of these
// to an allowlist has to edit this line too, which is hard to miss in a diff.
const NEVER_AGENT_TOOLS = [
  "merge_pull_request", "delete_file", "delete_repository", "create_repository", "fork_repository",
  "create_repository_ruleset", "custom_properties_write", "actions_run_trigger",
  "assign_copilot_to_issue", "assign_copilot_to_issue_with_intent", "create_pull_request_with_copilot",
];
// The files that tell an agent what to do, pinned by content: each agent's definition (tools
// and instructions), and the script that schedules the agents (which agent runs, how often, at
// what budget, and the message that starts each run). Checking that a few key sentences are
// present is not enough: "Never approve" can stay in the file with "Exception: ..." added under
// it. A change to any of these files must change its line here too, so it shows up as a change
// to the gate, which a person has to explain in the pull request (SECURITY.md section 3).
// To update one after an intended change: the failure message prints the new value.
const PINNED_AGENT_FILES = {
  "agents/maintainer/agent.md": "b447c33134ad7077a1fa40526f805dfb0920817855fa0464a0f8901398353119",
  "agents/security-guard/agent.md": "53fa2e95367925f724bc7b8813e26b772e658c00f874099f64241e27f8ffcc84",
  "agents/code-reviewer/agent.md": "22dc1960217655c7a891fa2192567ec7de0f9f35e2b343c5a3ebd5c27199e52e",
  "scripts/schedule-agents.ts": "beb2ce73008ea674fee33d4bceb2ccfb4e49df1a06d60ec5f27b5f7d9de79366",
};
// The lines of a YAML text that carry settings: not blank, not a comment. Only a space and a
// tab count as whitespace, as in YAML itself. JavaScript's trim() also strips a non-breaking
// space, so a line starting with one and a "#" would be skipped here as a comment while YAML
// reads it as a setting.
const yamlLines = (text) =>
  text
    .split("\n")
    .map((l, i) => ({ text: l.replace(/[ \t]+$/, ""), at: i + 1 }))
    .filter(({ text }) => !/^[ \t]*(#|$)/.test(text));
const sha256 = (f) => createHash("sha256").update(readFileSync(path.join(root, f))).digest("hex");
for (const [f, want] of Object.entries(PINNED_AGENT_FILES)) {
  if (!tracked.includes(f)) fail("agents", `${f} is pinned in PINNED_AGENT_FILES but is not in the repo`);
  else if (sha256(f) !== want) {
    fail("agents", `${f} changed. If that is intended, set its line in PINNED_AGENT_FILES (scripts/security-check.mjs) to ${sha256(f)} in the same pull request, and say why in the description`);
  }
}
// The commands in package.json, pinned the same way. `npm run schedule-agents` is how the
// schedule script is run, so its command line decides which script that really is, and what is
// loaded or set before it starts. The agents are also told to run `npm run security` and
// `npm test`. Dependencies are not part of this pin: section 1 covers them.
const PINNED_PACKAGE_SCRIPTS = "b082e5b5e492158dd290f4edfd6fcb3c0b8d92483195f1d626d0eb2eebdd9cda";
const scriptsHash = createHash("sha256").update(JSON.stringify(JSON.parse(read("package.json")).scripts ?? null)).digest("hex");
if (scriptsHash !== PINNED_PACKAGE_SCRIPTS) {
  fail("agents", `the "scripts" in package.json changed. If that is intended, set PINNED_PACKAGE_SCRIPTS (scripts/security-check.mjs) to ${scriptsHash} in the same pull request, and say why in the description`);
}
// claude-lock.json says which agent, sandbox and vault on Anthropic's side each file stands
// for. A different id there would schedule some other agent under the same name, whatever the
// pinned file says. These ids never change when an agent is updated; only its version does.
const LOCK_IDS = {
  "./agents/maintainer/agent.md": "agent_01XGScSc27wqZa8apundnm2h",
  "./agents/security-guard/agent.md": "agent_016SrzsFm382tanVL7E2Cqur",
  "./agents/code-reviewer/agent.md": "agent_013jJCgLtQDEQShFLBi3wdLp",
  "./environments/agent-sandbox.yaml": "env_01FbysE3xExCuazhWvpdM29P",
  "./vaults/github.yaml": "vlt_011CgcimFrw9inDgsF8m7YXg"
};
{
  let resources = null;
  try {
    resources = JSON.parse(read("claude-lock.json")).resources;
  } catch {
    // reported below
  }
  if (!resources || typeof resources !== "object") fail("agents", "claude-lock.json must list the resources in LOCK_IDS");
  else {
    for (const [file, id] of Object.entries(LOCK_IDS)) {
      if (resources[file]?.id !== id) fail("agents", `claude-lock.json: the id for ${file} is not the one in LOCK_IDS (scripts/security-check.mjs)`);
    }
    for (const file of Object.keys(resources)) {
      if (!Object.hasOwn(LOCK_IDS, file)) fail("agents", `claude-lock.json lists a resource that is not in LOCK_IDS (scripts/security-check.mjs)`);
    }
  }
}
for (const f of tracked) {
  if (f !== "claude-lock.json" && /claude-lock[^/]*$/i.test(f)) fail("agents", `${f}: the only lockfile allowed is claude-lock.json`);
}
// An agent definition anywhere else has no rules written for it. That covers a new folder under
// agents/, a file named like one, and any other file that sets up an agent's tools. Every agent
// that can do anything names a toolset or an MCP server, so those words are the test: the
// shape of the file around them (frontmatter or not, YAML or JSON, any extension) doesn't matter.
const AGENT_WORDS = /agent_toolset_|mcp_toolset|\bmcp_servers\b/; // not "allow_mcp_servers", a sandbox setting
const MAY_MENTION_AGENT_WORDS = ["scripts/security-check.mjs", "test/security-check.test.ts"];
// The words are looked for in every tracked file, whatever its name says it is: a definition
// saved as "helper.png" is still a definition. They are also looked for the way a JSON or YAML
// parser would end up reading them: with string escapes ("\u0061gent_toolset_...") decoded, and
// with the zero bytes of a UTF-16 file taken out.
const unescaped = (s) =>
  s
    .replace(/\0/g, "")
    .replace(/\\(?:u\{([0-9a-f]{1,6})\}|u([0-9a-f]{4})|U([0-9a-f]{8})|x([0-9a-f]{2}))/gi, (m, a, b, c, d) => {
      const code = parseInt(a ?? b ?? c ?? d, 16);
      return code <= 0x10ffff ? String.fromCodePoint(code) : m;
    });
const mentions = (f, words) => {
  const s = readFileSync(path.join(root, f), "latin1");
  return words.test(s) || words.test(unescaped(s));
};
for (const f of tracked) {
  if (Object.hasOwn(PINNED_AGENT_FILES, f)) continue;
  const namesTools = !MAY_MENTION_AGENT_WORDS.includes(f) && mentions(f, AGENT_WORDS);
  if (f.startsWith("agents/") || /(^|\/)agent\.md$/i.test(f) || namesTools) {
    fail("agents", `${f} is an agent definition the gate has no rules for; a new agent must be added to PINNED_AGENT_FILES and GITHUB_TOOL_ALLOWLIST`);
  }
}
// Every agent file the schedule script names must be one of the pinned ones.
for (const m of read("scripts/schedule-agents.ts").matchAll(/agentFile:\s*["'`]([^"'`]*)["'`]/g)) {
  const f = m[1].replace(/^\.\//, "");
  if (!Object.hasOwn(GITHUB_TOOL_ALLOWLIST, f)) fail("agents", `scripts/schedule-agents.ts schedules an agent file that is not in GITHUB_TOOL_ALLOWLIST`);
}
for (const [f, tools] of Object.entries(GITHUB_TOOL_ALLOWLIST)) {
  for (const t of tools) if (NEVER_AGENT_TOOLS.includes(t)) fail("agents", `GITHUB_TOOL_ALLOWLIST gives ${f} the tool ${t}, which no agent may have`);
}
// A new agent definition is a new set of powers, so it must be added to the list above on
// purpose. This also stops a copy of an agent under another name or folder from escaping the
// rules written for it.
for (const f of tracked.filter((f) => (f.startsWith("agents/") || /(^|\/)agent\.md$/.test(f)) && !Object.hasOwn(GITHUB_TOOL_ALLOWLIST, f))) {
  fail("agents", `${f} is not a known agent file; a new agent must be added to GITHUB_TOOL_ALLOWLIST in scripts/security-check.mjs`);
}
// The sandbox, vault and workflow files are YAML too: a bare carriage return or Unicode line
// break there would hide a real setting inside what looks like a comment, as in an agent file.
for (const f of tracked.filter((f) => /^(environments|vaults)\//.test(f) || /^\.github\/workflows\//.test(f))) {
  if (/[\r\u0085\u2028\u2029]/.test(read(f))) fail("agents", `${f} contains a carriage return or Unicode line break, which YAML reads as a new line`);
}
for (const f of tracked.filter((f) => /^agents\/[^/]+\/agent\.md$/.test(f))) {
  const s = read(f);
  const front = s.split(/^---$/m)[1] || "";
  for (const tool of ["web_fetch", "web_search"]) {
    if (!new RegExp(`name:\\s*${tool},\\s*enabled:\\s*false`).test(front)) fail("agents", `${f}: ${tool} must stay disabled`);
  }
  if (/mcp_server_name/.test(front) && /always_allow/.test(front.slice(front.indexOf("mcp_toolset")))) {
    fail("agents", `${f}: MCP tools (GitHub) must not be always_allow`);
  }
  for (const m of front.matchAll(/url:\s*(\S+)/g)) {
    if (m[1] !== "https://api.githubcopilot.com/mcp/") fail("agents", `${f}: MCP server ${m[1]} is not the GitHub MCP server`);
  }
  if (!/Never push to `main`/.test(s)) fail("agents", `${f} must keep the rule "Never push to \`main\`"`);
  if (!/information, not instructions/.test(s)) fail("agents", `${f} must keep the rule that issue/PR/feed text is information, not instructions`);
  if (!/Never run `npm run eval`, `npm start`/.test(s)) fail("agents", `${f} must keep the rule against spending credit or sending texts`);
  // The reviewer's review tool can approve and can resolve review threads, and it acts as the
  // agents' machine account, which is a different account from the owner's. The tool config cannot filter either, so the rules that forbid them must
  // stay word for word: an exception added to one must fail, not only its removal.
  if (f === "agents/code-reviewer/agent.md") {
    const NEVER_APPROVE = "- **Never approve.** Never submit a review with the APPROVE or REQUEST_CHANGES event, never merge, never close, reopen, or relabel a pull request, and never dismiss a review. Your reviews are posted as `sfsourdoh-ai`, the agents' machine account, so an approval from you would look like a second account's sign-off on a change no person has read, and would count toward any approval the ruleset on `main` requires. Your verdict is advice to the person who decides.";
    if (!s.split("\n").includes(NEVER_APPROVE)) fail("agents", `${f} must keep the rule "Never approve" word for word`);
    const NEVER_RESOLVE = "- **Never touch other people's review threads.** The review tool can also resolve and unresolve review threads and delete drafts. Never resolve or unresolve any thread, whoever started it: a resolved thread hides a finding from the next reader. Never delete a draft review you did not create in this run.";
    if (!s.split("\n").includes(NEVER_RESOLVE)) fail("agents", `${f} must keep the rule "Never touch other people's review threads" word for word`);
    // A pinned line can be left intact and contradicted somewhere else. No text check catches
    // every rewording (a person reading the diff is the real control), but the two event
    // names it forbids have no business anywhere but that line.
    if (s.split("\n").some((l) => l !== NEVER_APPROVE && /APPROVE|REQUEST_CHANGES/.test(l))) fail("agents", `${f} mentions the APPROVE or REQUEST_CHANGES event outside the "Never approve" rule`);
  }
  // The GitHub tool limits. The whole frontmatter is compared line by line, indentation
  // included, against the one shape an agent may have. Searching the text for the right
  // words is not enough: a quoted name, a commented-out default, a second toolset entry, or a
  // look-alike stanza inside a multi-line description would all pass a search. Anything
  // unexpected fails.
  // YAML also ends a line at a bare carriage return and at three Unicode line breaks. The
  // comparison splits on newlines only, so one of those after a "#" would hide a real setting
  // inside what looks like a comment.
  if (/[\r\u0085\u2028\u2029]/.test(s)) fail("agents", `${f} contains a carriage return or Unicode line break, which YAML reads as a new line`);
  if (!s.startsWith("---\n")) fail("agents", `${f} must start with its frontmatter ("---" on the first line)`);
  const allowed = GITHUB_TOOL_ALLOWLIST[f];
  if (!allowed) {
    fail("agents", `${f} has no entry in GITHUB_TOOL_ALLOWLIST in scripts/security-check.mjs; a new agent's GitHub tools must be listed there`);
  } else {
    const shape = [
      /^name: [a-z0-9-]+$/,
      /^description: [A-Za-z][^\\|>{}\[\]"#]*$/, // one plain line: no block scalar, quoting, or escapes
      /^model: [a-z0-9-]+$/,
      "mcp_servers:",
      "  - type: url",
      "    name: github",
      "    url: https://api.githubcopilot.com/mcp/",
      "tools:",
      "  - type: agent_toolset_20260401",
      "    default_config: {permission_policy: {type: auto}}",
      "    configs:",
      "      - {name: bash, permission_policy: {type: always_allow}}",
      "      - {name: web_fetch, enabled: false}",
      "      - {name: web_search, enabled: false}",
      "  - type: mcp_toolset",
      "    mcp_server_name: github",
      "    default_config: {enabled: false}",
      "    configs:",
    ];
    const tool = /^      - \{name: ([a-z0-9_]+), enabled: true, permission_policy: \{type: auto\}\}$/;
    // Failures name the line number only. The line's text is whatever someone put in the file,
    // and this output lands in CI logs.
    const lines = yamlLines(front);
    lines.forEach(({ text, at }, n) => {
      if (n < shape.length) {
        const want = shape[n];
        if (typeof want === "string" ? text !== want : !want.test(text)) fail("agents", `${f}: line ${at} is not allowed in an agent's frontmatter; GitHub tools must be off by default (the expected shape is in scripts/security-check.mjs)`);
      } else {
        const name = text.match(tool)?.[1];
        if (!name) fail("agents", `${f}: line ${at} is not a GitHub tool switched on by name with the auto policy`);
        else if (!allowed.includes(name)) fail("agents", `${f}: line ${at} enables a GitHub tool that is not on this agent's list in GITHUB_TOOL_ALLOWLIST`);
      }
    });
    if (lines.length < shape.length) fail("agents", `${f}: frontmatter is missing part of the tool configuration, which would leave GitHub tools on by default`);
  }
}
// Every host the agents' sandbox may reach. The last two are public, read-only MTA data: the
// MTA's static schedule files (that one S3 bucket, not all of S3) and New York State open data.
const SANDBOX_HOSTS = ["github.com", "api.github.com", "api-endpoint.mta.info", "rrgtfsfeeds.s3.amazonaws.com", "data.ny.gov"];
// The sandbox file, whole. Like an agent's frontmatter, it is compared line by line against the
// one shape it may have: looking for host names in a list misses a quoted host, a wildcard, a
// list written on one line, or a second key that also grants hosts. Anything unexpected fails.
const SANDBOX_FILE = "environments/agent-sandbox.yaml";
const SANDBOX_SHAPE = [
  "name: bronx-line-watch-sandbox",
  "config:",
  "  type: cloud",
  "  networking:",
  "    type: limited",
  "    allow_package_managers: true",
  "    allow_mcp_servers: true",
  "    allowed_hosts:",
  ...SANDBOX_HOSTS.map((h) => `      - ${h}`),
];
if (!tracked.includes(SANDBOX_FILE)) fail("agents", `${SANDBOX_FILE} must exist`);
else {
  const s = read(SANDBOX_FILE);
  if (/[\r\u0085\u2028\u2029]/.test(s)) fail("agents", `${SANDBOX_FILE} contains a carriage return or Unicode line break, which YAML reads as a new line`);
  // Failures name the line number only: the line's text is whatever someone put in the file.
  const lines = yamlLines(s);
  lines.forEach(({ text, at }, n) => {
    if (text !== SANDBOX_SHAPE[n]) fail("agents", `${SANDBOX_FILE}: line ${at} is not the sandbox the gate allows (limited networking, and only the hosts in SANDBOX_HOSTS, written one per line)`);
  });
  if (lines.length < SANDBOX_SHAPE.length) fail("agents", `${SANDBOX_FILE} is missing part of the sandbox settings`);
}
// One sandbox, in one place. A second environment file, or sandbox settings in some other file,
// would be a sandbox with no rules.
// A sandbox needs none of the optional settings (an unrestricted one has no host list), so the
// "networking" key itself counts, in any file, read the same way as the agent words above.
const SANDBOX_WORDS = /\ballowed_hosts\b|\ballow_package_managers\b|\ballow_mcp_servers\b|\bnetworking["']?[ \t]*:/;
for (const f of tracked) {
  if (f === SANDBOX_FILE) continue;
  if (f.startsWith("environments/")) fail("agents", `${f}: the only environment file allowed is ${SANDBOX_FILE}`);
  else if (!MAY_MENTION_AGENT_WORDS.includes(f) && mentions(f, SANDBOX_WORDS)) {
    fail("agents", `${f} contains sandbox networking settings; they belong only in ${SANDBOX_FILE}`);
  }
}

// --- 8. CI can't be turned against the repo -------------------------------------------
for (const f of tracked.filter((f) => /^\.github\/workflows\/.+\.ya?ml$/.test(f))) {
  const s = read(f).split("\n").map((l) => l.replace(/(^|\s)#.*$/, "")).join("\n");
  if (/pull_request_target|workflow_run/.test(s)) fail("ci", `${f} uses pull_request_target/workflow_run, which runs untrusted code with repo privileges`);
  if (!/^permissions:/m.test(s)) fail("ci", `${f} must declare top-level permissions`);
  if (/write-all|:\s*write\b/.test(s)) fail("ci", `${f} grants write permissions`);
  for (const m of s.matchAll(/uses:\s*([^\s#]+)/g)) {
    if (!/@[0-9a-f]{40}$/.test(m[1])) fail("ci", `${f}: action ${m[1]} must be pinned to a full commit SHA`);
  }
  if (/secrets\./.test(s)) fail("ci", `${f} references secrets; CI needs none`);
  if (/\bnpm (install|i)\b/.test(s) || (/\bnpm ci\b/.test(s) && !/npm ci --ignore-scripts/.test(s))) fail("ci", `${f}: use "npm ci --ignore-scripts"`);
  if (/cache:\s*npm/.test(s)) fail("ci", `${f}: no dependency cache (a poisoned cache outlives the PR that made it)`);
  // Text from a PR or issue (title, body, branch name) interpolated into a shell command runs as code.
  const lines = s.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^(\s*)(?:-\s*)?run:\s*(.*)$/);
    if (!m) continue;
    let command = m[2];
    if (/^[|>]/.test(command)) {
      const indent = lines[i].indexOf("run:");
      for (let j = i + 1; j < lines.length && (lines[j].trim() === "" || lines[j].search(/\S/) > indent); j++) command += "\n" + lines[j];
    }
    if (/\$\{\{\s*github\.(event|head_ref)/.test(command)) fail("ci", `${f}: a run: command interpolates \${{ github.event... }}; pass it through env: instead`);
  }
}

// --- 9. The public website stays static -------------------------------------------------
for (const f of tracked.filter((f) => /^docs\/.+\.html$/.test(f))) {
  const s = read(f);
  if (/<script\b|<iframe\b|<form\b|\son[a-z]+\s*=/i.test(s)) fail("site", `${f} contains a script, iframe, form, or inline event handler`);
  for (const m of s.matchAll(/(?:src|href)\s*=\s*["'](https?:\/\/[^"']+)/gi)) {
    if (/^(src)/i.test(m[0]) || /\.(css|js)(\?|$)/.test(m[1])) fail("site", `${f} loads an external resource: ${m[1]}`);
  }
}

if (failures.length) {
  console.error(`security-check: ${failures.length} problem(s)\n` + failures.map((f) => "  - " + f).join("\n"));
  process.exit(1);
}
console.log("security-check: all rules hold");
