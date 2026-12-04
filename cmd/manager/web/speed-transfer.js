"use strict";

const browserRequestBytes = 32 * 1024 * 1024;
const browserWarmupBytes = 16 * 1024 * 1024;
const browserWarmupMS = 3000;
const browserMinBlockBytes = 64 * 1024;
const browserRequestSpacingMS = 125;
const browserRetryDelayMS = 500;
const browserMaxConsecutiveRetries = 2;

function waitForBrowserTransfer(ms, signal) {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", cancel);
      resolve();
    }, ms);
    function cancel() {
      clearTimeout(timer);
      reject(signal.reason);
    }
    signal.addEventListener("abort", cancel, { once: true });
  });
}

async function measureBrowserTransfer(send, durationMS, quota, startMeasurement, onSpeed, streams = 1, signal) {
  const streamCount = streams === 2 || streams === 4 ? streams : 1;
  const blocks = Array(streamCount).fill(browserMinBlockBytes);
  let nextRequestAt = 0;

  async function collect(duration, budget, update) {
    const stop = new AbortController();
    const phaseSignal = signal ? AbortSignal.any([signal, stop.signal]) : stop.signal;
    phaseSignal.throwIfAborted();
    const started = performance.now();
    const deadline = started + duration;
    let attempted = 0, bytes = 0;
    let lastTransferAt = started, lastUpdate = 0, lastBytes = 0;
    let lastError;

    async function worker(index) {
      let retries = 0;
      try {
        while (attempted < budget) {
          phaseSignal.throwIfAborted();
          const now = performance.now();
          if (now >= deadline) return;
          if (now < nextRequestAt) {
            await waitForBrowserTransfer(Math.min(nextRequestAt, deadline) - now, phaseSignal);
            continue;
          }
          const size = Math.min(blocks[index], budget - attempted);
          // The server may have already reserved bytes for an interrupted request.
          attempted += size;
          nextRequestAt = now + browserRequestSpacingMS;
          try {
            await send(size, phaseSignal);
          } catch (error) {
            phaseSignal.throwIfAborted();
            if (error?.retryable !== true || retries === browserMaxConsecutiveRetries) throw error;
            retries++;
            lastError = error;
            lastTransferAt = performance.now();
            blocks[index] = Math.max(browserMinBlockBytes, Math.floor(size / 4));
            nextRequestAt = Math.max(nextRequestAt, lastTransferAt + browserRetryDelayMS);
            continue;
          }
          lastTransferAt = performance.now();
          const requestMS = Math.max(1, lastTransferAt - now);
          // Aim for about one second per request. Keep the smaller block for the first retry success.
          blocks[index] = Math.max(browserMinBlockBytes, Math.min(browserRequestBytes,
            size * (retries ? 1 : 8), Math.floor(size * 1000 / requestMS)));
          retries = 0;
          bytes += size;
          const elapsed = lastTransferAt - started;
          if (update && elapsed - lastUpdate >= 800 && elapsed < duration && bytes < budget) {
            update({ bytes, elapsed, bitsPerSecond: (bytes - lastBytes) * 8000 / (elapsed - lastUpdate), live: true });
            lastUpdate = elapsed;
            lastBytes = bytes;
          }
        }
      } catch (error) {
        stop.abort(error);
      }
    }

    await Promise.all(blocks.map((_, index) => worker(index)));
    phaseSignal.throwIfAborted();
    const elapsed = (attempted === budget ? lastTransferAt : performance.now()) - started;
    return { attempted, bytes, elapsed, lastError };
  }

  const warmup = await collect(browserWarmupMS, Math.min(browserWarmupBytes, quota));
  signal?.throwIfAborted();
  startMeasurement();
  const budget = quota - warmup.attempted;
  const sample = await collect(durationMS, budget, onSpeed);
  if (!sample.bytes) throw sample.lastError ?? warmup.lastError ?? new Error("未收到有效测速数据");
  return {
    bytes: sample.bytes, elapsed: sample.elapsed,
    bitsPerSecond: sample.bytes * 8000 / Math.max(sample.elapsed, 1),
    limited: sample.attempted === budget && sample.elapsed < durationMS
  };
}
