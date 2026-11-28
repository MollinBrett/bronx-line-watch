import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile, rename } from "node:fs/promises";
import { dirname } from "node:path";
import type { Alert } from "./mta.js";

/**
 * What we've already announced, keyed by alert id. Times are Unix seconds.
 * `lastSeen` and `lastSent` are optional so a state file written before they existed still loads.
 */
export interface State {
  /** alert id -> fingerprint of the text we announced. */
  announced: Record<string, string>;
  /** alert id -> when the alert was last in the feed. */
  lastSeen?: Record<string, number>;
  /** alert id -> when we last announced it. */
  lastSent?: Record<string, number>;
  /** alert id -> the rewrites that failed in a row for it, and when to try again (#65). */
  failures?: Record<string, FailureRecord>;
}

/**
 * Failed rewrites in a row for one alert, for one version of what Claude is sent.
 * `input`: fingerprint of everything Claude is sent. A change to any of it starts over.
 * `n`: all failures (sets the wait). `bad`: the ones where Claude answered but the answer was
 * unusable. `retryAt`: not tried again before this time; absent once the alert is given up.
 */
export interface FailureRecord {
  input: string;
  n: number;
  bad: number;
  retryAt?: number;
}

/**
 * How a rewrite failed.
 * "output": Claude answered, but refused, hit max_tokens, or returned nothing parseable. Each
 *   try costs a full call and the same alert tends to fail the same way, so it gets a few
 *   tries (a refusal or a bad sample can be a one-off) and is then given up.
 * "api": the call itself failed (network, overload, an error status, rate or spend limit).
 *   Nothing was generated, and the alert is still news when the API comes back, so it is
 *   retried for as long as the alert is active - with a growing wait, not every poll.
 */
export type RewriteFailure = "output" | "api";

/** An alert whose rewrite keeps coming back unusable is given up after this many tries. */
export const MAX_OUTPUT_ATTEMPTS = 3;

/** Wait before the next try: 1, 2, 4, 8 minutes, then every 15. */
export const RETRY_BASE_SECONDS = 60;
export const RETRY_MAX_SECONDS = 15 * 60;

export function retryDelaySeconds(failures: number): number {
  return Math.min(RETRY_BASE_SECONDS * 2 ** Math.min(failures - 1, 10), RETRY_MAX_SECONDS);
}

/** What is in the state file: the state, plus the circuit breaker's memory (src/breaker.ts, #56). */
export type SavedState = State & { breaker?: unknown };

/** Limits on how much one poll may send (#40). */
export interface Limits {
  /** At most this many alerts are announced per poll; the rest wait for the next one. */
  maxPerTick: number;
  /** More new alerts than this in one poll is treated as a broken feed: nothing is sent. */
  floodAbove: number;
  /** The same alert id is not announced again sooner than this, even if its text changes. */
  minReannounceSeconds: number;
  /** An alert that left the feed is remembered this long, so a feed blip doesn't re-send it. */
  rememberSeconds: number;
}

export const DEFAULT_LIMITS: Limits = {
  maxPerTick: 5,
  floodAbove: 10,
  minReannounceSeconds: 15 * 60,
  rememberSeconds: 6 * 60 * 60,
};

export function fingerprint(alert: Alert): string {
  return createHash("sha256").update(`${alert.type}\n${alert.header}`).digest("hex").slice(0, 16);
}

/** Everything Claude is sent about an alert (see alertPrompt in src/rewrite.ts). */
export function inputFingerprint(alert: Alert): string {
  const input = JSON.stringify([alert.type, alert.header, alert.description, alert.routes]);
  return createHash("sha256").update(input).digest("hex").slice(0, 16);
}

// Alert ids come from the feed. On an ordinary object, the id "__proto__" is never stored and
// reads back as Object.prototype, so that alert would look new on every poll (#96). These maps
// have no prototype, and reads go through own().
function emptyMap<T>(): Record<string, T> {
  return Object.create(null) as Record<string, T>;
}

function own<T>(map: Record<string, T> | undefined, id: string): T | undefined {
  return map && Object.hasOwn(map, id) ? map[id] : undefined;
}

function emptyState(): Required<State> {
  return { announced: emptyMap(), lastSeen: emptyMap(), lastSent: emptyMap(), failures: emptyMap() };
}

/** Copy one alert's entries from `from` into `to`, with `lastSeen` set to `seen`. */
function carry(to: Required<State>, from: State, id: string, seen: number): void {
  const fp = own(from.announced, id);
  if (fp !== undefined) to.announced[id] = fp;
  to.lastSeen[id] = seen;
  const sent = own(from.lastSent, id);
  if (sent !== undefined) to.lastSent[id] = sent;
  const failed = own(from.failures, id);
  if (failed !== undefined) to.failures[id] = failed;
}

/**
 * Everything in the feed marked as already announced, and nothing to send: for the first run,
 * and for every poll while the watcher is paused (#56). Given the `previous` state, what it
 * remembers is kept, so an alert announced before a pause is not announced again after it.
 */
export function primed(candidates: Alert[], nowSeconds: number, previous?: State, limits: Limits = DEFAULT_LIMITS): State {
  const next = emptyState();
  for (const alert of candidates) {
    if (previous) carry(next, previous, alert.id, nowSeconds);
    next.announced[alert.id] = fingerprint(alert);
    next.lastSeen[alert.id] = nowSeconds;
    delete next.failures[alert.id]; // marked as announced: there is nothing left to retry
  }
  if (previous) carryVanished(next, previous, nowSeconds, limits.rememberSeconds);
  return next;
}

/** Keep alerts that left the feed recently; forget the ones gone longer than `rememberSeconds`. */
function carryVanished(next: Required<State>, state: State, nowSeconds: number, rememberSeconds: number): void {
  // An alert waiting for a retry is not in `announced`, so the failures are walked too.
  for (const id of new Set([...Object.keys(state.announced), ...Object.keys(state.failures ?? {})])) {
    if (Object.hasOwn(next.lastSeen, id)) continue; // still in the feed
    // A state file from before lastSeen existed: start the clock now.
    const seen = own(state.lastSeen, id) ?? nowSeconds;
    if (nowSeconds - seen < rememberSeconds) carry(next, state, id, seen);
  }
}

/**
 * Decide which alerts are new or materially changed, and the state to save afterwards.
 *
 * - An alert that left the feed is remembered for a while, so one bad poll doesn't re-send it.
 * - The same alert id is not announced twice within `minReannounceSeconds`; a change in that
 *   window is announced once the window is over.
 * - At most `maxPerTick` alerts are announced per poll. `deferred` counts the ones left for later.
 * - More than `floodAbove` new alerts at once is a `flood`: nothing is sent and they are all
 *   marked as announced, the same way the first run is handled.
 * - An alert whose rewrite failed waits for its retry time (#65). While it waits it is neither
 *   announced nor marked as announced. If anything Claude is sent about it changes, its
 *   failures are forgotten and it is new again, even after it was given up.
 */
export function planAnnouncements(
  candidates: Alert[],
  state: State,
  nowSeconds: number,
  limits: Limits = DEFAULT_LIMITS,
): { toAnnounce: Alert[]; next: State; deferred: number; flood: boolean } {
  const next = emptyState();
  const fresh: Alert[] = [];
  for (const alert of candidates) {
    carry(next, state, alert.id, nowSeconds);
    const failed = own(state.failures, alert.id);
    const changedSinceFailure = failed !== undefined && failed.input !== inputFingerprint(alert);
    if (changedSinceFailure) {
      delete next.failures[alert.id]; // a new version starts over, even after it was given up
    } else {
      if (own(state.announced, alert.id) === fingerprint(alert)) continue; // already announced, or given up
      if (failed !== undefined && !retryDue(failed, nowSeconds)) continue; // waiting for its retry
    }
    const sent = own(state.lastSent, alert.id);
    if (sent !== undefined && nowSeconds - sent < limits.minReannounceSeconds) continue; // too soon
    fresh.push(alert);
  }
  carryVanished(next, state, nowSeconds, limits.rememberSeconds);

  // A retry is not a new alert: after an outage many can come due together, and that is not a
  // broken feed.
  const neverTried = fresh.filter((alert) => !Object.hasOwn(next.failures, alert.id));
  if (neverTried.length > limits.floodAbove) {
    for (const alert of fresh) {
      next.announced[alert.id] = fingerprint(alert);
      delete next.failures[alert.id];
    }
    return { toAnnounce: [], next, deferred: 0, flood: true };
  }

  // Alerts over the cap keep their old entry (or none), so they are still new on the next poll.
  const toAnnounce = fresh.slice(0, limits.maxPerTick);
  for (const alert of toAnnounce) {
    next.announced[alert.id] = fingerprint(alert);
    next.lastSent[alert.id] = nowSeconds;
  }
  return { toAnnounce, next, deferred: fresh.length - toAnnounce.length, flood: false };
}

/**
 * Whether a failed alert may be tried again now. A retry time further away than the longest
 * wait can only come from a clock that jumped back, so it counts as due.
 */
function retryDue(failed: FailureRecord, nowSeconds: number): boolean {
  if (failed.retryAt === undefined) return false; // given up
  return failed.retryAt <= nowSeconds || failed.retryAt > nowSeconds + RETRY_MAX_SECONDS;
}

/**
 * After a failed rewrite, decide whether to try again (#65), so an alert Claude can't rewrite
 * doesn't cost a call every poll. Retries wait retryDelaySeconds(). An "api" failure is
 * retried until the alert ends; an "output" failure is given up after MAX_OUTPUT_ATTEMPTS.
 * Giving up leaves the alert marked as announced, like a message the safety check blocked.
 */
export function afterRewriteFailure(
  next: State,
  alert: Alert,
  kind: RewriteFailure,
  nowSeconds: number,
): { retry: boolean; attempts: number; retryInSeconds: number } {
  const input = inputFingerprint(alert);
  const failures = (next.failures ??= emptyMap<FailureRecord>());
  const before = own(failures, alert.id);
  const prev = before?.input === input ? before : undefined;
  const attempts = (prev?.n ?? 0) + 1;
  const bad = (prev?.bad ?? 0) + (kind === "output" ? 1 : 0);
  const retry = bad < MAX_OUTPUT_ATTEMPTS;
  const retryInSeconds = retry ? retryDelaySeconds(attempts) : 0;
  failures[alert.id] = { input, n: attempts, bad, ...(retry && { retryAt: nowSeconds + retryInSeconds }) };
  if (retry) {
    delete next.announced[alert.id]; // offered again once the wait is over
  } else {
    next.announced[alert.id] = fingerprint(alert);
  }
  if (next.lastSent) delete next.lastSent[alert.id]; // nothing was sent
  return { retry, attempts, retryInSeconds };
}

/** A rewrite that worked clears the alert's failures. */
export function clearRewriteFailures(next: State, alertId: string): void {
  if (next.failures) delete next.failures[alertId];
}

/** Forget an alert completely, so the next poll treats it as new. */
export function forget(state: State, id: string): void {
  delete state.announced[id];
  if (state.lastSeen) delete state.lastSeen[id];
  if (state.lastSent) delete state.lastSent[id];
  if (state.failures) delete state.failures[id];
}

/**
 * A copy of `state` in which the given alerts are not announced yet. Their failed rewrites are
 * kept: an alert due for a retry must not lose its count if this poll stops before reaching it.
 */
export function without(state: State, ids: Iterable<string>): State {
  const copy: State = {
    announced: Object.assign(emptyMap<string>(), state.announced),
    lastSeen: Object.assign(emptyMap<number>(), state.lastSeen),
    lastSent: Object.assign(emptyMap<number>(), state.lastSent),
    failures: Object.assign(emptyMap<FailureRecord>(), state.failures),
  };
  for (const id of ids) {
    const failed = own(copy.failures, id);
    forget(copy, id);
    if (failed !== undefined) copy.failures![id] = failed;
  }
  return copy;
}

/** Returns null when there is no state file yet (first run). */
export async function loadState(path: string): Promise<SavedState | null> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as SavedState;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

export async function saveState(path: string, state: SavedState): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  await writeFile(tmp, JSON.stringify(state, null, 2));
  await rename(tmp, path); // atomic: a crash mid-write never leaves a half-written file
}
