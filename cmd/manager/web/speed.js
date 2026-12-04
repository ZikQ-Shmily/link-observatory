"use strict";

const speedModes = [["browser", "浏览器测速"], ["probe", "探针 iPerf3"], ["server", "iPerf3 服务端"]];
const mebibyte = 1024 * 1024;
const browserRequestBytes = 32 * mebibyte;
const browserWarmupBytes = 16 * mebibyte;
const browserWarmupMS = 3000;
const speedUI = {
  mode: "browser", target: history.state?.speedTarget ?? "", probe: "", transport: "tcp", direction: "both", seconds: "10", rate: "20",
  browserSeconds: "10",
  data: null, browser: null, browserResult: null, browserStatus: "", pending: false, loading: false,
  revision: 0, error: ""
};
const speedsActive = task => task && ["waiting", "ready", "running"].includes(task.status);

function resetSpeed() {
  speedUI.browser?.abort();
  speedUI.browser = speedUI.browserResult = speedUI.data = null;
  speedUI.error = speedUI.browserStatus = "";
  speedUI.revision++;
}

function renderSpeed() {
  if (!content.querySelector("[data-speed-page]")) {
    content.innerHTML = `<section data-speed-page>
      <header class="page-heading"><h1>网络测速</h1><button type="button" class="action" data-speed-settings>测速设置</button></header>
      <div class="route-filters speed-modes" role="group" aria-label="测速方式">${speedModes.map(([id, label]) =>
        '<button type="button" class="action" data-speed-mode="' + id + '">' + label + "</button>").join("")}</div>
      <div class="speed-path" aria-label="测速路径">
        <div><span class="subtle">发起端</span><strong data-speed-source>当前浏览器</strong><small class="subtle" data-speed-source-meta></small></div>
        <span class="speed-arrow" aria-hidden="true">⇄</span>
        <div><span class="subtle">测速服务器</span><strong data-speed-destination>—</strong><code class="subtle" data-speed-destination-meta></code></div>
      </div>
      <form class="surface speed-form" data-speed-form>
        <div class="speed-fields">
          <label>测速服务器<select name="target" required></select></label>
          <label data-speed-browser>每方向采样时长<select name="browserSeconds"><option value="5">5 秒</option><option value="10">10 秒</option><option value="20">20 秒</option></select></label>
          <label data-speed-probe>发起探针<select name="probe"></select></label>
          <label data-speed-iperf>传输协议<select name="transport"><option value="tcp">TCP</option><option value="udp">UDP</option></select></label>
          <label data-speed-udp>UDP 目标码率（Mbps）<input type="number" name="rate" min="1" max="1000" step="1" required></label>
          <label data-speed-probe>测速方向<select name="direction"><option value="both">双向依次测试</option><option value="forward">探针 → 服务器</option><option value="reverse">服务器 → 探针</option></select></label>
          <label data-speed-probe>每方向时长<select name="seconds"><option value="5">5 秒</option><option value="10">10 秒</option><option value="20">20 秒</option></select></label>
        </div>
        <p class="subtle" data-speed-help></p>
        <p class="form-message" role="alert" data-speed-error></p>
        <div class="speed-actions"><button type="submit" class="action primary">开始测速</button><button type="button" class="action" data-speed-stop hidden>停止</button></div>
      </form>
      <section class="surface speed-results" aria-labelledby="speed-results-heading">
        <header><h2 id="speed-results-heading">测速结果</h2><div class="subtle"><span role="status" data-speed-status></span><span data-speed-countdown></span></div></header>
        <div data-speed-results></div><p class="subtle" role="status" data-speed-copy-status></p>
      </section>
    </section>`;
    const page = content.querySelector("[data-speed-page]");
    const form = page.querySelector("[data-speed-form]");
    form.addEventListener("input", event => {
      speedUI[event.target.name] = event.target.value;
      speedUI.error = "";
      updateSpeedPage();
    });
    form.addEventListener("submit", event => {
      event.preventDefault();
      void startSpeed();
    });
    page.addEventListener("click", event => {
      const button = event.target.closest("button");
      if (!button) return;
      if (button.dataset.speedMode) {
        speedUI.mode = button.dataset.speedMode;
        speedUI.error = "";
        updateSpeedPage();
      } else if (button.hasAttribute("data-speed-settings")) {
        openSpeedSettings();
      } else if (button.hasAttribute("data-speed-stop")) {
        void stopSpeed();
      } else if (button.hasAttribute("data-speed-copy")) {
        void copySpeedCommand(button);
      }
    });
    void loadSpeed();
  }
  updateSpeedPage();
}

function fillSpeedSelect(select, options, selected, empty) {
  const html = options.map(([id, label]) => '<option value="' + escape(id) + '">' + escape(label) + "</option>").join("") ||
    '<option value="">' + escape(empty) + "</option>";
  if (select.dataset.options !== html) {
    select.dataset.options = html;
    select.innerHTML = html;
  }
  const value = options.some(([id]) => id === selected) ? selected : options[0]?.[0] ?? "";
  if (select.value !== value) select.value = value;
  return value;
}

function updateSpeedPage() {
  const page = content.querySelector("[data-speed-page]");
  if (!page || !state.signedIn || state.view !== "speed") return;
  const field = selector => page.querySelector(selector);
  const form = field("[data-speed-form]");
  const { mode, data, pending, transport, direction, seconds, browserSeconds, rate } = speedUI;
  const task = data?.task;
  const active = speedsActive(task);
  const targets = data?.targets ?? [];
  const probes = data?.probes ?? [];
  const targetID = fillSpeedSelect(form.elements.target, targets.map(item => [item.id, item.name]), speedUI.target, "暂无监测目标");
  const probeID = fillSpeedSelect(form.elements.probe, probes.map(item => [item.id, [item.name, item.location, item.isp].filter(Boolean).join(" · ")]),
    speedUI.probe || probes.find(item => item.iperf)?.id, "暂无探针");
  if (data) {
    speedUI.target = targetID;
    speedUI.probe = probeID;
  }
  const target = targets.find(item => item.id === targetID);
  const probe = probes.find(item => item.id === probeID);
  for (const [name, value] of Object.entries({ transport, direction, seconds, browserSeconds, rate })) {
    if (form.elements[name].value !== value) form.elements[name].value = value;
  }
  for (const button of page.querySelectorAll("[data-speed-mode]")) button.setAttribute("aria-pressed", String(button.dataset.speedMode === mode));
  for (const label of page.querySelectorAll("[data-speed-probe]")) {
    label.hidden = label.firstElementChild.disabled = mode !== "probe";
  }
  field("[data-speed-browser]").hidden = mode !== "browser";
  form.elements.browserSeconds.disabled = mode !== "browser" || Boolean(active || pending);
  field("[data-speed-iperf]").hidden = form.elements.transport.disabled = mode === "browser";
  field("[data-speed-udp]").hidden = form.elements.rate.disabled = mode === "browser" || transport !== "udp";
  field("[data-speed-source]").textContent = mode === "probe" ? probe?.name ?? "—" : mode === "server" ? "本机 iPerf3" : "当前浏览器";
  field("[data-speed-source-meta]").textContent = mode === "probe" ? [probe?.location, probe?.isp].filter(Boolean).join(" · ") : "";
  field("[data-speed-destination]").textContent = target?.name ?? "—";
  field("[data-speed-destination-meta]").textContent = mode === "browser" ? target?.browser_origin ?? "" :
    target ? (target.ip.includes(":") ? "[" + target.ip + "]" : target.ip) + ":" + target.iperf_port : "";
  field("[data-speed-settings]").disabled = !target || Boolean(active && task.target_id === target.id);

  let unavailable = "";
  if (!data) unavailable = "正在读取测速配置…";
  else if (!target) unavailable = "请先添加监测目标。";
  else if (target.runner === "missing") unavailable = "请先在目标详情的「路由追踪」中部署回程端。";
  else if (target.runner !== "online") unavailable = "请确认该目标的回程端已升级并在线。";
  else if (mode === "browser" && !target.browser_origin) unavailable = "请在测速设置中填写回程端的 HTTPS 地址。";
  else if (mode !== "browser" && !target.iperf) unavailable = "请在回程端主机安装 iPerf3。";
  else if (mode === "probe" && !probe?.live) unavailable = "请选择已升级并在线的探针。";
  else if (mode === "probe" && !probe.iperf) unavailable = "请在选中的探针主机安装 iPerf3。";
  const hint = mode === "browser" ? "上传和下载分别先预热，再开始计时。达到流量上限时会提前结束。" :
    mode === "server" ? "服务最多运行 5 分钟。测速结果显示在本机终端。" :
    transport === "udp" ? "UDP 测试同时使用该端口的 TCP 控制连接。" : "";
  field("[data-speed-help]").textContent = unavailable || hint;
  field("[data-speed-error]").textContent = speedUI.error;
  const submit = field('[type="submit"]');
  submit.disabled = pending || Boolean(active || unavailable);
  submit.textContent = mode === "server" ? "启动 iPerf3 服务" : "开始测速";
  field("[data-speed-stop]").hidden = !active;
  field("[data-speed-stop]").disabled = pending;
  updateSpeedResults(page, task);
}

function updateSpeedResults(page, task) {
  const { mode, browserResult, browserStatus, transport, rate } = speedUI;
  const matches = task?.mode === mode;
  const active = speedsActive(task);
  const statusLabels = { waiting: "正在启动服务", ready: "服务已就绪", running: "测速中", done: "测速完成",
    failed: "测速失败", stopped: "已停止", expired: "已到期" };
  const stateLabel = task?.status === "failed" && task.results?.length ? "部分测速失败" : statusLabels[task?.status];
  const taskLabel = task ? [task.target_name, task.probe_name, stateLabel].filter(Boolean).join(" · ") : "";
  const status = mode === "browser" && browserStatus ? browserStatus : matches || active ? taskLabel : "";
  const statusNode = page.querySelector("[data-speed-status]");
  if (statusNode.textContent !== status) statusNode.textContent = status;
  page.querySelector("#speed-results-heading").textContent = mode === "server" ? "本机测速命令" : "测速结果";
  const metric = (label, value, unit, detail = "") => '<div><dt>' + label + '</dt><dd>' + value +
    ' <small>' + unit + '</small></dd>' + detail + "</div>";
  const mbps = value => Number.isFinite(value) ? (value / 1e6).toFixed(1) : "—";
  let result = "";
  if (mode === "browser") {
    const latency = browserResult?.latency;
    const transfer = (label, sample) => {
      const detail = sample ? '<p class="subtle">' + (sample.live ? "实时 · 已采样 " : "采样 ") +
        (sample.elapsed / 1000).toFixed(1) + " 秒 · " +
        (sample.bytes / mebibyte).toFixed(1) + " MiB" +
        (sample.limited ? " · 达到流量上限（含预热）" : "") + "</p>" : "";
      return metric(label, mbps(sample?.bitsPerSecond), "Mbps", detail);
    };
    result = '<dl class="speed-metrics">' + transfer("下载", browserResult?.down) +
      transfer("上传", browserResult?.up) + metric("HTTP 往返", latency === undefined ? "—" : latency.toFixed(0), "ms") + "</dl>";
  } else if (mode === "probe") {
    const results = matches ? task.results ?? [] : [];
    const item = (direction, label) => {
      const measurement = results.find(row => row.direction === direction);
      const progress = matches && active && task.progress?.direction === direction ? task.progress : null;
      const extra = measurement && task.options?.protocol === "udp" ? '<p class="subtle">丢包 ' +
        (measurement.lost_percent ?? 0).toFixed(2) + "% · 抖动 " + (measurement.jitter_ms ?? 0).toFixed(2) + " ms</p>" :
        progress ? '<p class="subtle">实时 · 已采样 ' + progress.elapsed_seconds.toFixed(1) + " 秒</p>" : "";
      return metric(label, mbps(measurement?.bits_per_second ?? progress?.bits_per_second), "Mbps", extra);
    };
    result = '<dl class="speed-metrics">' + item("forward", "探针 → 服务器") + item("reverse", "服务器 → 探针") + "</dl>";
  } else if (matches && task.status === "ready") {
    const validRate = /^\d+$/.test(rate) && Number(rate) >= 1 && Number(rate) <= 1000;
    const udp = transport === "udp" ? " -u -b " + Number(rate) + "M" : "";
    const command = "iperf3 -c " + task.address + " -p " + task.port + " -t 10" + udp;
    const row = (label, cmd) => '<div class="speed-command"><label>' + label + '<input readonly aria-label="' + label + '命令" value="' +
      escape(cmd) + '"></label><button type="button" class="action" data-speed-copy>复制命令</button></div>';
    result = transport === "udp" && !validRate ? '<p class="subtle">请输入 1–1000 Mbps 的 UDP 目标码率。</p>' :
      row("上传 · 本机 → 服务器", command) + row("下载 · 服务器 → 本机", command + " -R");
  } else {
    result = '<p class="subtle">iPerf3 服务就绪后显示命令。</p>';
  }
  if (matches && task.error) result += '<p class="form-message">' + escape(task.error) + "</p>";
  const panel = page.querySelector("[data-speed-results]");
  if (panel.dataset.rendered !== result) {
    panel.dataset.rendered = result;
    panel.innerHTML = result;
    page.querySelector("[data-speed-copy-status]").textContent = "";
  }
  let countdown = "";
  if (mode === "server" && matches && active) {
    const seconds = Math.max(0, Math.ceil((Date.parse(task.expires_at) - Date.now()) / 1000));
    countdown = " · 剩余 " + Math.floor(seconds / 60) + ":" + String(seconds % 60).padStart(2, "0");
  }
  page.querySelector("[data-speed-countdown]").textContent = countdown;
}

async function loadSpeed() {
  if (speedUI.loading || speedUI.pending) return;
  const revision = speedUI.revision;
  speedUI.loading = true;
  try {
    const data = await api("speed");
    if (revision === speedUI.revision && state.signedIn) {
      if (!speedUI.data) speedUI.error = "";
      speedUI.data = data;
    }
  } catch (error) {
    if (revision !== speedUI.revision || !state.signedIn) return;
    if (error.status === 401) showLogin();
    else if (!speedUI.data) speedUI.error = error.message;
  } finally {
    speedUI.loading = false;
    updateSpeedPage();
  }
}

async function startSpeed() {
  const { target, probe, mode, transport, direction, seconds, browserSeconds, rate, data } = speedUI;
  if (speedUI.pending || speedsActive(data?.task)) return;
  const destination = data?.targets.find(item => item.id === target);
  if (!destination) return;
  speedUI.pending = true;
  const revision = ++speedUI.revision;
  speedUI.error = "";
  if (mode === "browser") {
    speedUI.browserResult = null;
    speedUI.browserStatus = "";
  }
  updateSpeedPage();
  try {
    const request = { mode, target_id: target };
    if (mode === "browser") request.browser_seconds = Number(browserSeconds);
    if (mode === "probe") {
      request.probe_id = probe;
      request.options = { protocol: transport, direction, seconds: Number(seconds), udp_mbps: transport === "udp" ? Number(rate) : 0 };
    }
    const task = await api("speed/jobs", "POST", request);
    const token = task.browser_token;
    delete task.browser_token;
    if (revision !== speedUI.revision || !state.signedIn) return;
    speedUI.data.task = task;
    if (mode === "browser") void runBrowserSpeed(task, destination.browser_origin, token, request.browser_seconds);
  } catch (error) {
    if (error.status === 401) showLogin();
    else speedUI.error = error.message;
  } finally {
    speedUI.pending = false;
    updateSpeedPage();
  }
}

async function stopSpeed() {
  const task = speedUI.data?.task;
  if (!speedsActive(task) || speedUI.pending) return;
  speedUI.pending = true;
  speedUI.revision++;
  speedUI.error = "";
  updateSpeedPage();
  try {
    await api("speed/jobs/" + encodeURIComponent(task.id), "DELETE");
    if (task.mode === "browser") speedUI.browser?.abort();
  } catch (error) {
    if (error.status === 401) showLogin();
    else speedUI.error = error.message;
  } finally {
    speedUI.pending = false;
    await loadSpeed();
    updateSpeedPage();
  }
}

function openSpeedSettings() {
  const target = speedUI.data?.targets.find(item => item.id === speedUI.target);
  if (!target) return;
  openDialog("测速设置", target.name, `<form class="form-fields" data-speed-config>
    <label>iPerf3 端口<input type="number" name="port" min="1024" max="65535" step="1" value="${escape(target.iperf_port)}" required></label>
    <label>浏览器测速 HTTPS 地址<input type="url" name="browser_origin" value="${escape(target.browser_origin)}" placeholder="https://speed.example.com"></label>
    <p class="subtle">在回程端主机上将 /link-speed/ 代理至 http://127.0.0.1:8765。</p>
    <p class="form-message" role="alert" data-error></p>
    <div class="dialog-actions"><button type="submit" class="action primary">保存设置</button></div>
  </form>`);
  const form = dialog.querySelector("[data-speed-config]");
  form.addEventListener("submit", async event => {
    event.preventDefault();
    const button = event.submitter;
    button.disabled = true;
    form.querySelector("[data-error]").textContent = "";
    try {
      const saved = await api("targets/" + encodeURIComponent(target.id) + "/speed", "PUT",
        { port: Number(form.elements.port.value), browser_origin: form.elements.browser_origin.value });
      dialog.close();
      if ((target.browser_origin ?? "") !== (saved.browser_origin ?? "")) {
        history.replaceState({ ...history.state, speedTarget: target.id }, "");
        location.reload();
      } else await loadSpeed();
    } catch (error) {
      if (error.status === 401) showLogin();
      else form.querySelector("[data-error]").textContent = error.message;
    } finally {
      button.disabled = false;
    }
  });
}

async function copySpeedCommand(button) {
  const input = button.parentElement.querySelector("input");
  const status = content.querySelector("[data-speed-copy-status]");
  try {
    await navigator.clipboard.writeText(input.value);
    status.textContent = "已复制";
  } catch {
    input.focus();
    input.select();
    status.textContent = document.execCommand("copy") ? "已复制" : "已选中，请手动复制";
  }
}

async function measureBrowserTransfer(send, durationMS, quota, startMeasurement, onSpeed) {
  const minBlock = 64 * 1024;
  let block = minBlock;
  async function collect(duration, budget, update) {
    const started = performance.now();
    let bytes = 0;
    let elapsed = 0;
    let lastUpdate = 0;
    let lastBytes = 0;
    while (elapsed < duration && bytes < budget) {
      const size = Math.min(block, budget - bytes);
      const requestStart = performance.now();
      await send(size);
      const requestMS = Math.max(1, performance.now() - requestStart);
      bytes += size;
      elapsed = performance.now() - started;
      if (update && elapsed - lastUpdate >= 800 && elapsed < duration && bytes < budget) {
        update({ bytes, elapsed, bitsPerSecond: (bytes - lastBytes) * 8000 / (elapsed - lastUpdate), live: true });
        lastUpdate = elapsed;
        lastBytes = bytes;
      }
      // Aim for roughly one second per request and ramp up gradually after a fast response.
      block = Math.min(browserRequestBytes, size * 8, Math.max(minBlock, Math.floor(size * 1000 / requestMS)));
    }
    return { bytes, elapsed };
  }
  const warmup = await collect(browserWarmupMS, browserWarmupBytes);
  startMeasurement();
  const budget = quota - warmup.bytes;
  const sample = await collect(durationMS, budget, onSpeed);
  return {
    ...sample, bitsPerSecond: sample.bytes * 8000 / Math.max(sample.elapsed, 1),
    limited: sample.bytes === budget && sample.elapsed < durationMS
  };
}

async function runBrowserSpeed(task, origin, token, seconds) {
  const controller = new AbortController();
  speedUI.browser = controller;
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(105000)]);
  const note = text => {
    if (speedUI.browser !== controller) return;
    speedUI.browserStatus = task.target_name + " · " + text;
    updateSpeedPage();
  };
  const request = async (path, options = {}) => {
    const response = await fetch(origin + "/link-speed/" + path, {
      ...options, headers: { ...options.headers, Authorization: "Bearer " + token },
      signal, cache: "no-store", credentials: "omit", redirect: "error"
    });
    if (!response.ok) throw new Error("测速端点返回 HTTP " + response.status);
    return response;
  };
  try {
    note("正在启动服务");
    let quota;
    for (;;) {
      signal.throwIfAborted();
      const status = (await api("speed", "GET", undefined, signal)).task;
      if (status?.id !== task.id || !speedsActive(status)) throw new Error(status?.error || "浏览器测速服务已结束");
      if (status.status === "ready") {
        quota = (status.browser_quota_mib ?? 128) * mebibyte;
        break;
      }
      await new Promise(resolve => setTimeout(resolve, 1000));
    }
    note("测量 HTTP 往返");
    await request("ping");
    const timings = [];
    for (let i = 0; i < 3; i++) {
      const before = performance.now();
      await request("ping");
      timings.push(performance.now() - before);
    }
    const result = { latency: timings.sort((a, b) => a - b)[1] };
    if (speedUI.browser === controller) speedUI.browserResult = result;
    const download = async size => {
      const response = await request("download", { headers: { "X-Speed-Bytes": String(size) } });
      let received = 0;
      const reader = response.body.getReader();
      try {
        for (;;) {
          const part = await reader.read();
          if (part.done) break;
          received += part.value.byteLength;
        }
      } finally {
        reader.releaseLock();
      }
      if (received !== size) throw new Error("收到的下载数据不完整");
    };
    const measure = async (direction, label, send) => {
      note("正在预热" + label);
      result[direction] = await measureBrowserTransfer(send, seconds * 1000, quota,
        () => note("正在测量" + label), sample => {
          result[direction] = sample;
          updateSpeedPage();
        });
    };
    await measure("down", "下载", download);

    const chunk = crypto.getRandomValues(new Uint8Array(32768));
    const payload = new Uint8Array(browserRequestBytes);
    for (let i = 0; i < payload.length; i += chunk.length) payload.set(chunk, i);
    const upload = size => request("upload", {
      method: "POST", body: payload.subarray(0, size), headers: { "Content-Type": "application/octet-stream" }
    });
    await measure("up", "上传", upload);
    note("测速完成");
  } catch (error) {
    if (speedUI.browser === controller) {
      const result = speedUI.browserResult;
      if (result?.down?.live) delete result.down;
      if (result?.up?.live) delete result.up;
    }
    note(controller.signal.aborted ? "已停止" :
      error.name === "TimeoutError" ? "测速超时" :
        error instanceof TypeError ? "无法连接 HTTPS 测速端点，请检查地址和反向代理" : error.message);
  } finally {
    if (speedUI.browser === controller) {
      speedUI.browser = null;
      try { await api("speed/jobs/" + encodeURIComponent(task.id), "DELETE"); } catch {}
      if (state.signedIn && state.view === "speed") await loadSpeed();
    }
  }
}

window.setInterval(() => {
  if (state.signedIn && state.view === "speed" && !document.hidden) void loadSpeed();
}, 2000);
