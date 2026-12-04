const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const vm = require("node:vm");

const source = readFileSync(path.join(__dirname, "../web/speed.js"), "utf8");
const MiB = 1024 * 1024;

function setup() {
  let now = 0;
  const measure = vm.runInNewContext(source + "\nmeasureBrowserTransfer", {
    history: {}, window: { setInterval() {} }, performance: { now: () => now }
  });
  return { measure, advance(ms) { now += ms; } };
}

test("browser speed excludes slow startup and reports live samples during the chosen duration", async () => {
  const { measure, advance } = setup();
  const progress = [];
  let warm = true;
  let warmBytes = 0;
  let measuredRequests = 0;
  const result = await measure(async size => {
    if (warm) warmBytes += size;
    else measuredRequests++;
    advance(70 + size * 8000 / (warm ? 3e6 : 160e6));
  }, 5000, 128 * MiB, () => { warm = false; }, sample => progress.push(sample));
  assert(warmBytes > 0);
  assert(measuredRequests > 1);
  assert(result.elapsed >= 5000 && result.elapsed < 6500);
  assert(result.bytes + warmBytes <= 128 * MiB);
  assert(result.bitsPerSecond > 100e6);
  assert.equal(result.limited, false);
  assert(progress.length >= 2);
  assert(progress.every(sample => sample.live && sample.elapsed < result.elapsed));
});

test("on a fast link the chosen quota includes warmup and ends sampling before its time target", async () => {
  for (const quota of [128, 256, 512]) {
    const { measure, advance } = setup();
    let transferred = 0;
    const sample = await measure(async size => {
      assert(size > 0 && size <= 32 * MiB);
      transferred += size;
      advance(10 + size * 8000 / 2e9);
    }, 20000, quota * MiB, () => {});
    assert.equal(transferred, quota * MiB);
    assert.equal(sample.bytes, (quota - 16) * MiB);
    assert(sample.elapsed < 20000);
    assert.equal(sample.limited, true);
  }
});
