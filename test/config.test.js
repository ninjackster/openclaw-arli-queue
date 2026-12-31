import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";

// The plugin SDK is a peer dependency that is not installed here, so stand in for its one helper.
const SDK = "data:text/javascript,export const definePluginEntry = (entry) => entry;";
registerHooks({
  resolve: (specifier, context, next) =>
    specifier === "openclaw/plugin-sdk/plugin-entry" ? { url: SDK, shortCircuit: true } : next(specifier, context),
});
const { default: plugin } = await import("../index.js");

/** Register the plugin and return the config it logged, plus its image provider. */
function load(pluginConfig) {
  let config;
  let image;
  plugin.register({
    pluginConfig,
    logger: {
      info: (line) => {
        if (line.startsWith("[arli-queue] ready ")) config = JSON.parse(line.slice(line.indexOf("{")));
      },
    },
    registerProvider: () => {},
    registerImageGenerationProvider: (provider) => { image = provider; },
    on: () => {},
    runtime: { modelAuth: { resolveApiKeyForProvider: async () => ({ apiKey: "made-up-key" }) } },
  });
  return { config, image };
}

/** Check that each value under `key` is kept, or replaced by `fallback`. */
function check(read, key, { kept, rejected, fallback }) {
  for (const value of kept) assert.equal(read({ [key]: value })[key], value, `${key}: ${String(value)}`);
  for (const value of rejected) assert.equal(read({ [key]: value })[key], fallback, `${key}: ${String(value)}`);
}

const top = (raw) => load(raw).config;
const images = (raw) => load({ images: raw }).config.images;

/** Ask for one image through the registered provider, with fetch faked. */
async function request(t, imageConfig, req) {
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) });
    return { ok: true, status: 200, text: async () => JSON.stringify({ images: [Buffer.from("png").toString("base64")] }) };
  });
  await load({ images: imageConfig }).image.generateImage({ model: "made-up", prompt: "a box", ...req });
  return calls[0];
}

test("maxConcurrent must be a whole number of at least 1", () => {
  check(top, "maxConcurrent", { kept: [1, 3], rejected: [0, -1, 1.5, "2"], fallback: 1 });
});

test("holdAfterAbortMs must be a finite number, zero or more", () => {
  check(top, "holdAfterAbortMs", { kept: [0, 1500], rejected: [-1, Infinity, NaN, "5000"], fallback: 0 });
});

test("an empty or non-list providers falls back to arli", () => {
  assert.deepEqual(top({ providers: [] }).providers, ["arli"]);
  assert.deepEqual(top({ providers: "other" }).providers, ["arli"]);
  assert.deepEqual(top({ providers: ["  ", ""] }).providers, ["arli"]);
  assert.deepEqual(top({ providers: [" Other ", ""] }).providers, ["other"]);
});

test("steps must be a whole number from 1 to 40", () => {
  check(images, "steps", { kept: [1, 40], rejected: [0, -5, 41, 2.5, "20"], fallback: 30 });
});

test("denoisingStrength must be above 0 and at most 1", () => {
  check(images, "denoisingStrength", { kept: [0.01, 1], rejected: [0, -0.5, 1.01, "0.5"], fallback: 0.65 });
});

test("maxPixels must be a whole number from 512x512 to 3 megapixels", () => {
  check(images, "maxPixels", { kept: [262_144, 1_000_000, 3_000_000], rejected: [3_000_001, 100_000_000, 0, 262_143, 500_000.5, "1000000"], fallback: 3_000_000 });
});

test("a request for too many pixels is shrunk to the cap", async (t) => {
  for (const [maxPixels, cap] of [[undefined, 3_000_000], [1_000_000, 1_000_000]]) {
    const { body } = await request(t, { maxPixels }, { size: "4096x4096" });
    const pixels = body.width * body.height;
    assert.ok(pixels <= cap && pixels > cap * 0.8, `${body.width}x${body.height} for a cap of ${cap}`);
    t.mock.restoreAll();
  }
});

test("an https base URL is used, without trailing slashes", async (t) => {
  assert.equal(images({ baseUrl: "https://images.example.test//" }).baseUrl, "https://images.example.test");
  const { url } = await request(t, { baseUrl: "https://images.example.test/" });
  assert.equal(url, "https://images.example.test/sdapi/v1/txt2img");
});

test("a base URL that isn't https is ignored", async (t) => {
  check(images, "baseUrl", {
    kept: [],
    rejected: ["http://images.example.test", "ftp://images.example.test", "images.example.test", "//images.example.test", " https://images.example.test", 443],
    fallback: "https://api.arliai.com",
  });
  const { url } = await request(t, { baseUrl: "http://images.example.test" });
  assert.equal(url, "https://api.arliai.com/sdapi/v1/txt2img");
});
