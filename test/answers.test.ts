// The JSON answers of render, dev and eval: what every render shares said
// once, nothing an agent reads lost.
import { test } from "node:test";
import assert from "node:assert/strict";
import { hoist, shareLets } from "../src/answers.ts";
import { phoneBrief } from "../src/phone.ts";

const stale = { name: "stale", type: "bool", value: false, steps: 6 };
const focus = { name: "focus", type: "object", value: { five_hour: { used: 46, resets: "20:40" }, name: "Claude Code" }, steps: 98 };

test("shareLets: the root lets once, a render keeping only those that differ there", () => {
  const report = {
    errors: [], warnings: [], budget: { views: { used: 23, limit: 150 } },
    renders: [
      { family: "system_small", mode: "light", views: 23, outcome: "body", lets: [stale, focus, { name: "fw", type: "string", value: "5h", steps: 50 }] },
      // The same lets, keys in another order (the phone's objects come in any order).
      { family: "system_small", mode: "dark", views: 23, outcome: "body", lets: [
        { steps: 6, value: false, type: "bool", name: "stale" },
        { name: "focus", steps: 98, type: "object", value: { name: "Claude Code", five_hour: { resets: "20:40", used: 46 } } },
        { name: "fw", type: "string", value: "5h", steps: 50 },
      ] },
      // A let that reads $family differs here.
      { family: "accessory_inline", mode: "light", views: 3, outcome: "body", lets: [stale, focus, { name: "fw", type: "string", value: "5", steps: 50 }] },
      // The whole Island's pictures evaluate none.
      { family: "island_expanded", mode: "dark", views: 9, outcome: "body" },
    ],
  };
  const shared = shareLets(report) as Record<string, unknown>;
  assert.deepEqual(shared.lets, report.renders[0]!.lets);
  assert.deepEqual(shared.renders, [
    { family: "system_small", mode: "light", views: 23, outcome: "body" },
    { family: "system_small", mode: "dark", views: 23, outcome: "body" },
    { family: "accessory_inline", mode: "light", views: 3, outcome: "body", lets: [{ name: "fw", type: "string", value: "5", steps: 50 }] },
    { family: "island_expanded", mode: "dark", views: 9, outcome: "body" },
  ]);
  for (const key of ["errors", "warnings", "budget"]) assert.deepEqual(shared[key], (report as Record<string, unknown>)[key], key);
  assert.ok(JSON.stringify(shared).length < JSON.stringify(report).length);

  // Rebuilt, each render's lets are what the phone sent: nothing is lost.
  const base = new Map((shared.lets as { name: string }[]).map((l) => [l.name, l]));
  for (const [i, r] of (shared.renders as { lets?: { name: string }[] }[]).entries()) {
    const sent = report.renders[i]!.lets;
    if (!sent) { assert.equal(r.lets, undefined); continue; }
    const own = new Map((r.lets ?? []).map((l) => [l.name, l]));
    assert.deepEqual(sent.map((l) => own.get(l.name) ?? base.get(l.name)).map((l) => JSON.stringify(l, Object.keys(l!).sort())),
      sent.map((l) => JSON.stringify(l, Object.keys(l).sort())), `render ${i}`);
  }
});

test("shareLets leaves a report without lets, without renders, or not a report, as it is", () => {
  const noLets = { errors: [], renders: [{ family: "system_small", mode: "light", outcome: "body" }] };
  assert.equal(shareLets(noLets), noLets);
  const refused = { errors: [{ code: "field.unknown" }], renders: [] };
  assert.equal(shareLets(refused), refused);
  assert.equal(shareLets(undefined), undefined);
  assert.equal(shareLets("text"), "text");
  const already = { lets: [], renders: [{ lets: [stale] }] };
  assert.equal(shareLets(already), already, "a report that says its lets once itself");
});

test("hoist: each key once, an entry keeping it only where it differs", () => {
  const phone = { name: "iPhone", aivi: "2.6.0 (1394)" };
  const { shared, entries } = hoist([
    { scenario: "A", session: "pet", onScreen: "pet", phone, rttMs: 80 },
    { scenario: "B", session: "pet", onScreen: "pet", phone: { aivi: "2.6.0 (1394)", name: "iPhone" }, rttMs: 90 },
    { scenario: "C", session: "pet", onScreen: "other", phone: { name: "iPad", aivi: "2.6.0 (1394)" }, rttMs: 70 },
  ], ["session", "onScreen", "phone", "missing"]);
  assert.deepEqual(shared, { session: "pet", onScreen: "pet", phone });
  assert.deepEqual(entries, [
    { scenario: "A", rttMs: 80 }, { scenario: "B", rttMs: 90 },
    { scenario: "C", onScreen: "other", phone: { name: "iPad", aivi: "2.6.0 (1394)" }, rttMs: 70 },
  ]);
  assert.deepEqual(hoist([], ["phone"]), { shared: {}, entries: [] });
});

test("phoneBrief: the name, the Aivi that drew it and its system, as far as the phone said them", () => {
  const phone = {
    device: { system: "iOS 27.0.1", model: "iPhone13,3", name: "iPhone" }, app: { version: "2.6.0", build: "1394" }, spec: [1],
    address: "192.168.1.73", connectedAt: "2026-12-12T19:32:08.856Z", protocol: 2 as const,
    templates: { api: "https://api.getaivi.app", reads: ["templates"] }, features: ["at", "eval"],
  };
  assert.deepEqual(phoneBrief(phone), { name: "iPhone", aivi: "2.6.0 (1394)", system: "iOS 27.0.1" });
  assert.deepEqual(phoneBrief({ device: { model: "iPad16,3" }, app: { build: 7 } }), { name: "iPad16,3", aivi: "build 7" });
  assert.deepEqual(phoneBrief({ device: { name: " " }, app: { version: "2.6.0" } }), { aivi: "2.6.0" });
  assert.deepEqual(phoneBrief(null), {});
});
