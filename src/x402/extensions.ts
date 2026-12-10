/**
 * The extensions a seller's 402 declares (x402 v2 `PaymentRequired.extensions`, e.g. `bazaar`, `payment-identifier`,
 * `sign-in-with-x`), recorded per resource so the export can say which sellers declare what (x402-foundation/x402#4367:
 * do Base sellers declare `payment-identifier`?). A declaration is what the seller says it supports; whether it
 * enforces it is a separate question this record does not answer.
 */
import type { Db } from "../db/index.js";

export const EXTENSIONS_JSON_MAX = 16 * 1024;
export type ExtensionsVia = "probe" | "call";

/** The top-level extensions object of a parsed 402 envelope, or {} when there is none (every v1 402). */
export function extensionsOf(envelope: unknown): Record<string, unknown> {
  if (!envelope || typeof envelope !== "object" || Array.isArray(envelope)) return {};
  const ext = (envelope as { extensions?: unknown }).extensions;
  return ext && typeof ext === "object" && !Array.isArray(ext) ? (ext as Record<string, unknown>) : {};
}

/**
 * Record what one 402 declared. Same key set as the resource's latest row: only last_seen_ts (and the object) move.
 * Otherwise a new row. Never throws: a bookkeeping failure must not stop a probe or a purchase.
 */
export function recordDeclaredExtensions(
  db: Db,
  r: { resourceId: number; ts: number; via: ExtensionsVia; envelope: unknown; version: number | null },
): void {
  try {
    if (r.version === null) return; // not a parsed 402
    const ext = extensionsOf(r.envelope);
    const keys = JSON.stringify(Object.keys(ext).sort());
    let json: string | null = JSON.stringify(ext);
    if (json.length > EXTENSIONS_JSON_MAX) json = null;
    const last = db
      .prepare("SELECT id, keys_json FROM declared_extensions WHERE resource_id = ? ORDER BY last_seen_ts DESC, id DESC LIMIT 1")
      .get(r.resourceId) as { id: number; keys_json: string } | undefined;
    if (last && last.keys_json === keys) {
      db.prepare("UPDATE declared_extensions SET last_seen_ts = MAX(last_seen_ts, ?), extensions_json = ?, x402_version = ?, last_via = ? WHERE id = ?")
        .run(r.ts, json, r.version, r.via, last.id);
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
  const keys = JSON.parse(row.keys_json) as string[];
  let required: boolean | null = null;
  if (keys.includes("payment-identifier") && row.extensions_json) {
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
  const declaring: Record<string, number> = {};
  for (const r of rows) for (const k of JSON.parse(r.keys_json) as string[]) declaring[k] = (declaring[k] ?? 0) + 1;
  return { resources: rows.length, declaring: Object.fromEntries(Object.entries(declaring).sort(([a], [b]) => a.localeCompare(b))) };
}
