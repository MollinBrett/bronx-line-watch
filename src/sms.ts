import { BRONX_LINES } from "./filter.js";
import type { Alert } from "./mta.js";
import { MAX_STATIONS, alertReachesStations, choiceForStop, choicesForStops } from "./stations.js";

export type Lang = "en" | "es";

export interface Subscriber {
  phone: string;
  lang: Lang;
  /** The lines this rider wants texts about. Missing means every Bronx line. */
  lines?: string[];
  /**
   * The Bronx stations this rider picked, as GTFS parent stop IDs (#49). Missing means no
   * station filter. Sensitive next to a phone number: never log it.
   */
  stations?: string[];
  /** Opted in to quiet hours: no texts 11 PM-5 AM except suspensions. Off unless they ask. */
  quiet?: true;
}

/**
 * Parse "+17185550100:es:4,5,+13475550199:en,+13475550142".
 * Each entry is phone[:language[:lines[:stations]]][:quiet]. Language defaults to en; no lines
 * means all Bronx lines. "quiet" opts that rider in to quiet hours (see quiet-hours.ts) and may
 * come after any field, e.g. "+17185550100:quiet" or "+17185550100:en:4,5:quiet"; without it
 * they get texts at any hour, because plenty of Bronx riders travel at night. Stations are stop IDs from src/bronx-stops.ts, e.g. "+17185550100:es::405,D05"
 * (an empty lines field means all lines).
 * Lines and stations are comma-separated too, so a new entry starts only at a comma followed
 * by "+" (every phone number starts with "+").
 */
export function parseSubscribers(raw: string | undefined): Subscriber[] {
  if (!raw?.trim()) return [];
  return raw.split(/,(?=\s*\+)/).map((entry, i) => {
    const [phone = "", ...fields] = entry.trim().split(":");
    // "quiet" is a flag, not a language, a line or a station: take it out before reading the
    // other fields, so it works after any of them ("+1...:quiet" is English with quiet hours).
    const isQuiet = (f: string) => f.trim().toLowerCase() === "quiet";
    const quietCount = fields.filter(isQuiet).length;
    const [lang = "en", linesField, stationsField, ...extra] = fields.filter((f) => !isQuiet(f));
    // Entry number only, here and below: these messages end up in logs, and neither a phone
    // number nor anything else typed into the setting belongs there (#24).
    if (!/^\+1\d{10}$/.test(phone)) throw new Error(`SMS_SUBSCRIBERS entry #${i + 1} has a bad phone number (expected +1 and 10 digits)`);
    if (lang !== "en" && lang !== "es") throw new Error(`SMS_SUBSCRIBERS entry #${i + 1} has a bad language (expected en or es)`);
    if (extra.length || quietCount > 1) throw new Error(`SMS_SUBSCRIBERS entry #${i + 1} has too many ":" fields`);
    const sub: Subscriber = { phone, lang, ...(quietCount === 1 && { quiet: true as const }) };
    if (stationsField?.trim()) {
      const ids = [...new Set(stationsField.split(",").map((s) => s.trim().toUpperCase()))];
      if (!ids.every((id) => choiceForStop(id))) {
        throw new Error(
          `SMS_SUBSCRIBERS entry #${i + 1} lists a station that isn't a Bronx stop ID on a line we cover` +
            ` (IDs are in src/bronx-stops.ts; lines: ${[...BRONX_LINES].join(", ")})`,
        );
      }
      if (choicesForStops(ids).length > MAX_STATIONS) {
        throw new Error(`SMS_SUBSCRIBERS entry #${i + 1} lists more than ${MAX_STATIONS} stations`);
      }
      sub.stations = ids;
    }
    if (linesField === undefined) return sub;
    // An empty lines field is a typo ("+1...:es:") unless stations follow ("+1...:es::405").
    if (!linesField.trim() && sub.stations) return sub;

    if (!linesField.trim()) {
      throw new Error(`SMS_SUBSCRIBERS entry #${i + 1} has an empty lines field (remove the extra ":", or list lines such as 4,5)`);
    }
    const lines = linesField.split(",").map((l) => l.trim().toUpperCase());
    const bad = lines.filter((l) => !BRONX_LINES.has(l));
    if (bad.length) {
      throw new Error(
        `SMS_SUBSCRIBERS entry #${i + 1} lists line(s) that aren't Bronx lines` +
          ` (allowed: ${[...BRONX_LINES].join(", ")})`,
      );
    }
    return { ...sub, lines: [...new Set(lines)] };
  });
}

/**
 * Should this subscriber get a text about this alert?
 * A rider who picked stations hears about those stations (their line list is not consulted:
 * the stations already say which lines they ride). Otherwise it's their lines, or everything.
 */
export function wantsAlert(sub: Subscriber, alert: Pick<Alert, "routes" | "stops" | "type">): boolean {
  if (sub.stations?.length) return alertReachesStations(alert, sub.stations);
  if (!sub.lines) return true;
  return alert.routes.some((r) => sub.lines!.includes(r));
}

// GSM-7: the basic character set that fits 160 characters in one SMS segment.
const GSM_BASIC =
  "@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !\"#¤%&'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà";
const GSM_EXTENDED = "^{}\\[~]|€"; // these cost two characters each

/**
 * How many SMS segments a message costs. Carriers bill per segment.
 * One character outside GSM-7 (like Spanish á, í, ó, ú) switches the whole
 * message to UCS-2, which fits only 70 characters per segment.
 */
export function smsSegments(text: string): { encoding: "GSM-7" | "UCS-2"; segments: number } {
  let gsmLength = 0;
  let isGsm = true;
  for (const ch of text) {
    if (GSM_BASIC.includes(ch)) gsmLength += 1;
    else if (GSM_EXTENDED.includes(ch)) gsmLength += 2;
    else {
      isGsm = false;
      break;
    }
  }
  if (isGsm) return { encoding: "GSM-7", segments: gsmLength <= 160 ? 1 : Math.ceil(gsmLength / 153) };
  const units = text.length; // UTF-16 code units
  return { encoding: "UCS-2", segments: units <= 70 ? 1 : Math.ceil(units / 67) };
}

/**
 * Curly quotes and long dashes aren't in GSM-7. One of them switches a whole English text to
 * UCS-2, which more than doubles its segment count, so a long detour text can go from 2
 * segments to 5 and be blocked by the safety check (#18). Each one has a plain twin in GSM-7
 * that reads the same to a rider, swapped one for one, so the length never changes.
 */
const PLAIN_PUNCTUATION: Record<string, string> = {
  "\u2018": "'", // ‘ left single quote
  "\u2019": "'", // ’ right single quote / curly apostrophe
  "\u201C": '"', // “ left double quote
  "\u201D": '"', // ” right double quote
  "\u2013": "-", // – en dash
  "\u2014": "-", // — em dash
};

/** Swap curly quotes and long dashes for their plain GSM-7 versions. */
export function plainPunctuation(text: string): string {
  return text.replace(/[\u2018\u2019\u201C\u201D\u2013\u2014]/g, (ch) => PLAIN_PUNCTUATION[ch] ?? ch);
}

export interface TwilioConfig {
  accountSid: string;
  authToken: string;
  from: string;
}

/**
 * Texting needs the Twilio settings AND an explicit SEND_SMS=true, which is set only on
 * Render. A laptop with Twilio settings in its .env (or its shell) still can't text real
 * subscribers by accident (#67).
 */
export function twilioConfigFromEnv(env = process.env): TwilioConfig | null {
  const { TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_FROM_NUMBER, SEND_SMS } = env;
  if (!TWILIO_ACCOUNT_SID || !TWILIO_AUTH_TOKEN || !TWILIO_FROM_NUMBER) return null;
  if (SEND_SMS !== "true") return null;
  return { accountSid: TWILIO_ACCOUNT_SID, authToken: TWILIO_AUTH_TOKEN, from: TWILIO_FROM_NUMBER };
}

/** Send one SMS through Twilio's REST API (plain fetch - no extra dependency). */
export async function sendSms(cfg: TwilioConfig, to: string, body: string): Promise<void> {
  const url = `https://api.twilio.com/2010-04-01/Accounts/${cfg.accountSid}/Messages.json`;
  const res = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Basic ${Buffer.from(`${cfg.accountSid}:${cfg.authToken}`).toString("base64")}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({ To: to, From: cfg.from, Body: body }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`Twilio returned HTTP ${res.status}: ${await res.text()}`);
}
