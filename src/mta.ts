import { z } from "zod";

/** MTA's public GTFS-realtime subway alerts feed, JSON flavor. No API key needed. */
export const MTA_ALERTS_URL =
  "https://api-endpoint.mta.info/Dataservice/mtagtfsfeeds/camsys%2Fsubway-alerts.json";

/** A subway alert, flattened from the MTA's nested GTFS-realtime shape. */
export interface Alert {
  id: string;
  routes: string[];
  /**
   * GTFS parent station IDs the alert names ("401", "D05"), in feed order, no repeats.
   * Empty means the MTA listed no stops: the alert is about the whole line.
   */
  stops: string[];
  /** MTA's own category, e.g. "Delays", "Planned - Stops Skipped". */
  type: string;
  header: string;
  description: string;
  activePeriods: { start: number; end?: number }[];
  /** Unix seconds. */
  updatedAt: number;
}

const Translations = z
  .object({ translation: z.array(z.object({ text: z.string(), language: z.string() })) })
  .optional();

// Only the fields we use are validated; the MTA adds extra fields freely.
const FeedSchema = z.object({
  entity: z.array(
    z.object({
      id: z.string(),
      alert: z.object({
        active_period: z.array(z.object({ start: z.number(), end: z.number().optional() })).optional(),
        // A stop_id that isn't text (null, a number) is treated as missing. One odd field must
        // not make the whole feed unreadable.
        informed_entity: z
          .array(z.object({ route_id: z.string().optional(), stop_id: z.string().optional().catch(undefined) }))
          .optional(),
        header_text: Translations,
        description_text: Translations,
        "transit_realtime.mercury_alert": z
          .object({ alert_type: z.string().optional(), updated_at: z.number().optional() })
          .optional(),
      }),
    }),
  ),
});

/**
 * Subway stop IDs are three characters for the station ("401") plus N or S for one
 * platform ("401N"). Riders pick stations, not platforms, so drop the direction.
 */
export function parentStopId(stopId: string): string {
  const id = stopId.trim().toUpperCase();
  return /^[A-Z0-9]{3}[NS]$/.test(id) ? id.slice(0, 3) : id;
}

/** Real ids look like "lmm:alert:12345" or "lmm:planned_work:28103". */
const ALERT_ID = /^(?!__proto__$)[A-Za-z0-9:._-]{1,200}$/;

function plainText(t: z.infer<typeof Translations>): string {
  return t?.translation.find((x) => x.language === "en")?.text.trim() ?? "";
}

/** Parse a raw feed body into Alerts. Throws if the MTA changes the shape we depend on. */
export function parseFeed(raw: unknown): Alert[] {
  const feed = FeedSchema.parse(raw);
  // The id becomes a key in the state file. One odd entry is dropped, not allowed to fail the
  // whole feed or to slip past the "already announced" memory (#96).
  const entities = feed.entity.filter(({ id }) => ALERT_ID.test(id));
  const dropped = feed.entity.length - entities.length;
  if (dropped) console.warn(`[mta] ignored ${dropped} feed entr${dropped === 1 ? "y" : "ies"} with a malformed id`);
  return entities.map(({ id, alert }) => {
    const meta = alert["transit_realtime.mercury_alert"];
    const routes = [
      ...new Set((alert.informed_entity ?? []).flatMap((e) => (e.route_id ? [e.route_id] : []))),
    ];
    const stops = [
      ...new Set((alert.informed_entity ?? []).flatMap((e) => (e.stop_id ? [parentStopId(e.stop_id)] : []))),
    ].filter(Boolean); // a blank stop_id names no stop
    return {
      id,
      routes,
      stops,
      type: meta?.alert_type ?? "Unknown",
      header: plainText(alert.header_text),
      description: plainText(alert.description_text),
      activePeriods: alert.active_period ?? [],
      updatedAt: meta?.updated_at ?? 0,
    };
  });
}

export async function fetchAlerts(url = MTA_ALERTS_URL): Promise<Alert[]> {
  const res = await fetch(url, { signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`MTA feed returned HTTP ${res.status}`);
  return parseFeed(await res.json());
}
