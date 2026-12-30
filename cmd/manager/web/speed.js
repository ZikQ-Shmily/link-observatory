"use strict";

const speedModes = [["browser", "浏览器测速"], ["probe", "探针 iPerf3"], ["server", "iPerf3 服务端"]];
const speedParallelCounts = [1, 2, 4, 8];
const mebibyte = 1024 * 1024;
const speedUI = {
  mode: "browser", target: history.state?.speedTarget ?? "", probe: "", transport: "tcp", direction: "both", seconds: "10", rate: "20",
  browserSeconds: "10", browserStreams: "1", iperfStreams: "1",
  data: null, browser: null, browserResult: null, browserStatus: "", pending: false, loading: false,
  revision: 0, error: "", liveSocket: null, liveJob: "", liveRetryAt: 0
};
const speedsActive = task => task && ["waiting", "ready", "running"].includes(task.status);

function resetSpeed() {
  closeSpeedLive();
  speedUI.browser?.abort();
  speedUI.browser = speedUI.browserResult = speedUI.data = null;
  speedUI.error = speedUI.browserStatus = "";
  speedUI.revision++;
}

function closeSpeedLive() {
  const socket = speedUI.liveSocket;
  speedUI.liveSocket = null;
  speedUI.liveJob = "";
  speedUI.liveRetryAt = 0;
  socket?.close();
}

function syncSpeedLive(task) {
  const id = speedUI.mode === "server" && speedsActive(task) && task.mode === "server" && !document.hidden ? task.id : "";
  if (speedUI.liveJob !== id) {
    closeSpeedLive();
    speedUI.liveJob = id;
  }
  if (!id || speedUI.liveSocket || Date.now() < speedUI.liveRetryAt || typeof WebSocket !== "function") return;
  const url = new URL("/api/admin/speed/live", location.href);
  url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
  url.searchParams.set("id", id);
  let socket;
  try {
    socket = new WebSocket(url);
  } catch {
    speedUI.liveRetryAt = Date.now() + 6000;
    return;
  }
  speedUI.liveSocket = socket;
  socket.addEventListener("message", event => {
    const current = speedUI.data?.task;
    if (socket !== speedUI.liveSocket || current?.id !== id) return;
    let report;
    try {
      report = JSON.parse(event.data);
    } catch {
      return;
    }
    if (report?.sequence > (current.server_report?.sequence ?? 0)) {
      current.server_report = report;
      updateSpeedPage();
    }
  });
  socket.addEventListener("close", () => {
    if (socket === speedUI.liveSocket) {
      speedUI.liveSocket = null;
      speedUI.liveRetryAt = Date.now() + 6000;
    }
  });
}

function renderSpeed() {
  if (!content.querySelector("[data-speed-page]")) {
    content.innerHTML = `<section data-speed-page>
      <header class="page-heading"><div><h1>网络测速</h1><p class="subtle">支持浏览器直连 HTTP、探针 iPerf3 与临时 iPerf3 服务端三种模式。</p></div><button type="button" class="action" data-speed-settings>测速设置</button></header>
      <div class="route-filters speed-modes" role="group" aria-label="测速方式"><div class="seg-group">${speedModes.map(([id, label]) =>
        '<button type="button" class="seg-btn" data-speed-mode="' + id + '">' + label + "</button>").join("")}</div></div>
      <div class="speed-path" aria-label="测速路径">
        <div><span class="subtle">发起端</span><strong data-speed-source>当前浏览器</strong><small class="subtle" data-speed-source-meta></small></div>
        <span class="speed-arrow" aria-hidden="true">⇄</span>
        <div><span class="subtle">测速服务器</span><strong data-speed-destination>—</strong><code class="subtle" data-speed-destination-meta></code></div>
      </div>
      <form class="surface speed-form" data-speed-form>
        <div class="speed-fields">
          <label>测速服务器<select name="target" required></select></label>
          <label data-speed-browser>每方向采样时长<select name="browserSeconds"><option value="5">5 秒</option><option value="10">10 秒</option><option value="20">20 秒</option></select></label>
          <label data-speed-browser>并行请求数<select name="browserStreams"></select></label>
          <label data-speed-probe>发起探针<select name="probe"></select></label>
          <label data-speed-iperf>传输协议<select name="transport"><option value="tcp">TCP</option><option value="udp">UDP</option></select></label>
          <label data-speed-iperf>并行数据流<select name="iperfStreams"></select></label>
          <label data-speed-udp>UDP 总目标码率（Mbps）<input type="number" name="rate" min="1" max="1000" step="1" required></label>
          <label data-speed-probe>测速方向<select name="direction"><option value="both">双向依次测试</option><option value="forward">探针 → 服务器</option><option value="reverse">服务器 → 探针</option></select></label>
          <label data-speed-probe>每方向时长<select name="seconds"><option value="5">5 秒</option><option value="10">10 秒</option><option value="20">20 秒</option></select></label>
        </div>
        <p class="subtle" data-speed-help></p>
        <p class="form-message" role="alert" data-speed-error></p>
        <div class="speed-actions"><button type="submit" class="action primary">开始测速</button><button type="button" class="action" data-speed-stop hidden>停止</button></div>
      </form>
      <section class="surface speed-results" aria-labelledby="speed-results-heading">
        <header><h2 id="speed-results-heading">测速结果</h2><div class="subtle"><span role="status" data-speed-status></span><span data-speed-countdown></span></div></header>
        <div data-speed-server-results hidden></div>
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
  syncSpeedLive(task);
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
  const streamOptions = max => speedParallelCounts.filter(count => count <= max).map(count => [String(count), String(count) + " 路"]);
  speedUI.browserStreams = fillSpeedSelect(form.elements.browserStreams, streamOptions(target?.browser_max_streams ?? 1), speedUI.browserStreams, "");
  speedUI.iperfStreams = fillSpeedSelect(form.elements.iperfStreams,
    streamOptions(mode === "probe" ? probe?.iperf_max_streams ?? 1 : 8), speedUI.iperfStreams, "");
  for (const [name, value] of Object.entries({ transport, direction, seconds, browserSeconds, rate })) {
    if (form.elements[name].value !== value) form.elements[name].value = value;
  }
  for (const button of page.querySelectorAll("[data-speed-mode]")) button.setAttribute("aria-pressed", String(button.dataset.speedMode === mode));
  for (const label of page.querySelectorAll("[data-speed-probe]")) {
    label.hidden = label.firstElementChild.disabled = mode !== "probe";
  }
  for (const label of page.querySelectorAll("[data-speed-browser]")) {
    label.hidden = mode !== "browser";
    label.firstElementChild.disabled = mode !== "browser" || Boolean(active || pending);
  }
  for (const label of page.querySelectorAll("[data-speed-iperf]")) {
    label.hidden = mode === "browser";
    label.firstElementChild.disabled = mode === "browser" || mode === "probe" && Boolean(active || pending);
  }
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
    mode === "server" ? "服务最多运行 5 分钟。复制命令到本机终端执行。" :
    transport === "udp" ? "UDP 测试同时使用该端口的 TCP 控制连接。" : "";
  field("[data-speed-help]").textContent = unavailable || hint;
  field("[data-speed-error]").textContent = speedUI.error;
  const submit = field('[type="submit"]');
  submit.disabled = pending || Boolean(active || speedUI.browser || unavailable);
  submit.textContent = mode === "server" ? "启动 iPerf3 服务" : "开始测速";
  field("[data-speed-stop]").hidden = !active;
  field("[data-speed-stop]").disabled = pending;
  updateSpeedResults(page, task);
}

function updateSpeedResults(page, task) {
  const { mode, browserResult, browserStatus, transport, rate, iperfStreams } = speedUI;
  const matches = task?.mode === mode;
  const active = speedsActive(task);
  const statusLabels = { waiting: "正在启动服务", ready: "服务已就绪", running: "测速中", done: "测速完成",
    failed: "测速失败", stopped: "已停止", expired: "已到期" };
  const report = task?.server_report;
  const serverRunning = active && [report?.forward, report?.reverse].some(sample => sample?.status === "running");
  const stateLabel = serverRunning ? statusLabels.running :
    task?.status === "failed" && task.results?.length ? "部分测速失败" : statusLabels[task?.status];
  const probeStreams = task?.mode === "probe" ? (task.options?.streams || 1) + " 路" : "";
  const taskLabel = task ? [task.target_name, task.probe_name, probeStreams, stateLabel].filter(Boolean).join(" · ") : "";
  const status = mode === "browser" && browserStatus ? browserStatus : matches || active ? taskLabel : "";
  const statusNode = page.querySelector("[data-speed-status]");
  if (statusNode.textContent !== status) statusNode.textContent = status;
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
    const streams = Number(iperfStreams);
    const parallel = streams > 1 ? " -P " + streams : "";
    const bitrate = streams > 1 ? Math.floor(Number(rate) * 1000000 / streams) : Number(rate) + "M";
    const udp = transport === "udp" ? " -u -b " + bitrate : "";
    const command = "iperf3 -c " + task.address + " -p " + task.port + " -t 10" + parallel + udp;
    const row = (label, cmd) => '<div class="speed-command"><label>' + label + '<input readonly aria-label="' + label + '命令" value="' +
      escape(cmd) + '"></label><button type="button" class="action" data-speed-copy>复制命令</button></div>';
    result = transport === "udp" && !validRate ? '<p class="subtle">请输入 1–1000 Mbps 的 UDP 目标码率。</p>' :
      row("上传 · 本机 → 服务器", command) + row("下载 · 服务器 → 本机", command + " -R");
  } else {
    result = '<p class="subtle">iPerf3 服务就绪后显示命令。</p>';
  }
  if (matches && task.error) result += '<p class="form-message">' + escape(task.error) + "</p>";
  if (mode === "browser" && browserResult?.error && !task?.error) {
    result += '<p class="form-message">' + escape(browserResult.error) + "</p>";
  }
  const serverPanel = page.querySelector("[data-speed-server-results]");
  serverPanel.hidden = mode !== "server";
  if (mode === "server") {
    const item = (label, sample, perspective) => {
      if (!sample) return metric(label, "—", "Mbps");
      const done = sample.status === "done";
      const live = sample.status === "running" && active;
      const sampled = done || live && sample.elapsed_seconds > 0;
      const detail = live ? (sampled ? "实时 · 已采样 " + sample.elapsed_seconds.toFixed(1) + " 秒" : "等待首个样本") :
        done ? "平均" : "本次测速中断";
      return metric(label, sampled ? mbps(sample.bits_per_second) : "—", "Mbps", '<p class="subtle">' +
        escape(sample.protocol.toUpperCase()) + " · " + perspective + " · " + detail + "</p>");
    };
    let hint = "";
    if (matches && task.status === "ready") {
      if (!report) hint = "实时速率需要新版回程端和支持 --json-stream 的 iPerf3。";
      else if (!report.forward && !report.reverse) hint = "等待本机发起测速。";
    }
    const html = '<dl class="speed-metrics">' + item("本机 → 服务器", report?.forward, "服务端接收") +
      item("服务器 → 本机", report?.reverse, "服务端发送") + "</dl>" +
      (hint ? '<p class="subtle">' + hint + "</p>" : "");
    if (serverPanel.dataset.rendered !== html) {
      serverPanel.dataset.rendered = html;
      serverPanel.innerHTML = html;
    }
  }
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
      const previous = speedUI.data?.task;
      if (data.task?.id === previous?.id && previous?.server_report?.sequence > (data.task?.server_report?.sequence ?? 0)) {
        data.task.server_report = previous.server_report;
      }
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
  const { target, probe, mode, transport, direction, seconds, browserSeconds, browserStreams, iperfStreams, rate, data } = speedUI;
  if (speedUI.pending || speedUI.browser || speedsActive(data?.task)) return;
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
    if (mode === "browser") {
      request.browser_seconds = Number(browserSeconds);
      request.browser_streams = Number(browserStreams);
    }
    if (mode === "probe") {
      request.probe_id = probe;
      request.options = {
        protocol: transport, direction, seconds: Number(seconds), streams: Number(iperfStreams),
        udp_mbps: transport === "udp" ? Number(rate) : 0
      };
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

const temporarySpeedStatuses = new Set([408, 429, 500, 502, 503, 504]);
const retryableSpeedError = message => Object.assign(new Error(message), { retryable: true });

async function runBrowserSpeed(task, origin, token, seconds) {
  const controller = new AbortController();
  speedUI.browser = controller;
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(105000)]);
  let streams;
  const note = text => {
    if (speedUI.browser !== controller) return;
    speedUI.browserStatus = [task.target_name, streams && streams + " 路", text].filter(Boolean).join(" · ");
    updateSpeedPage();
  };
  const request = async (path, options = {}, parent = signal, consume) => {
    const deadline = AbortSignal.timeout(path === "ping" ? 5000 : 15000);
    const requestSignal = AbortSignal.any([parent, deadline]);
    try {
      const response = await fetch(origin + "/link-speed/" + path, {
        ...options, headers: { ...options.headers, Authorization: "Bearer " + token },
        signal: requestSignal, cache: "no-store", credentials: "omit", redirect: "error"
      });
      if (!response.ok) {
        void response.body?.cancel().catch(() => {});
        const message = "测速端点返回 HTTP " + response.status;
        if (temporarySpeedStatuses.has(response.status)) throw retryableSpeedError(message);
        throw new Error(message);
      }
      if (consume) await consume(response);
    } catch (error) {
      parent.throwIfAborted();
      if (deadline.aborted) throw retryableSpeedError("测速请求超时");
      if (error instanceof TypeError || error.name === "NetworkError") {
        throw retryableSpeedError("HTTPS 请求中断，请检查测速域名、证书或反向代理");
      }
      throw error;
    }
  };
  const ping = () => retrySpeedControl(() => request("ping"), signal);
  try {
    note("正在启动服务");
    let quota;
    const readySignal = AbortSignal.any([signal, AbortSignal.timeout(25000)]);
    for (;;) {
      readySignal.throwIfAborted();
      const readStatus = async () => {
        const deadline = AbortSignal.timeout(4000);
        try {
          return await api("speed", "GET", undefined, AbortSignal.any([readySignal, deadline]));
        } catch (error) {
          readySignal.throwIfAborted();
          if (deadline.aborted || error instanceof TypeError || temporarySpeedStatuses.has(error.status)) {
            throw retryableSpeedError("管理端暂时无法返回测速状态");
          }
          throw error;
        }
      };
      const { value: { task: status } } = await retrySpeedControl(readStatus, readySignal);
      if (status?.id !== task.id || !speedsActive(status)) throw new Error(status?.error || "浏览器测速服务已结束");
      if (status.status === "ready") {
        quota = (status.browser_quota_mib ?? 128) * mebibyte;
        streams = status.browser_streams ?? 1;
        break;
      }
      await waitForBrowserTransfer(700, readySignal);
    }
    note("测量 HTTP 往返");
    await ping();
    const timings = [];
    for (let i = 0; i < 3; i++) {
      const before = performance.now();
      // A retried ping is useful for recovering the connection, but includes its wait.
      if (!(await ping()).retried) timings.push(performance.now() - before);
    }
    const result = { latency: timings.sort((a, b) => a - b)[Math.floor(timings.length / 2)] };
    if (speedUI.browser === controller) speedUI.browserResult = result;
    const download = (size, parent, reportBytes) => request("download", { headers: { "X-Speed-Bytes": String(size) } }, parent, async response => {
      let received = 0;
      const reader = response.body.getReader();
      try {
        for (;;) {
          const part = await reader.read();
          if (part.done) break;
          received += part.value.byteLength;
          reportBytes?.(received);
        }
      } finally {
        reader.releaseLock();
      }
      if (received !== size) throw retryableSpeedError("收到的下载数据不完整");
    });
    const failures = [];
    const measure = async (direction, label, send, readUploadBytes) => {
      note("正在预热" + label);
      try {
        result[direction] = await measureBrowserTransfer(send, seconds * 1000, quota,
          () => note("正在测量" + label), sample => {
            result[direction] = sample;
            updateSpeedPage();
          }, streams, signal, readUploadBytes);
      } catch (error) {
        signal.throwIfAborted();
        delete result[direction];
        failures.push(label + "失败 · " + error.message);
      }
    };
    await measure("down", "下载", download);

    const chunk = crypto.getRandomValues(new Uint8Array(32768));
    const payload = new Uint8Array(browserRequestBytes);
    for (let i = 0; i < payload.length; i += chunk.length) payload.set(chunk, i);
    const upload = (size, parent, reportBytes) => request(reportBytes ? "upload?measure=1" : "upload", {
      method: "POST", body: payload.subarray(0, size), headers: { "Content-Type": "application/octet-stream" }
    }, parent);
    await measure("up", "上传", upload, () => {
      const current = speedUI.data?.task;
      return current?.id === task.id ? current.browser_upload_bytes : 0;
    });
    result.error = failures.join("\n");
    note(failures.length === 0 ? "测速完成" : failures.length === 1 ? "部分测速失败" : "测速失败");
  } catch (error) {
    if (speedUI.browser === controller) {
      const result = speedUI.browserResult;
      if (result?.down?.live) delete result.down;
      if (result?.up?.live) delete result.up;
    }
    note(controller.signal.aborted ? "已停止" :
      error.name === "TimeoutError" ? streams ? "测速超时" : "等待回程端启动超时" : error.message);
  } finally {
    if (speedUI.browser === controller) {
      speedUI.browser = null;
      try { await api("speed/jobs/" + encodeURIComponent(task.id), "DELETE", undefined, AbortSignal.timeout(5000)); } catch {}
      if (state.signedIn && state.view === "speed") await loadSpeed();
    }
  }
}

async function retrySpeedControl(send, signal) {
  try {
    return { value: await send(), retried: false };
  } catch (error) {
    signal.throwIfAborted();
    if (!error.retryable) throw error;
    await waitForBrowserTransfer(450, signal);
    return { value: await send(), retried: true };
  }
}

function scheduleSpeedPoll() {
  const task = speedUI.data?.task;
  const interval = speedsActive(task) && task.mode !== "server" ? 1000 : 2000;
  window.setTimeout(() => {
    if (state.signedIn && state.view === "speed" && !document.hidden) void loadSpeed();
    scheduleSpeedPoll();
  }, interval);
}

scheduleSpeedPoll();

window.addEventListener("pagehide", closeSpeedLive);
document.addEventListener("visibilitychange", () => {
  if (document.hidden) closeSpeedLive();
  else if (state.signedIn && state.view === "speed") void loadSpeed();
});
