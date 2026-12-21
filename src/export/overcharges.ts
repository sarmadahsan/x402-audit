/**
 * overcharges.json (2026-12-10, x402-foundation/x402#4367): every paid overcharge row with what its quote was compared
 * against and how that reference was read, so the overcharge count can be re-cut per row without reading prose.
 *
 * What an overcharge row compares: the amount the seller's 402 asked in that attempt (which is what was signed and
 * settled: under `exact` with EIP-3009 the signature fixes the value) against the reference price. So every row here is
 * "the 402 asked more than the reference", never "the seller took more than it quoted".
 *
 * reference_read is a closed set:
 *   pre_purchase   the seller's Bazaar entry was re-read just before the purchase (recorded per call since 2026-12-10)
 *   snapshot       that re-read failed or did not find the entry; the last stored entry was used (recorded likewise)
 *   capture_failed bought since per-call recording began, but the entry could not be kept with the call
 *   daily_crawl    bought before the pre-purchase re-read existed (before REFERENCE_REREAD_SINCE): the daily crawl's entry
 *   unrecorded     bought after the re-read existed but before it was recorded per call: either of the two above
 *   corrected      the reference was replaced by a correction (the row's `correction` says how)
 *   probe_history  no Bazaar listing: the reference is the modal or first quote our probes saw (reference_source says which)
 */
import { atomicToUsd } from "../config/index.js";

/** When the pre-purchase Bazaar re-read was committed (f504a48). Rows before it used the daily crawl. */
export const REFERENCE_REREAD_SINCE = Date.parse("2026-11-01T18:36:23Z");

export const REFERENCE_READS = ["pre_purchase", "snapshot", "capture_failed", "daily_crawl", "unrecorded", "corrected", "probe_history"] as const;
export type ReferenceRead = (typeof REFERENCE_READS)[number];

export interface OverchargeRow {
  call_id: number;
  ts: number;
  domain: string;
  url: string;
  method: string;
  source: string;
  scheme: string | null;
  network: string | null;
  quote_atomic: string | null;
  reference_atomic: string | null;
  reference_source: string | null;
  read_via: string | null;
  read_at: number | null;
  listing_last_updated: string | null;
  document_sha256: string | null;
  stale_listing: number;
  reference_corrected: number;
  tx_hash: string | null;
}

export function referenceRead(r: Pick<OverchargeRow, "ts" | "reference_source" | "read_via" | "reference_corrected">): ReferenceRead {
  if (r.reference_corrected) return "corrected";
  if (r.reference_source !== "bazaar") return "probe_history";
  if (r.read_via === "pre_purchase" || r.read_via === "snapshot" || r.read_via === "capture_failed") return r.read_via;
  return r.ts < REFERENCE_REREAD_SINCE ? "daily_crawl" : "unrecorded";
}

const usdc = (a: string | null): string | null => (a != null && /^\d+$/.test(a) ? atomicToUsd(a) : null);

/** Scheme names come from the seller's 402: publish short plain names only. */
const publishableScheme = (v: string | null): string | null => (v === null ? null : /^[A-Za-z0-9][A-Za-z0-9._:-]{0,39}$/.test(v) ? v : "(other)");

/** `correctionFor`: the call's latest correction, as the evidence files publish it, or null. */
export function overchargesJson(rows: readonly OverchargeRow[], explorer: string, correctionFor: (callId: number) => unknown = () => null) {
  const out = rows.map((r) => {
    const read = referenceRead(r);
    const tx = r.tx_hash && /^0x[0-9a-fA-F]{64}$/.test(r.tx_hash) ? r.tx_hash : null;
    const ratio = r.quote_atomic && r.reference_atomic && /^\d+$/.test(r.quote_atomic) && /^[1-9]\d*$/.test(r.reference_atomic)
      ? Math.round((Number(r.quote_atomic) / Number(r.reference_atomic)) * 10_000) / 10_000
      : null;
    return {
      timestamp: new Date(r.ts).toISOString(),
      seller: r.domain,
      resource: r.url,
      method: r.method,
      source: r.source,
      scheme: publishableScheme(r.scheme),
      network: r.network,
      quote_usdc: usdc(r.quote_atomic),
      reference_price_usdc: usdc(r.reference_atomic),
      ratio,
      reference_source: r.reference_source,
      reference_read: read,
      // reference_as_of is the Bazaar entry's own lastUpdated (when the Bazaar last changed it), not when we read it;
      // reference_read_at is when we fetched it (pre_purchase rows only). The digest is the SHA-256 of the entry as we
      // held it. All null for rows whose entry was not kept with the call.
      reference_as_of: r.listing_last_updated,
      reference_read_at: r.read_at != null ? new Date(r.read_at).toISOString() : null,
      reference_digest: r.document_sha256,
      stale_listing: Boolean(r.stale_listing),
      correction: correctionFor(r.call_id) ?? null,
      settlement_tx_hash: tx,
      basescan_url: tx ? explorer + tx : null,
    };
  });
  const byRead: Record<string, number> = Object.fromEntries(REFERENCE_READS.map((k) => [k, 0]));
  const schemes = new Map<string, number>(); // scheme names are seller text: no object keys
  for (const r of out) {
    byRead[r.reference_read] = (byRead[r.reference_read] ?? 0) + 1;
    schemes.set(r.scheme ?? "unknown", (schemes.get(r.scheme ?? "unknown") ?? 0) + 1);
  }
  const byScheme = Object.fromEntries([...schemes].sort(([a], [b]) => a.localeCompare(b)));
  const stale = out.filter((r) => r.stale_listing).length;
  return {
    summary: {
      overcharges: out.length,
      // Two cuts: with the stale-listing rows (the Bazaar really listed the lower price when we bought) and without.
      stale_listing: stale,
      excluding_stale_listing: out.length - stale,
      by_reference_read: byRead,
      by_scheme: byScheme,
    },
    rows: out,
  };
}
