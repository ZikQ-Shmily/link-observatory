const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const vm = require("node:vm");

const source = readFileSync(path.join(__dirname, "../web/speed-transfer.js"), "utf8");
const MiB = 1024 * 1024;

function setup() {
  let now = 0;
  let nextID = 0;
  const timers = new Map();
  function setTimer(callback, ms) {
    const id = ++nextID;
    timers.set(id, { at: now + ms, callback });
    return id;
  }
  const measure = vm.runInNewContext(source + "\nmeasureBrowserTransfer", {
    AbortController, AbortSignal, performance: { now: () => now },
    setTimeout: setTimer, clearTimeout: id => timers.delete(id)
  });
  async function run(promise) {
    const result = Promise.resolve(promise).then(value => ({ value }), error => ({ error }));
    for (let turn = 0; turn < 1000; turn++) {
      const settled = await Promise.race([result, new Promise(resolve => setImmediate(resolve))]);
      if (settled) {
        if ("error" in settled) throw settled.error;
        return settled.value;
      }
      const [id, timer] = [...timers].sort((a, b) => a[1].at - b[1].at)[0] ?? [];
      assert(timer, "Transfer still pending without any timers");
      timers.delete(id);
      now = timer.at;
      timer.callback();
    }
    assert.fail("Too many transfer timer callbacks");
  }
  return {
    measure, run, setTimer, now: () => now,
    delay: ms => new Promise(resolve => setTimer(resolve, ms))
  };
}

test("browser speed excludes slow startup and reports live samples during the chosen duration", async () => {
  const { measure, run, delay } = setup();
  const progress = [];
  let warm = true;
  let warmBytes = 0;
  let measuredRequests = 0;
  const result = await run(measure(async size => {
    if (warm) warmBytes += size;
    else measuredRequests++;
    await delay(70 + size * 8000 / (warm ? 3e6 : 160e6));
  }, 5000, 128 * MiB, () => { warm = false; }, sample => progress.push(sample)));
  assert(warmBytes > 0);
  assert(measuredRequests > 1);
  assert(result.elapsed >= 5000 && result.elapsed < 6500);
  assert(result.bytes + warmBytes <= 128 * MiB);
  assert(result.bitsPerSecond > 100e6);
  assert.equal(result.limited, false);
  assert(progress.length >= 2);
  assert(progress.every(sample => sample.live && sample.elapsed < result.elapsed));
});

for (const direction of ["download", "upload"]) {
  test(`browser ${direction} reports live bytes before the first request finishes`, async () => {
    const { measure, run, delay } = setup();
    let measuring = false;
    let uploaded = 0;
    let completed = 0;
    const live = [];
    const result = await run(measure(async (size, _, reportBytes) => {
      if (!measuring || completed > 0) {
        await delay(100);
        return;
      }
      for (let part = 1; part <= 4; part++) {
        await delay(700);
        const received = Math.floor(size * part / 4);
        if (direction === "download") reportBytes(received);
        else uploaded = received;
      }
      completed++;
    }, 5000, 128 * MiB, () => { measuring = true; }, sample => {
      if (completed === 0) live.push(sample);
    }, 1, undefined, direction === "upload" ? () => uploaded : undefined));

    assert(live.length >= 2, "expected repeated samples before the first request completed");
    assert(live.every(sample => sample.live && sample.bitsPerSecond > 0));
    assert(live[0].bytes < live[1].bytes && live[1].bytes <= result.bytes);
  });
}

test("on a fast link the chosen quota includes warmup and ends sampling before its time target", async () => {
  for (const quota of [128, 256, 512]) {
    const { measure, run, delay } = setup();
    let transferred = 0;
    const sample = await run(measure(async size => {
      assert(size > 0 && size <= 32 * MiB);
      transferred += size;
      await delay(10 + size * 8000 / 2e9);
    }, 20000, quota * MiB, () => {}));
    assert.equal(transferred, quota * MiB);
    assert.equal(sample.bytes, (quota - 16) * MiB);
    assert(sample.elapsed < 20000);
    assert.equal(sample.limited, true);
  }
});

test("negotiated workers overlap and share one paced byte quota", async () => {
  for (const streams of [1, 2, 4]) {
    const { measure, delay, run, now } = setup();
    const starts = [];
    let inFlight = 0;
    let peak = 0;
    let attempted = 0;
    let warmupBytes;
    let measuredAt;
    const sample = await run(measure(async size => {
      starts.push(now());
      attempted += size;
      assert(size <= 32 * MiB);
      peak = Math.max(peak, ++inFlight);
      await delay(550 + size * 8000 / 2e9);
      inFlight--;
    }, 20000, 128 * MiB, () => {
      assert.equal(inFlight, 0);
      warmupBytes = attempted;
      measuredAt = now();
    }, undefined, streams));
    assert.equal(peak, streams);
    assert.equal(inFlight, 0);
    assert(warmupBytes <= 16 * MiB);
    assert(warmupBytes + sample.bytes <= 128 * MiB);
    assert(starts.every((start, index) => index === 0 || start - starts[index - 1] >= 125));
    assert(sample.elapsed <= now() - measuredAt);
    assert.equal(sample.bitsPerSecond, sample.bytes * 8000 / sample.elapsed);
  }
});

test("interrupted requests consume quota and retry with smaller blocks after backoff", async () => {
  const { measure, delay, run, now } = setup();
  let warming = true;
  let attempted = 0;
  let failedSize = 0;
  let failedAt = 0;
  let retried = false;
  const sample = await run(measure(async size => {
    attempted += size;
    if (!warming && !failedSize) {
      assert(size > 64 * 1024);
      failedSize = size;
      failedAt = now();
      throw Object.assign(new Error("body interrupted"), { retryable: true });
    }
    if (failedSize && !retried) {
      assert(size <= failedSize / 4);
      assert(now() >= failedAt + 500);
      retried = true;
    }
    await delay(10);
  }, 20000, 128 * MiB, () => { warming = false; }, undefined));
  assert(retried);
  assert(sample.limited);
  assert.equal(attempted, 128 * MiB);
  assert.equal(sample.bytes + 16 * MiB + failedSize, attempted);
});

test("persistent transient failures are bounded", async () => {
  const { measure, run } = setup();
  let attempts = 0;
  const error = Object.assign(new Error("network interruption"), { retryable: true });
  await assert.rejects(run(measure(async () => {
    attempts++;
    throw error;
  }, 5000, 128 * MiB, () => assert.fail("sample started"))), candidate => candidate === error);
  assert.equal(attempts, 3);
});

test("a direction with no successful measured request reports the actual failure", async () => {
  const { measure, delay, run } = setup();
  const error = Object.assign(new Error("response timed out"), { retryable: true });
  let warming = true;
  await assert.rejects(run(measure(async () => {
    if (warming) await delay(10);
    else {
      await delay(600);
      throw error;
    }
  }, 500, 128 * MiB, () => { warming = false; })), candidate => candidate === error);
});

test("fatal failure aborts sibling requests and waits for their cleanup", async () => {
  const { measure, delay, run } = setup();
  const error = new Error("HTTP 401");
  let requests = 0;
  let cleaned = false;
  const sample = measure(async (_, signal) => {
    if (++requests === 1) {
      await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
      assert.equal(signal.reason, error);
      await delay(100);
      cleaned = true;
    } else throw error;
  }, 5000, 128 * MiB, () => assert.fail("sample started"), undefined, 4);
  await assert.rejects(run(sample), candidate => candidate === error);
  assert.equal(requests, 2);
  assert(cleaned);
});

test("external cancellation drains the transfer without retrying", async () => {
  const { measure, delay, run, setTimer } = setup();
  const stop = new AbortController();
  let requests = 0;
  let cleaned = 0;
  setTimer(() => stop.abort(), 300);
  const sample = measure(async (_, signal) => {
    requests++;
    await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
    await delay(100);
    cleaned++;
    throw Object.assign(new Error("request aborted"), { retryable: true });
  }, 5000, 128 * MiB, () => assert.fail("sample started"), undefined, 4, stop.signal);
  await assert.rejects(run(sample), { name: "AbortError" });
  assert.equal(requests, 3);
  assert.equal(cleaned, requests);
});
