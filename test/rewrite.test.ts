import { readFileSync } from "node:fs";
import type Anthropic from "@anthropic-ai/sdk";
import { describe, expect, it, vi } from "vitest";
import { alertPrompt, ignoredRewriteSettings, rewriteAlert, rewriteOptionsFromEnv, SYSTEM_PROMPT } from "../src/rewrite.js";
import { checkRiderMessage, MAX_SEGMENTS } from "../src/safety.js";
import { smsSegments } from "../src/sms.js";
import { makeAlert } from "./helpers.js";

function fakeClient(response: object) {
  const parse = vi.fn().mockResolvedValue(response);
  return { client: { beta: { messages: { parse } } } as unknown as Anthropic, parse };
}

describe("rewriteAlert", () => {
  it("wraps the alert in tags so Claude treats it as data", () => {
    expect(alertPrompt(makeAlert())).toMatch(/^<mta_alert>[\s\S]*<\/mta_alert>$/);
  });

  it("asks for short texts so each one fits in one or two SMS segments (#18)", () => {
    expect(SYSTEM_PROMPT).toContain("English at most 150 characters");
    expect(SYSTEM_PROMPT).toContain("Spanish at most 130 characters");
    expect(SYSTEM_PROMPT).not.toContain("280");
  });

  it("lets multi-alternative alerts run longer rather than drop rider options, within the SMS segment cap (#18)", () => {
    expect(SYSTEM_PROMPT).toContain("Never drop an alternative, direction, or station");
    // 300 GSM-7 chars = 2-3 segments ([ and ] count double); 200 UCS-2 chars = 3 segments (67 each). Both fit the safety cap of 4.
    expect(SYSTEM_PROMPT).toContain("up to 300 characters in English and 200 in Spanish");
  });

  it("keeps Spanish accents even though they cost more SMS segments (#18)", () => {
    expect(SYSTEM_PROMPT).toContain("Keep accents and Spanish punctuation");
    expect(SYSTEM_PROMPT).toContain("never accents");
    expect(SYSTEM_PROMPT).not.toContain("accents make each text cost more");
  });

  it("the eval rubric grades length against the most the prompt allows (#18)", () => {
    const rubric = readFileSync(new URL("../evals/rubric.md", import.meta.url), "utf8");
    expect(rubric).toContain("English 300 characters or fewer, Spanish 200 or fewer");
    expect(rubric).not.toContain("280");
  });

  it("returns the parsed message", async () => {
    const msg = { en: "[4] delayed.", es: "[4] con retrasos." };
    const { client, parse } = fakeClient({ stop_reason: "end_turn", parsed_output: msg });
    expect(await rewriteAlert(client, makeAlert())).toEqual(msg);
    const params = parse.mock.calls[0]![0];
    expect(params.model).toBe("claude-opus-5-5");
    expect(params.fallbacks).toBe("default");
  });

  it("asks Claude for exactly the two-field en/es schema", async () => {
    // The SDK turns our zod schema into the JSON schema Claude must follow. Pin it, so an SDK
    // upgrade that changes what Claude is asked for shows up here instead of only in production.
    // (@anthropic-ai/sdk before 1.9.0 also sent a junk description: '{$schema: "https://..."}'.)
    const { client, parse } = fakeClient({ stop_reason: "end_turn", parsed_output: { en: "x", es: "x" } });
    await rewriteAlert(client, makeAlert());
    const format = parse.mock.calls[0]![0].output_config.format;
    expect(format.type).toBe("json_schema");
    expect(format.schema).toEqual({
      type: "object",
      properties: {
        en: { type: "string", description: "Plain-English text message for riders" },
        es: { type: "string", description: "The same message in natural New York Spanish" },
      },
      additionalProperties: false,
      required: ["en", "es"],
    });
  });

  // A detour text the prompt allows (up to 300 English characters). Review on PR #50 found that
  // one curly apostrophe made this UCS-2, 5 segments, so the whole alert was blocked.
  const longDetour =
    "[4] Woodlawn-bound trains skip 170 St, Mt Eden Av and 176 St days and evenings for track work. " +
    "To get there, ride to Burnside Av and take a Manhattan-bound [4] back. Leaving from there, " +
    "take the [4] to 167 St and switch to a Woodlawn-bound [4]. Trains run every 16 min. It\u2019s the Bx32 too.";

  it("a long English detour text with a curly apostrophe still gets through the safety check (#18)", async () => {
    expect(longDetour.length).toBeLessThanOrEqual(300);
    // Without the fix this is the reviewer's counterexample: blocked as 5 UCS-2 segments.
    expect(smsSegments(longDetour)).toEqual({ encoding: "UCS-2", segments: 5 });

    const { client } = fakeClient({
      stop_reason: "end_turn",
      parsed_output: { en: longDetour, es: "[4] Hay cambios en el servicio." },
    });
    const msg = await rewriteAlert(client, makeAlert());
    expect(msg!.en).toBe(longDetour.replace("\u2019", "'"));
    expect(smsSegments(msg!.en).encoding).toBe("GSM-7");
    expect(checkRiderMessage(msg!, makeAlert())).toEqual([]);
  });

  it("a 300-character plain English text, the most the prompt allows, passes the safety check (#18)", () => {
    const en = longDetour.replace("\u2019", "'").padEnd(300, ".");
    expect(en.length).toBe(300);
    // Each [ and ] counts as two GSM-7 characters, so this is 3 segments, not 2: still under the cap.
    expect(smsSegments(en)).toEqual({ encoding: "GSM-7", segments: 3 });
    expect(smsSegments(en).segments).toBeLessThanOrEqual(MAX_SEGMENTS);
    expect(checkRiderMessage({ en, es: "[4] Hay cambios en el servicio." }, makeAlert())).toEqual([]);
  });

  it("returns null when Claude declines", async () => {
    const { client } = fakeClient({ stop_reason: "refusal", parsed_output: null });
    expect(await rewriteAlert(client, makeAlert())).toBeNull();
  });
});

describe("rewriteOptionsFromEnv", () => {
  it("defaults to Opus at low effort", () => {
    expect(rewriteOptionsFromEnv({})).toEqual({ model: "claude-opus-5-5", effort: "low" });
  });

  it("reads BLW_CLAUDE_MODEL and BLW_CLAUDE_EFFORT", () => {
    expect(rewriteOptionsFromEnv({ BLW_CLAUDE_MODEL: "claude-sonnet-5-5", BLW_CLAUDE_EFFORT: "medium" })).toEqual({
      model: "claude-sonnet-5-5",
      effort: "medium",
    });
  });

  it("rejects an unknown effort instead of silently using it", () => {
    expect(() => rewriteOptionsFromEnv({ BLW_CLAUDE_EFFORT: "turbo" })).toThrow(/BLW_CLAUDE_EFFORT/);
  });

  // Claude Code sets its own CLAUDE_EFFORT; the app must not pick it up (#70).
  it("warns about an old name that is set without its new one, so a service doesn't quietly fall back to the default", () => {
    expect(ignoredRewriteSettings({})).toEqual([]);
    expect(ignoredRewriteSettings({ BLW_CLAUDE_MODEL: "claude-sonnet-5-5", BLW_CLAUDE_EFFORT: "medium" })).toEqual([]);
    expect(ignoredRewriteSettings({ CLAUDE_MODEL: "claude-sonnet-5-5", CLAUDE_EFFORT: "medium" })).toEqual([
      expect.stringMatching(/^CLAUDE_MODEL is set but no longer read: set BLW_CLAUDE_MODEL/),
      expect.stringMatching(/^CLAUDE_EFFORT is set but no longer read: set BLW_CLAUDE_EFFORT/),
    ]);
    // Claude Code sets CLAUDE_EFFORT in its own sessions: no warning once the app's own name is set.
    expect(ignoredRewriteSettings({ CLAUDE_EFFORT: "max", BLW_CLAUDE_EFFORT: "low" })).toEqual([]);
  });

  it("ignores the old CLAUDE_MODEL / CLAUDE_EFFORT names", () => {
    expect(rewriteOptionsFromEnv({ CLAUDE_MODEL: "claude-sonnet-5-5", CLAUDE_EFFORT: "max" })).toEqual({
      model: "claude-opus-5-5",
      effort: "low",
    });
  });
});
