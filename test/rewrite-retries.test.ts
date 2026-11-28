// Failed rewrites (#65): an alert Claude can't rewrite is tried again later, further apart each
// time, and not forever. These drive the same functions tick() does, poll by poll.
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Alert } from "../src/mta.js";
import {
  MAX_OUTPUT_ATTEMPTS,
  RETRY_MAX_SECONDS,
  afterRewriteFailure,
  clearRewriteFailures,
  loadState,
  planAnnouncements,
  primed,
  retryDelaySeconds,
  saveState,
  without,
  type RewriteFailure,
  type State,
} from "../src/state.js";
import { makeAlert } from "./helpers.js";

const MIN = 60;
const HOUR = 60 * MIN;
const T0 = 1_000_000;
const a = makeAlert({ id: "a" });

/**
 * Poll once a minute for `minutes`, with `rewrite` deciding how each try ends ("sent" = it
 * worked). Returns the minute of every try, and the state after the last poll.
 */
function watch(
  alerts: (minute: number) => Alert[],
  minutes: number,
  rewrite: (alert: Alert, minute: number) => RewriteFailure | "sent",
  start: State = { announced: {} },
): { tries: { minute: number; id: string; result: string }[]; state: State } {
  let state = start;
  const tries: { minute: number; id: string; result: string }[] = [];
  for (let minute = 0; minute < minutes; minute++) {
    const now = T0 + minute * MIN;
    const { toAnnounce, next } = planAnnouncements(alerts(minute), state, now);
    for (const alert of toAnnounce) {
      const result = rewrite(alert, minute);
      tries.push({ minute, id: alert.id, result });
      if (result === "sent") clearRewriteFailures(next, alert.id);
      else afterRewriteFailure(next, alert, result, now);
    }
    state = JSON.parse(JSON.stringify(next)) as State; // what a restart would read back
  }
  return { tries, state };
}
const minutesOf = (tries: { minute: number }[]) => tries.map((t) => t.minute);

describe("an alert whose rewrite comes back unusable", () => {
  it(`is tried ${MAX_OUTPUT_ATTEMPTS} times, further apart each time, then given up`, () => {
    const { tries, state } = watch(() => [a], 24 * 60, () => "output");
    expect(minutesOf(tries)).toEqual([0, 1, 3]);
    expect(state.announced.a).toBeDefined(); // marked as announced, like a blocked message
    expect(state.failures?.a?.retryAt).toBeUndefined();
  });

  it("gets three more tries when its header changes, further apart than the first three", () => {
    const changed = { ...a, header: "[4] trains are suspended." };
    const { tries, state } = watch((m) => [m < 30 ? a : changed], 3 * 60, () => "output");
    expect(minutesOf(tries)).toEqual([0, 1, 3, 30, 38, 53]);
    expect(state.failures?.a?.retryAt).toBeUndefined();
  });

  it("is not a call every poll when it changes every poll and fails every time", () => {
    const flapping = (m: number) => [{ ...a, description: `Updated ${m} minutes ago.` }];
    const { tries } = watch(flapping, 4 * 60, () => "output");
    expect(minutesOf(tries).slice(0, 6)).toEqual([0, 1, 3, 7, 15, 30]);
    expect(tries.length).toBeLessThan(4 * 4 + 6); // at most every 15 minutes
  });

  it("is not tried again because the feed lists its lines in another order", () => {
    const two = makeAlert({ id: "a", routes: ["4", "5"] });
    const { tries } = watch((m) => [m % 2 ? two : { ...two, routes: ["5", "4"] }], 60, () => "output");
    expect(minutesOf(tries)).toEqual([0, 1, 3]);
  });

  it.each([
    ["description", { description: "Take the [5] instead." }],
    ["lines", { routes: ["4", "5"] }],
  ])("is tried again when only its %s changes, since Claude is sent that too", (_what, change) => {
    const { tries } = watch((m) => [m < 30 ? a : { ...a, ...change }], 60, (_alert, m) => (m < 30 ? "output" : "sent"));
    expect(minutesOf(tries)).toEqual([0, 1, 3, 30]);
    expect(tries.at(-1)?.result).toBe("sent");
  });

  it("is not tried again when an alert that was sent changes only its description", () => {
    const { tries } = watch((m) => [m < 30 ? a : { ...a, description: "More detail." }], 60, () => "sent");
    expect(minutesOf(tries)).toEqual([0]);
  });

  it("stays given up after it drops out of the feed for a poll", () => {
    const { tries } = watch((m) => (m === 10 ? [] : [a]), 60, () => "output");
    expect(minutesOf(tries)).toEqual([0, 1, 3]);
  });

  it("goes out if a later try works, and its count is cleared", () => {
    const { tries, state } = watch(() => [a], 60, (_alert, m) => (m < 1 ? "output" : "sent"));
    expect(tries.map((t) => t.result)).toEqual(["output", "sent"]);
    expect(state.failures?.a).toBeUndefined();
    expect(state.announced.a).toBeDefined();
  });
});

describe("an alert whose rewrite fails at the API", () => {
  it("is still being tried a day later, at most every 15 minutes", () => {
    const { tries } = watch(() => [a], 24 * 60, () => "api");
    expect(minutesOf(tries).slice(0, 6)).toEqual([0, 1, 3, 7, 15, 30]);
    const gaps = minutesOf(tries).slice(1).map((m, i) => m - tries[i]!.minute);
    expect(Math.max(...gaps)).toBe(15);
    expect(tries.at(-1)!.minute).toBeGreaterThan(24 * 60 - 16);
    expect(tries.length).toBeLessThan(110);
  });

  it("is announced once the API is back after an hour-long outage", () => {
    const { tries } = watch(() => [a], 3 * 60, (_alert, m) => (m < 60 ? "api" : "sent"));
    const sent = tries.filter((t) => t.result === "sent");
    expect(sent).toHaveLength(1);
    expect(sent[0]!.minute).toBeLessThanOrEqual(60 + 15);
  });

  it("does not use up the tries for unusable output", () => {
    const results: RewriteFailure[] = ["api", "api", "api", "api", "output", "output", "output"];
    const { tries, state } = watch(() => [a], 6 * 60, () => results.shift() ?? "output");
    expect(tries).toHaveLength(7);
    expect(state.failures?.a).toMatchObject({ n: 7, bad: 3 });
  });

  it("is not treated as a broken feed when many retries come due together", () => {
    // Twelve alerts whose rewrites failed during an outage, all due again in the same poll.
    const many = Array.from({ length: 12 }, (_, i) => makeAlert({ id: `x:${i}` }));
    const waiting: State = { announced: {} };
    for (const alert of many) afterRewriteFailure(waiting, alert, "api", T0);
    const plan = planAnnouncements(many, waiting, T0 + HOUR);
    expect(plan.flood).toBe(false);
    expect(plan.toAnnounce).toHaveLength(5);
    expect(plan.deferred).toBe(7);
    // Twelve alerts never seen before are still a flood.
    expect(planAnnouncements(many, { announced: {} }, T0 + HOUR).flood).toBe(true);
  });

  it("is not written off when a flood of other alerts arrives while it is due", () => {
    const waiting: State = { announced: {} };
    afterRewriteFailure(waiting, a, "api", T0);
    const flood = Array.from({ length: 12 }, (_, i) => makeAlert({ id: `x:${i}` }));
    const during = planAnnouncements([a, ...flood], waiting, T0 + HOUR);
    expect(during.flood).toBe(true);
    expect(during.toAnnounce).toEqual([]);
    const after = planAnnouncements([a, ...flood], during.next, T0 + HOUR + MIN);
    expect(after.toAnnounce).toEqual([a]);
  });

  it("keeps its count when the alert drops out of the feed for a poll while it waits", () => {
    const { tries } = watch((m) => (m === 2 ? [] : [a]), 20, () => "api");
    expect(minutesOf(tries)).toEqual([0, 1, 3, 7, 15]);
  });
});

describe("the retry wait", () => {
  it("is 1, 2, 4, 8 minutes, then 15", () => {
    expect([1, 2, 3, 4, 5, 6, 500, 5000].map(retryDelaySeconds)).toEqual([60, 120, 240, 480, 900, 900, 900, 900]);
  });

  it("is not stretched by a clock that jumped back: no wait is longer than 15 minutes", () => {
    const { next } = planAnnouncements([a], { announced: {} }, T0);
    afterRewriteFailure(next, a, "api", T0);
    const dayEarlier = T0 - 24 * HOUR;
    expect(planAnnouncements([a], next, dayEarlier).toAnnounce).toEqual([a]);
    // A wait within the longest one is still honored.
    expect(planAnnouncements([a], next, T0 + 30).toAnnounce).toEqual([]);
    expect(RETRY_MAX_SECONDS).toBe(15 * MIN);
  });

  it("survives a restart: the count and the retry time are in the state file", async () => {
    const path = join(await mkdtemp(join(tmpdir(), "blw-retry-")), "state.json");
    const { next } = planAnnouncements([a], { announced: {} }, T0);
    afterRewriteFailure(next, a, "output", T0);
    afterRewriteFailure(next, a, "output", T0);
    await saveState(path, next);
    const loaded = (await loadState(path))!;
    expect(planAnnouncements([a], loaded, T0 + MIN).toAnnounce).toEqual([]);
    const { toAnnounce, next: third } = planAnnouncements([a], loaded, T0 + 2 * MIN);
    expect(toAnnounce).toEqual([a]);
    expect(afterRewriteFailure(third, a, "output", T0 + 2 * MIN).retry).toBe(false);
  });

  it("loads a state file saved before failures were recorded", () => {
    const old: State = { announced: { a: "0000000000000000" }, lastSeen: { a: T0 }, lastSent: { a: T0 - HOUR } };
    expect(planAnnouncements([a], old, T0 + MIN).toAnnounce).toEqual([a]);
  });
});

describe("failures and the rest of the state", () => {
  it("a poll that stops early keeps the count of an alert it had not reached", () => {
    const { next } = planAnnouncements([a], { announced: {} }, T0);
    afterRewriteFailure(next, a, "output", T0);
    const due = planAnnouncements([a], next, T0 + MIN);
    expect(due.toAnnounce).toEqual([a]);
    const saved = without(due.next, ["a"]); // what is on disk while "a" is being tried
    expect(saved.failures?.a).toMatchObject({ n: 1, bad: 1 });
    expect(saved.announced.a).toBeUndefined();
  });

  it("a paused poll marks a waiting alert as announced and drops its count", () => {
    const { next } = planAnnouncements([a], { announced: {} }, T0);
    afterRewriteFailure(next, a, "api", T0);
    const paused = primed([a], T0 + MIN, next);
    expect(paused.failures?.a).toBeUndefined();
    expect(planAnnouncements([a], paused, T0 + HOUR).toAnnounce).toEqual([]);
  });

  it.each(["constructor", "toString", "__proto__"])("an alert whose id is %s keeps its own count", (id) => {
    const { tries } = watch(() => [makeAlert({ id })], 60, () => "output");
    expect(minutesOf(tries)).toEqual([0, 1, 3]);
  });

  it("an alert id that is in the feed twice is tried once, and sent once", () => {
    const results: (RewriteFailure | "sent")[] = ["api", "sent"];
    const { tries, state } = watch(() => [a, { ...a }], 60, () => results.shift() ?? "sent");
    expect(tries.map((t) => [t.minute, t.result])).toEqual([[0, "api"], [1, "sent"]]);
    expect(state.announced.a).toBeDefined();
  });

  it.each([
    ["null", null],
    ["a string", "oops"],
    ["missing its counts", { input: "x" }],
  ])("a damaged failure record in the state file (%s) is ignored, not fatal", (_what, record) => {
    const damaged = { announced: {}, failures: { a: record } } as unknown as State;
    const plan = planAnnouncements([a], damaged, T0);
    expect(plan.toAnnounce).toEqual([a]);
    expect(afterRewriteFailure(plan.next, a, "output", T0)).toMatchObject({ retry: true, attempts: 1 });
  });
});
