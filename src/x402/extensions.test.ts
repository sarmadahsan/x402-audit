/** Declared 402 extensions (src/x402/extensions.ts): one row per run of identical declarations, never throws. */
import { describe, expect, it } from "vitest";
import { openDb } from "../db/index.js";
import { extensionsCensus, extensionsOf, latestDeclaredExtensions, recordDeclaredExtensions } from "./extensions.js";

function db2() {
  const db = openDb(":memory:");
  db.prepare("INSERT INTO sellers (id, domain, first_seen_at, last_seen_at) VALUES (1, 's.example', 0, 0)").run();
  for (const id of [1, 2, 3]) db.prepare("INSERT INTO resources (id, seller_id, url, source, raw_json, first_seen_at, last_seen_at) VALUES (?, 1, ?, 'bazaar', '{}', 0, 0)").run(id, `https://s.example/${id}`);
  return db;
}
const PI = { info: { required: false }, schema: { type: "object" } };

describe("declared extensions", () => {
  it("reads the top-level extensions object and nothing else", () => {
    expect(extensionsOf({ x402Version: 2, extensions: { bazaar: {}, "payment-identifier": PI } })).toEqual({ bazaar: {}, "payment-identifier": PI });
    expect(extensionsOf({ x402Version: 1, accepts: [] })).toEqual({});
    expect(extensionsOf("not json")).toEqual({});
    expect(extensionsOf({ extensions: ["x"] })).toEqual({});
  });

  it("the same keys again only move last_seen; a different set opens a new row", () => {
    const db = db2();
    recordDeclaredExtensions(db, { resourceId: 1, ts: 1000, via: "probe", version: 2, envelope: { extensions: { bazaar: {} } } });
    recordDeclaredExtensions(db, { resourceId: 1, ts: 2000, via: "call", version: 2, envelope: { extensions: { bazaar: { x: 1 } } } });
    expect(db.prepare("SELECT COUNT(*) n FROM declared_extensions").get()).toEqual({ n: 1 });
    expect(latestDeclaredExtensions(db, 1)).toMatchObject({ keys: ["bazaar"], since: new Date(1000).toISOString(), as_of: new Date(2000).toISOString(), via: "call", payment_identifier: { declared: false, required: null } });
    recordDeclaredExtensions(db, { resourceId: 1, ts: 3000, via: "probe", version: 2, envelope: { extensions: { "payment-identifier": PI, bazaar: {} } } });
    expect(db.prepare("SELECT COUNT(*) n FROM declared_extensions").get()).toEqual({ n: 2 });
    expect(latestDeclaredExtensions(db, 1)).toMatchObject({ keys: ["bazaar", "payment-identifier"], since: new Date(3000).toISOString(), payment_identifier: { declared: true, required: false } });
  });

  it("a v1 402 is recorded as declaring none; an unparsed 402 is not recorded; unknown resources give null", () => {
    const db = db2();
    recordDeclaredExtensions(db, { resourceId: 2, ts: 1000, via: "probe", version: 1, envelope: { x402Version: 1, accepts: [] } });
    recordDeclaredExtensions(db, { resourceId: 3, ts: 1000, via: "probe", version: null, envelope: undefined });
    expect(latestDeclaredExtensions(db, 2)).toMatchObject({ keys: [], x402_version: 1 });
    expect(latestDeclaredExtensions(db, 3)).toBeNull();
  });

  it("never throws, even when the write fails", () => {
    const db = db2();
    expect(() => recordDeclaredExtensions(db, { resourceId: 999, ts: 1, via: "probe", version: 2, envelope: { extensions: { a: {} } } })).not.toThrow();
  });

  it("the census counts each resource's latest declaration seen since the cutoff", () => {
    const db = db2();
    recordDeclaredExtensions(db, { resourceId: 1, ts: 5000, via: "probe", version: 2, envelope: { extensions: { bazaar: {}, "payment-identifier": PI } } });
    recordDeclaredExtensions(db, { resourceId: 2, ts: 1000, via: "probe", version: 2, envelope: { extensions: { "payment-identifier": PI } } });
    recordDeclaredExtensions(db, { resourceId: 2, ts: 6000, via: "probe", version: 2, envelope: { extensions: { bazaar: {} } } });
    recordDeclaredExtensions(db, { resourceId: 3, ts: 100, via: "probe", version: 2, envelope: { extensions: { bazaar: {} } } });
    expect(extensionsCensus(db, 4000)).toEqual({ resources: 2, declaring: { bazaar: 2, "payment-identifier": 1 } });
  });
});
