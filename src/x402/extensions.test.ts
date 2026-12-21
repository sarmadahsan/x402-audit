/** Declared 402 extensions (src/x402/extensions.ts): one row per run of identical declarations, never throws. */
import { describe, expect, it } from "vitest";
import { openDb } from "../db/index.js";
import { OTHER_EXTENSION, extensionsCensus, extensionsOf, latestDeclaredExtensions, recordDeclaredExtensions } from "./extensions.js";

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

  it("v1 bodies never declare, whatever they hold; an undecodable v2 header records nothing", () => {
    const db = db2();
    recordDeclaredExtensions(db, { resourceId: 1, ts: 1000, via: "probe", version: 2, envelope: { extensions: { "payment-identifier": PI } } });
    // PAYMENT-REQUIRED: ! decodes to nothing; parse402 hands back the raw header string.
    recordDeclaredExtensions(db, { resourceId: 1, ts: 2000, via: "probe", version: 2, envelope: "!" });
    expect(latestDeclaredExtensions(db, 1)).toMatchObject({ keys: ["payment-identifier"], as_of: new Date(1000).toISOString() });
    recordDeclaredExtensions(db, { resourceId: 2, ts: 1000, via: "probe", version: 1, envelope: { x402Version: 1, accepts: [], extensions: { "payment-identifier": PI } } });
    expect(latestDeclaredExtensions(db, 2)).toMatchObject({ keys: [], payment_identifier: { declared: false, required: null } });
  });

  it("an older observation recorded late never replaces the newer one's values", () => {
    const db = db2();
    const piReq = (required: boolean) => ({ extensions: { "payment-identifier": { info: { required } } } });
    recordDeclaredExtensions(db, { resourceId: 1, ts: 2000, via: "probe", version: 2, envelope: piReq(true) });
    // A paid call that started at 1000 finishes after the probe at 2000.
    recordDeclaredExtensions(db, { resourceId: 1, ts: 1000, via: "call", version: 2, envelope: piReq(false) });
    expect(latestDeclaredExtensions(db, 1)).toMatchObject({ as_of: new Date(2000).toISOString(), since: new Date(1000).toISOString(), via: "probe", payment_identifier: { declared: true, required: true } });
    // Late, with other keys: dropped rather than placed out of order.
    recordDeclaredExtensions(db, { resourceId: 1, ts: 1500, via: "call", version: 2, envelope: { extensions: { bazaar: {} } } });
    expect(db.prepare("SELECT COUNT(*) n FROM declared_extensions").get()).toEqual({ n: 1 });
    // Newer with the same keys and a new value: the value moves with the timestamp.
    recordDeclaredExtensions(db, { resourceId: 1, ts: 3000, via: "call", version: 2, envelope: piReq(false) });
    expect(latestDeclaredExtensions(db, 1)).toMatchObject({ as_of: new Date(3000).toISOString(), via: "call", payment_identifier: { required: false } });
  });

  it("counts seller-chosen names that collide with object keys, and publishes only short plain names", () => {
    const db = db2();
    // JSON.parse keeps "__proto__" as an own key, as a decoded seller header would.
    const env = { extensions: JSON.parse('{"constructor":{},"toString":{},"__proto__":{},"bazaar":{},"' + "x".repeat(41) + '":{},"0x' + "a".repeat(40) + '":{}}') as Record<string, unknown> };
    recordDeclaredExtensions(db, { resourceId: 1, ts: 1000, via: "probe", version: 2, envelope: env });
    recordDeclaredExtensions(db, { resourceId: 2, ts: 1000, via: "probe", version: 2, envelope: env });
    const c = extensionsCensus(db, 0);
    expect(c.resources).toBe(2);
    expect(Object.entries(c.declaring)).toEqual(
      // __proto__ and the two over-long names are not short plain names: one (other) per resource.
      [[OTHER_EXTENSION, 2], ["bazaar", 2], ["constructor", 2], ["toString", 2]],
    );
    for (const v of Object.values(c.declaring)) expect(typeof v).toBe("number");
    expect(JSON.stringify(c)).not.toContain("a".repeat(40));
    expect(latestDeclaredExtensions(db, 1)!.keys).toContain(OTHER_EXTENSION);
  });
});
