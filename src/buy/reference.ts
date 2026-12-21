/**
 * Reference price for a resource (docs/taxonomy.md "Reference price"): bazaar (declared) > modal of the
 * last 7 days of probes (ties toward the lower price) > first probe ever. Same rule as the probe module;
 * duplicated here in a few lines so `buy` does not depend on probe internals.
 */
import { createHash } from "node:crypto";
import type { Db } from "../db/index.js";
import { MODAL_PRICE_WINDOW_MS, REFERENCE_SOURCES, type ReferenceSource } from "../taxonomy.js";

const isAtomic = (v: unknown): v is string => typeof v === "string" && /^\d+$/.test(v);

export function modalAtomic(amounts: readonly string[]): string | undefined {
  const counts = new Map<string, { n: number; v: bigint }>();
  for (const a of amounts) {
    if (!isAtomic(a)) continue;
    const v = BigInt(a);
    const c = counts.get(v.toString());
    if (c) c.n++;
    else counts.set(v.toString(), { n: 1, v });
  }
  let best: { n: number; v: bigint } | undefined;
  for (const c of counts.values()) if (!best || c.n > best.n || (c.n === best.n && c.v < best.v)) best = c;
  return best?.v.toString();
}

export function referencePriceFor(db: Db, resourceId: number, now: number): { amountAtomic: string; source: ReferenceSource } | undefined {
  const r = db.prepare(`SELECT declared_price_atomic FROM resources WHERE id = ?`).get(resourceId) as { declared_price_atomic: string | null } | undefined;
  if (r && isAtomic(r.declared_price_atomic)) return { amountAtomic: BigInt(r.declared_price_atomic).toString(), source: REFERENCE_SOURCES.BAZAAR };
  const recent = db
    .prepare(`SELECT amount_atomic FROM probes WHERE resource_id = ? AND amount_atomic IS NOT NULL AND ts >= ?`)
    .all(resourceId, now - MODAL_PRICE_WINDOW_MS) as { amount_atomic: string }[];
  const modal = modalAtomic(recent.map((x) => x.amount_atomic));
  if (modal !== undefined) return { amountAtomic: modal, source: REFERENCE_SOURCES.MODAL_7D };
  const first = db
    .prepare(`SELECT amount_atomic FROM probes WHERE resource_id = ? AND amount_atomic IS NOT NULL ORDER BY ts ASC, id ASC LIMIT 1`)
    .get(resourceId) as { amount_atomic: string } | undefined;
  if (first && isAtomic(first.amount_atomic)) return { amountAtomic: BigInt(first.amount_atomic).toString(), source: REFERENCE_SOURCES.FIRST_SEEN };
  return undefined;
}

/**
 * How the Bazaar reference for a purchase was read (x402-foundation/x402#4367): `pre_purchase` when the seller's entry
 * was re-read just before the purchase (refreshListing found it), `snapshot` when that re-read failed, was skipped or
 * did not find the entry, so the last stored entry was used.
 */
/**
 * How the Bazaar entry a purchase was judged against was read. `pre_purchase`: the refresh just before the purchase
 * found the entry (fetched then, or in the same run's page cache, which lives at most a minute and is dropped after each
 * of our settlements to that pay-to). `snapshot`: the refresh failed or did not find the entry, so the stored one was
 * used. `capture_failed`: the entry could not be kept with the call (recorded so the loss is visible, never silent).
 */
export type ReferenceReadVia = "pre_purchase" | "snapshot" | "capture_failed";

/** What a purchase was judged against, written in the same transaction as the call row. */
export interface ReferenceEvidence {
  readVia: "pre_purchase" | "snapshot";
  /** When the entry was fetched from the Bazaar (pre_purchase only), ms since epoch. */
  readAt: number | null;
  /** The stored entry; undefined when it could not be read, which is recorded as capture_failed. */
  doc: ListingDocument | undefined;
}

export interface ListingDocument {
  /** The Bazaar entry exactly as stored in resources.raw_json. */
  json: string;
  /** SHA-256 (hex) of `json` as UTF-8. */
  sha256: string;
  /** The entry's own lastUpdated, when it has one. */
  lastUpdated: string | null;
}

/** The stored Bazaar entry of a resource, as it stands now; undefined for a resource that is not a Bazaar listing. */
export function listingDocument(db: Db, resourceId: number): ListingDocument | undefined {
  const r = db.prepare("SELECT raw_json FROM resources WHERE id = ? AND source = 'bazaar'").get(resourceId) as { raw_json: string } | undefined;
  if (!r?.raw_json) return undefined;
  let lastUpdated: string | null = null;
  try {
    const v = (JSON.parse(r.raw_json) as { lastUpdated?: unknown } | null)?.lastUpdated;
    if (typeof v === "string") lastUpdated = v;
  } catch {
    // keep the text; the digest still proves what we held
  }
  return { json: r.raw_json, sha256: createHash("sha256").update(r.raw_json, "utf8").digest("hex"), lastUpdated };
}

/**
 * Record the reference document a call was judged against. Called inside the call's own insert transaction, so the
 * evidence and the call row commit together. Never throws: when the document cannot be written, a capture_failed row
 * is attempted instead, so the export can tell lost evidence from purchases made before it was recorded.
 */
export function recordCallReference(db: Db, callId: number, ev: ReferenceEvidence, now: number): void {
  const ins = "INSERT OR IGNORE INTO call_references (call_id, read_via, read_at, listing_last_updated, document_sha256, document_json, recorded_at) VALUES (?, ?, ?, ?, ?, ?, ?)";
  try {
    if (!ev.doc) throw new Error("no stored listing document");
    const doc = ev.doc;
    db.transaction(() => db.prepare(ins).run(callId, ev.readVia, ev.readAt, doc.lastUpdated, doc.sha256, doc.json, now))();
  } catch {
    try {
      db.prepare(ins).run(callId, "capture_failed", ev.readAt, null, null, null, now);
    } catch {
      // bookkeeping only: a purchase is never stopped by its evidence
    }
  }
}
