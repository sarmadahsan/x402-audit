/**
 * overcharges.json (src/export/overcharges.ts): every paid overcharge row with how its reference was read, two cuts
 * (with and without stale-listing rows), and the purchase-time digest for rows read since it was recorded.
 */
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { MAINNET } from "../config/index.js";
import { listingDocument, recordCallReference } from "../buy/reference.js";
import { seedDb } from "../report/test-helpers.js";
import { REFERENCE_REREAD_SINCE, referenceRead } from "./overcharges.js";
import { runExport } from "./index.js";

const NOW = Date.UTC(2026, 11, 10, 12, 0, 0);

function exportOf(db: ReturnType<typeof seedDb>) {
  const out = mkdtempSync(join(tmpdir(), "export-oc-"));
  runExport(db, { network: MAINNET, now: NOW, outDir: out, gitCommit: "test" });
  return { oc: JSON.parse(readFileSync(join(out, "overcharges.json"), "utf8")), stress: JSON.parse(readFileSync(join(out, "stress.json"), "utf8")), readme: readFileSync(join(out, "README.md"), "utf8") };
}

describe("referenceRead", () => {
  it("is a closed set decided by correction, source, the recorded read and the date", () => {
    const after = REFERENCE_REREAD_SINCE + 1;
    expect(referenceRead({ ts: after, reference_source: "bazaar", read_via: "pre_purchase", reference_corrected: 0 })).toBe("pre_purchase");
    expect(referenceRead({ ts: after, reference_source: "bazaar", read_via: "snapshot", reference_corrected: 0 })).toBe("snapshot");
    expect(referenceRead({ ts: after, reference_source: "bazaar", read_via: "capture_failed", reference_corrected: 0 })).toBe("capture_failed");
    expect(referenceRead({ ts: after, reference_source: "bazaar", read_via: null, reference_corrected: 0 })).toBe("unrecorded");
    expect(referenceRead({ ts: REFERENCE_REREAD_SINCE - 1, reference_source: "bazaar", read_via: null, reference_corrected: 0 })).toBe("daily_crawl");
    expect(referenceRead({ ts: after, reference_source: "modal_7d", read_via: null, reference_corrected: 0 })).toBe("probe_history");
    expect(referenceRead({ ts: after, reference_source: "bazaar", read_via: "pre_purchase", reference_corrected: 1 })).toBe("corrected");
  });
});

describe("export: overcharges.json", () => {
  it("lists every paid overcharge row with scheme, read, digest and the two cuts", () => {
    const db = seedDb();
    const raw = JSON.stringify({ resource: "https://big.example/r", lastUpdated: "2026-12-09T23:00:00.000Z", accepts: [{ amount: "10000" }] });
    db.prepare("UPDATE resources SET source = 'bazaar', raw_json = ? WHERE id = 1").run(raw);
    const add = db.prepare(`INSERT INTO calls (intent_id, run_id, source, resource_id, seller_id, ts, wallet, quote_amount_atomic, quote_network, quote_requirements_json,
        reference_price_atomic, reference_source, paid, amount_paid_atomic, request_json, settlement_count, outcome, flags_json)
        VALUES (?, 1, 'buy', 1, 1, ?, '0xw', '20000', ?, ?, '10000', ?, 1, '20000', '{}', 1, 'overcharge', '[]')`);
    const req = JSON.stringify({ scheme: "exact", network: MAINNET, amount: "20000" });
    const before = Number(add.run("oc-crawl", Date.UTC(2026, 9, 20), MAINNET, req, "bazaar").lastInsertRowid);
    const unrec = Number(add.run("oc-unrec", Date.UTC(2026, 10, 15), MAINNET, req, "bazaar").lastInsertRowid);
    const read = Number(add.run("oc-read", Date.UTC(2026, 11, 10, 1), MAINNET, req, "bazaar").lastInsertRowid);
    const lost = Number(add.run("oc-lost", Date.UTC(2026, 11, 10, 2), MAINNET, JSON.stringify({ scheme: "__proto__" }), "bazaar").lastInsertRowid);
    db.prepare("INSERT INTO corrections (call_id, ts, kind, reason) VALUES (?, ?, 'stale_listing', 'listed the lower price when we bought')").run(unrec, NOW);
    const doc = listingDocument(db, 1)!;
    const readAt = Date.UTC(2026, 11, 10, 0, 59, 30);
    recordCallReference(db, read, { readVia: "pre_purchase", readAt, doc }, NOW);
    recordCallReference(db, lost, { readVia: "snapshot", readAt: null, doc: undefined }, NOW);

    const { oc, readme } = exportOf(db);
    const mine = (oc.rows as { timestamp: string }[]).filter((r) => r.timestamp.startsWith("2026-1"));
    const byTs = (ms: number) => mine.find((r) => r.timestamp === new Date(ms).toISOString()) as Record<string, unknown>;
    expect(byTs(Date.UTC(2026, 9, 20))).toMatchObject({ scheme: "exact", reference_read: "daily_crawl", reference_digest: null, reference_as_of: null, stale_listing: false, quote_usdc: "0.020000", reference_price_usdc: "0.010000", ratio: 2 });
    expect(byTs(Date.UTC(2026, 10, 15))).toMatchObject({ reference_read: "unrecorded", stale_listing: true, correction: { kind: "stale_listing", reason: "listed the lower price when we bought" } });
    expect(byTs(Date.UTC(2026, 9, 20)).correction).toBeNull();
    // Lost evidence is labelled, never folded into "unrecorded"; a seller-chosen scheme name cannot become an object key.
    expect(byTs(Date.UTC(2026, 11, 10, 2))).toMatchObject({ reference_read: "capture_failed", reference_digest: null, scheme: "(other)" });
    expect(oc.summary.by_reference_read.capture_failed).toBe(1);
    expect(oc.summary.by_scheme["(other)"]).toBe(1);
    expect(byTs(Date.UTC(2026, 11, 10, 1))).toMatchObject({
      reference_read: "pre_purchase",
      reference_as_of: "2026-12-09T23:00:00.000Z",
      reference_read_at: new Date(readAt).toISOString(),
      reference_digest: createHash("sha256").update(raw, "utf8").digest("hex"),
    });
    expect(oc.summary.overcharges).toBe(oc.rows.length);
    expect(oc.summary.stale_listing).toBe(1);
    expect(oc.summary.excluding_stale_listing).toBe(oc.rows.length - 1);
    expect(oc.summary.by_reference_read.pre_purchase).toBe(1);
    expect(Object.values(oc.summary.by_reference_read as Record<string, number>).reduce((a, n) => a + n, 0)).toBe(oc.rows.length);
    expect(before).toBeGreaterThan(0);
    expect(readme).toContain("## overcharges.json");
  });

  it("stress.json carries the extensions census and a declaration per intent", () => {
    const { stress } = exportOf(seedDb());
    expect(stress.extensions_census).toEqual({ resources: 0, declaring: {} });
    for (const i of stress.intents as Record<string, unknown>[]) expect("extensions_declared" in i).toBe(true);
  });
});
