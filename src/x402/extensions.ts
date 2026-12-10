/**
 * The extensions a seller's 402 declares (x402 v2 `PaymentRequired.extensions`, e.g. `bazaar`, `payment-identifier`,
 * `sign-in-with-x`), recorded per resource so the export can say which sellers declare what (x402-foundation/x402#4367:
 * do Base sellers declare `payment-identifier`?). A declaration is what the seller says it supports; whether it
 * enforces it is a separate question this record does not answer.
 */
import type { Db } from "../db/index.js";

export const EXTENSIONS_JSON_MAX = 16 * 1024;
export type ExtensionsVia = "probe" | "call";

/** The top-level extensions object of a parsed 402 envelope, or {} when there is none. */
export function extensionsOf(envelope: unknown): Record<string, unknown> {
  if (!isPlainObject(envelope)) return {};
  const ext = (envelope as { extensions?: unknown }).extensions;
  return isPlainObject(ext) ? (ext as Record<string, unknown>) : {};
}

function isPlainObject(v: unknown): v is object {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

/**
 * Extension names are seller text. What the export publishes is limited to short names of letters, digits and `._:-`
 * (40 characters at most, so no name can carry an address); anything else is counted as OTHER_EXTENSION.
 */
export const OTHER_EXTENSION = "(other)";
const PUBLISHABLE_KEY = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,39}$/;
export function publishableExtensionKey(k: string): string {
  return PUBLISHABLE_KEY.test(k) ? k : OTHER_EXTENSION;
}

/**
 * Record what one 402 declared. Rows group runs of the same key set: a 402 with the resource's latest key set extends
 * that row (a change of value under the same keys, e.g. payment-identifier's `required`, updates the row's object), any
 * other key set starts a new row. The stored object, version and source always belong to the newest observation, so an
 * older observation recorded late (a paid call that started before a probe but finished after it) does not replace them.
 * x402 v1 has no extensions: a v1 402 is recorded as declaring none, whatever its body holds. A v2 402 whose
 * PAYMENT-REQUIRED header could not be decoded is not recorded at all. Never throws: a bookkeeping failure must not
 * stop a probe or a purchase.
 */
export function recordDeclaredExtensions(
  db: Db,
  r: { resourceId: number; ts: number; via: ExtensionsVia; envelope: unknown; version: number | null },
): void {
  try {
    if (r.version === null) return; // not a parsed 402
    if (r.version !== 1 && !isPlainObject(r.envelope)) return; // header present but unreadable: no declaration seen
    const ext = r.version === 1 ? {} : extensionsOf(r.envelope);
    const keys = JSON.stringify(Object.keys(ext).sort());
    let json: string | null = JSON.stringify(ext);
    if (json.length > EXTENSIONS_JSON_MAX) json = null;
    const last = db
      .prepare("SELECT id, keys_json, last_seen_ts FROM declared_extensions WHERE resource_id = ? ORDER BY last_seen_ts DESC, id DESC LIMIT 1")
      .get(r.resourceId) as { id: number; keys_json: string; last_seen_ts: number } | undefined;
    // Older than what we already hold, with other keys: it cannot be placed in the run history without guessing. Drop it.
    if (last && last.keys_json !== keys && r.ts < last.last_seen_ts) return;
    if (last && last.keys_json === keys) {
      db.prepare(
        `UPDATE declared_extensions SET
           extensions_json = CASE WHEN @ts >= last_seen_ts THEN @json ELSE extensions_json END,
           x402_version    = CASE WHEN @ts >= last_seen_ts THEN @version ELSE x402_version END,
           last_via        = CASE WHEN @ts >= last_seen_ts THEN @via ELSE last_via END,
           first_seen_ts   = MIN(first_seen_ts, @ts),
           last_seen_ts    = MAX(last_seen_ts, @ts)
         WHERE id = @id`,
      ).run({ ts: r.ts, json, version: r.version, via: r.via, id: last.id });
    } else {
      db.prepare("INSERT INTO declared_extensions (resource_id, keys_json, extensions_json, x402_version, first_seen_ts, last_seen_ts, last_via) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .run(r.resourceId, keys, json, r.version, r.ts, r.ts, r.via);
    }
  } catch {
    // bookkeeping only
  }
}

export interface DeclaredExtensions {
  /** When the latest 402 with these keys was seen (ISO 8601 UTC). */
  as_of: string;
  /** Since when the resource has declared exactly these keys. */
  since: string;
  via: ExtensionsVia;
  x402_version: number | null;
  keys: string[];
  /** `payment-identifier` (x402 extension): declared, and whether the seller marks it required. */
  payment_identifier: { declared: boolean; required: boolean | null };
}

/** The latest declaration for a resource, or null when no 402 from it has been recorded. */
export function latestDeclaredExtensions(db: Db, resourceId: number): DeclaredExtensions | null {
  const row = db
    .prepare("SELECT keys_json, extensions_json, x402_version, first_seen_ts, last_seen_ts, last_via FROM declared_extensions WHERE resource_id = ? ORDER BY last_seen_ts DESC, id DESC LIMIT 1")
    .get(resourceId) as { keys_json: string; extensions_json: string | null; x402_version: number | null; first_seen_ts: number; last_seen_ts: number; last_via: ExtensionsVia } | undefined;
  if (!row) return null;
  const raw = JSON.parse(row.keys_json) as string[];
  const keys = [...new Set(raw.map(publishableExtensionKey))].sort();
  let required: boolean | null = null;
  if (raw.includes("payment-identifier") && row.extensions_json) {
    const pi = (JSON.parse(row.extensions_json) as Record<string, { info?: { required?: unknown } }>)["payment-identifier"];
    if (typeof pi?.info?.required === "boolean") required = pi.info.required;
  }
  return {
    as_of: new Date(row.last_seen_ts).toISOString(),
    since: new Date(row.first_seen_ts).toISOString(),
    via: row.last_via,
    x402_version: row.x402_version,
    keys,
    payment_identifier: { declared: keys.includes("payment-identifier"), required },
  };
}

/** How many resources' latest 402 declares each extension key, over resources with a recorded 402 seen since `since`. */
export function extensionsCensus(db: Db, since: number): { resources: number; declaring: Record<string, number> } {
  const rows = db
    .prepare(
      `SELECT d.keys_json FROM declared_extensions d
       WHERE d.id = (SELECT d2.id FROM declared_extensions d2 WHERE d2.resource_id = d.resource_id ORDER BY d2.last_seen_ts DESC, d2.id DESC LIMIT 1)
         AND d.last_seen_ts >= ?`,
    )
    .all(since) as { keys_json: string }[];
  // A Map, not an object: extension names are seller text and may be `__proto__` or `constructor`.
  const declaring = new Map<string, number>();
  for (const r of rows) {
    const keys = new Set((JSON.parse(r.keys_json) as string[]).map(publishableExtensionKey));
    for (const k of keys) declaring.set(k, (declaring.get(k) ?? 0) + 1);
  }
  return { resources: rows.length, declaring: Object.fromEntries([...declaring].sort(([a], [b]) => a.localeCompare(b))) };
}
