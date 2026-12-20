// The CLI's default values (render and dev without --values) are the
// core's: every vector of templates/defaults.json.
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { defaultInstant, defaultValues, scenarioDraft, scenarioNames } from "../src/defaults.ts";

const VECTORS = fileURLToPath(new URL("./fixtures/spec/vectors/templates/defaults.json", import.meta.url));

test("the default values of every vector in templates/defaults.json", () => {
  const doc = JSON.parse(readFileSync(VECTORS, "utf8")) as { vectors: { id: string; template: unknown; expect: { values: unknown; at: unknown } }[] };
  assert.ok(doc.vectors.length >= 4);
  for (const v of doc.vectors) {
    assert.deepEqual(JSON.parse(JSON.stringify(defaultValues(v.template))), v.expect.values, v.id);
    assert.equal(defaultInstant(v.template) ?? null, v.expect.at, v.id);
  }
});

test("a default scenario with no values has none", () => {
  const template = { scenarios: { Night: { at: "2026-07-17T23:30:00Z" } }, inputs: { type: "object", properties: { a: { type: "number" } } } };
  assert.deepEqual({ ...defaultValues(template) }, {});
  assert.equal(defaultInstant(template), "2026-07-17T23:30:00Z");
});

test("no default scenario: no scenarios, several without default_scenario, or a name that is no scenario", () => {
  const inputs = { type: "object", properties: { room: { type: "string" } } };
  assert.deepEqual({ ...defaultValues({ inputs }) }, {});
  const two = { A: { values: { room: "A" } }, B: { values: { room: "B" } } };
  assert.deepEqual({ ...defaultValues({ scenarios: two }) }, {});
  assert.deepEqual({ ...defaultValues({ scenarios: two, default_scenario: "C" }) }, {});
  assert.deepEqual({ ...defaultValues({ scenarios: { A: { values: { room: "A" } } }, default_scenario: 1 }) }, {});
  assert.equal(defaultInstant({ inputs }), undefined);
});

test("default_scenario names the default wherever it is: an integer-like name that is not first", () => {
  const text = '{"default_scenario": "12", "scenarios": {"Morning": {"values": {"room": "Den"}}, "12": {"values": {"room": "Noon"}, "at": "2026-07-17T12:00:00Z"}}}';
  const template = JSON.parse(text) as unknown;
  assert.deepEqual({ ...defaultValues(template) }, { room: "Noon" });
  assert.equal(defaultInstant(template), "2026-07-17T12:00:00Z");
  // JSON.parse puts "12" first; the written order is "Morning" first. Neither decides.
  assert.equal(Object.keys((template as { scenarios: object }).scenarios)[0], "12");
  const named = JSON.parse('{"default_scenario": "Morning", "scenarios": {"Morning": {"values": {"room": "Den"}}, "12": {"values": {"room": "Noon"}}}}') as unknown;
  assert.deepEqual({ ...defaultValues(named) }, { room: "Den" });
});

test("an input named __proto__ is an input like any other", () => {
  const values = defaultValues(JSON.parse('{"scenarios": {"A": {"values": {"__proto__": {"polluted": true}, "constructor": "x"}}}}'));
  assert.equal(Object.getPrototypeOf(values), null);
  assert.equal(({} as Record<string, unknown>).polluted, undefined);
  assert.deepEqual(Object.keys(values), ["__proto__", "constructor"]);
  assert.equal(JSON.stringify(values), '{"__proto__":{"polluted":true},"constructor":"x"}');
});

test("render without --values: the template's own sample values, drawn at their instant; a relative --at counts from it", async () => {
  const { mkdtempSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { request } = await import("../src/cli.ts");
  const dir = mkdtempSync(join(tmpdir(), "aivi-defaults-"));
  const file = join(dir, "card.json");
  const text = '{"default_scenario": "Sunset", "scenarios": {"0": {"values": {}}, "Sunset": {"values": {"until": "2026-07-17T17:37:00+02:00"}, "at": "2026-07-17T17:07:00+02:00"}}, "families": ["system_small"]}';
  writeFileSync(file, text);
  let { req } = request({ template: file, families: [], modes: [] });
  assert.deepEqual({ ...(req.values as object) }, { until: "2026-07-17T17:37:00+02:00" });
  assert.equal(req.defaultAt, "2026-07-17T15:07:00.000Z");
  assert.equal(req.at, undefined);
  ({ req } = request({ template: file, families: [], modes: [], at: "+30m" }));
  assert.equal(req.at, "2026-07-17T15:37:00.000Z");
  assert.equal(req.defaultAt, undefined);
  // `now` is the clock's now, not the default instant; an absolute --at is as written.
  ({ req } = request({ template: file, families: [], modes: [], at: "now" }));
  assert.ok(Math.abs(Date.parse(req.at!) - Date.now()) < 60_000);
  ({ req } = request({ template: file, families: [], modes: [], at: "2026-08-01T10:00:00Z" }));
  assert.equal(req.at, "2026-08-01T10:00:00.000Z");
  // A values file is drawn as before: now, or --at from now.
  const values = join(dir, "values.json");
  writeFileSync(values, '{"until": "2030-01-01T00:00:00Z"}');
  ({ req } = request({ template: file, valuesPath: values, families: [], modes: [] }));
  assert.equal(req.defaultAt, undefined);
  assert.equal(req.at, undefined);
  ({ req } = request({ template: file, valuesPath: values, families: [], modes: [], at: "+30m" }));
  assert.ok(Math.abs(Date.parse(req.at!) - (Date.now() + 30 * 60_000)) < 60_000);
});

test("a draft drawn at the default instant needs a server that passes defaultAt on", async () => {
  const { needs } = await import("../src/cli.ts");
  const { SERVER_FEATURES } = await import("../src/server.ts");
  const draft = { template: {}, values: {}, renders: [] };
  assert.deepEqual(needs(draft), []);
  assert.deepEqual(needs({ ...draft, at: "2026-07-17T15:07:00Z" }), ["at"]);
  assert.deepEqual(needs({ ...draft, defaultAt: "2026-07-17T15:07:00Z" }), ["default_at"]);
  // This server says it can, so a newer aivi can tell an older one, which would drop the field.
  assert.ok((SERVER_FEATURES as readonly string[]).includes("default_at"));
});

test("limited compact regions: declared when the template reads $limited, and what a server must pass on", async () => {
  const { declaredFamilies, forServer, needs } = await import("../src/cli.ts");
  const { SERVER_FEATURES } = await import("../src/server.ts");
  const regions = { lock_screen: {}, compact_leading: {}, compact_trailing: {}, minimal: {} };
  assert.deepEqual(declaredFamilies({ families: [], activity: { regions } }), ["lock_screen", "compact_leading", "compact_trailing", "minimal", "island_compact"]);
  assert.deepEqual(declaredFamilies({ activity: { regions: { ...regions, compact_leading: { type: "text", text: "={$limited ? 'A' : 'Abc'}" } } } }),
    ["lock_screen", "compact_leading", "compact_trailing", "minimal", "compact_leading_limited", "compact_trailing_limited", "island_compact", "island_compact_limited"]);
  // Only the compact regions the template declares.
  assert.deepEqual(declaredFamilies({ activity: { regions: { lock_screen: {}, compact_trailing: { text: "$limited" } } } }),
    ["lock_screen", "compact_trailing", "compact_trailing_limited", "island_compact", "island_compact_limited"]);

  const named = { template: {}, values: {}, renders: [{ family: "compact_leading_limited", mode: "dark", image: false }] };
  assert.deepEqual(needs(named), ["limited_island"]);
  assert.deepEqual(needs({ ...named, renders: [{ family: "compactTrailingLimited", mode: "dark", image: false }] }), ["limited_island"]);
  // Implied: no server is refused for it; an older one is sent the rest.
  const implied = { ...named, renders: [{ family: "compact_leading", mode: "dark", image: false }, ...named.renders], limitedIfSupported: true };
  assert.deepEqual(needs(implied), []);
  assert.deepEqual(forServer(implied, ["at"]).renders.map((r) => r.family), ["compact_leading"]);
  assert.equal(forServer(implied, SERVER_FEATURES), implied);
  assert.equal(forServer(named, ["at"]), named);
  assert.ok((SERVER_FEATURES as readonly string[]).includes("limited_island"));
});

test("render --png without --family asks for the limited regions of a template that reads $limited, as implied", async () => {
  const { request } = await import("../src/cli.ts");
  const { mkdtempSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "aivi-limited-"));
  const file = join(dir, "a.json");
  writeFileSync(file, JSON.stringify({ activity: { regions: { compact_leading: { type: "text", text: "={$limited}" }, minimal: {} } }, scenarios: { A: { values: {} } } }));
  let { req } = request({ template: file, families: [], modes: [], png: dir });
  assert.deepEqual(req.renders.map((r) => `${r.family}/${r.mode}`),
    ["compact_leading/dark", "minimal/dark", "compact_leading_limited/dark", "island_compact/dark", "island_compact_limited/dark"]);
  assert.equal(req.limitedIfSupported, true);
  ({ req } = request({ template: file, families: ["compact_leading_limited"], modes: [], png: dir }));
  assert.equal(req.limitedIfSupported, undefined, "named: refused by a phone that can't");
});

test("the whole Island's pictures: declared with the regions they draw, what a server must pass on, and why they were left out", async () => {
  const { declaredFamilies, forServer, needs, islandLeftOut } = await import("../src/cli.ts");
  const { SERVER_FEATURES, isIslandPicture } = await import("../src/server.ts");
  const regions = { lock_screen: {}, compact_leading: {}, compact_trailing: {}, minimal: {} };
  assert.deepEqual(declaredFamilies({ activity: { regions: { ...regions, expanded_center: {} } } }),
    ["lock_screen", "compact_leading", "compact_trailing", "minimal", "expanded_center", "island_expanded", "island_compact"]);
  // A widget has no Island.
  assert.deepEqual(declaredFamilies({ families: ["system_small"] }), ["system_small"]);
  for (const name of ["island_expanded", "islandCompact", "island_compact_limited", "islandCompactLimited"]) assert.ok(isIslandPicture(name), name);
  for (const name of ["island_minimal", "compact_leading", "island"]) assert.ok(!isIslandPicture(name), name);

  const named = { template: {}, values: {}, renders: [{ family: "island_expanded", mode: "dark", image: true }] };
  assert.deepEqual(needs(named), ["whole_island"]);
  // Implied: no server is refused for it; an older one is sent the rest.
  const implied = { ...named, renders: [{ family: "lock_screen", mode: "light", image: true }, ...named.renders], islandIfSupported: true };
  assert.deepEqual(needs(implied), []);
  const older = forServer(implied, ["at", "limited_island"]);
  assert.deepEqual(older.renders.map((r) => r.family), ["lock_screen"]);
  assert.equal("islandIfSupported" in older, false);
  assert.equal(forServer(implied, SERVER_FEATURES), implied);
  assert.equal(forServer(named, ["at"]), named);
  assert.ok((SERVER_FEATURES as readonly string[]).includes("whole_island"));

  // One note says which were left out and what to do.
  const phone = (features: string[]) => ({ device: {}, app: {}, spec: [1], features, connectedAt: "" });
  assert.equal(islandLeftOut(implied, SERVER_FEATURES, phone(["whole_island"])), undefined);
  assert.equal(islandLeftOut(named, SERVER_FEATURES, phone([])), undefined, "named: refused instead");
  const app = islandLeftOut(implied, SERVER_FEATURES, phone(["limited_island"]));
  assert.deepEqual(app?.families, ["island_expanded"]);
  assert.match(app!.message, /^left out island_expanded: the phone's Aivi can't draw the whole Dynamic Island yet; update Aivi on the phone/);
  // The build the phone runs, when it said.
  const built = islandLeftOut(implied, SERVER_FEATURES, { ...phone(["limited_island"]), app: { version: "2.5.0", build: "1290" } });
  assert.match(built!.message, /^left out island_expanded: the phone runs Aivi 2\.5\.0 \(1290\), which can't draw the whole Dynamic Island yet; update Aivi on the phone to draw them$/);
  assert.match(islandLeftOut(implied, ["at"], phone(["whole_island"]))!.message, /older than this aivi .* restart it/);
});

test("--family all draws every declared family and region as --png without --family does, the Island's in dark; named pictures are not implied", async () => {
  const { request } = await import("../src/cli.ts");
  const { mkdtempSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "aivi-all-"));
  const file = join(dir, "a.json");
  writeFileSync(file, JSON.stringify({
    activity: { regions: { lock_screen: {}, compact_leading: {}, compact_trailing: {}, minimal: {}, expanded_leading: {}, expanded_center: {} } },
    scenarios: { A: { values: {} } },
  }));
  let { req } = request({ template: file, families: ["all"], modes: ["light", "dark"] });
  assert.deepEqual(req.renders.map((r) => `${r.family}/${r.mode}`), [
    "lock_screen/light", "lock_screen/dark", "compact_leading/dark", "compact_trailing/dark", "minimal/dark",
    "expanded_leading/dark", "expanded_center/dark", "island_expanded/dark", "island_compact/dark",
  ]);
  assert.equal(req.islandIfSupported, true);
  assert.equal(req.renders.some((r) => r.image), false, "pictures only with --png");
  ({ req } = request({ template: file, families: ["all"], modes: [], png: dir }));
  assert.ok(req.renders.every((r) => r.image));
  ({ req } = request({ template: file, families: ["island_expanded"], modes: [], png: dir }));
  assert.deepEqual(req.renders, [{ family: "island_expanded", mode: "light", image: true }]);
  assert.equal(req.islandIfSupported, undefined, "named: refused by a phone that can't");
  writeFileSync(file, JSON.stringify({ scenarios: { A: { values: {} } } }));
  assert.throws(() => request({ template: file, families: ["all"], modes: [] }), /--family all draws every family the template declares, and a\.json declares none/);
});

test("aivi dev watches the pictures the template and the values name, existing or not, and follows edits", async () => {
  const { watchedFiles, request } = await import("../src/cli.ts");
  const { mkdtempSync, realpathSync, writeFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "aivi-watch-")));
  try {
    const template = join(dir, "card.json");
    const values = join(dir, "values.json");
    const doc = (cover: string) => JSON.stringify({ scenarios: { Default: { values: { cover: `sample:${cover}`, note: "sample:not a reference" } } } });
    writeFileSync(template, doc("cover.png"));
    writeFileSync(values, JSON.stringify({ rows: [{ photo: "sample:row.webp" }] }));
    const d = { template, valuesPath: values, families: [], modes: [] };
    assert.deepEqual(watchedFiles(d), [template, values, join(dir, "cover.png"), join(dir, "row.webp")], "not there yet, still watched");
    // A missing picture stops a draft here, with its name.
    assert.throws(() => request(d), /sample:cover\.png: no file/);
    writeFileSync(template, doc("new.jpg"));
    assert.deepEqual(watchedFiles(d), [template, values, join(dir, "new.jpg"), join(dir, "row.webp")], "the edit is followed");
    writeFileSync(template, "{ not json");
    assert.deepEqual(watchedFiles(d), [template, values], "unreadable: the files themselves");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a scenario is drawn over the sample values, at its own instant, else the default instant", () => {
  const template = {
    inputs: { type: "object", properties: { gate: { type: "string" }, status: { type: "string" }, delay: { type: "number" } } },
    default_scenario: "On time",
    scenarios: {
      "On time": { values: { gate: "B12", status: "On time" }, at: "2026-12-05T08:00:00+01:00" },
      "Gate change": { values: { gate: "C3", delay: 15, undeclared: 1 }, at: "2026-12-05T09:30:00+01:00" },
      Boarding: { values: { status: "Boarding" } },
    },
  };
  assert.deepEqual(scenarioNames(template), ["On time", "Gate change", "Boarding"]);
  const change = scenarioDraft(template, "Gate change", defaultValues(template))!;
  // Each input the scenario sets replaced in place, the rest kept; only declared inputs are taken.
  assert.deepEqual(JSON.parse(JSON.stringify(change)), { name: "Gate change", values: { gate: "C3", status: "On time", delay: 15 }, at: "2026-12-05T09:30:00+01:00" });
  assert.deepEqual(Object.keys(change.values), ["gate", "status", "delay"]);
  // No `at` of its own: the default scenario's.
  assert.equal(scenarioDraft(template, "Boarding", defaultValues(template))!.at, "2026-12-05T08:00:00+01:00");
  // Over a values file's values instead of the sample values.
  assert.deepEqual({ ...scenarioDraft(template, "Boarding", { gate: "A1", extra: true })!.values }, { gate: "A1", extra: true, status: "Boarding" });
  // Names compare as written: no such scenario.
  assert.equal(scenarioDraft(template, "boarding", {}), undefined);
  assert.equal(scenarioDraft(template, "toString", {}), undefined);
  assert.equal(scenarioDraft({ inputs: template.inputs }, "Boarding", {}), undefined);
  assert.deepEqual(scenarioNames({}), []);
});

test("a scenario draft without any instant has none, and an input named __proto__ is an input", () => {
  const template = JSON.parse('{"inputs": {"type": "object", "properties": {"__proto__": {"type": "string"}}}, "scenarios": {"A": {"values": {"__proto__": "x"}}, "B": {}}}') as unknown;
  const a = scenarioDraft(template, "A", {})!;
  assert.equal("at" in a, false);
  assert.equal(Object.getPrototypeOf(a.values), null);
  assert.equal(Object.prototype.hasOwnProperty.call(a.values, "__proto__"), true);
  assert.deepEqual(JSON.parse(JSON.stringify(scenarioDraft(template, "B", { k: 1 }))), { name: "B", values: { k: 1 } });
});

test("a scenario's system goes with it; the default scenario's goes with the sample values; malformed members are left to the phone's report", async () => {
  const { defaultSystem, hasScenarioSystem, isScenarioSystem } = await import("../src/defaults.ts");
  const template = {
    inputs: { type: "object", properties: { title: { type: "string" } } }, default_scenario: "Fresh",
    scenarios: {
      Fresh: { values: { title: "Hi" }, system: { updated_ago: 300, stale_after: 900 } },
      Stale: { system: { updated_ago: 3600, stale_after: 1800 } },
      Plain: { values: { title: "Hall" } },
      Broken: { system: { updated_ago: -5, stale_after: "900" } },
    },
  };
  assert.deepEqual(defaultSystem(template), { updated_ago: 300, stale_after: 900 });
  assert.deepEqual(scenarioDraft(template, "Stale", defaultValues(template))?.system, { updated_ago: 3600, stale_after: 1800 });
  // A scenario without system draws none, not the default scenario's.
  assert.equal(scenarioDraft(template, "Plain", defaultValues(template))?.system, undefined);
  assert.deepEqual(scenarioDraft(template, "Broken", {})?.system, {});
  assert.equal(hasScenarioSystem(template), true);
  assert.equal(hasScenarioSystem({ scenarios: { Plain: { values: {} } } }), false);
  assert.equal(hasScenarioSystem({ scenarios: { Odd: { system: null } } }), true, "an older Aivi refuses any system field");
  assert.equal(isScenarioSystem({ updated_ago: 0, stale_after: 604_800 }), true);
  assert.equal(isScenarioSystem({ updated_ago: 0, x: 1 }), false);
});

test("render: the default scenario's system without --values, a scenario's with --scenario, none with a values file alone", async () => {
  const { mkdtempSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { request, needs } = await import("../src/cli.ts");
  const dir = mkdtempSync(join(tmpdir(), "aivi-system-"));
  const file = join(dir, "card.json");
  writeFileSync(file, JSON.stringify({
    inputs: { type: "object", properties: { title: { type: "string" } } }, families: ["system_small"], default_scenario: "Fresh",
    scenarios: { Fresh: { values: { title: "Hi" }, system: { updated_ago: 300 } }, Stale: { system: { updated_ago: 3600, stale_after: 1800 } }, Plain: { values: { title: "Hall" } } },
  }));
  assert.deepEqual(request({ template: file, families: [], modes: [] }).req.system, { updated_ago: 300 });
  assert.deepEqual(request({ template: file, families: [], modes: [], scenario: "Stale" }).req.system, { updated_ago: 3600, stale_after: 1800 });
  assert.equal(request({ template: file, families: [], modes: [], scenario: "Plain" }).req.system, undefined);
  // Kept for a stress sample: the values are longer, not younger.
  assert.deepEqual(request({ template: file, families: [], modes: [], scenario: "Stale", stress: true }).req.system, { updated_ago: 3600, stale_after: 1800 });
  const values = join(dir, "values.json");
  writeFileSync(values, '{"title": "Mine"}');
  const alone = request({ template: file, valuesPath: values, families: [], modes: [] }).req;
  assert.equal(alone.system, undefined);
  // The server must know the feature whenever the template has system: it refuses an older phone.
  assert.ok(needs(alone).includes("system"));
  writeFileSync(file, JSON.stringify({ families: ["system_small"], scenarios: { Only: { values: {} } } }));
  assert.ok(!needs(request({ template: file, families: [], modes: [] }).req).includes("system"));
});
