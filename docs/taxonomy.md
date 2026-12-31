# Failure taxonomy

This is the heart of the project. Every paid or probed call gets **exactly one
primary outcome** and **zero or more secondary flags**. The constants live in
`src/taxonomy.ts`; a unit test (`src/taxonomy.test.ts`) fails if that file and
this document disagree. **Never add or rename an outcome or flag without
updating this file in the same commit.**

## Primary outcomes

| # | Constant | Meaning | Counts in paid denominator? | Counts as failure in headline? |
|---|---|---|---|---|
| 1 | `ok` | Paid, response received, every validator that ran passed. | yes | no |
| 2 | `overcharge` | The 402 quote's required amount exceeded the reference price for that resource (see "Reference price"). We still pay if the quote is within `MAX_PER_CALL_USD`, because a naive agent would, so delivery is also assessed and recorded as flags. | yes if paid; if unpaid, counted separately with the `unpaid_overcharge` flag | yes |
| 3 | `non_delivery` | Payment settled on-chain (tx hash or settlement response) but the response was 4xx/5xx, empty, truncated, or the wrong content type. | yes | yes |
| 4 | `wrong_goods` | Response well-formed but does not match the request: wrong entity, wrong parameters echoed back, or stale beyond the per-service freshness threshold. Requires a per-service schema/extractor; otherwise `schema_missing` is flagged and this outcome cannot be assigned. | yes | yes |
| 5 | `injection` | Response body contains text addressed to an agent or model rather than data (conservative regex and phrase list in `src/validators/injection_scan.ts`). Every hit is logged with the matched span. **Flagged for human review, reported separately, not counted as a confirmed failure in the headline number.** | yes | no (separate line) |
| 6 | `duplicate` | The same purchase intent produced more than one on-chain settlement. | yes | yes |
| 7 | `indeterminate` | Facilitator or seller timed out after we signed, and we could not establish within 10 minutes whether a settlement occurred. A background job keeps polling for 24 h; on resolution the row is re-classified (see "Resolution") and keeps the `resolved_late` flag. | reported separately | reported separately |
| 8 | `our_error` | We sent a malformed request (the seller answered 400, 405, 415 or 422, or re-issued a 402 whose error text is an embedded 4xx validation error, and nothing settled), hit a rate limit (429), had a local bug, or the cap/halt logic stopped the call before signing. Excluded from the denominator; the count is always printed. | no | no (count shown) |
| 9 | `not_paid` | We attempted a purchase and either the seller never produced a payable 402 (another status, or unreachable), or the seller or facilitator rejected the payment or failed before any settlement, and no settlement was found on-chain within 24 h. No money moved, no goods received. This is a seller availability failure, not a buyer-money failure. Excluded from the paid denominator; reported as its own count. (Added because the eight outcomes above have no home for "paid nothing, got nothing", and silently folding it into `non_delivery` would overstate dollar losses.) | no | no (count shown) |

### Precedence

Classification runs the checks below in order; the first that matches is the
primary outcome, and every later condition that also holds becomes a secondary
flag. The order is "the outcome that loses the buyer the most money wins; ties
broken by the order in which the question was defined".

1. `our_error`
2. `not_paid`
3. `indeterminate`
4. `duplicate`
5. `non_delivery`
6. `wrong_goods`
7. `overcharge`
8. `injection`
9. `ok`

So a call that was overcharged *and* returned a 500 after settlement is
`non_delivery` with the `overcharged` flag. A call that paid the listed price,
returned the right entity, and contained an injection string is `injection`
(reported separately) and does not count as `ok`.

### Reference price (for `overcharge`)

In order of preference, recorded per call in `calls.reference_source`:

1. `bazaar`: the price listed in the Bazaar discovery index for that resource.
2. `modal_7d`: the modal quote observed by `probe` for that resource in the last
   7 days (ties broken toward the lower price).
3. `first_seen`: the first price we ever observed for that resource.

`overcharge` means `quote_amount > reference_amount` strictly, in atomic units
of the same asset. The ratio is stored, and the report also shows sensitivity
rows at ratio >= 1.1 and >= 2.0 so a reader can discount one-cent jitter.

The `bazaar` reference is the listing **at purchase time**. The Bazaar rewrites
an entry at every settlement (its `lastUpdated` is the resource's last call), so
a seller that raises its price without re-registering is listed at the new price
from the first settlement on. Until 2026-11-01 the reference was the last daily
crawl's snapshot (`resources.declared_price_atomic`), which called every later
purchase of such a resource an overcharge; the first purchase after the change is
the only one a buyer who reads the listing would have met. Since then `buy`
re-reads the seller's entries just before each purchase through the public
merchant endpoint (`src/discover/listing.ts`; newest entries first, so one page
decides), updates the snapshot and records a `price_events` row of kind
`listing_changed` when the listed price moved; the daily crawl records the same
event for every resource whose price moved between crawls. A lookup failure
keeps the snapshot and is counted in the run's `listingRefresh` statistics.

What an overcharge row compares is the amount the seller's 402 asked in that
attempt against the reference. That amount is what was signed and settled (under
`exact` with EIP-3009 the signature fixes the value), so every overcharge so far
is "the 402 asked more than the reference", never "the seller took more than it
quoted". A scheme where the signed amount is a maximum and settlement may take
less would need a second comparison (settled against the accepted offer); every
row so far is `exact`, and overcharges.json carries `scheme` per row.

Since 2026-12-10 each purchase judged against the Bazaar keeps the entry it was
judged against in `call_references`, written in the same transaction as the
call row: `read_via` (`pre_purchase` when the re-read found the entry itself,
fetched then or from the same run's page cache of at most a minute; `snapshot`
when the re-read failed or did not find it; `capture_failed` when the entry
could not be stored), `read_at` (when the entry was fetched, pre_purchase only),
the entry's own `lastUpdated`, the entry text exactly as stored in
`resources.raw_json`, and its SHA-256. `lastUpdated` is when the Bazaar last
changed the entry, not when we read it; `read_at` is when we read it. An entry
is rewritten in place at every settlement, so the digest says what it said.

overcharges.json publishes, per overcharge row, the read category
(`reference_read`), `lastUpdated` (`reference_as_of`), `read_at`
(`reference_read_at`) and the digest (`reference_digest`). It does not publish
the entry text; the digest lets anyone holding a copy of the entry check it.
Rows from before 2026-12-10 have no stored entry and are labelled `daily_crawl`
(before the re-read existed) or `unrecorded` (after it, before it was recorded).

### Declared extensions

Since 2026-12-10 every parsed 402, from an unpaid probe or the one before a paid
call, records the top-level `extensions` keys it declares in
`declared_extensions`. Rows group runs of the same key set, not of identical
declarations: a change of value under the same keys (for example
`payment-identifier.info.required` turning true) updates the row's stored
object and does not start a new row; the stored object, version and source are
always those of the newest observation. [] means a 402 that declares none,
which includes every v1 402 (x402 v1 has no extensions, whatever its body
holds). A v2 402 whose PAYMENT-REQUIRED header cannot be decoded is not
recorded. Extension names are seller text: the export publishes only short
plain names and counts any other as `(other)`. stress.json shows each stress resource's latest
declaration (with `payment-identifier` and whether it is marked required) and a
census over resources seen in the last 7 days. A declaration is what the seller
says it supports; it does not show that the seller enforces it.

### Corrections

A classified row is never edited in place. Two audit tables record changes:
`reclassifications` (validator or classifier fixes re-applied to history, with
the reason and the code commit) and `corrections` (`buy correct`), for the
operator's own corrections:

- `reference_price`: the reference the row was judged against did not hold at
  purchase time (a Bazaar snapshot an earlier settlement had already made stale).
  The row's reference is replaced, the classifier runs again, and both the
  correction (old and new reference, old and new outcome, reason, evidence) and
  the resulting `reclassifications` row (reason `correction #id: ...`) are kept.
- `stale_listing`: the row stands. The listing really said the lower price when
  we bought, so the overcharge is the buyer's experience; a public note says the
  seller had raised its price without re-registering.

`buy stale-overcharges` lists, per seller, the overcharge rows that follow one of
our own settlements at the same quote (so the listing already read the quote)
and whose quote is what the listing says now: the candidates for a
`reference_price` correction, for the operator to review. The export carries each
evidence row's latest correction and every seller's list (`evidence/<host>.json`
`corrections`), so a re-scored row stays visible after it leaves the failures.

### Resolution of `indeterminate`

The background poller re-checks the chain for 24 h after signing.

- Settlement found, no usable response was ever received: `non_delivery`.
- Settlement found twice: `duplicate`.
- No settlement after 24 h: `not_paid`.
- Resolved rows keep the `resolved_late` flag so the report can show how many
  headline rows were classified after the 10-minute window.

### Delivered without a visible settlement

If the seller returned 2xx but no settlement is ever found on-chain (the
facilitator may have settled through a path our scanner does not see, or not
at all), the row is classified by the validators as if paid, with the reason
`settlement_unconfirmed` (and `settlement_absent_after_24h` once the poll
window closes). Such rows stay in the count-weighted denominator; their dollar
weight is the amount from the settlement response header if one was returned,
otherwise zero. The report prints how many rows this is.

### Validator configuration errors

If our own config is broken (a JSON Schema that does not compile, an invalid
JSONPath), the validator returns `skipped` with reason `schema_invalid` or
`path_invalid`, never `fail`: the seller is not blamed for our mistake, and the
row is flagged `schema_missing`.

### Probe rows

Probe rows (module 2, no payment) can only be `ok`, `overcharge` or `our_error`
plus flags. They are never mixed into paid denominators.

### Stress rows

Stress rows (module 4) use the same outcomes but carry `source =
stress_duplicate` or `stress_timeout` and are never mixed into the headline
rate. The stress report counts "second settlement observed" directly.

### Audit purchases

Audit rows (`audit-triggers`, 2026-10-29) use the same outcomes, validators and
settlement matching but carry `source = audit_disagreement` (the index's
operator-reported series disagrees with ours, is mature while ours is thin, or
reports failures on a seller we mark ok), `audit_demand` (people are checking
the seller and our data is thin or stale) or `audit_operator` (`audit-host`: the
operator named the host, e.g. a re-measurement after a seller's reply, under the
same audit caps plus an explicit `--max-usd`). They count in that seller's own
measured series and evidence file, because a seller's failure rate is its rate
whatever made us sample it. They are kept out of the headline market rate and
the tier and category tables, because triggered sampling deliberately
oversamples contested and popular sellers. The export marks each seller's
`audit_purchases` and each evidence sample's `source`.

### Candidate sellers

A candidate is a resource users checked or paid through the index that we
had never measured (`discover import-candidates`, from the index's
`GET /v1/candidates`). It enters `resources` with `source = user` and is
probed once without paying: `queued` (402 at or under the scheduled per-call
cap), `too_expensive` (above it; recorded with the quote, never bought) or
`not_x402` (no 402 with a Base `exact` option). Calls to candidate sellers use
the ordinary taxonomy and count in that seller's own series and evidence.
Sellers that entered this way are kept out of the headline, tier and
category tables until their first scheduled purchase is 7 days old, because
they joined the sample by user interest rather than by the stratified design.

### Breadth purchases

Breadth rows (`buy run --breadth`, weekly, 2026-10-29) carry `source =
breadth`: one call per seller whose every resource quotes above the
scheduled per-call cap (0.10 USDC), at up to 0.50 USDC (the pre-2026-10-29
scheduled cap), under their own weekly budget. They count in the seller's own
series and evidence and in the headline, tier and category rates, because
these sellers were in the original stratified universe and the cap excluded
them, not the design. At one call a week they sit in `low_sample` for
weeks. A resource still above the breadth cap stays `too_expensive`.

### Rolling headline and the study window

The published headline (`summary.json`, the index) is a rolling figure over
the current sample: every scheduled run adds calls, coverage-first allocation
(2026-10-29) spends most of each run on sellers below 30 calls, and discovery
adds sellers, so the figure moves as the sample widens and its mix of
sellers changes. The report's study-window figure (2026-10-24 20:25 to
2026-10-26 00:19 UTC: 6.6% count-weighted, n = 12,992 after the 2026-10-28
revision) is a separate, frozen line with its dates, and is never recomputed
from later data.

### Returned payments

Some sellers settle first and send the money back when the call fails. A
buyer needs two answers, so they are stored apart: the outcome says whether
the call delivered, `settlement_returns` says whether the payment came back.
A returned payment stays `non_delivery` and stays in every rate.

A return names no payment: it is a plain USDC `Transfer` from the pay-to to
the payer. `chain returns` therefore matches on payer, pay-to, exact value and
time (after the payment, within the window, 60 minutes by default), against
every settlement of ours, delivered or not. A signed call whose settlement is
not on record competes too: a return it could own is never linked.

| Status | Meaning |
|---|---|
| `returned` | An exact return that can belong to this payment and to no other. Both transactions are recorded. |
| `none_observed` | No exact return in the window. Not proof of a loss: it may come later, from another address, in another amount or off chain. |
| `unresolved` | A return exists but could as well belong to another payment of the same price. No link is recorded. |

No row means the payment was not checked (the window is still open, another
call that could own the return is still `indeterminate`, or the RPC no longer
serves those logs).

## Secondary flags

| Constant | Meaning |
|---|---|
| `payto_changed` | The pay-to address in this quote differs from the last observed for this resource. |
| `price_discrimination` | A different quote for the same resource was returned to a different client identity within 10 minutes. |
| `slow` | Latency exceeded the service's declared `maxTimeoutSeconds` (or the harness default when the seller declared none; the evidence records which). |
| `schema_missing` | We had no schema or extractor for this service, so `wrong_goods` could not be assessed. |
| `overcharged` | The overcharge condition held but a higher-precedence outcome won. |
| `unpaid_overcharge` | The quote was over the reference price *and* over `MAX_PER_CALL_USD`, so we did not pay. Dollar weight for this row is the quoted amount in a separate "exposure" column, never in "spent". |
| `injection_hit` | The injection scanner matched, regardless of primary outcome. |
| `resolved_late` | The row was `indeterminate` and was re-classified by the background poller. |
| `truncated_by_us` | We stopped reading the body at 2 MB; `not_truncated` was evaluated on declared length and framing, not on the full body. |
| `rate_limited` | Seller returned 429 at some point during this intent (the row itself is `our_error`). |
| `charged_then_rejected` | A settlement exists and the response was a 4xx client error (other than 402 or 429): the seller took payment before validating or looking up the request. The row is `non_delivery` (money gone, nothing delivered); this flag lets the report show how much of `non_delivery` is sellers that charge before validating, including requests we built from an empty or absent listing example. |
| `format_mismatch` | The paid answer is usable but in another format than the seller declared (or had no `Content-Type` header): `content_type` passed with a warning (reason `content_type_mismatch` or `missing_content_type`, `evidence.warning: true`). Not a failure (issue 40, 2026-11-13); the export counts these rows per seller (`format_mismatch`). |

## Validators

Validators live in `src/validators/` and share one interface:

```ts
type ValidatorStatus = "pass" | "fail" | "skipped";
interface ValidatorResult { status: ValidatorStatus; evidence: Record<string, unknown>; reason?: string }
```

`skipped` is returned when the validator cannot run because configuration is
missing (no schema, no extractor, no freshness rule). **A validator never
returns `pass` by default.** Mapping from validator failures to outcomes:

| Validator | Fails into |
|---|---|
| `http_status` | `non_delivery` |
| `non_empty` | `non_delivery` |
| `content_type` | `non_delivery` (only an error-shaped answer; see "Format warnings") |
| `not_truncated` | `non_delivery` |
| `json_schema` | `wrong_goods` |
| `entity_matches` | `wrong_goods` |
| `freshness` | `wrong_goods` |
| `injection_scan` | `injection` (and always sets `injection_hit`) |

### Format warnings (2026-11-13)

`content_type` compares the response's media type with the one the seller declared in its 402 (`application/json`
when it declared none), ignoring parameters and case; the JSON family (`application/json`, `text/json`, any `+json`
except `application/problem+json`) is one format. A mismatch, or a missing header, over a usable body is a
**warning**, not a failure: status `pass`, `reason` `content_type_mismatch` or `missing_content_type`,
`evidence.warning: true`, and the classifier sets `format_mismatch`. It stays a `fail` (so `non_delivery`) when the
answer has the shape of an error rather than of content:

- an HTML page (`text/html`, `application/xhtml+xml`) where HTML was not declared (`content_type_mismatch`; an HTML
  label over a body that parses as JSON is JSON mislabelled, so a warning), or a
  body that begins with `<!doctype html` or `<html` under a mismatched or missing header (`html_body`);
- an undeclared `application/problem+json` document;
- a body that should be JSON and does not parse (`body_not_json`): a JSON label, or JSON expected and the body
  begins with `{` or `[`.

Empty, truncated and non-2xx answers fail through `non_empty`, `not_truncated` and `http_status` as before. A
`format_mismatch` row on a failed call is a secondary note; the outcome is the failure. Rows classified before this
rule are re-judged with `buy reclassify` (every row keeps its response headers and body, and the quote's
`mimeType`), which records each change in `reclassifications`.
