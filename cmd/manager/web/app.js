"use strict";

const root = document.querySelector("#ip-monitor-console");
const content = root.querySelector("[data-content]");
const main = root.querySelector("main");
const nav = root.querySelector("[data-navigation]");
const navIndicator = root.querySelector("[data-nav-indicator]");
const eventCountBadge = root.querySelector("[data-event-count]");
const clockTime = root.querySelector("[data-clock-time]");
const accountActions = root.querySelector("[data-account-actions]");
const dialog = root.querySelector("[data-dialog]");
const notice = root.querySelector("[data-notice]");
const state = { signedIn: false, view: "overview", previous: "overview", targetID: "", roundAt: "", historySpan: 12, targetFilter: "all", targetQuery: "", data: null };
const dateOptions = { timeZone: "Asia/Shanghai", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" };
const dateFormat = new Intl.DateTimeFormat("zh-CN", dateOptions);
const clockFormat = new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
const roundDateFormat = new Intl.DateTimeFormat("zh-CN", { ...dateOptions, year: "numeric" });
const overviewHistorySize = 12;
const historySpans = [12, 48, 144];
const mainViews = ["overview", "targets", "nodes", "speed", "events"];
const observedTasks = new Map();
let routeView = { panel: "connectivity", probe: "", direction: "out", family: 4, changeKey: "", openChangeKey: null, focusChange: false, data: null, error: "" };
let rowDrag = null;
let reorderPending = false;
let lastNavRect = null;
let lastStateSignature = "";

const mailEvents = [
  ["probe_status", "探针状态"], ["tcp_status", "TCPing 状态"],
  ["icmp_status", "ICMP 状态"], ["route_change", "路由变化"]
];

const verdicts = {
  pending: ["quiet", "等待首轮"],
  ok: ["ok", "可达"],
  icmp_no_reply: ["warn", "ICMP 未响应"],
  refused: ["warn", "端口拒绝"],
  insufficient: ["quiet", "证据不足"],
  multi_region_unreachable: ["bad", "大陆与境外 TCP 均超时"],
  suspected_port_block: ["bad", "疑似 TCP 阻断"],
  tcp_icmp_timeout: ["bad", "TCP 与 ICMP 均超时"]
};
const probeLabels = {
  ok: ["ok", "可达"], timeout: ["bad", "超时"], refused: ["warn", "拒绝"],
  reset: ["warn", "连接重置"], unreachable: ["bad", "不可达"],
  unavailable: ["quiet", "不可用"], error: ["quiet", "探测错误"]
};
const nodeLabels = { pending: ["quiet", "待注册"], online: ["ok", "在线"], offline: ["quiet", "离线"] };
const runnerLabels = { pending: ["quiet", "未部署"], offline: ["bad", "离线"], unavailable: ["warn", "NextTrace 不可用"], online: ["ok", "在线"] };

function escape(value) {
  return String(value ?? "").replace(/[&<>"']/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);
}
function time(value, format = dateFormat) {
  const date = new Date(value ?? "");
  return Number.isFinite(date.valueOf()) ? format.format(date) : "—";
}
function address(target) {
  return (target.ip.includes(":") ? "[" + target.ip + "]" : target.ip) + ":" + target.port;
}
function badge(pair) {
  return '<span class="badge ' + pair[0] + '">' + escape(pair[1]) + "</span>";
}
function action(label, name, id, primary = false, small = false) {
  return '<button type="button" class="' + (small ? "text-action" : "action") + (primary ? " primary" : "") +
    '" data-action="' + name + '"' + (id ? ' data-id="' + escape(id) + '"' : "") + ">" + escape(label) + "</button>";
}
function heading(title, caption, buttons = "") {
  return '<header class="page-heading"><div><h1>' + escape(title) + '</h1><p class="subtle">' +
    escape(caption) + "</p></div><div class=\"node-actions\">" + buttons + "</div></header>";
}
function cell(label, value) {
  return '<td><span class="mobile-label" aria-hidden="true">' + escape(label) + "</span>" + value + "</td>";
}
function table(label, headers, rows, extra = "", header = "") {
  return '<section class="surface table-wide ' + extra + '" aria-label="' + escape(label) + '">' +
    header + (rows.length ? "<table><thead><tr>" + headers.map(label => '<th scope="col">' + escape(label) + "</th>").join("") +
      "</tr></thead><tbody>" + rows.join("") + "</tbody></table>" :
      '<p class="empty">暂无' + escape(label) + "</p>") + "</section>";
}
function reorderGrip(item) {
  return '<button type="button" class="reorder-grip" data-reorder="' + escape(item.id) +
    '" aria-label="' + escape("调整 " + item.name + " 的顺序") + '" title="拖动排序，也可按上下方向键">' +
    '<span class="grip-dots" aria-hidden="true"></span></button>';
}
function targetLink(target) {
  return action(target.name, "detail", target.id, false, true) +
    '<code class="target-address">' + escape(address(target)) + "</code>";
}
function intervalMinutes() {
  return state.data.probe_interval_seconds / 60;
}
function isFresh(observation) {
  const freshnessMillis = state.data.probe_interval_seconds * 3000;
  const observedAt = new Date(observation?.observed_at).valueOf();
  return observedAt >= (state.data.probe_schedule_start ?? 0) * 1000 &&
    Date.now() - observedAt <= freshnessMillis;
}
function reachabilityStats(observations, key) {
  const probes = observations.map(item => item[key]).filter(probe => probe && !["error", "unavailable"].includes(probe.status));
  const good = probes.filter(probe => probe.status === "ok").length;
  const color = probes.length === 0 ? "quiet" : good === probes.length ? "ok" : good === 0 ? "bad" : "warn";
  return { good, total: probes.length, color, text: probes.length ? good + "/" + probes.length : "—" };
}
function reachabilityCount(observations, key) {
  const stats = reachabilityStats(observations, key);
  return '<span class="probe mono ' + stats.color + '">' + stats.text + "</span>";
}
function groupObservations(target, group) {
  const online = new Set(state.data.nodes.filter(node => node.group === group && node.state === "online").map(node => node.id));
  return (target.latest ?? []).filter(item => online.has(item.node_id) && isFresh(item));
}
function counts(target, group, key, chip = false) {
  const stats = reachabilityStats(groupObservations(target, group), key);
  if (chip) return '<span class="probe-chip mono ' + stats.color + '">' + stats.text + "</span>";
  return '<span class="probe mono ' + stats.color + '">' + stats.text + "</span>";
}
function overviewCounts(target, key) {
  const mainland = reachabilityStats(groupObservations(target, "mainland"), key);
  const overseas = reachabilityStats(groupObservations(target, "overseas"), key);
  return '<span class="dual-probes">' +
    '<span class="probe-chip mono ' + mainland.color + '">陆 ' + mainland.text + "</span>" +
    '<span class="probe-chip mono ' + overseas.color + '">外 ' + overseas.text + "</span></span>";
}
function averageTargetRTT(target) {
  const online = new Set(state.data.nodes.filter(node => node.state === "online").map(node => node.id));
  const values = [];
  for (const item of target.latest ?? []) {
    if (!online.has(item.node_id) || !isFresh(item)) continue;
    const sample = item.tcp?.status === "ok" && item.tcp?.received ? item.tcp.rtt_ms :
      item.icmp?.status === "ok" && item.icmp?.received ? item.icmp.rtt_ms : null;
    if (Number.isFinite(sample)) values.push(sample);
  }
  if (!values.length) return '<span class="subtle mono">—</span>';
  const avg = values.reduce((sum, value) => sum + value, 0) / values.length;
  return '<span class="mono">' + avg.toFixed(1) + " ms</span>";
}
function overviewSpark(target) {
  const rounds = recentRounds(target, overviewHistorySize);
  const missing = '<span class="round-block missing" aria-hidden="true"></span>'.repeat(Math.max(0, overviewHistorySize - rounds.length));
  const blocks = rounds.map(round => {
    const [color, status] = roundStatus(round);
    return '<span class="round-block ' + color + '" title="' + escape(time(round.at, roundDateFormat) + " · " + status) + '"></span>';
  }).join("");
  return '<span class="spark-inline" aria-label="最近 ' + overviewHistorySize + ' 轮状态">' + missing + blocks + "</span>";
}
function filteredTargets() {
  const query = state.targetQuery.trim().toLowerCase();
  return state.data.targets.filter(target => {
    const verdict = verdicts[target.verdict] ?? verdicts.insufficient;
    if (state.targetFilter !== "all" && verdict[0] !== state.targetFilter) return false;
    if (query) {
      const hay = (target.name + " " + address(target)).toLowerCase();
      if (!hay.includes(query)) return false;
    }
    return true;
  });
}
function targetFilterBar() {
  const filters = [["all", "全部"], ["bad", "异常"], ["warn", "需关注"], ["ok", "可达"]];
  return '<div class="filter-bar"><div class="seg-group" role="group" aria-label="状态筛选">' +
    filters.map(([key, label]) => '<button type="button" class="seg-btn" data-action="target-filter" data-id="' + key +
      '" aria-pressed="' + (state.targetFilter === key) + '">' + label + "</button>").join("") +
    '</div><input type="search" class="filter-search" data-target-search placeholder="筛选名称、域名或 IP…" value="' +
    escape(state.targetQuery) + '" aria-label="筛选监测目标"></div>';
}
function targetRunnerCell(target) {
  const status = runnerLabels[target.runner] ?? runnerLabels.pending;
  const version = target.runner_version ? '<code class="target-address">' +
    agentVersion(target.runner_version, state.data.latest_probe_version) + "</code>" : "";
  return '<button type="button" class="runner-link" data-action="target-routes" data-id="' + escape(target.id) +
    '" title="查看路由追踪与回程端管理">' + badge(status) + "</button>" +
    version + updateAvailable(target.runner_update_available) + updateStatus(target.runner_update);
}
function targetTable(editable = true) {
  const list = editable ? filteredTargets() : state.data.targets;
  const canReorder = editable && state.targetFilter === "all" && !state.targetQuery.trim();
  const rows = list.map(target => {
    const verdict = verdicts[target.verdict] ?? verdicts.insufficient;
    const link = targetLink(target);
    const name = canReorder ? '<div class="reorder-name">' + reorderGrip(target) + '<div>' + link + "</div></div>" : link;
    const results = editable ?
      cell("大陆 TCPing", counts(target, "mainland", "tcp", true)) + cell("大陆 ICMP", counts(target, "mainland", "icmp", true)) +
      cell("境外 TCPing", counts(target, "overseas", "tcp", true)) + cell("境外 ICMP", counts(target, "overseas", "icmp", true)) +
      cell("回程端", targetRunnerCell(target)) :
      cell("TCPing 对比", overviewCounts(target, "tcp")) + cell("ICMP 对比", overviewCounts(target, "icmp")) +
      cell("均延迟", averageTargetRTT(target)) + cell("近 12 轮趋势", overviewSpark(target));
    return '<tr data-state="' + verdict[0] + '"><td>' + name + "</td>" + results +
      cell("当前判定", badge(verdict)) + (editable ? cell("操作", action("编辑", "edit-target", target.id, false, true)) : "") + "</tr>";
  });
  const headers = editable ? ["目标", "大陆 TCPing", "大陆 ICMP", "境外 TCPing", "境外 ICMP", "回程端", "当前判定", "操作"] :
    ["目标", "TCPing 对比", "ICMP 对比", "均延迟", "近 12 轮趋势", "当前判定"];
  const header = editable ? targetFilterBar() :
    '<div class="section-heading"><h2>目标可达性矩阵</h2><span class="subtle">陆 = 大陆观测 · 外 = 境外观测 · 点击目标查看路由</span></div>';
  return table("监测目标", headers, rows, "target-table", header);
}
function recentRounds(target, span = state.historySpan) {
  return (target.history ?? []).slice(-span);
}
function roundStatus(round) {
  if (round.sampled === false) return ["missing", "未收到结果"];
  if (round.status === "insufficient") return ["insufficient", "证据不足"];
  return verdicts[round.status] ?? ["insufficient", "证据不足"];
}
function historyLegend() {
  const items = [["ok", "可达"], ["warn", "需关注"], ["bad", "异常"], ["insufficient", "证据不足"], ["missing", "未收到结果"]];
  return '<ul class="history-legend subtle" aria-label="探测历史图例">' + items.map(([color, label]) =>
    '<li><span class="round-block ' + color + '" aria-hidden="true"></span>' + escape(label) + "</li>").join("") + "</ul>";
}
function historySpanControls() {
  return '<div class="seg-group" role="group" aria-label="历史轮次范围">' + historySpans.map(span =>
    '<button type="button" class="seg-btn" data-action="history-span" data-id="' + span + '" aria-pressed="' +
    (state.historySpan === span) + '">' + span + " 轮</button>").join("") + "</div>";
}
function roundMarks(rounds, selectedAt, span = state.historySpan) {
  const missing = '<span class="round-block missing" aria-hidden="true"></span>'.repeat(Math.max(0, span - rounds.length));
  const blocks = rounds.map(round => {
    const [color, status] = roundStatus(round);
    const label = escape(time(round.at, roundDateFormat) + " · " + status);
    return '<button type="button" class="round-block ' + color + '" data-action="round-detail" data-id="' + escape(round.at) +
      '" aria-pressed="' + (round.at === selectedAt) + '" title="' + label + '" aria-label="' + label + '"></button>';
  }).join("");
  return '<div class="history-bars" data-span="' + span + '" role="group" aria-label="最近 ' + span + ' 轮探测">' + missing + blocks + "</div>";
}
function historyAxis(times) {
  if (!times.length) return "";
  const endpoints = times.length === 1 ? times : [times[0], times.at(-1)];
  return '<div class="history-labels mono subtle">' + endpoints.map(at => '<time datetime="' + escape(at) + '">' +
    escape(time(at)) + "</time>").join("") + "</div>";
}
function roundDetails(round) {
  const verdict = verdicts[round.status] ?? verdicts.insufficient;
  const header = '<div class="history-details-head"><time class="mono" datetime="' + escape(round.at) + '">' +
    escape(time(round.at, roundDateFormat)) + "</time>" + badge(verdict) +
    (round.sampled === false ? '<span class="subtle">未收到结果</span>' : "") + "</div>";
  if (!round.counts) return header + '<p class="subtle">该轮的协议明细未保留。</p>';
  const items = [["大陆 TCPing", round.counts.mainland?.tcp], ["大陆 ICMP", round.counts.mainland?.icmp],
    ["境外 TCPing", round.counts.overseas?.tcp], ["境外 ICMP", round.counts.overseas?.icmp]];
  return header + '<p class="subtle">可达节点 / 有效节点</p><dl class="history-counts">' + items.map(([name, count]) =>
    "<div><dt>" + escape(name) + '</dt><dd class="mono">' + (count?.valid ? escape(count.reachable) + "/" + escape(count.valid) : "—") +
    "</dd></div>").join("") + "</dl>";
}
function detailHistory(target) {
  const rounds = recentRounds(target);
  if (!rounds.length) return '<p class="empty">等待首轮探测结束</p>';
  const selected = rounds.find(round => round.at === state.roundAt) ?? rounds.at(-1);
  return '<div class="rounds history-detail">' + historyLegend() + roundMarks(rounds, selected.at) + historyAxis(rounds.map(round => round.at)) +
    '<div class="history-details" data-round-details aria-live="polite" aria-atomic="true">' + roundDetails(selected) + "</div></div>";
}
function selectRound(at) {
  const target = state.data.targets.find(item => item.id === state.targetID);
  const round = target && recentRounds(target).find(item => item.at === at);
  if (!round) return;
  state.roundAt = at;
  rememberPage();
  for (const button of content.querySelectorAll('[data-action="round-detail"]')) {
    button.setAttribute("aria-pressed", String(button.dataset.id === at));
  }
  content.querySelector("[data-round-details]").innerHTML = roundDetails(round);
}
function overview() {
  const online = state.data.nodes.filter(node => node.state === "online").length;
  const activeEvents = state.data.events.filter(event => event.state === "active");
  const routeData = state.data.route_overview ?? {};
  const enabledRoutes = routeData.enabled_targets ?? 0;
  function metric(label, value, css = "") {
    return '<div class="metric"><dt>' + label + '</dt><dd class="mono ' + css + '">' + value + "</dd></div>";
  }
  let alertBanner = "";
  if (activeEvents.length) {
    const primary = activeEvents[0];
    const verdict = verdicts[primary.verdict] ?? verdicts.insufficient;
    const hasTarget = state.data.targets.some(target => target.id === primary.target_id);
    const cta = hasTarget ? action("定位排查 →", "detail", primary.target_id) :
      '<button type="button" class="action" data-view="events">查看异常 →</button>';
    alertBanner = '<div class="alert-banner" role="alert"><div class="alert-banner-copy">' +
      '<span class="live-dot bad" aria-hidden="true"></span><strong>' + activeEvents.length + " 项活跃异常</strong>" +
      "<span>" + escape(primary.target_name) + "（" + escape(verdict[1]) +
      (activeEvents.length > 1 ? "，另有 " + (activeEvents.length - 1) + " 项进行中" : "") + "）</span></div>" + cta + "</div>";
  }
  return '<section class="overview-hero"><div class="overview-intro"><h1>跨区链路总览</h1><p>大陆与境外节点每 ' +
    escape(intervalMinutes()) + ' 分钟并行执行 TCPing 和 ICMP，自动比对区域可达性差异。</p></div><div class="hero-actions">' +
    action("部署节点", "node-form") + action("+ 添加目标", "target-form", "", true) +
    "</div></section>" + alertBanner +
    '<dl class="metrics">' +
    metric("监测目标", state.data.targets.length + " <small>个主机</small>") +
    metric("活跃异常", activeEvents.length + " <small>进行中</small>", activeEvents.length ? "num-alert" : "") +
    metric("在线探针", online + " <small>/ " + state.data.nodes.length + " 台</small>", online ? "num-ok" : "") +
    metric("定时路由追踪", escape(enabledRoutes) + " <small>/ " + state.data.targets.length + " 已启用</small>") + "</dl>" +
    targetTable(false) + routeOverview(state.data.route_overview);
}
function routeOverview(data) {
  const { online_runners = 0, deployed_runners = 0, latest_trace_at = 0, changes = [] } = data ?? {};
  const metaParts = ["回程端在线 " + online_runners + "/" + deployed_runners];
  if (latest_trace_at) metaParts.push("最近追踪 " + routeTime(latest_trace_at));
  metaParts.push("北京时间");
  const rows = (changes ?? []).map(change => {
    const key = routeChangeKey(change.target_id, change.probe_id, change.direction, change.family, change.window, change.at);
    const direction = change.direction === "back" ? "回程" : "去程";
    const hops = change.hops?.length ? "第 " + change.hops.join("、") + " 跳" : "—";
    return '<li><button type="button" class="route-feed-row route-feed-entry" data-action="route-overview-change" data-id="' +
      escape(change.target_id) + '" data-change-key="' + escape(key) + '"><span class="mono">' + escape(routeTime(change.at)) +
      "</span><strong>" + escape(change.target_name) + "</strong><span>" + escape(change.probe_name) + "</span><span>" +
      escape(direction + " · IPv" + change.family) + "</span><span>" + escape(hops) + '</span><span class="route-feed-arrow" aria-hidden="true">›</span></button></li>';
  }).join("");
  return '<section class="surface"><div class="section-heading"><h2>最近路由变化</h2><span class="subtle">' +
    escape(metaParts.join(" · ")) + "</span></div>" +
    (rows ? '<div class="route-feed-row route-feed-columns" aria-hidden="true">' +
      "<span>时间</span><span>目标</span><span>探针</span><span>方向 / IP</span><span>变化跳点</span></div>" +
      '<ol class="route-feed">' + rows + "</ol>" : '<p class="empty">暂无路由变化</p>') + "</section>";
}
function probe(probe, protocol) {
  if (!probe) return badge(["quiet", "待测量"]);
  const pair = probeLabels[probe.status] ?? probeLabels.error;
  let status = pair[1];
  if (protocol === "ICMP" && probe.status === "timeout") status = "无回包";
  const stats = probe.sent ? ' <span class="mono subtle">' + escape(probe.received) + "/" + escape(probe.sent) +
    (probe.received ? " · " + escape(Number(probe.rtt_ms).toFixed(1)) + " ms" : "") + "</span>" : "";
  return '<span title="' + escape(probe.detail) + '">' + badge([pair[0], status]) + stats + "</span>";
}
function egressLines(node) {
  return [4, 6].filter(family => node["egress_ipv" + family]).map(family =>
    '<code class="target-address">出口 IPv' + family + " " + escape(node["egress_ipv" + family]) + "</code>"
  ).join("") || '<span class="target-address">出口 IP 未获取</span>';
}
function routeChoice(label, name, value, selected, caption = "") {
  const meta = caption ? '<span class="route-probe-meta">' + escape(caption) + '</span>' : "";
  return '<button type="button" class="action' + (caption ? " route-probe-choice" : "") + '" aria-pressed="' + selected +
    '" data-action="' + name + '" data-id="' + escape(value) + '">' + meta + escape(label) + '</button>';
}
function routeTime(seconds) {
  return time(seconds ? seconds * 1000 : null);
}
function routeChangeKey(target, probe, direction, family, window, at) {
  return JSON.stringify([target, probe, direction, family, window, at]);
}
function recordedRouteChangeKey(change) {
  const { job, at } = change;
  return routeChangeKey(job.target_id, job.probe_id, job.direction, job.family, job.window, at);
}
const routeErrors = {
  "target has no resolved address for this family": "目标未解析到此协议的地址。",
  "NextTrace failed to return route JSON": "NextTrace 执行失败，请检查主机权限及 NextTrace 状态。"
};
function meterBar(value, max, tone = "") {
  const clamped = Math.max(0, Math.min(max, Number(value) || 0));
  return '<progress class="meter' + (tone ? " " + tone : "") + '" value="' + clamped.toFixed(1) + '" max="' + max + '"></progress>';
}
function routeHops(result) {
  const entries = result.hops ?? [];
  if (!entries.length) return '<p class="empty">未收到任何跳点响应</p>';
  const maxRtt = Math.max(40, ...entries.map(hop => Number(hop.rtt_ms) || 0));
  const rows = [];
  for (let i = 1; i <= Math.max(...entries.map(hop => hop.ttl)); i++) {
    const hops = entries.filter(hop => hop.ttl === i);
    if (!hops.length) {
      rows.push('<tr><td class="mono">' + i + "</td>" + cell("IP", '<span class="subtle">无响应</span>') +
        cell("延迟", "—") + cell("地区", "—") + cell("ASN / 线路", "—") + cell("反向解析", "—") + "</tr>");
      continue;
    }
    for (const hop of hops) {
      const rtt = Number(hop.rtt_ms) || 0;
      const tone = rtt > 180 ? "warn" : hop.asn?.includes("4809") ? "accent" : "";
      rows.push('<tr><td class="mono">' + i + "</td>" +
        cell("IP", "<code>" + escape(hop.ip) + "</code>") +
        cell("延迟", '<div class="meter-cell"><span class="mono">' + rtt.toFixed(2) + " ms</span>" + meterBar(rtt, maxRtt, tone) + "</div>") +
        cell("地区", escape(hop.location || "—")) +
        cell("ASN / 线路", escape([hop.asn, hop.network].filter(Boolean).join(" · ") || "—")) +
        cell("反向解析", escape(hop.hostname || "—")) + "</tr>");
    }
  }
  return table("路由跳点", ["跳", "IP", "延迟", "地区（仅供参考）", "ASN / 线路", "反向解析"], rows, "route-table");
}
function routeChangeHopList(hops) {
  if (!hops?.length) return '<span class="subtle">无响应</span>';
  return hops.map(hop => '<div class="route-change-hop"><code>' + escape(hop.ip || "未记录") + '</code><dl>' +
    '<div><dt>地区</dt><dd>' + escape(hop.location || "未记录") + "</dd></div>" +
    '<div><dt>ASN / 线路</dt><dd>' + escape([hop.asn, hop.network].filter(Boolean).join(" · ") || "未记录") +
    "</dd></div></dl></div>").join("");
}
function routeChangeComparison(hops) {
  if (!hops.length) return '<p class="empty">未记录变化跳点</p>';
  return '<div class="route-change-comparison"><table aria-label="变化跳点前后对照">' +
    '<colgroup><col class="route-change-ttl"><col><col></colgroup>' +
    '<thead><tr><th scope="col">跳点</th><th scope="col">变化前</th><th scope="col">变化后</th></tr></thead><tbody>' +
    hops.map(hop => '<tr><th scope="row">第 ' + escape(hop.ttl) + ' 跳</th><td class="diff-before">' + routeChangeHopList(hop.before) +
      '</td><td class="diff-after">' + routeChangeHopList(hop.after) + "</td></tr>").join("") + "</tbody></table></div>";
}
function routeChangeTimestamp(at) {
  const date = new Date(at * 1000);
  return at && Number.isFinite(date.valueOf()) ? '<time datetime="' + date.toISOString() + '">' +
    escape(dateFormat.format(date)) + "</time>" : "<time>—</time>";
}
function routeChangeRecord(change, nodes, openKey) {
  const { job, key, at } = change;
  const probeID = job?.probe_id ?? change.probe_id;
  const probe = (nodes.get(probeID) || probeID) + " · IPv" + (job?.family ?? change.family);
  const label = !job ? "探针出口 IP 变化" : job.direction === "back" ? "回程路由变化" : "去程路由变化";
  const destination = change.destination_ip ? "<span>目的 IP <code>" + escape(change.destination_ip) + "</code></span>" : "";
  const event = '<span class="route-change-event"><strong>' + label + '</strong><span class="route-change-meta subtle"><span>' +
    escape(probe) + "</span>" + destination + "</span></span>";
  const timestamp = routeChangeTimestamp(at);
  if (!job) return '<article class="route-change-record route-change-egress">' + event +
    '<div class="route-change-egress-ips"><code>' + escape(change.before) + '</code> <span>→</span> <code>' +
    escape(change.after) + "</code></div>" + timestamp + "</article>";
  const open = key === openKey;
  const hops = change.hops ?? [];
  return '<details class="route-change-record" data-route-change="' + escape(key) + '"' + (open ? " open" : "") +
    '><summary class="route-change-summary"' + (key === routeView.changeKey ? " data-selected-route-change" : "") + ">" +
    event + '<span class="route-change-time subtle">' + timestamp + '<span>' + hops.length +
    ' 个跳点变化</span><span class="route-change-chevron" aria-hidden="true"></span></span></summary>' +
    (open ? routeChangeComparison(hops) : "") + "</details>";
}
function routeChanges(data) {
  const nodes = new Map(state.data.nodes.map(node => [node.id, node.name]));
  const changes = (data.changes ?? []).map(change => ({ ...change, key: recordedRouteChangeKey(change) }));
  changes.push(...(data.egress_changes ?? []).filter(change => nodes.has(change.probe_id)));
  changes.sort((a, b) => b.at - a.at);
  const selected = changes.find(change => change.key === routeView.changeKey);
  const opened = changes.find(change => change.key === routeView.openChangeKey);
  const firstRoute = changes.find(change => change.job);
  const openKey = routeView.openChangeKey === "" ? "" : (opened ?? selected ?? firstRoute)?.key;
  return '<section class="surface route-change-log" aria-label="变化记录">' +
    '<div class="section-heading"><h2>变化记录</h2><span class="subtle">北京时间</span></div>' +
    (changes.length ? '<div class="route-change-list">' + changes.map(change => routeChangeRecord(change, nodes, openKey)).join("") +
      "</div>" : '<p class="empty">暂无变化记录</p>') + "</section>";
}
function routeInterval(minutes) {
  return minutes >= 60 ? (minutes / 60) + " 小时" : minutes + " 分钟";
}
function observeTask(scope, id, task) {
  if (task?.id && ["queued", "running"].includes(task.state ?? task.status)) {
    observedTasks.set(scope + "/" + id, task.id);
  }
}
function wasTaskObserved(scope, id, task) {
  return Boolean(task?.id) && observedTasks.get(scope + "/" + id) === task.id;
}
function manualRouteStatus(targetID, run) {
  if (!run || (run.state === "completed" && !wasTaskObserved("trace", targetID, run))) return "";
  const marks = { running: ["warn", "正在追踪"], completed: ["ok", "手动追踪完成"], expired: ["warn", "手动追踪超时"] };
  const mark = marks[run.state];
  if (!mark) return "";
  return '<div class="update-feedback" role="status">' + badge(mark) +
    '<span class="subtle">' + escape(run.done + "/" + run.total) + "</span></div>";
}
function routePanel(target) {
  const data = routeView.data;
  if (!data) {
    return '<p class="empty">' + escape(routeView.error || "正在读取路由追踪…") + "</p>";
  }
  const warning = routeView.error ? '<p class="form-message" role="status">' +
    escape(routeView.error + "。以下为上次读取的路由数据。") + "</p>" : "";
  if (routeView.panel === "changes") return warning + routeChanges(data);
  const manual = routeView.error && data.manual?.state === "completed" ? null : data.manual;
  const status = { pending: ["quiet", "未部署"], offline: ["quiet", "离线"], unavailable: ["warn", "NextTrace 不可用"], online: ["ok", "在线"] };
  const startTrace = action("立即追踪", "trace-now", target.id, true);
  const traceControl = data.manual?.state === "running" ? startTrace.replace(' type="button"', ' type="button" disabled') : startTrace;
  const runnerVersion = data.runner_version ? '<code class="target-address">版本 ' +
    agentVersion(data.runner_version, data.latest_probe_version) + "</code>" : "";
  const header = warning + '<section class="surface"><div class="section-heading"><div><h2>定时路由追踪</h2><p class="subtle">' +
    (data.enabled ? "每 " + escape(routeInterval(data.minutes)) : "已关闭") + " · 回程端 " + badge(status[data.runner] ?? status.pending) +
    '</p>' + runnerVersion + updateAvailable(data.runner_update_available) + updateStatus(data.runner_update) +
    manualRouteStatus(target.id, manual) + '</div><div class="node-actions">' + traceControl +
    action("路由设置", "route-settings", target.id) +
    (data.runner === "pending" ? action("部署回程端", "return-install", target.id) :
      action("更新回程端", "show-return-update", target.id) + action("解绑回程端", "return-remove", target.id, false, true)) +
    "</div></div></section>";
  if (!data.enabled && !manual && !data.routes.length) return header;
  const probe = state.data.nodes.find(node => node.id === routeView.probe) ?? state.data.nodes[0];
  if (!probe) return header + '<p class="empty">请先添加探针节点</p>';
  const { direction, family } = routeView;
  const result = data.routes.find(({ job }) => job.probe_id === probe.id && job.direction === direction && job.family === family);
  const back = direction === "back";
  const egress = probe["egress_ipv" + family];
  const from = back ? data["runner_ipv" + family] : egress;
  const literalTarget = family === 4 ? /^(?:\d{1,3}\.){3}\d{1,3}$/.test(target.ip) : target.ip.includes(":");
  const to = back ? egress : (result?.destination_ip || (literalTarget ? target.ip : ""));
  const matchingResult = result && (!back || to === result.job.address) ? result : null;
  const lastChange = matchingResult && data.changes.find(item => item.job.probe_id === probe.id &&
    item.job.generation === matchingResult.job.generation && item.job.direction === direction &&
    item.job.family === family && item.destination_ip === matchingResult.destination_ip);
  const probeList = state.data.nodes.map(node => routeChoice(node.name, "route-probe", node.id, node.id === probe.id,
    [node.location, node.isp].filter(Boolean).join(" · "))).join("");
  const filters = '<div class="route-filters"><div class="node-actions route-probe-options" role="group" aria-label="探针">' + probeList +
    '</div><div class="node-actions" role="group" aria-label="方向和协议">' +
    routeChoice("去程", "route-direction", "out", !back) + routeChoice("回程", "route-direction", "back", back) +
    routeChoice("IPv4", "route-family", 4, family === 4) + routeChoice("IPv6", "route-family", 6, family === 6) + "</div></div>";
  const reached = matchingResult && !matchingResult.error && matchingResult.hops?.some(hop => hop.ip === matchingResult.destination_ip);
  const waiting = back && data.runner !== "online" ? "回程端" + (status[data.runner]?.[1] || "未部署") :
    back && !egress ? "尚未获得探针的公网 IPv" + family + " 出口。" :
    !back && !probe.route_ready ? "此探针的 NextTrace 尚不可用。" : "等待首轮追踪。";
  return header + filters + '<section class="surface"><div class="section-heading"><div><h2>' +
    (back ? "回程" : "去程") + " · IPv" + family + '</h2><p class="subtle"><code>' +
    escape(matchingResult?.job.source_ip || from || "等待出口 IP") + " → " +
    escape(to || (back ? "等待出口 IP" : "等待解析 IP")) + '</code></p></div><div>' +
    (matchingResult ? '<p class="subtle">' + escape(routeTime(matchingResult.job.window)) + " · 北京时间" + (matchingResult.job.manual_id ? " · 手动追踪" : "") + "</p>" : "") +
    (matchingResult && !matchingResult.error ? badge(reached ? ["ok", "已到达目标"] : ["quiet", "未观测到目标回包"]) : "") +
    (lastChange ? action("最近变化 " + routeTime(lastChange.at), "route-change-detail", recordedRouteChangeKey(lastChange), false, true) : "") +
    "</div></div>" +
    (!matchingResult || matchingResult.error ? '<p class="empty">' +
      escape(matchingResult?.error ? routeErrors[matchingResult.error] || matchingResult.error : waiting) + "</p>" : "") +
    "</section>" + (matchingResult && !matchingResult.error ? routeHops(matchingResult) : "");
}
function detail(target) {
  const panels = [["connectivity", "连通性"], ["routes", "路由追踪"], ["changes", "变化记录"]];
  const panelButtons = '<div class="route-filters" role="group" aria-label="目标详情"><div class="seg-group">' +
    panels.map(([id, label]) => '<button type="button" class="seg-btn" data-action="detail-panel" data-id="' + id +
      '" aria-pressed="' + (routeView.panel === id) + '">' + escape(label) + "</button>").join("") + "</div></div>";
  const header = action("← 返回", "back", "", false, true) +
    heading(target.name, address(target), action("编辑目标", "edit-target", target.id) + action("移除目标", "remove-target", target.id)) +
    panelButtons;
  return header + (routeView.panel === "connectivity" ? connectivity(target) :
    '<div class="detail-grid">' + routePanel(target) + "</div>");
}
function connectivity(target) {
  const hostnameTarget = !target.ip.includes(":") && /[a-z]/i.test(target.ip);
  const verdict = verdicts[target.verdict] ?? verdicts.insufficient;
  const maxRtt = Math.max(80, ...(target.latest ?? []).map(item =>
    Math.max(item.tcp?.received ? Number(item.tcp.rtt_ms) || 0 : 0, item.icmp?.received ? Number(item.icmp.rtt_ms) || 0 : 0)
  ));
  const rows = state.data.nodes.map(node => {
    const item = (target.latest ?? []).find(entry => entry.node_id === node.id);
    const resolved = item?.resolved_ip ? '<code class="target-address">解析 IP ' + escape(item.resolved_ip) + "</code>" :
      hostnameTarget && item?.tcp?.status === "error" ? '<span class="target-address">DNS 解析失败</span>' : "";
    const sampleRtt = item?.tcp?.status === "ok" && item.tcp.received ? Number(item.tcp.rtt_ms) :
      item?.icmp?.status === "ok" && item.icmp.received ? Number(item.icmp.rtt_ms) : null;
    const tone = item?.tcp?.status && item.tcp.status !== "ok" ? "bad" :
      sampleRtt > 140 ? "warn" : sampleRtt > 60 ? "accent" : "";
    const rttCell = sampleRtt !== null ? '<div class="meter-cell"><span class="mono subtle">' + sampleRtt.toFixed(1) + " ms</span>" +
      meterBar(sampleRtt, maxRtt, tone) + "</div>" : '<span class="subtle">—</span>';
    return "<tr><td><strong>" + escape(node.name) + "</strong>" + egressLines(node) + resolved + "</td>" +
      cell("运营商", escape(node.isp)) + cell("地区", escape(node.location)) +
      cell("TCPing", probe(item?.tcp, "TCPing")) + cell("ICMP", probe(item?.icmp, "ICMP")) +
      cell("延迟分布", rttCell) +
      cell("观测时间", '<span class="subtle mono">' + escape(time(item?.observed_at)) + "</span>") +
      cell("节点连接", badge(nodeLabels[node.state] ?? nodeLabels.pending)) + "</tr>";
  });
  const mTcp = reachabilityStats(groupObservations(target, "mainland"), "tcp");
  const mIcmp = reachabilityStats(groupObservations(target, "mainland"), "icmp");
  const oTcp = reachabilityStats(groupObservations(target, "overseas"), "tcp");
  const oIcmp = reachabilityStats(groupObservations(target, "overseas"), "icmp");
  const summary = '<div class="evidence" data-state="' + verdict[0] + '"><div class="evidence-head">' + badge(verdict) +
    '<span class="dual-probes"><span class="probe-chip mono ' + mTcp.color + '">陆 TCP ' + mTcp.text +
    '</span><span class="probe-chip mono ' + mIcmp.color + '">陆 ICMP ' + mIcmp.text +
    '</span><span class="probe-chip mono ' + oTcp.color + '">外 TCP ' + oTcp.text +
    '</span><span class="probe-chip mono ' + oIcmp.color + '">外 ICMP ' + oIcmp.text + "</span></span></div></div>";
  return '<div class="detail-grid">' + summary +
    table("探测节点", ["探针", "运营商", "地区", "TCPing", "ICMP", "延迟分布", "观测时间（北京时间）", "节点连接"], rows, "node-table") +
    '<section class="surface"><div class="section-heading"><div><h2>最近探测轮次</h2><p class="subtle">已记录 ' +
    escape((target.history ?? []).length) + " 轮 · 点击任意轮次查看协议明细 · 北京时间</p></div>" + historySpanControls() + "</div>" +
    detailHistory(target) + "</section></div>";
}
function nodeResourceSummary(node) {
  const stats = node.metrics;
  if (!stats) return '<span class="subtle">—</span>';
  const cpu = Number.isFinite(stats.cpu_usage_percent) ? stats.cpu_usage_percent : null;
  const memPct = stats.memory?.total_bytes > 0 ? (stats.memory.used_bytes / stats.memory.total_bytes) * 100 : null;
  if (cpu === null && memPct === null) return '<span class="subtle">—</span>';
  const label = [cpu !== null ? "CPU " + cpu.toFixed(0) + "%" : "", memPct !== null ? "RAM " + memPct.toFixed(0) + "%" : ""].filter(Boolean).join(" · ");
  const meterValue = memPct ?? cpu ?? 0;
  const tone = meterValue >= 85 ? "bad" : meterValue >= 70 ? "warn" : "";
  return '<div class="meter-cell"><span class="mono subtle">' + escape(label) + "</span>" + meterBar(meterValue, 100, tone) + "</div>";
}
function nodes() {
  const rows = state.data.nodes.map(node => {
    const capability = node.state === "pending" ? "待自检" :
      (node.icmp_v4 ? "IPv4" : "") + (node.icmp_v4 && node.icmp_v6 ? " / " : "") + (node.icmp_v6 ? "IPv6" : "") || "不可用";
    const deployment = node.state === "pending" ? action("生成注册令牌", "rotate-token", node.id, false, true) :
      state.data.release_configured ? action("更新", "show-node-update", node.id, false, true) : "";
    const controls = action("编辑", "edit-node", node.id, false, true) +
      deployment + action("移除节点", "remove-node", node.id, false, true);
    return '<tr><td><div class="reorder-name">' + reorderGrip(node) +
      "<div>" + action(node.name, "node-details", node.id, false, true) + '<code class="target-address">' + escape(node.id) +
      (node.version ? " · " + agentVersion(node.version, state.data.latest_probe_version) : "") +
      "</code>" + updateAvailable(node.update_available) + updateStatus(node.update) + egressLines(node) + "</div></div></td>" +
      cell("运营商", escape(node.isp)) + cell("地区", escape(node.location)) +
      cell("分组", '<span class="probe-chip quiet">' + (node.group === "mainland" ? "大陆观测" : "境外观测") + "</span>") +
      cell("连接", badge(nodeLabels[node.state] ?? nodeLabels.pending)) +
      cell("资源", nodeResourceSummary(node)) +
      cell("ICMP", escape(capability)) + cell("最近心跳", '<span class="mono subtle">' + escape(time(node.last_seen)) + "</span>") +
      '<td><div class="node-actions">' + controls + "</div></td></tr>";
  });
  const caption = "每 " + intervalMinutes() + " 分钟探测 · 默认启用 ICMP · 点击节点名称查看宿主机资源";
  const updateAll = state.data.release_configured ? action("一键更新", "batch-update") : "";
  return heading("探针节点", caption, updateAll + action("探测设置", "settings-form") + action("+ 添加节点", "node-form", "", true)) +
    table("探针节点", ["节点", "运营商", "地区", "分组", "连接", "资源占用", "ICMP", "最近心跳", "操作"], rows, "node-table");
}
function formatBytes(bytes) {
  const units = ["B", "KiB", "MiB", "GiB", "TiB", "PiB", "EiB"];
  let unit = 0;
  while (bytes >= 1024 && unit < units.length - 1) {
    bytes /= 1024;
    unit++;
  }
  return Number(bytes.toFixed(1)) + " " + units[unit];
}
function formatCapacity(capacity) {
  if (!(capacity?.total_bytes > 0) || !Number.isFinite(capacity.used_bytes)) return "—";
  return formatBytes(capacity.used_bytes) + " / " + formatBytes(capacity.total_bytes);
}
function nodeDetails(node) {
  const observations = state.data.targets.flatMap(target => (target.latest ?? []).filter(item => item.node_id === node.id));
  const lastProbe = observations.reduce((latest, item) => Math.max(latest, Date.parse(item.observed_at) || 0), 0);
  const fresh = node.state === "online" ? observations.filter(isFresh) : [];
  const fact = (label, value) => "<div><dt>" + label + "</dt><dd>" + value + "</dd></div>";
  const stats = node.metrics;
  const statsFresh = node.state === "online" && Date.now() - Date.parse(stats?.observed_at) <= 180_000;
  const barRow = (label, text, pct, tone = "") => '<div class="meter-cell"><div class="meter-label"><span>' + escape(label) +
    '</span><strong class="mono">' + escape(text) + "</strong></div>" + meterBar(pct, 100, tone) + "</div>";
  const cpuPct = Number.isFinite(stats?.cpu_usage_percent) ? stats.cpu_usage_percent : null;
  const memPct = stats?.memory?.total_bytes > 0 ? (stats.memory.used_bytes / stats.memory.total_bytes) * 100 : null;
  const diskPct = stats?.disk?.total_bytes > 0 ? (stats.disk.used_bytes / stats.disk.total_bytes) * 100 : null;
  const bars = stats ? '<div class="node-resource-bars">' +
    (cpuPct !== null ? barRow("CPU" + (stats.cpu_cores ? " (" + stats.cpu_cores + " 核)" : ""), cpuPct.toFixed(1) + "%", cpuPct, cpuPct >= 85 ? "bad" : cpuPct >= 70 ? "warn" : "accent") : "") +
    (memPct !== null ? barRow("内存（已用 / 总量）", formatCapacity(stats.memory) + " · " + memPct.toFixed(0) + "%", memPct, memPct >= 85 ? "bad" : memPct >= 70 ? "warn" : "") : "") +
    (diskPct !== null ? barRow("根文件系统（已用 / 总量）", formatCapacity(stats.disk) + " · " + diskPct.toFixed(0) + "%", diskPct, diskPct >= 85 ? "bad" : diskPct >= 70 ? "warn" : "") : "") +
    "</div>" : "";
  const system = stats ? '<p class="subtle">采集于 ' + escape(time(stats.observed_at)) + "（北京时间）" +
    (statsFresh ? "" : " · 上次上报") + '</p><dl class="node-detail-facts">' +
    fact("系统", escape([stats.os, stats.arch].filter(Boolean).join(" · ") || "—")) +
    fact("逻辑核心", escape(stats.cpu_cores ? stats.cpu_cores + " 核" : "—")) + "</dl>" + bars :
    '<p class="subtle">等待探针上报系统信息。</p>';
  return '<dl class="node-detail-facts">' +
    fact("连接状态", badge(nodeLabels[node.state] ?? nodeLabels.pending)) +
    fact("最近心跳（北京时间）", escape(time(node.last_seen))) +
    fact("版本", escape(node.version || "—")) +
    fact("运营商 / 地区", escape([node.isp, node.location].filter(Boolean).join(" · ") || "—")) + "</dl>" +
    '<section class="node-detail-section"><h3>最近探测</h3><dl class="node-detail-facts">' +
    fact("探测时间（北京时间）", escape(time(lastProbe || null))) +
    fact("近期目标可达性", '<span class="reachability-summary"><span>TCPing ' + reachabilityCount(fresh, "tcp") +
      '</span><span>ICMP ' + reachabilityCount(fresh, "icmp") + "</span></span>") +
    '</dl></section><section class="node-detail-section"><h3>系统资源</h3>' + system + "</section>";
}
function showNodeDetails(node) {
  openDialog("探针详情", node.name, '<p class="form-message" role="status" data-node-details-error></p>' +
    '<div data-node-details="' + escape(node.id) + '">' + nodeDetails(node) + "</div>");
  void refresh();
}
function currentNodeDetails() {
  return dialog.open ? dialog.querySelector("[data-node-details]") : null;
}
function syncNodeDetails(error = "") {
  const details = currentNodeDetails();
  if (!details) return;
  dialog.querySelector("[data-node-details-error]").textContent = error;
  if (error) return;
  const node = state.data.nodes.find(node => node.id === details.dataset.nodeDetails);
  details.innerHTML = node ? nodeDetails(node) : '<p class="subtle">探针节点已移除。</p>';
}
function events() {
  const rows = state.data.events.map(event => {
    const target = state.data.targets.find(item => item.id === event.target_id);
    const resolved = event.resolved_ip ? '<code class="target-address">判定 IP ' + escape(event.resolved_ip) + "</code>" : "";
    const historical = event.target_address && (!target || event.state === "superseded" || event.target_address !== address(target));
    const label = historical ? escape(event.target_name) + '<code class="target-address">' + escape(event.target_address) + "</code>" :
      target ? targetLink(target) : escape(event.target_name);
    const status = event.state === "active" ? ["bad", "进行中"] :
      event.state === "superseded" ? ["quiet", "地址已更改"] : ["ok", "已恢复"];
    return '<tr data-state="' + status[0] + '"><td>' + label + resolved + "</td>" +
      cell("状态", badge(status)) +
      cell("判定", badge(verdicts[event.verdict] ?? verdicts.insufficient)) +
      cell("受影响运营商", escape((event.affected_isp_names ?? event.affected_isps ?? []).join("、") || "—")) +
      cell("开始", '<span class="mono">' + escape(time(event.started_at)) + "</span>") +
      cell("结束", '<span class="mono subtle">' + escape(time(event.ended_at)) + "</span>") + "</tr>";
  });
  return heading("异常事件", "北京时间 · 连续三轮触发，连续两轮恢复") +
    table("异常事件", ["目标", "状态", "判定", "受影响运营商", "开始", "结束"], rows, "event-table");
}
function syncClock() {
  if (clockTime) clockTime.textContent = clockFormat.format(new Date()) + " CST";
}
function syncNavIndicator(animate = false) {
  if (!nav || !navIndicator || nav.hidden) return;
  const active = nav.querySelector('[aria-current="page"]');
  if (!active) return;
  const left = active.offsetLeft;
  const width = active.offsetWidth;
  if (animate && lastNavRect) {
    nav.removeAttribute("data-ready");
    navIndicator.style.width = lastNavRect.width + "px";
    navIndicator.style.transform = "translateX(" + lastNavRect.left + "px)";
    void navIndicator.offsetWidth;
    nav.setAttribute("data-ready", "");
    navIndicator.style.width = width + "px";
    navIndicator.style.transform = "translateX(" + left + "px)";
  } else {
    nav.removeAttribute("data-ready");
    navIndicator.style.width = width + "px";
    navIndicator.style.transform = "translateX(" + left + "px)";
    nav.setAttribute("data-measured", "");
    requestAnimationFrame(() => requestAnimationFrame(() => nav.setAttribute("data-ready", "")));
  }
  lastNavRect = { left, width };
}
function render(animateNav = false) {
  if (state.view !== "speed") closeSpeedLive();
  nav.hidden = accountActions.hidden = !state.signedIn;
  if (!state.signedIn) {
    lastNavRect = null;
    if (dialog.open) dialog.close();
    content.innerHTML = '<section class="login"><div class="login-head"><img class="login-icon" src="/icon.svg" alt="" width="36" height="36"><div><h1>管理端登录</h1><p class="subtle">链路观测控制台</p></div></div>' +
      '<form data-form="login" class="form-fields">' +
      '<label>管理员密码<input type="password" name="password" autocomplete="current-password" required></label>' +
      '<p class="form-message" role="alert" data-error></p><button type="submit" class="action primary">登录</button></form></section>';
    return;
  }
  const activeCount = state.data.events.filter(event => event.state === "active").length;
  if (eventCountBadge) {
    eventCountBadge.textContent = String(activeCount);
    eventCountBadge.hidden = activeCount === 0;
  }
  syncClock();
  main.dataset.page = state.view;
  for (const button of nav.querySelectorAll("[data-view]")) {
    const current = state.view === "detail" ? "targets" : state.view;
    if (button.dataset.view === current) button.setAttribute("aria-current", "page");
    else button.removeAttribute("aria-current");
  }
  syncNavIndicator(animateNav);
  if (state.view === "targets") {
    const searchActive = document.activeElement?.hasAttribute("data-target-search");
    const caret = searchActive ? document.activeElement.selectionStart : null;
    const updateAll = state.data.release_configured ? action("一键更新", "batch-update") : "";
    content.innerHTML = heading("监测目标", "支持状态筛选、关键词检索与拖动排序 · 点击回程端状态可直达路由追踪", updateAll + action("+ 添加目标", "target-form", "", true)) + targetTable();
    if (searchActive) {
      const input = content.querySelector("[data-target-search]");
      if (input) {
        input.focus({ preventScroll: true });
        if (caret !== null) input.setSelectionRange(caret, caret);
      }
    }
  }
  else if (state.view === "nodes") content.innerHTML = nodes();
  else if (state.view === "events") content.innerHTML = events();
  else if (state.view === "speed") renderSpeed();
  else if (state.view === "detail") {
    const target = state.data.targets.find(target => target.id === state.targetID);
    const active = document.activeElement;
    const focusedAt = active?.dataset?.action === "round-detail" ? active.dataset.id : "";
    const routeAction = ["route-probe", "route-direction", "route-family", "detail-panel"].includes(active?.dataset?.action) ? active.dataset.action : "";
    const focusedChange = active?.closest(".route-change-summary")?.parentElement.dataset.routeChange;
    content.innerHTML = target ? detail(target) : heading("目标已移除", "", action("返回总览", "back"));
    if (routeAction) {
      [...content.querySelectorAll("[data-action]")].find(button => button.dataset.action === routeAction &&
        button.dataset.id === active.dataset.id)?.focus({ preventScroll: true });
    }
    if (focusedAt) {
      const buttons = [...content.querySelectorAll('[data-action="round-detail"]')];
      const focus = buttons.find(button => button.dataset.id === focusedAt) ?? buttons.find(button => button.getAttribute("aria-pressed") === "true");
      focus?.focus({ preventScroll: true });
    }
    if (focusedChange) focusRouteChange(focusedChange);
  } else {
    const focusedChange = document.activeElement?.dataset?.changeKey;
    content.innerHTML = overview();
    if (focusedChange) focusOverviewChange(focusedChange, { preventScroll: true });
  }
}
function restorePage() {
  const page = window.history.state?.linkObservatoryPage;
  if (!page) return;
  if (mainViews.includes(page.view)) {
    state.view = page.view;
  } else if (page.view === "detail" && typeof page.targetID === "string" && page.targetID) {
    state.view = "detail";
    state.previous = mainViews.includes(page.previous) ? page.previous : "targets";
    state.targetID = page.targetID;
    state.roundAt = typeof page.roundAt === "string" ? page.roundAt : "";
    if (historySpans.includes(page.historySpan)) state.historySpan = page.historySpan;
    if (["connectivity", "routes", "changes"].includes(page.panel)) routeView.panel = page.panel;
    if (typeof page.probe === "string") routeView.probe = page.probe;
    if (page.direction === "back") routeView.direction = "back";
    if (page.family === 6) routeView.family = 6;
    if (typeof page.changeKey === "string") routeView.changeKey = page.changeKey;
    if (typeof page.openChangeKey === "string") routeView.openChangeKey = page.openChangeKey;
  }
}
function rememberPage() {
  const { view, previous, targetID, roundAt, historySpan } = state;
  const { panel, probe, direction, family, changeKey, openChangeKey } = routeView;
  const page = view === "detail" ? { view, previous, targetID, roundAt, historySpan, panel, probe, direction, family, changeKey, openChangeKey } : { view };
  window.history.replaceState({ ...window.history.state, linkObservatoryPage: page }, "");
}
function navigate(view) {
  const changed = state.view !== view;
  state.view = view;
  rememberPage();
  render(changed);
  if (view === "nodes" || view === "targets" || view === "detail") void refresh();
}
function openTarget(id, panel = "connectivity", changeKey = "") {
  state.previous = state.view;
  state.targetID = id;
  state.roundAt = "";
  routeView = { panel, probe: "", direction: "out", family: 4, changeKey, openChangeKey: null, focusChange: Boolean(changeKey), data: null, error: "" };
  navigate("detail");
}
function focusOverviewChange(key, options) {
  [...content.querySelectorAll("[data-change-key]")].find(button => button.dataset.changeKey === key)?.focus(options);
}
function focusRouteChange(key) {
  const record = [...content.querySelectorAll("[data-route-change]")].find(item => item.dataset.routeChange === key);
  record?.querySelector("summary")?.focus({ preventScroll: true });
}
function message(text = "", success = false) {
  notice.textContent = text;
  notice.hidden = !text;
  notice.classList.toggle("status-success", success);
}
function openDialog(title, subtitle, body) {
  dialog.innerHTML = '<header class="dialog-head"><div><h2 id="dialog-title">' + escape(title) +
    '</h2>' + (subtitle ? '<p class="subtle">' + escape(subtitle) + "</p>" : "") + "</div>" + action("关闭", "close") +
    '</header><div class="dialog-body">' + body + "</div>";
  if (!dialog.open) dialog.showModal();
  else dialog.querySelector("button").focus();
}
function settingsDialog() {
  openDialog("探测设置", "",
    '<form data-form="settings"><div class="form-fields">' +
    '<label>探测间隔（分钟）<input type="number" name="minutes" min="1" max="10" step="1" value="' +
    escape(intervalMinutes()) + '" required></label>' +
    '<p class="subtle install-note">TCPing 与 ICMP 每轮同时运行。宿主机权限不足时，ICMP 显示「不可用」。</p>' +
    '</div><p class="form-message" role="alert" data-error></p><div class="dialog-actions">' +
    '<button type="submit" class="action primary">保存设置</button></div></form>');
}
async function mailDialog() {
  const config = await api("mail");
  if (!state.signedIn) return;
  const selected = new Set(config.events ?? []);
  const check = (name, label, checked) => '<label class="check-field"><input type="checkbox" name="' + name +
    '"' + (checked ? " checked" : "") + '><span>' + label + '</span></label>';
  const encryption = config.security || "starttls";
  const mode = (value, label) => '<label><input type="radio" name="security" value="' + value + '"' +
    (encryption === value ? " checked" : "") + '><span>' + label + '</span></label>';
  openDialog("邮件提醒", "通过 SMTP 接收探针在线状态、目标连通性与路由变化通知。",
    '<form data-form="mail"><div class="form-fields">' +
    check("enabled", "启用邮件提醒", config.enabled) +
    '<div class="field-grid"><label>SMTP 主机<input name="host" maxlength="253" placeholder="smtp.example.com" spellcheck="false" value="' + escape(config.host) +
    '"></label><label>SMTP 端口<input type="number" name="port" min="1" max="65535" value="' + escape(config.port || 587) + '" required></label>' +
    '<fieldset class="group-field full-field"><legend>加密方式</legend><div class="group-options">' +
    mode("starttls", "STARTTLS（通常 587）") + mode("tls", "TLS（通常 465）") + '</div></fieldset>' +
    '<label>SMTP 用户名<input name="username" maxlength="254" spellcheck="false" autocomplete="off" value="' + escape(config.username) +
    '"></label><label>SMTP 密码或授权码<input type="password" name="password" maxlength="1024" autocomplete="new-password"' +
    (config.has_password ? ' placeholder="已保存，留空保留"' : '') + '></label>' +
    '<label class="full-field">发件地址<input type="email" name="from" maxlength="254" value="' + escape(config.from) +
    '"></label><label class="full-field">收件地址<input name="recipients" maxlength="2560" placeholder="多个地址用逗号分隔" spellcheck="false" value="' +
    escape((config.recipients ?? []).join(", ")) + '"></label></div>' +
    '<fieldset class="group-field"><legend>通知事件</legend><div class="field-grid mail-events">' +
    mailEvents.map(([key, label]) => check(key, label, selected.has(key))).join("") + '</div></fieldset>' +
    '<label>探针离线通知时长（分钟）<input type="number" name="probe_offline_minutes" min="1" max="60" step="1" value="' +
    escape(config.probe_offline_minutes ?? 3) + '" aria-describedby="probe-offline-mail-help" required></label>' +
    '<p class="subtle" id="probe-offline-mail-help">连续未收到探针心跳达到此时长后发送离线邮件。此设置仅作用于邮件通知。</p></div>' +
    '<p class="form-message" role="status" data-error></p><div class="dialog-actions">' +
    '<button type="submit" class="action" value="test">发送测试邮件</button> <button type="submit" class="action primary">保存设置</button></div></form>');
  const form = dialog.querySelector('[data-form="mail"]');
  const feedback = form.querySelector("[data-error]");
  form.addEventListener("input", () => {
    if (!feedback.hasAttribute("data-test-feedback")) return;
    feedback.removeAttribute("data-test-feedback");
    feedback.textContent = "";
    feedback.classList.remove("status-success");
  });
}
async function submitMail(form, testing) {
  const data = new FormData(form);
  const cfg = {
    enabled: data.has("enabled"), host: data.get("host"), port: Number(data.get("port")), security: data.get("security"),
    username: data.get("username"), password: data.get("password"), from: data.get("from"),
    probe_offline_minutes: Number(data.get("probe_offline_minutes")),
    recipients: data.get("recipients").split(/[,，;；\n]+/).map(address => address.trim()).filter(Boolean),
    events: mailEvents.map(([key]) => key).filter(key => data.has(key))
  };
  const feedback = form.querySelector("[data-error]");
  const buttons = form.querySelectorAll('[type="submit"]');
  if ([...buttons].some(button => button.disabled)) return;
  const close = dialog.querySelector("[data-action=close]");
  for (const button of [...buttons, close]) button.disabled = true;
  feedback.textContent = "";
  feedback.classList.remove("status-success");
  feedback.toggleAttribute("data-test-feedback", testing);
  try {
    await api(testing ? "mail/test" : "mail", testing ? "POST" : "PUT", cfg);
    if (!form.isConnected || !dialog.open) return;
    if (testing) {
      if (!feedback.hasAttribute("data-test-feedback")) return;
      feedback.textContent = "测试邮件已提交给 SMTP 服务器。";
      feedback.classList.add("status-success");
    } else {
      form.elements.password.value = "";
      dialog.close();
      message("邮件提醒设置已保存。", true);
    }
  } catch (err) {
    if (err.status === 401) showLogin("登录已过期，请重新登录。");
    else if (form.isConnected && dialog.open && (!testing || feedback.hasAttribute("data-test-feedback"))) feedback.textContent = err.message;
  } finally {
    for (const button of [...buttons, close]) button.disabled = false;
  }
}
function passwordDialog() {
  openDialog("修改管理员密码", "保存后需要重新登录。",
    '<form data-form="password"><div class="form-fields">' +
    '<label>当前密码<input type="password" name="current_password" autocomplete="current-password" aria-describedby="password-error" required></label>' +
    '<label>新密码<input type="password" name="new_password" autocomplete="new-password" aria-describedby="password-rules password-error" required></label>' +
    '<p class="subtle" id="password-rules">新密码需含 12–128 个字符，其中至少一个为非空白字符。</p>' +
    '<label>确认新密码<input type="password" name="confirmation" autocomplete="new-password" aria-describedby="password-error" required></label>' +
    '</div><p class="form-message" id="password-error" role="alert" data-error></p><div class="dialog-actions">' +
    '<button type="submit" class="action primary">保存密码</button></div></form>');
  dialog.querySelector('[name="current_password"]').focus();
}
function formDialog(kind, item) {
  const target = kind === "target";
  const group = item?.group ?? "mainland";
  const title = target ? (item ? "编辑目标" : "添加目标") : (item ? "编辑节点" : "配置节点");
  const subtitle = target ? (item ? "更改地址或端口会开始一份新的探测历史。" : "选择目标上的已知开放端口") :
    (item ? "更新节点资料后，原有注册信息会保留。" : "通过独立二进制进行 TCPing 与 ICMP 探测");
  const submit = target ? "保存目标" : item ? "保存节点" : "生成部署命令";
  const fields = target ?
    '<label class="full-field">名称<input name="name" maxlength="32" value="' + escape(item?.name) + '" required></label>' +
    '<label>IP 地址或域名<input name="ip" placeholder="例如 example.com" maxlength="254" autocapitalize="none" spellcheck="false" value="' + escape(item?.ip) + '" required></label>' +
    '<label>TCP 端口<input type="number" min="1" max="65535" name="port" value="' + escape(item?.port ?? 443) + '" required></label>' :
    '<label>节点名称<input name="name" maxlength="32" value="' + escape(item?.name) + '" required></label>' +
    '<label>运营商<input name="isp" maxlength="24" value="' + escape(item?.isp) + '" required></label>' +
    '<label>地区<input name="location" maxlength="24" value="' + escape(item?.location) + '" required></label>' +
    '<fieldset class="group-field"><legend>分组</legend><div class="group-options">' +
    '<label><input type="radio" name="group" value="mainland"' + (group === "mainland" ? " checked" : "") + '><span>大陆观测</span></label>' +
    '<label><input type="radio" name="group" value="overseas"' + (group === "overseas" ? " checked" : "") + '><span>境外观测</span></label></div></fieldset>';
  openDialog(title, subtitle,
    '<form data-form="' + kind + '" data-id="' + escape(item?.id) + '"><div class="field-grid">' + fields + "</div>" +
    '<p class="form-message" role="alert" data-error></p><div class="dialog-actions"><button type="submit" class="action primary">' +
    submit + "</button></div></form>");
}
function showEnrollment(enrollment) {
  const subtitle = enrollment.node.name + " · 有效期至 " + time(enrollment.expires_at);
  if (state.data?.release_configured) return showInstallDialog(enrollment.node, enrollment.token, subtitle);
  openDialog("安装并注册", subtitle,
    '<p class="form-message">配置管理端 HTTPS 地址后可生成安装命令。</p>' +
    '<label class="token-field">一次性令牌<input class="mono" readonly data-field="token" value="' + escape(enrollment.token) + '"></label>' +
    '<div class="dialog-actions"><span role="status" class="subtle" data-feedback></span>' +
    action("复制令牌", "copy", "token", true) + '</div>');
}
function showInstallDialog(node, token = "", subtitle = node.name, back = false, update = false) {
  const installing = back ? !update : Boolean(token);
  const host = back ? "目标主机" : "探针主机";
  const localScript = back ? "install-return.sh" : "install.sh";
  openDialog(back ? (update ? "更新回程端" : "部署回程端") : (installing ? "安装并注册" : "更新探针"), subtitle,
    '<form data-install-form><div class="form-fields">' +
    '<label class="check-field"><input type="checkbox" name="use_proxy"><span>使用 gh-proxy（GitHub 网络受限）</span></label>' +
    '<label data-proxy-field hidden>自定义 gh-proxy 地址<input type="url" name="gh_proxy" maxlength="512" ' +
    'placeholder="https://gh-proxy.example.com" autocomplete="off" spellcheck="false" disabled required></label>' +
    '<label>' + (installing ? '一键安装命令' : '一键更新命令') +
    '<textarea readonly spellcheck="false" rows="7" class="short-command" data-field="install"></textarea></label>' +
    '<p class="subtle">' + (installing ? "在" + host + "运行。安装后会保留本地 " + localScript + "。" : "在" + host + "上用安装时的账号运行。") + '</p>' +
    '<p class="form-message" role="alert" data-error></p></div><div class="dialog-actions">' +
    '<span role="status" class="subtle" data-feedback></span><button type="submit" class="action">生成命令</button>' +
    action(installing ? "复制安装命令" : "复制更新命令", "copy", "install", true) +
    '</div></form>');
  const form = dialog.querySelector("[data-install-form]");
  const useProxy = form.elements.use_proxy;
  const proxy = form.elements.gh_proxy;
  const proxyPreference = "link-observatory.gh-proxy";
  try { proxy.value = localStorage.getItem(proxyPreference) ?? ""; } catch {}
  const output = form.querySelector("[data-field=install]");
  const errorMessage = form.querySelector("[data-error]");
  const feedback = form.querySelector("[data-feedback]");
  const copyButton = form.querySelector("[data-action=copy]");
  const generate = form.querySelector("[type=submit]");
  let generation = 0;
  function resetCommand() {
    generation++;
    output.value = "";
    errorMessage.textContent = feedback.textContent = "";
    copyButton.disabled = true;
    generate.disabled = false;
  }
  async function generateCommand() {
    resetCommand();
    const current = generation;
    const gh_proxy = useProxy.checked ? proxy.value.trim() : "";
    generate.disabled = true;
    feedback.textContent = "正在生成命令…";
    try {
      const endpoint = back ? routeEndpoint(node.id, "return-command") : "nodes/" + encodeURIComponent(node.id) + "/install-command";
      const result = await api(endpoint, "POST", back ? { gh_proxy } : { token, gh_proxy });
      if (generation !== current || !form.isConnected || !dialog.open) return;
      if (gh_proxy) {
        try { localStorage.setItem(proxyPreference, gh_proxy); } catch {}
      }
      output.value = result.command;
      output.scrollTop = 0;
      copyButton.disabled = false;
    } catch (error) {
      if (generation === current && form.isConnected && dialog.open) errorMessage.textContent = error.message;
    } finally {
      if (generation === current) {
        feedback.textContent = "";
        generate.disabled = false;
      }
    }
  }
  form.addEventListener("submit", event => {
    event.preventDefault();
    void generateCommand();
  });
  useProxy.addEventListener("change", () => {
    form.querySelector("[data-proxy-field]").hidden = proxy.disabled = !useProxy.checked;
    resetCommand();
    if (useProxy.checked) proxy.focus();
    else if (!back) void generateCommand();
  });
  proxy.addEventListener("input", resetCommand);
  if (back) resetCommand();
  else void generateCommand();
}
function agentVersion(version, latest) {
  return version === latest ? '<span title="' + escape(version) + '">latest</span>' : escape(version);
}
function updateAvailable(available) {
  return available ? '<div class="update-feedback">' + badge(["warn", "可更新"]) + "</div>" : "";
}
const updateStates = {
  queued: ["quiet", "等待节点领取"],
  running: ["warn", "更新中"],
  succeeded: ["ok", "更新完成"],
  failed: ["bad", "更新失败"],
  expired: ["warn", "更新超时"]
};
function updateStatus(task, showSuccess = false) {
  if (task?.status === "succeeded" && !showSuccess) return "";
  const appearance = updateStates[task?.status];
  if (!appearance) return "";
  return '<div class="update-feedback">' + badge(appearance) +
    '<span class="subtle">' + escape(task.version) + "</span></div>";
}
function batchUpdateDialog() {
  openDialog("一键更新探针和回程端", "",
    '<form data-form="batch-update"><p>为在线且支持后台更新的探针节点和回程端提交更新。任务逐个执行，完成后对应服务会自动重启。</p>' +
    '<p class="form-message" role="alert" data-error></p><div role="status">' +
    '<p data-batch-result></p><p class="subtle" data-batch-skips hidden></p></div>' +
    '<div class="dialog-actions"><button type="submit" class="action primary">提交更新</button></div></form>');
}
async function submitBatchUpdate(form) {
  const submit = form.querySelector('[type="submit"]');
  if (submit.disabled || submit.hidden) return;
  const close = dialog.querySelector('[data-action="close"]');
  const error = form.querySelector("[data-error]");
  submit.disabled = close.disabled = true;
  error.textContent = "";
  try {
    const { version, queued, skipped } = await api("updates", "POST");
    if (!form.isConnected || !dialog.open) return;
    const submitted = queued.probes + queued.return_runners;
    const result = form.querySelector("[data-batch-result]");
    result.textContent = submitted ? "已提交 " + version + " 更新。探针 " + queued.probes + " 个，回程端 " +
      queued.return_runners + " 个。" : "本次没有需要提交更新的探针或回程端。";
    result.className = submitted ? "form-message status-success" : "subtle";
    const reasons = [
      ["up_to_date", "版本无需更新"], ["active", "已有更新任务"], ["offline", "离线"],
      ["unsupported", "暂不支持后台更新"], ["unregistered", "未注册"], ["version_unavailable", "版本未知或无法比较"]
    ];
    const parts = reasons.filter(([key]) => skipped[key] > 0).map(([key, label]) => label + " " + skipped[key] + " 个");
    const details = form.querySelector("[data-batch-skips]");
    details.textContent = parts.length ? "跳过：" + parts.join("、") : "";
    details.hidden = parts.length === 0;
    submit.hidden = true;
    if (submitted) await refresh();
  } catch (requestError) {
    if (requestError.status === 401) showLogin("登录已过期，请重新登录。");
    else if (form.isConnected && dialog.open) error.textContent = requestError.message;
  } finally {
    submit.disabled = close.disabled = false;
  }
}
function showUpdateDialog(item, back = false) {
  const title = back ? "更新回程端" : "更新探针";
  const manual = action("手动更新命令", back ? "return-update" : "update-command", item.id);
  openDialog(title, item.name,
    '<form data-form="' + (back ? "queue-return-update" : "queue-node-update") +
    '" data-id="' + escape(item.id) + '"><p data-update-help></p><p class="subtle" data-current-version hidden></p>' +
    '<div role="status" data-update-status></div><p class="form-message" role="status" data-update-load-error></p>' +
    '<p class="form-message" role="alert" data-error></p><div class="dialog-actions">' + manual +
    '<button type="submit" class="action primary" disabled hidden>开始更新</button></div></form>');
  syncUpdateDialog();
}
function currentUpdateDialog() {
  return dialog.open ? dialog.querySelector('[data-form="queue-node-update"], [data-form="queue-return-update"]') : null;
}
function syncUpdateDialog(loadError = "") {
  const form = currentUpdateDialog();
  if (!form) return;
  const start = form.querySelector('[type="submit"]');
  // A visible disabled button means the update request is being submitted.
  if (!start.hidden && start.disabled) return;
  const { id } = form.dataset;
  const back = form.dataset.form === "queue-return-update";
  form.querySelector("[data-update-load-error]").textContent = loadError || (back ? routeView.error : "");
  if (loadError || (back && routeView.error)) return;
  const data = back ? routeView.data : state.data?.nodes.find(node => node.id === id);
  if (!data || (back && data.runner === "pending")) {
    dialog.close();
    message(back ? "回程端已解绑。" : "探针节点已移除。");
    return;
  }
  const supported = back ? data.runner_managed_updates : data.managed_updates;
  const installed = back ? data.runner_version : data.version;
  const task = back ? data.runner_update : data.update;
  form.querySelector("[data-update-help]").textContent = supported ? "在主机上安装配置的发行版。更新完成后程序会自动重启。" :
    "请先在主机上运行手动更新命令，升级到支持后台更新的版本。";
  const version = form.querySelector("[data-current-version]");
  version.textContent = installed ? "当前版本 " + installed : "";
  version.hidden = !installed;
  start.disabled = start.hidden = !supported || task?.status === "queued" || task?.status === "running";

  const successUntil = task?.status === "succeeded" && wasTaskObserved(back ? "return-update" : "node-update", id, task)
    ? task.success_until * 1000 : 0;
  const status = form.querySelector("[data-update-status]");
  const markup = updateStatus(task, successUntil > Date.now());
  const completionID = successUntil && markup ? task.id : "";
  if (status.innerHTML === markup && status.dataset.completionId === completionID) return;
  status.dataset.completionId = completionID;
  status.innerHTML = markup;
  if (completionID) {
    const feedback = status.firstElementChild;
    window.setTimeout(() => feedback.remove(), Math.max(0, successUntil - Date.now()));
  }
}
function routeEndpoint(id, operation = "routes") {
  return "targets/" + encodeURIComponent(id) + "/" + operation;
}
function routeSettingsDialog(target) {
  const data = routeView.data;
  const options = [5, 15, 30, 60, 360, 720, 1440, 2880].map(minutes =>
    '<label><input type="radio" required name="minutes" value="' + minutes + '"' +
    (minutes === data.minutes ? " checked" : "") + '><span>' + routeInterval(minutes) + '</span></label>').join("");
  openDialog("路由设置", target.name,
    '<form data-form="route-settings" data-id="' + escape(target.id) + '"><div class="form-fields">' +
    '<label class="check-field"><input type="checkbox" name="enabled"' + (data.enabled ? " checked" : "") +
    '><span>启用定时路由追踪</span></label><fieldset class="group-field"><legend>追踪间隔</legend>' +
    '<div class="group-options route-interval-options">' + options + '</div></fieldset></div>' +
    '<p class="form-message" role="alert" data-error></p><div class="dialog-actions">' +
    '<button type="submit" class="action primary">保存设置</button></div></form>');
}
function removeReturnDialog(target) {
  openDialog("解绑回程端", target.name,
    '<form data-form="return-remove" data-id="' + escape(target.id) + '">' +
    '<p>解绑会吊销该回程端的凭证。在目标主机上运行本地 install-return.sh uninstall 可卸载回程端。</p>' +
    '<p class="form-message" role="alert" data-error></p><div class="dialog-actions">' +
    action("取消", "close") + '<button type="submit" class="action primary">确认解绑</button></div></form>');
}
let latestRouteLoad = 0;
async function loadRoutes(id) {
  const request = ++latestRouteLoad;
  const view = routeView;
  const current = () => request === latestRouteLoad && view === routeView && state.signedIn && state.view === "detail" && state.targetID === id;
  try {
    const data = await api(routeEndpoint(id));
    if (!current()) return;
    observeTask("trace", id, data.manual);
    observeTask("return-update", id, data.runner_update);
    routeView.data = data;
    routeView.error = "";
  } catch (error) {
    if (!current()) return;
    if (error.status === 401) return showLogin("登录已过期，请重新登录。");
    routeView.error = "无法读取路由：" + error.message;
  }
  if (routeView.panel !== "connectivity") render();
  if (routeView.panel === "changes" && routeView.focusChange && routeView.data) {
    routeView.focusChange = false;
    content.querySelector("[data-selected-route-change]")?.focus();
  }
}
function confirmRequest(kind, item) {
  const node = kind === "node";
  const confirmation = '<form data-form="remove" data-kind="' + kind + '" data-id="' + escape(item.id) + '">' +
    "<p>" + (node ? "移除节点会同时吊销其凭证。请在节点主机上用本地 install.sh 卸载探针。" : "移除目标会停止后续探测。") +
    '</p><p class="form-message" role="alert" data-error></p><div class="dialog-actions">' +
    action("取消", "close") + '<button type="submit" class="action primary">确认移除</button></div></form>';
  openDialog(node ? "移除节点" : "移除目标", item.name, confirmation);
}
async function api(path, method = "GET", payload, signal) {
  const options = { method, credentials: "same-origin", cache: "no-store", signal };
  if (payload !== undefined) {
    options.headers = { "Content-Type": "application/json" };
    options.body = JSON.stringify(payload);
  }
  const response = await fetch("/api/admin/" + path, options);
  const data = response.headers.get("Content-Type")?.includes("json") ? await response.json() : null;
  if (!response.ok) throw Object.assign(new Error(data?.error ?? "请求失败，请重试"), { status: response.status });
  return data;
}
let latestRefresh = 0;
function showLogin(text = "", success = false) {
  latestRefresh++;
  latestRouteLoad++;
  state.signedIn = false;
  state.data = null;
  lastStateSignature = "";
  resetSpeed();
  observedTasks.clear();
  routeView.data = null;
  routeView.error = "";
  render();
  message(text, success);
  content.querySelector('[name="password"]').focus();
}
async function refresh(background = false) {
  const request = ++latestRefresh;
  try {
    const data = await api(state.view === "nodes" || state.view === "targets" ? "state?probe_version=1" : "state");
    if (request !== latestRefresh || rowDrag || reorderPending) return;
    const nextData = { ...data, nodes: data.nodes ?? [], targets: data.targets ?? [], events: data.events ?? [] };
    const signature = JSON.stringify(nextData);
    const unchanged = background && state.signedIn && signature === lastStateSignature;
    state.data = nextData;
    lastStateSignature = signature;
    for (const node of state.data.nodes) observeTask("node-update", node.id, node.update);
    for (const target of state.data.targets) observeTask("return-update", target.id, target.runner_update);
    state.signedIn = true;
    message();
    if (state.view === "detail" && !state.data.targets.some(target => target.id === state.targetID)) {
      if (currentUpdateDialog()) dialog.close();
      navigate("targets");
      return;
    }
    if (!unchanged) render();
    if (state.view === "detail" && routeView.panel !== "connectivity") await loadRoutes(state.targetID);
    syncUpdateDialog();
    syncNodeDetails();
  } catch (error) {
    if (request !== latestRefresh || rowDrag || reorderPending) return;
    if (error.status === 401) {
      if (state.signedIn || !content.querySelector("[data-form=login]")) showLogin();
    } else {
      if (!state.signedIn && !content.querySelector("[data-form=login]")) render();
      message("无法读取管理端状态：" + error.message);
      syncUpdateDialog("无法读取更新状态：" + error.message);
      syncNodeDetails("无法刷新探针详情：" + error.message);
    }
  }
}
async function changePassword(form) {
  const submit = form.querySelector('[type="submit"]');
  if (submit.disabled) return;
  const feedback = form.querySelector("[data-error]");
  const current = form.elements.current_password;
  const next = form.elements.new_password;
  const confirmation = form.elements.confirmation;
  const error = (text, field) => {
    feedback.textContent = text;
    if (field) {
      field.setAttribute("aria-invalid", "true");
      field.focus();
    }
  };
  feedback.textContent = "";
  for (const field of [current, next, confirmation]) field.removeAttribute("aria-invalid");
  const length = [...next.value].length;
  if (length < 12 || length > 128 || /^\p{White_Space}+$/u.test(next.value)) {
    return error("请输入 12–128 个字符的新密码，至少包含一个非空白字符。", next);
  }
  if (next.value === current.value) return error("请使用与当前密码不同的新密码。", next);
  if (next.value !== confirmation.value) return error("两次输入的新密码不一致。", confirmation);

  const close = dialog.querySelector("[data-action=close]");
  submit.disabled = close.disabled = true;
  try {
    await api("password", "POST", { current_password: current.value, new_password: next.value });
    form.reset();
    showLogin("密码已修改，请用新密码重新登录。", true);
  } catch (requestError) {
    if (requestError.status === 401) {
      form.reset();
      showLogin("登录已过期，请重新登录后修改密码。");
    } else if (requestError.status === 403) {
      current.value = "";
      error("当前密码不正确，请重新输入。", current);
    } else if (requestError.status === 429) {
      error("尝试次数过多，请稍后再试。");
    } else if (requestError.status === 400) {
      error("请检查新密码是否符合要求。", next);
    } else {
      error("无法确认密码修改结果，请稍后重试。");
    }
  } finally {
    submit.disabled = close.disabled = false;
  }
}
dialog.addEventListener("cancel", event => {
  if (dialog.querySelector(':is([data-form="password"],[data-form="mail"],[data-form="batch-update"]) [type="submit"]')?.disabled) event.preventDefault();
});
dialog.addEventListener("close", () => {
  if (!dialog.open) {
    dialog.querySelector(':is([data-form="password"],[data-form="mail"])')?.reset();
    if (dialog.querySelector("[data-install-form]")) dialog.replaceChildren();
  }
});
async function copy(key) {
  const field = [...dialog.querySelectorAll("[data-field]")].find(field => field.dataset.field === key);
  const status = dialog.querySelector("[data-feedback]");
  if (!field || !status) return;
  try {
    await navigator.clipboard.writeText(field.value);
    status.textContent = "已复制";
  } catch {
    field.focus();
    field.select();
    status.textContent = document.execCommand("copy") ? "已复制" : "已选中，请手动复制";
  }
}
root.addEventListener("click", async event => {
  const button = event.target.closest("button");
  if (!button || button.type === "submit") return;
  const { view, action, id } = button.dataset;
  if (view) {
    if (state.signedIn) return navigate(view);
    return;
  }
  if (!action) return;
  if (action === "target-filter") {
    state.targetFilter = id;
    render();
    return;
  }
  if (action === "history-span") {
    const span = Number(id);
    if (historySpans.includes(span)) {
      state.historySpan = span;
      rememberPage();
      render();
    }
    return;
  }
  const target = state.data?.targets.find(target => target.id === id);
  const node = state.data?.nodes.find(node => node.id === id);
  try {
    if (action === "close") dialog.close();
    else if (action === "logout") {
      await api("logout", "POST");
      showLogin();
    } else if (action === "change-password" && state.signedIn) passwordDialog();
    else if (action === "mail-settings" && state.signedIn) await mailDialog();
    else if (action === "target-form") formDialog("target");
    else if (action === "node-form") formDialog("node");
    else if (action === "edit-target" && target) formDialog("target", target);
    else if (action === "edit-node" && node) formDialog("node", node);
    else if (action === "node-details" && node) showNodeDetails(node);
    else if (action === "settings-form") settingsDialog();
    else if (action === "batch-update" && state.data?.release_configured) batchUpdateDialog();
    else if (action === "back") {
      navigate(state.previous);
      if (state.view === "overview" && routeView.changeKey) focusOverviewChange(routeView.changeKey);
    } else if (action === "detail" && target) openTarget(id);
    else if (action === "target-routes" && target) openTarget(id, "routes");
    else if (action === "route-overview-change" && target) openTarget(id, "changes", button.dataset.changeKey);
    else if (action === "detail-panel" || action === "route-change-detail") {
      if (action === "route-change-detail") {
        routeView.panel = "changes";
        routeView.changeKey = routeView.openChangeKey = id;
        routeView.focusChange = true;
      } else {
        routeView.panel = id;
      }
      rememberPage();
      render();
      if (routeView.panel !== "connectivity") await loadRoutes(state.targetID);
    } else if (action === "route-probe" || action === "route-direction" || action === "route-family") {
      const key = action.slice(6);
      routeView[key] = key === "family" ? Number(id) : id;
      rememberPage();
      render();
    } else if (action === "trace-now" && target) {
      button.disabled = true;
      try {
        const task = await api(routeEndpoint(id, "routes/trace"), "POST");
        observeTask("trace", id, task);
        await loadRoutes(id);
      } finally {
        button.disabled = false;
      }
    } else if (action === "route-settings" && target && routeView.data) routeSettingsDialog(target);
    else if ((action === "return-install" || action === "return-update") && target) {
      showInstallDialog(target, "", target.name, true, action === "return-update");
    } else if (action === "show-return-update" && target) showUpdateDialog(target, true);
    else if (action === "show-node-update" && node) showUpdateDialog(node);
    else if (action === "return-remove" && target) removeReturnDialog(target);
    else if (action === "round-detail" && state.view === "detail") selectRound(id);
    else if (action === "update-command" && node) showInstallDialog(node);
    else if (action === "rotate-token" && node) showEnrollment(await api("nodes/" + encodeURIComponent(id) + "/token", "POST"));
    else if (action === "remove-target" && target) confirmRequest("target", target);
    else if (action === "remove-node" && node) confirmRequest("node", node);
    else if (action === "copy") await copy(id);
  } catch (error) {
    message(error.message);
  }
});
root.addEventListener("submit", async event => {
  const form = event.target;
  const mode = form.dataset.form;
  const id = form.dataset.id;
  if (!mode) return;
  event.preventDefault();
  if (mode === "password") return changePassword(form);
  if (mode === "mail") return submitMail(form, event.submitter?.value === "test");
  if (mode === "batch-update") return submitBatchUpdate(form);
  const submit = form.querySelector("[type=submit]");
  const feedback = form.querySelector("[data-error]");
  const values = Object.fromEntries(new FormData(form).entries());
  submit.disabled = true;
  feedback.textContent = "";
  try {
    if (mode === "login") {
      await api("login", "POST", values);
      await refresh();
    } else if (mode === "target") {
      values.port = Number(values.port);
      await api(id ? "targets/" + encodeURIComponent(id) : "targets", id ? "PUT" : "POST", values);
      dialog.close();
      await refresh();
    } else if (mode === "queue-node-update" || mode === "queue-return-update") {
      const back = mode === "queue-return-update";
      const task = await api(back ? routeEndpoint(id, "return-update") : "nodes/" + encodeURIComponent(id) + "/update", "POST");
      observeTask(back ? "return-update" : "node-update", id, task);
      dialog.close();
      if (back) await loadRoutes(id);
      else await refresh();
      message("更新任务已提交。", true);
    } else if (mode === "route-settings" || mode === "return-remove") {
      if (mode === "route-settings") {
        await api(routeEndpoint(id), "PUT", { enabled: form.elements.enabled.checked, minutes: Number(values.minutes) });
      } else {
        await api(routeEndpoint(id, "return-runner"), "DELETE");
      }
      dialog.close();
      await loadRoutes(id);
    } else if (mode === "settings") {
      await api("settings", "PUT", { probe_interval_seconds: Number(values.minutes) * 60 });
      dialog.close();
      await refresh();
    } else if (mode === "node") {
      if (id) {
        await api("nodes/" + encodeURIComponent(id), "PUT", values);
        dialog.close();
      } else {
        const result = await api("nodes", "POST", values);
        state.view = "nodes";
        rememberPage();
        showEnrollment(result);
      }
      await refresh();
    } else if (mode === "remove") {
      const kind = form.dataset.kind;
      await api((kind === "node" ? "nodes/" : "targets/") + encodeURIComponent(form.dataset.id), "DELETE");
      dialog.close();
      await refresh();
    }
  } catch (error) {
    feedback.textContent = error.message;
  } finally {
    submit.disabled = false;
  }
});
function focusGrip(id) {
  [...content.querySelectorAll("[data-reorder]")].find(button => button.dataset.reorder === id)?.focus({ preventScroll: true });
}
async function persistOrder(list, id, index, keepFocus) {
  if (reorderPending) return;
  const items = [...state.data[list]];
  const oldIndex = items.findIndex(item => item.id === id);
  if (oldIndex < 0 || index < 0 || index >= items.length || index === oldIndex) return;
  const [moved] = items.splice(oldIndex, 1);
  items.splice(index, 0, moved);
  reorderPending = true;
  latestRefresh++;
  try {
    await api(list + "/order", "PUT", { ids: items.map(item => item.id) });
    if (state.signedIn && state.data) {
      state.data[list] = items;
      render();
      if (keepFocus && state.view === list) focusGrip(id);
      message("顺序已保存。", true);
    }
  } catch (error) {
    reorderPending = false;
    await refresh();
    if (state.signedIn) {
      if (keepFocus && state.view === list) focusGrip(id);
      message(error.message);
    }
  } finally {
    reorderPending = false;
  }
}
function markDrop(drag) {
  let index = drag.rows.findIndex(row => {
    const rect = row.getBoundingClientRect();
    return drag.y < (rect.top + rect.bottom) / 2;
  });
  if (index === -1) index = drag.rows.length;
  if (index === drag.index) return;
  drag.marker?.removeAttribute("data-drop");
  drag.marker = drag.rows[index] ?? drag.rows.at(-1);
  drag.marker.dataset.drop = index === drag.rows.length ? "after" : "before";
  drag.index = index;
}
function scrollDrag() {
  if (!rowDrag?.moved) return;
  const y = rowDrag.y;
  const distance = y < 56 ? y - 56 : Math.max(0, y - window.innerHeight + 56);
  if (distance) window.scrollBy(0, Math.max(-24, Math.min(24, distance / 3)));
  markDrop(rowDrag);
  rowDrag.frame = requestAnimationFrame(scrollDrag);
}
content.addEventListener("click", event => {
  const summary = event.target.closest(".route-change-summary");
  if (!summary) return;
  event.preventDefault();
  const record = summary.parentElement;
  const key = record.dataset.routeChange;
  routeView.openChangeKey = record.open ? "" : key;
  rememberPage();
  render();
  focusRouteChange(key);
});
content.addEventListener("pointerdown", event => {
  const grip = event.target.closest("[data-reorder]");
  if (!grip || !event.isPrimary || event.button !== 0 || rowDrag || reorderPending) return;
  const row = grip.closest("tr");
  const rows = [...row.parentElement.rows].filter(item => item !== row);
  if (!rows.length) return;
  rowDrag = {
    pointer: event.pointerId, id: grip.dataset.reorder, list: state.view, row, rows,
    startY: event.clientY, y: event.clientY, index: -1, moved: false
  };
  content.setPointerCapture(event.pointerId);
});
content.addEventListener("pointermove", event => {
  if (rowDrag?.pointer !== event.pointerId) return;
  rowDrag.y = event.clientY;
  if (rowDrag.moved || Math.abs(rowDrag.y - rowDrag.startY) < 4) return;
  rowDrag.moved = true;
  rowDrag.row.dataset.dragging = "";
  scrollDrag();
});
function finishDrag(event) {
  const drag = rowDrag;
  if (drag?.pointer !== event.pointerId) return;
  rowDrag = null;
  if (drag.moved) {
    cancelAnimationFrame(drag.frame);
    drag.row.removeAttribute("data-dragging");
    if (event.type === "pointerup") {
      drag.y = event.clientY;
      markDrop(drag);
      if (state.view === drag.list) void persistOrder(drag.list, drag.id, drag.index, false);
    }
    drag.marker?.removeAttribute("data-drop");
  }
  if (content.hasPointerCapture(event.pointerId)) content.releasePointerCapture(event.pointerId);
}
for (const type of ["pointerup", "pointercancel", "lostpointercapture"]) content.addEventListener(type, finishDrag);
content.addEventListener("keydown", event => {
  const grip = event.target.closest("[data-reorder]");
  if (!grip || !["ArrowUp", "ArrowDown"].includes(event.key)) return;
  event.preventDefault();
  const list = state.view;
  const index = state.data[list].findIndex(item => item.id === grip.dataset.reorder);
  void persistOrder(list, grip.dataset.reorder, index + (event.key === "ArrowUp" ? -1 : 1), true);
});
content.addEventListener("input", event => {
  if (!event.target.hasAttribute("data-target-search")) return;
  state.targetQuery = event.target.value;
  render();
});
window.addEventListener("resize", () => syncNavIndicator(false));
restorePage();
void refresh();
window.setInterval(() => {
  if (state.signedIn && !document.hidden) syncClock();
}, 1000);
window.setInterval(() => {
  if (state.signedIn && !document.hidden && !rowDrag && !reorderPending && (!dialog.open || currentUpdateDialog() || currentNodeDetails())) void refresh(true);
}, 20000);
