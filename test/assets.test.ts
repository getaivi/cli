// Asset files (feature `assets`): found in root `assets`, checked, sent in
// the `samples` map beside the sample pictures, refused for an app that
// can't take them, watched by `aivi dev`, and documented in `aivi docs
// assets` (that topic is written and tested with the docs site).
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, createHash } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PreviewServer, PreviewError, SERVER_FEATURES } from "../src/server.ts";
import { CLOSE, newSecret } from "../src/protocol.ts";
import { FakePhone, PNG } from "./fake-phone.ts";
import { checkRequest } from "../src/control.ts";
import { ASSET_BYTES, assetFiles, describeSamples, largeAssets, readSample, sampleFiles, SampleError } from "../src/samples.ts";
import { needs, unsupported, watchedFiles, request } from "../src/cli.ts";

const rejectsWith = (p: Promise<unknown>, code: string, message?: RegExp) =>
  assert.rejects(p, (e: PreviewError) => e instanceof PreviewError && e.code === code && (!message || message.test(e.message)));
const tick = (ms = 50) => new Promise((r) => setTimeout(r, ms));
const draft = { template: { body: { text: "$title" } }, values: { title: "Hi" }, renders: [{ family: "systemSmall", mode: "dark", image: true }] };
/** `draft` whose template declares `names` as asset files, as the server reads which files are assets. */
const withAssets = (...names: string[]) => ({ ...draft, template: { ...draft.template, assets: Object.fromEntries(names.map((n, i) => [`a${i}`, { file: n }])) } });
/** A save's body (base64) declaring `names` as asset files. */
const bodyWith = (...names: string[]) => Buffer.from(JSON.stringify(withAssets(...names).template)).toString("base64");

/** A folder for a template and its pictures, removed after the test. */
function folder(t: { after: (fn: () => void) => void }): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "aivi-assets-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
/** A PNG of `size` bytes (the signature, then noise). */
const png = (size: number) => Buffer.concat([PNG, randomBytes(Math.max(0, size - PNG.length))]);
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");

async function server() {
  const s = new PreviewServer({ secret: newSecret(), bind: "127.0.0.1", host: "127.0.0.1", bonjour: false, name: "test" });
  await s.start();
  return s;
}

test("asset discovery: each literal file of root assets, in order; media, expressions and other names name no file", () => {
  const template = {
    assets: {
      cat: { file: "cat.png", note: "the cat" },
      dark: { file: "cat-dark.png" },
      saved: { media: `https://getaivi.app/t/media/${"a".repeat(64)}.webp` },
      computed: { file: "=name" },
      escape: { file: "../up.png" },
      jpeg: { file: "photo.jpg" },
      notes: "not an object",
    },
  };
  assert.deepEqual(assetFiles(template), [{ id: "cat", name: "cat.png" }, { id: "dark", name: "cat-dark.png" }]);
  assert.deepEqual(assetFiles({}), []);
  assert.deepEqual(assetFiles({ assets: [] }), []);
  assert.deepEqual(assetFiles(null), []);
});

test("asset files: next to the template, one entry for a file that is both a sample and an asset, each checked", (t) => {
  const dir = folder(t);
  const path = join(dir, "card.json");
  writeFileSync(join(dir, "cover.png"), png(1000));
  writeFileSync(join(dir, "sprite.png"), png(2000));
  const template = {
    scenarios: { Default: { values: { cover: "sample:cover.png" } } },
    assets: { cover: { file: "cover.png" }, sprite: { file: "sprite.png" }, again: { file: "sprite.png" } },
  };
  assert.deepEqual(sampleFiles(template, path), [
    { name: "cover.png", path: join(dir, "cover.png"), asset: true },
    { name: "sprite.png", path: join(dir, "sprite.png"), asset: true, sample: false },
  ]);
  const { map } = describeSamples(sampleFiles(template, path));
  assert.deepEqual(Object.keys(map), ["cover.png", "sprite.png"], "one entry each, by file name");

  // Missing, not a PNG, too large: the asset's codes and limit (512 KiB, the stricter for a file that is both).
  const code = (fn: () => unknown) => { try { fn(); } catch (e) { assert.ok(e instanceof SampleError); return [e.code, e.message]; } return undefined; };
  assert.deepEqual(code(() => sampleFiles({ assets: { a: { file: "gone.png" } } }, path))?.[0], "asset_file_missing");
  writeFileSync(join(dir, "fake.png"), Buffer.from("GIF89a not a png"));
  assert.match(String(code(() => sampleFiles({ assets: { a: { file: "fake.png" } } }, path))), /asset_unsupported,asset file fake\.png: .* is not a PNG file/);
  writeFileSync(join(dir, "big.png"), png(ASSET_BYTES + 1));
  assert.match(String(code(() => sampleFiles({ assets: { a: { file: "big.png" } } }, path))), /asset_too_large,.*at most 524288 bytes \(512 KiB\)/);
  // As a sample picture alone, the same file is within the 4 MiB.
  assert.equal(readSample({ name: "big.png", path: join(dir, "big.png") }).length, ASSET_BYTES + 1);
  assert.equal(code(() => sampleFiles({ scenarios: { D: { values: { a: "sample:big.png" } } }, assets: { a: { file: "big.png" } } }, path))?.[0], "asset_too_large");
  if (process.platform !== "win32") {
    symlinkSync(join(dir, "sprite.png"), join(dir, "link.png"));
    assert.match(String(code(() => sampleFiles({ assets: { a: { file: "link.png" } } }, path))), /asset_unsupported,.*symlink/);
  }
  // More than 8 files.
  const nine = Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`a${i}`, { file: `a${i}.png` }]));
  assert.equal(code(() => sampleFiles({ assets: nine }, path))?.[0], "too_many_assets");
});

test("16 entries: 8 sample pictures and 8 asset files go in one map; a 17th, a 9th of a kind, a name twice are refused", (t) => {
  const dir = folder(t);
  const path = join(dir, "card.json");
  const values: Record<string, string> = {};
  const assets: Record<string, { file: string }> = {};
  for (let i = 0; i < 8; i++) {
    writeFileSync(join(dir, `s${i}.png`), png(100 + i));
    writeFileSync(join(dir, `a${i}.png`), png(200 + i));
    values[`s${i}`] = `sample:s${i}.png`;
    assets[`a${i}`] = { file: `a${i}.png` };
  }
  const files = sampleFiles({ scenarios: { D: { values } }, assets }, path);
  assert.equal(files.length, 16);
  assert.equal(Object.keys(describeSamples(files).map).length, 16);
  // Through the control API: at most 16, each kind at most 8, flags as the protocol has them.
  const wire = files.map((f) => ({ ...f }));
  assert.equal(checkRequest({ template: {}, samples: wire }).samples?.length, 16);
  assert.throws(() => checkRequest({ template: {}, samples: [...wire, { name: "x.png", path: join(dir, "x.png") }] }), /at most 16/);
  assert.throws(() => checkRequest({ template: {}, samples: [...wire.slice(0, 8), { name: "s9.png", path: join(dir, "s9.png") }] }), /at most 8 sample pictures/);
  assert.throws(() => checkRequest({ template: {}, samples: Array.from({ length: 9 }, (_, i) => ({ name: `a${i}.png`, path, asset: true, sample: false })) }), /at most 8 asset files/);
  assert.throws(() => checkRequest({ template: {}, samples: [wire[0], wire[0]] }), /named once/);
  assert.throws(() => checkRequest({ template: {}, samples: [{ name: "x.jpg", path, asset: true }] }), /ending in \.png/);
  assert.throws(() => checkRequest({ template: {}, samples: [{ name: "x.png", path, sample: false }] }), /false only for an asset/);
});

test("which files are samples is the template's to say too: a ninth sample marked asset-only is still counted", async (t) => {
  const dir = folder(t);
  const values: Record<string, string> = {};
  const files: { name: string; path: string; asset?: true; sample?: false }[] = [];
  for (let i = 0; i < 9; i++) {
    writeFileSync(join(dir, `s${i}.png`), png(100 + i));
    values[`s${i}`] = `sample:s${i}.png`;
    files.push({ name: `s${i}.png`, path: join(dir, `s${i}.png`), ...(i === 8 ? { asset: true as const, sample: false as const } : {}) });
  }
  const s = await server();
  t.after(() => s.stop());
  const phone = new FakePhone({ port: s.port, secret: s.secret, ready: { features: ["samples", "assets"] } });
  await phone.connect();
  t.after(() => phone.close());
  const template = { body: { text: "x" }, scenarios: { D: { values } }, assets: { a: { file: "s8.png" } } };
  await rejectsWith(s.render({ ...draft, template, samples: files }), "invalid_request", /at most 8 sample pictures/);
  assert.equal(phone.received.filter((m) => m.type === "draft").length, 0);
});

test("32 MiB: files that add up to more are refused locally (invalid_request), before anything is sent", async (t) => {
  const dir = folder(t);
  const path = join(dir, "card.json");
  const values: Record<string, string> = {};
  const assets: Record<string, { file: string }> = {};
  // 8 sample pictures of 4 MiB are 32 MiB already; one asset file passes it.
  const big = png(4 * 1024 * 1024);
  for (let i = 0; i < 8; i++) {
    big[100] = i;
    writeFileSync(join(dir, `s${i}.png`), big);
    values[`s${i}`] = `sample:s${i}.png`;
  }
  writeFileSync(join(dir, "a.png"), png(1000));
  assets.a = { file: "a.png" };
  const template = { scenarios: { D: { values } }, assets };
  assert.throws(() => sampleFiles(template, path), (e: SampleError) => e.code === "invalid_request" && /at most 33554432 bytes \(32 MiB\)/.test(e.message));
  // The server refuses the same, for a request from the control API.
  const files = [...Object.keys(values).map((k) => ({ name: `${k}.png`, path: join(dir, `${k}.png`) })), { name: "a.png", path: join(dir, "a.png"), asset: true as const, sample: false as const }];
  const s = await server();
  t.after(() => s.stop());
  const phone = new FakePhone({ port: s.port, secret: s.secret, ready: { features: ["samples", "assets"] } });
  await phone.connect();
  t.after(() => phone.close());
  await rejectsWith(s.render({ ...withAssets("a.png"), samples: files }), "invalid_request", /32 MiB/);
  assert.equal(phone.received.filter((m) => m.type === "draft").length, 0, "nothing reached the phone");
});

test("an older Aivi: a draft or save with asset files is refused (update Aivi), sample pictures alone still go", async (t) => {
  const dir = folder(t);
  const sprite = join(dir, "sprite.png");
  writeFileSync(sprite, png(3000));
  const cover = join(dir, "cover.png");
  writeFileSync(cover, png(1000));
  const s = await server();
  t.after(() => s.stop());
  const phone = new FakePhone({
    port: s.port, secret: s.secret, ready: { features: ["samples"], templates: { api: "https://api.example" } },
    onTemplate: (m, p) => p.send({ type: "template_result", id: m.id, ok: true, result: { template_id: "t", created: false, version: { id: "v", hash: "h" } } }),
  });
  await phone.connect();
  const update = /update Aivi on your phone to preview a template's pictures/;
  await rejectsWith(s.render({ ...withAssets("sprite.png"), samples: [{ name: "sprite.png", path: sprite, asset: true, sample: false }] }), "unsupported", update);
  // A file that is both is an asset too.
  await rejectsWith(s.render({ ...withAssets("sprite.png"), samples: [{ name: "sprite.png", path: sprite, asset: true }] }), "unsupported", update);
  await rejectsWith(s.templateRequest({ type: "template_save", file: "card.json", template_id: "t", name: null, body: bodyWith("sprite.png"), sample_files: [{ name: "sprite.png", path: sprite, asset: true, sample: false }] }), "unsupported", update);
  // Which files are assets is the template's to say: an unmarked one is still an asset, a missing one refused.
  await rejectsWith(s.render({ ...withAssets("sprite.png"), samples: [{ name: "sprite.png", path: sprite }] }), "unsupported", update);
  await rejectsWith(s.render({ ...withAssets("sprite.png") }), "invalid_request", /doesn't send it/);
  await rejectsWith(s.templateRequest({ type: "template_save", file: "card.json", template_id: "t", name: null, body: bodyWith("sprite.png"), sample_files: [{ name: "sprite.png", path: sprite }] }), "unsupported", update);
  await rejectsWith(s.render({ ...draft, samples: [{ name: "sprite.png", path: sprite, asset: true, sample: false }] }), "invalid_request", /assets don't name it/);
  // A `file` that names no file sends nothing, and is still refused for this Aivi.
  const odd = { ...draft, template: { ...draft.template, assets: { cat: { file: "../cat.jpg" } } } };
  await rejectsWith(s.render(odd), "unsupported", update);
  await rejectsWith(s.templateRequest({ type: "template_save", file: "card.json", template_id: "t", name: null, body: Buffer.from(JSON.stringify(odd.template)).toString("base64") }), "unsupported", update);
  assert.equal(phone.received.filter((m) => m.type === "draft" || m.type === "template_save").length, 0, "nothing sent");
  const drawn = await s.render({ ...draft, samples: [{ name: "cover.png", path: cover }] });
  assert.equal(drawn.ok, true);
  phone.close();
  await tick();

  // Without `samples` at all, asset files get the same answer.
  const oldest = new FakePhone({ port: s.port, secret: s.secret });
  await oldest.connect();
  t.after(() => oldest.close());
  await rejectsWith(s.render({ ...withAssets("sprite.png"), samples: [{ name: "sprite.png", path: sprite, asset: true, sample: false }] }), "unsupported", update);
});

test("an unmarked asset file from the control API is held to the asset's limit", async (t) => {
  const dir = folder(t);
  const big = join(dir, "big.png");
  writeFileSync(big, png(ASSET_BYTES + 1));
  const s = await server();
  t.after(() => s.stop());
  const phone = new FakePhone({ port: s.port, secret: s.secret, ready: { features: ["samples", "assets"] } });
  await phone.connect();
  t.after(() => phone.close());
  await rejectsWith(s.render({ ...withAssets("big.png"), samples: [{ name: "big.png", path: big }] }), "invalid_request", /asset file big\.png: .*at most 524288 bytes/);
  assert.equal(phone.received.filter((m) => m.type === "draft").length, 0);
});

test("an Aivi with assets: the files go in the samples map, the phone asks for up to 16 at once, and a save carries them", async (t) => {
  const dir = folder(t);
  const files = Array.from({ length: 16 }, (_, i) => {
    const bytes = png(500 + i);
    const name = i < 8 ? `s${i}.png` : `a${i}.png`;
    writeFileSync(join(dir, name), bytes);
    return { file: { name, path: join(dir, name), ...(i < 8 ? {} : { asset: true as const, sample: false as const }) }, sha256: sha(bytes), bytes: bytes.length };
  });
  const s = await server();
  t.after(() => s.stop());
  const phone = new FakePhone({
    port: s.port, secret: s.secret, ready: { features: ["samples", "assets"], templates: { api: "https://api.example" } },
    onTemplate: (m, p) => {
      const lacking = p.lacking(m.samples as Record<string, { sha256: string }>);
      if (lacking.length) return p.send({ type: "samples_needed", id: m.id, sha256: lacking });
      p.send({ type: "template_result", id: m.id, ok: true, result: { template_id: "t", created: false, version: { id: "v", hash: "h" }, assets: { a8: `https://getaivi.app/t/media/${"b".repeat(64)}.webp` } } });
    },
  });
  await phone.connect();
  t.after(() => phone.close());
  const result = await s.render({ ...withAssets(...files.slice(8).map((f) => f.file.name)), renders: [], samples: files.map((f) => f.file) });
  assert.equal(result.ok, true);
  // The phone asked for all 16 in one samples_needed, and the server took it as a valid ask.
  assert.equal(phone.received.filter((m) => m.type === "draft").length, 2, "the draft, then once more with its pictures");
  const sent = phone.received.find((m) => m.type === "draft")!;
  assert.deepEqual(sent.samples, Object.fromEntries(files.map((f) => [f.file.name, { sha256: f.sha256, bytes: f.bytes }])));
  assert.equal(phone.samples.size, 16);
  // A save: the same map, and the result's `assets` passed on.
  const answer = await s.templateRequest({ type: "template_save", file: "card.json", template_id: "t", name: null, body: bodyWith(...files.slice(8).map((f) => f.file.name)), sample_files: files.slice(8).map((f) => f.file) });
  assert.equal(answer.ok, true);
  assert.deepEqual((answer as { result: Record<string, unknown> }).result.assets, { a8: `https://getaivi.app/t/media/${"b".repeat(64)}.webp` });
  const save = phone.received.find((m) => m.type === "template_save")!;
  assert.equal(save.sample_files, undefined, "paths never leave the laptop");
  assert.deepEqual(Object.keys(save.samples as object), files.slice(8).map((f) => f.file.name));
});

test("a phone without assets asking for more than 8 pictures at once breaks the protocol", async (t) => {
  const s = await server();
  t.after(() => s.stop());
  const phone = new FakePhone({
    port: s.port, secret: s.secret, ready: { features: ["samples"] },
    answer: (d, p) => p.send({ type: "samples_needed", id: d.id, sha256: Array.from({ length: 9 }, (_, i) => String(i).repeat(64)) }),
  });
  await phone.connect();
  const dir = folder(t);
  writeFileSync(join(dir, "cover.png"), png(100));
  await assert.rejects(s.render({ ...draft, samples: [{ name: "cover.png", path: join(dir, "cover.png") }] }));
  await phone.waitClosed();
  assert.equal(phone.closed?.code, CLOSE.protocol);
});

test("the CLI side: asset files need the server's `assets`, are watched by dev, and come with the draft", (t) => {
  assert.ok((SERVER_FEATURES as readonly string[]).includes("assets"));
  const dir = folder(t);
  const template = join(dir, "card.json");
  writeFileSync(template, JSON.stringify({ body: { type: "text", text: "x" }, assets: { cat: { file: "cat.png" }, saved: { media: `https://getaivi.app/t/media/${"c".repeat(64)}.webp` } } }));
  const d = { template, families: [], modes: [] };
  // Watched whether or not the file exists yet: a sprite drawn later is sent when it appears.
  assert.deepEqual(watchedFiles(d), [template, join(dir, "cat.png")]);
  assert.throws(() => request(d), /asset file cat\.png: no file/);
  writeFileSync(join(dir, "cat.png"), png(140 * 1024));
  const { req, large } = request(d);
  assert.deepEqual(req.samples, [{ name: "cat.png", path: join(dir, "cat.png"), asset: true, sample: false }]);
  assert.deepEqual(needs(req).filter((f) => f === "samples" || f === "assets"), ["samples", "assets"]);
  assert.match(unsupported(["samples"], ["samples", "assets"])!.message, /older than this aivi and can't pass a template's asset files/);
  // Over 128 KiB: a warning, not a refusal.
  assert.equal(large.length, 1);
  assert.deepEqual(large[0]!.assets, ["cat"]);
  assert.equal(large[0]!.bytes, 140 * 1024);
  assert.match(large[0]!.message, /asset cat: cat\.png is 140 KiB; .* may be refused when you save \(media_invalid\)/);
  writeFileSync(join(dir, "cat.png"), png(128 * 1024));
  assert.deepEqual(largeAssets(JSON.parse(JSON.stringify({ assets: { cat: { file: "cat.png" } } })), template), [], "128 KiB exactly is fine");
});
