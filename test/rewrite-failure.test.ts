import Anthropic from "@anthropic-ai/sdk";
import { describe, expect, it } from "vitest";
import { RiderMessage, rewriteFailureKind } from "../src/rewrite.js";
import { parseBetaMessage } from "@anthropic-ai/sdk/lib/beta-parser";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";

describe("rewriteFailureKind (#65)", () => {
  it("treats a failed request as an API failure", () => {
    expect(rewriteFailureKind(new Anthropic.APIConnectionError({ message: "socket hang up" }))).toBe("api");
    expect(rewriteFailureKind(Anthropic.APIError.generate(529, undefined, "overloaded", new Headers()))).toBe("api");
    expect(rewriteFailureKind(Anthropic.APIError.generate(429, undefined, "rate limited", new Headers()))).toBe("api");
  });

  it("treats the SDK's error for JSON cut off by max_tokens as unusable output", () => {
    const params = { output_config: { format: betaZodOutputFormat(RiderMessage) } };
    const cutOff = { content: [{ type: "text", text: '{"en": "[4] trains are' }], stop_reason: "max_tokens" };
    let thrown: unknown;
    try {
      parseBetaMessage(cutOff as never, params as never, { logger: console } as never);
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(Anthropic.AnthropicError);
    expect(rewriteFailureKind(thrown)).toBe("output");
  });

  // The SDK wraps only failures before the response headers in APIConnectionError. A connection
  // that drops while the answer is read arrives as a plain error. Calling that "output" would
  // give a real alert up after three network blips.
  it.each([
    ["a connection dropped while the answer was read", new TypeError("terminated")],
    ["an answer cut short on the wire", new SyntaxError("Unexpected end of JSON input")],
    ["a request that timed out", Object.assign(new Error("This operation was aborted"), { name: "AbortError" })],
    ["something thrown that is not an error", "boom"],
  ])("treats %s as a failed call, so the alert is not given up", (_what, err) => {
    expect(rewriteFailureKind(err)).toBe("api");
  });
});
