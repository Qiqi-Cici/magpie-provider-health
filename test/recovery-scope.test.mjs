// 进行中快照 / 「已中断」恢复（interrupted）+ 自定义模型检测的模型来源范围（providerScope）
// + 新布局与新控件的前端静态检查 + 文档一致性。
// 与 test/plugin.test.mjs（基础分类 / 选型 / 端到端）、test/features.test.mjs（自定义选择 + 检测历史）、
// test/protocols.test.mjs（多协议回退 / 批量删除）、test/selected-models.test.mjs（逐个检测所选模型 / partial）
// 和 test/options-compat.test.mjs（超时 / 指定模型 / magpie 多版本兼容）互补：这里只覆盖
// 「快照与中断恢复」「模型来源范围 providerScope」「布局重做的前端静态与文档」这一组契约。
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { startService, _internal } from "../lib/server.mjs";

const {
  recoverInterrupted,
  markInterrupted,
  snapshotFile,
  CURRENT_FILE,
  SNAPSHOT_INTERVAL_MS,
  INTERRUPTED_ERROR,
  INTERRUPTED_DETAIL,
  LABELS,
  summarizeResults,
  normalizeRecord,
  buildRecord,
  toHistorySummary,
  normalizeProviderScope,
  parseCheckBody,
  rollupProvider,
} = _internal;

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const APP_DIR = join(ROOT, "app");
const TEST_DIR = join(ROOT, "test");
const HISTORY_FILE = "provider-health-history.json";
const SNAPSHOT_FILE = "provider-health-current.json";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ============================================================
// 测试夹具与请求辅助
// ============================================================
function makeConfigDir(t, providers = []) {
  const dir = mkdtempSync(join(tmpdir(), "ph-rec-"));
  writeFileSync(join(dir, "providers.json"), JSON.stringify({ providers }));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// 指向模拟网关，并在测试结束时还原 MAGPIE_ADDR。
function useGatewayAddr(t, addr) {
  const previous = process.env.MAGPIE_ADDR;
  process.env.MAGPIE_ADDR = addr;
  t.after(() => {
    if (previous === undefined) delete process.env.MAGPIE_ADDR;
    else process.env.MAGPIE_ADDR = previous;
  });
}

async function startServiceFor(t, cfg, options) {
  const service = await startService({ port: 0, configDir: cfg, log: () => {}, ...(options || {}) });
  t.after(() => service.close().catch(() => {}));
  return service;
}

const gwModel = (id, price = "0.000001") => ({
  id,
  modalities: { input: ["text"] },
  pricing: { prompt: price },
  reasoning: false,
});

// 一次成功的 chat 探测应答；delayMs 让某个模型慢下来（用来在「检测中」制造快照窗口）。
const okChat = (delayMs = 0) => ({
  status: 200,
  delayMs,
  body: {
    id: "mock",
    choices: [{ index: 0, message: { role: "assistant", content: "pong" }, finish_reason: "stop" }],
  },
});

// handlers["provider/model"] 可以是应答对象，也可以是 () => 应答对象（用于延迟 / 动态应答）。
function dispatchByModel(handlers) {
  return (call) => {
    const model = call.body && typeof call.body.model === "string" ? call.body.model : "";
    const handler = handlers[model];
    if (!handler) return { status: 404, body: { error: { message: "no mock for " + model } } };
    return typeof handler === "function" ? handler(call) : handler;
  };
}

function createMockGateway({ models = [], dispatch } = {}) {
  const calls = [];
  const server = http.createServer((req, res) => {
    if (req.method === "GET" && req.url === "/v1/models") {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ object: "list", data: models }));
    }
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      let body = null;
      try {
        body = JSON.parse(raw);
      } catch {
        // 非 JSON 请求体按 null 处理
      }
      const call = { path: req.url, body };
      calls.push(call);
      const out = (dispatch ? dispatch(call) : null) || { status: 404, body: { error: { message: "no route" } } };
      const send = () => {
        res.writeHead(out.status || 200, { "content-type": "application/json" });
        res.end(JSON.stringify(out.body === undefined ? {} : out.body));
      };
      if (out.delayMs) setTimeout(send, out.delayMs);
      else send();
    });
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({
        server,
        port: server.address().port,
        calls,
        // 实际被探测的模型键（provider/model）
        models: () => calls.map((c) => (c.body && typeof c.body.model === "string" ? c.body.model : "")).filter(Boolean),
        close: () => new Promise((done) => server.close(done)),
      });
    });
  });
}

async function boot(t, { providers = [], models = [], dispatch } = {}) {
  const gateway = await createMockGateway({ models, dispatch });
  t.after(() => gateway.close());
  useGatewayAddr(t, `127.0.0.1:${gateway.port}`);
  const cfg = makeConfigDir(t, providers);
  const service = await startServiceFor(t, cfg);
  return { gateway, service, cfg };
}

async function postCheck(base, body) {
  const res = await fetch(base + "api/check", {
    method: "POST",
    headers: body === undefined ? undefined : { "content-type": "application/json" },
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  });
  let payload = null;
  try {
    payload = await res.json();
  } catch {
    // 非 JSON 响应（理论上不会出现）
  }
  return { status: res.status, body: payload };
}

async function getState(base) {
  const res = await fetch(base + "api/state");
  assert.equal(res.status, 200);
  return res.json();
}

async function getHistory(base) {
  const res = await fetch(base + "api/history");
  assert.equal(res.status, 200);
  return res.json();
}

async function getRecord(base, id) {
  const res = await fetch(base + "api/history/" + encodeURIComponent(id));
  assert.equal(res.status, 200, "读取记录详情应返回 200");
  return (await res.json()).record;
}

async function waitForFinish(base, tries = 300) {
  let state = null;
  for (let i = 0; i < tries; i++) {
    await sleep(50);
    state = await getState(base);
    if (!state.running && state.finishedAt) return state;
  }
  return state;
}

// 等 configDir 下的进行中快照出现，并且满足 predicate（拿到快照里的 record）。
async function waitForSnapshot(cfg, predicate, tries = 200, interval = 50) {
  for (let i = 0; i < tries; i++) {
    if (existsSync(snapshotFile(cfg))) {
      let parsed = null;
      try {
        parsed = JSON.parse(readFileSync(snapshotFile(cfg), "utf8"));
      } catch {
        parsed = null; // 正好在写盘途中（实际是原子 rename，理论上读不到半截）
      }
      const record = parsed && typeof parsed === "object" ? parsed.record : null;
      if (record && typeof record === "object" && (!predicate || predicate(record))) return record;
    }
    await sleep(interval);
  }
  return null;
}

// 一份「检测进行到一半」的快照记录（结构与历史记录一致）。
function snapshotRecord(overrides = {}) {
  return {
    id: "run-snap-1",
    startedAt: "2026-12-17T01:00:00.000Z",
    finishedAt: "",
    gateway: "http://127.0.0.1:3425",
    error: "",
    scope: "all",
    selected: null,
    mode: "selected",
    timeoutMs: 30000,
    modelFilter: null,
    providerScope: null,
    results: [
      {
        id: "p-partial",
        name: "Partial",
        status: "pending",
        label: "检测中",
        models: [
          { model: "m1", status: "ok", label: "可用", protocol: "chat", detail: "pong", latencyMs: 12, httpStatus: 200 },
          { model: "m2", status: "pending", label: "检测中" },
        ],
      },
      {
        id: "p-pending",
        name: "All Pending",
        status: "pending",
        label: "检测中",
        models: [
          { model: "m1", status: "pending", label: "检测中" },
          { model: "m2", status: "pending", label: "检测中" },
        ],
      },
      {
        id: "p-single",
        name: "Single",
        status: "pending",
        label: "检测中",
        models: [{ model: "m1", status: "pending", label: "检测中" }],
      },
      { id: "p-skipped", name: "Off", status: "skipped", label: "已停用", detail: "在 Magpie 中已停用" },
      { id: "p-ok", name: "Ok", status: "ok", label: "可用", models: [{ model: "m1", status: "ok", label: "可用", detail: "pong" }] },
      { id: "p-nomodel", name: "No Model", status: "nomodel", label: "无可用模型", detail: "网关没有该供应商的可用模型" },
    ],
    ...overrides,
  };
}

function writeSnapshot(cfg, record) {
  writeFileSync(snapshotFile(cfg), JSON.stringify({ version: 1, record }, null, 2), "utf8");
}

// ============================================================
// 1. 进行中快照与「已中断」恢复（单元）
// ============================================================
test("单元：快照契约常量（CURRENT_FILE / SNAPSHOT_INTERVAL_MS / 已中断文案与标签）", () => {
  assert.equal(CURRENT_FILE, SNAPSHOT_FILE, "进行中快照文件名应为 provider-health-current.json");
  assert.equal(snapshotFile("/cfg"), join("/cfg", CURRENT_FILE), "snapshotFile 应拼在 configDir 下");
  assert.equal(SNAPSHOT_INTERVAL_MS, 800, "快照节流间隔应为 800 毫秒");
  assert.equal(LABELS.interrupted, "已中断");
  assert.equal(LABELS.pending, "检测中");
  assert.ok(INTERRUPTED_ERROR.includes("被中断"), "中断 error 文案应说明「被中断」");
  assert.ok(INTERRUPTED_ERROR.includes("中断前"), "中断 error 文案应说明结果来自中断前");
  assert.ok(INTERRUPTED_DETAIL.includes("中断"), "未完成模型 / 供应商的 detail 应说明被中断");
  // interrupted 计入异常（summary.bad）
  assert.deepEqual(summarizeResults([{ status: "interrupted" }]), { ok: 0, partial: 0, bad: 1, idle: 0 });
});

test("单元：recoverInterrupted 把 pending 收尾为 interrupted、重算多模型 rollup 并写一条历史", (t) => {
  const cfg = makeConfigDir(t);
  writeSnapshot(cfg, snapshotRecord());

  const added = [];
  const logs = [];
  const out = recoverInterrupted(cfg, { add: (r) => added.push(r) }, (level, msg) => logs.push(level + ":" + msg));

  assert.ok(out, "有可用快照时应恢复出一条记录");
  assert.equal(added.length, 1, "应写入 1 条历史");
  assert.equal(added[0], out);
  assert.equal(out.id, "run-snap-1", "id 应沿用快照");
  assert.equal(out.startedAt, "2026-12-17T01:00:00.000Z", "startedAt 应保持原来的开始时间");
  assert.ok(out.finishedAt, "finishedAt 应为恢复时刻");
  assert.equal(Number.isNaN(Date.parse(out.finishedAt)), false, "finishedAt 应是合法 ISO 时间");
  assert.equal(out.error, INTERRUPTED_ERROR, "error 应写入中断说明");
  assert.equal(out.total, 6);
  assert.equal(existsSync(snapshotFile(cfg)), false, "恢复成功后应删除快照");

  const byId = Object.fromEntries(out.results.map((r) => [r.id, r]));

  // 多模型：部分 ok + 部分 pending → pending 变 interrupted，供应商汇总为 partial
  assert.equal(byId["p-partial"].status, "partial", "有可用模型 + 未完成模型应汇总为 partial");
  assert.equal(byId["p-partial"].label, LABELS.partial);
  assert.equal(byId["p-partial"].okModels, 1, "已完成的可 ok 模型应保留");
  assert.equal(byId["p-partial"].totalModels, 2);
  assert.equal(byId["p-partial"].models[0].status, "ok", "已完成模型的结果应保留");
  assert.equal(byId["p-partial"].models[0].detail, "pong");
  assert.equal(byId["p-partial"].models[1].status, "interrupted");
  assert.equal(byId["p-partial"].models[1].label, "已中断");
  assert.ok(byId["p-partial"].models[1].detail.includes("中断"));

  // 多模型全部 pending → 取第一个模型的状态（interrupted）；detail 仍是 rollup 汇总说明
  assert.equal(byId["p-pending"].status, "interrupted");
  assert.equal(byId["p-pending"].label, "已中断");
  assert.match(byId["p-pending"].detail, /^0 \/ 2 个模型可用；首个异常：m1/, "多模型全部未完成时应给出汇总说明");
  assert.ok(byId["p-pending"].detail.includes("中断"), "汇总说明应提到中断");
  for (const m of byId["p-pending"].models) {
    assert.equal(m.status, "interrupted");
    assert.equal(m.label, "已中断");
  }

  // 单模型 pending → interrupted，供应商行镜像该模型（detail 就是中断说明）
  assert.equal(byId["p-single"].status, "interrupted");
  assert.equal(byId["p-single"].label, "已中断");
  assert.equal(byId["p-single"].detail, INTERRUPTED_DETAIL);
  assert.equal(byId["p-single"].models[0].status, "interrupted");

  // skipped / ok / nomodel 保持原样
  assert.equal(byId["p-skipped"].status, "skipped", "skipped 应保持 skipped");
  assert.equal(byId["p-skipped"].label, "已停用");
  assert.equal(byId["p-skipped"].detail, "在 Magpie 中已停用");
  assert.equal(byId["p-ok"].status, "ok");
  assert.equal(byId["p-ok"].models[0].status, "ok");
  assert.equal(byId["p-nomodel"].status, "nomodel");

  // summary：ok 1 / partial 1 / bad 2（两个 interrupted）/ idle 2（skipped + nomodel）
  assert.deepEqual(out.summary, { ok: 1, partial: 1, bad: 2, idle: 2 });
  assert.deepEqual(out.summary, summarizeResults(out.results), "summary 应与 results 重算一致");
  assert.equal(out.summary.bad, 2, "interrupted 应计入 bad");
  assert.deepEqual(logs, [], "正常恢复不应打错误日志");
});

test("单元：recoverInterrupted 保留已有 error 并追加中断说明；写历史失败时保留快照", (t) => {
  // (a) 快照里已有 error：追加而不是覆盖
  const cfgA = makeConfigDir(t);
  writeSnapshot(cfgA, snapshotRecord({ id: "run-err", error: "无法读取网关模型列表（http://127.0.0.1:1）" }));
  const addedA = [];
  const outA = recoverInterrupted(cfgA, { add: (r) => addedA.push(r) });
  assert.equal(addedA.length, 1);
  assert.ok(outA.error.startsWith("无法读取网关模型列表"), "已有 error 应保留在前面");
  assert.ok(outA.error.includes("；"), "已有 error 与中断说明应以「；」连接");
  assert.ok(outA.error.endsWith(INTERRUPTED_ERROR));
  assert.equal(existsSync(snapshotFile(cfgA)), false);

  // (b) history.add 抛错：保留快照，交给下一次启动重试
  const cfgB = makeConfigDir(t);
  writeSnapshot(cfgB, snapshotRecord({ id: "run-write-fail" }));
  const logs = [];
  const outB = recoverInterrupted(
    cfgB,
    {
      add: () => {
        throw new Error("disk full");
      },
    },
    (level, msg) => logs.push(level + ":" + msg),
  );
  assert.ok(outB, "仍应返回恢复出的记录");
  assert.equal(outB.id, "run-write-fail");
  assert.equal(existsSync(snapshotFile(cfgB)), true, "写历史失败时应保留快照");
  assert.ok(
    logs.some((l) => l.startsWith("error:") && l.includes("disk full")),
    `应记一条 error 日志，实际：${logs.join(" | ")}`,
  );

  // (c) 没有 history 参数（纯读取）：仍会删除快照
  const cfgC = makeConfigDir(t);
  writeSnapshot(cfgC, snapshotRecord({ id: "run-no-history" }));
  const outC = recoverInterrupted(cfgC, null);
  assert.ok(outC);
  assert.equal(existsSync(snapshotFile(cfgC)), false, "没有历史 store 时也应删除快照");
});

test("单元：markInterrupted / rollupProvider 把 interrupted 当成非 ok（有 ok → partial，全非 ok → 取第一个）", () => {
  const partial = markInterrupted({
    id: "p",
    results: [
      {
        id: "a",
        status: "pending",
        label: "检测中",
        models: [
          { model: "m1", status: "ok", label: "可用", detail: "pong" },
          { model: "m2", status: "pending", label: "检测中" },
        ],
      },
    ],
  });
  assert.equal(partial.results[0].status, "partial");
  assert.equal(partial.results[0].label, LABELS.partial);
  assert.equal(partial.results[0].okModels, 1);

  const allBad = markInterrupted({
    id: "p2",
    results: [
      {
        id: "b",
        status: "pending",
        label: "检测中",
        models: [
          { model: "m1", status: "auth", label: "密钥 / 登录失效", detail: "Invalid API key" },
          { model: "m2", status: "pending", label: "检测中" },
        ],
      },
    ],
  });
  assert.equal(allBad.results[0].status, "auth", "全部非 ok 时取第一个模型的状态");
  assert.equal(allBad.results[0].okModels, 0);

  // 没有 models[] 但供应商行还是 pending：整行变 interrupted
  const rowOnly = markInterrupted({
    id: "p3",
    results: [{ id: "c", status: "pending", label: "检测中", models: [] }],
  });
  assert.equal(rowOnly.results[0].status, "interrupted");
  assert.equal(rowOnly.results[0].label, "已中断");
  assert.equal(rowOnly.results[0].detail, INTERRUPTED_DETAIL);

  // 直接调 rollupProvider：interrupted 参与汇总但不被当成 ok
  const row = {
    status: "pending",
    label: "检测中",
    okModels: 0,
    totalModels: 0,
    models: [
      { model: "m1", status: "interrupted", label: "已中断", detail: INTERRUPTED_DETAIL },
      { model: "m2", status: "interrupted", label: "已中断", detail: INTERRUPTED_DETAIL },
    ],
  };
  rollupProvider(row);
  assert.equal(row.status, "interrupted");
  assert.equal(row.okModels, 0);
  assert.equal(row.totalModels, 2);
});

test("单元：recoverInterrupted 不写历史且删快照（损坏 JSON / 非对象 / 非法 id / 空 results / 缺 record）", (t) => {
  const cases = [
    ["{ this is not json", "非法 JSON"],
    ["[]", "数组（不是对象）"],
    ['"mock-ok"', "字符串"],
    ["123", "数字"],
    [JSON.stringify({ version: 1, record: null }), "record 为 null"],
    [JSON.stringify({ version: 1, record: { id: "bad id!", results: [{ id: "p", status: "pending" }] } }), "非法 id"],
    [JSON.stringify({ version: 1, record: { id: "empty-1", results: [] } }), "空 results"],
    [JSON.stringify({ version: 1, record: { id: "no-results" } }), "没有 results 字段"],
  ];

  for (const [raw, label] of cases) {
    const cfg = makeConfigDir(t);
    writeFileSync(snapshotFile(cfg), raw, "utf8");
    const added = [];
    const logs = [];
    let out;
    assert.doesNotThrow(() => {
      out = recoverInterrupted(cfg, { add: (r) => added.push(r) }, (l, m) => logs.push(l + ":" + m));
    }, `${label} 的快照不应抛错`);
    assert.equal(out, null, `${label} 的快照不应恢复出记录`);
    assert.deepEqual(added, [], `${label} 的快照不应写历史`);
    assert.equal(existsSync(snapshotFile(cfg)), false, `${label} 的快照应被删除（避免每次启动重复处理）`);
    assert.deepEqual(logs, [], `${label} 的快照不应记错误日志`);
  }

  // 没有快照：正常启动，返回 null
  const cfgEmpty = makeConfigDir(t);
  assert.equal(recoverInterrupted(cfgEmpty, { add: () => assert.fail("不应写历史") }), null);
});

test("单元：兼容直接存 record 的快照写法（没有 { version, record } 外壳）", (t) => {
  const cfg = makeConfigDir(t);
  writeFileSync(snapshotFile(cfg), JSON.stringify(snapshotRecord({ id: "bare-record" })), "utf8");
  const added = [];
  const out = recoverInterrupted(cfg, { add: (r) => added.push(r) });
  assert.ok(out);
  assert.equal(out.id, "bare-record");
  assert.equal(added.length, 1);
  assert.equal(existsSync(snapshotFile(cfg)), false);
});

test("端到端：恢复出的记录新的在前，仍受 50 条上限约束", async (t) => {
  const cfg = makeConfigDir(t);
  // 先放满 50 条历史（h1 最新，h50 最旧）
  const records = [];
  for (let i = 1; i <= 50; i++) {
    records.push({ id: "h" + i, scope: "all", startedAt: "2026-12-01T00:00:00.000Z", results: [{ id: "p", status: "ok" }] });
  }
  writeFileSync(join(cfg, HISTORY_FILE), JSON.stringify({ version: 1, records }, null, 2), "utf8");
  writeSnapshot(cfg, snapshotRecord({ id: "recovered-1" }));

  const service = await startServiceFor(t, cfg);
  const list = await getHistory(service.url);
  assert.equal(list.items.length, 50, "恢复后仍应只有 50 条（新的挤掉最旧的）");
  assert.equal(list.items[0].id, "recovered-1", "恢复出的记录应排在最前面");
  const ids = list.items.map((i) => i.id);
  assert.equal(ids.includes("h50"), false, "最旧的一条应被挤掉");
  assert.equal(ids.includes("h49"), true, "次旧的应还在");
  assert.equal(list.items[0].error, INTERRUPTED_ERROR);
  assert.equal(existsSync(snapshotFile(cfg)), false, "快照应被删除");

  // 再次启动不会重复记录（快照已删）
  await service.close();
  const again = await startServiceFor(t, cfg);
  const list2 = await getHistory(again.url);
  assert.equal(list2.items.length, 50);
  assert.equal(list2.items.filter((i) => i.id === "recovered-1").length, 1, "同一份快照不应恢复两次");
});

// ============================================================
// 2. 中断恢复（真实服务 + 慢网关）
// ============================================================
test("端到端：检测中途停止服务 → 快照保留 → 下次启动收尾成一条「已中断」记录（多次重启不重复）", async (t) => {
  const gateway = await createMockGateway({
    models: [gwModel("fast/chat-mini"), gwModel("slow/chat-mini")],
    dispatch: dispatchByModel({
      "fast/chat-mini": okChat(),
      // 慢供应商：2 秒后才应答，留出「检测中」窗口
      "slow/chat-mini": okChat(2000),
    }),
  });
  t.after(() => gateway.close());
  useGatewayAddr(t, `127.0.0.1:${gateway.port}`);
  const cfg = makeConfigDir(t, [
    { id: "fast", name: "Fast", off: false },
    { id: "slow", name: "Slow", off: false },
  ]);

  const first = await startServiceFor(t, cfg);
  const started = await postCheck(first.url, { mode: "selected" });
  assert.equal(started.status, 202);
  assert.equal(started.body.mode, "selected");
  assert.deepEqual(started.body.models, null, "未指定模型时 models 为 null");

  // 开始探测前先落一份快照；随后 fast 完成打标记，最多每 800ms 原子写一次。
  // 这里等「fast 已 ok、slow 仍 pending」的那次写入，用来验证已完成的结果被保留。
  const snap = await waitForSnapshot(cfg, (rec) => rec.results.some((r) => r.id === "fast" && r.status === "ok"));
  assert.ok(snap, "应能在 slow 完成前等到含 fast=ok 的进行中快照");
  assert.equal(snap.results.find((r) => r.id === "slow").status, "pending", "slow 此刻应还是 pending");
  assert.equal(snap.mode, "selected");
  assert.ok(snap.id, "快照应带 runId");

  // 模拟插件宿主重启 / 服务停止
  await first.close();
  assert.equal(existsSync(snapshotFile(cfg)), true, "停止服务后快照应保留，交给下一个实例收尾");
  const kept = JSON.parse(readFileSync(snapshotFile(cfg), "utf8"));
  assert.equal(kept.version, 1, "快照外壳应为 { version: 1, record }");
  assert.equal(kept.record.id, snap.id, "停止服务不应改写快照 id");

  // 下一个实例启动：绑定端口成功后收尾成「已中断」记录
  const second = await startServiceFor(t, cfg);
  const list = await getHistory(second.url);
  assert.equal(list.items.length, 1, "恢复后应恰好有 1 条记录");
  const item = list.items[0];
  assert.equal(item.id, snap.id, "恢复出的记录应沿用快照的 id");
  assert.ok(item.error.includes("被中断"), `error 应说明被中断，实际：${item.error}`);
  assert.equal(item.summary.ok, 1, "中断前已完成的 fast 应保留为可用");
  assert.equal(item.summary.bad, 1, "未完成的 slow 应计入异常（interrupted ∈ bad）");
  assert.equal(item.summary.idle, 0);
  assert.equal(item.total, 2);
  assert.equal(existsSync(snapshotFile(cfg)), false, "恢复成功后快照应被删除");

  const record = await getRecord(second.url, item.id);
  const byId = Object.fromEntries(record.results.map((r) => [r.id, r]));
  assert.equal(byId.fast.status, "ok", "中断前已完成的结果应保留");
  assert.equal(byId.slow.status, "interrupted");
  assert.equal(byId.slow.label, "已中断");
  assert.equal(byId.slow.models[0].status, "interrupted");
  assert.equal(byId.slow.models[0].label, "已中断");
  assert.ok(byId.slow.models[0].detail.includes("中断"));
  assert.ok(record.error.includes("被中断"));
  assert.ok(record.finishedAt, "finishedAt 应为恢复时刻");
  assert.equal(record.startedAt, snap.startedAt, "startedAt 应保留原来的开始时间");

  // 再次重启不会重复记录
  await second.close();
  const third = await startServiceFor(t, cfg);
  const again = await getHistory(third.url);
  assert.equal(again.items.length, 1, "重启多次也只应有一条「已中断」记录");
  assert.equal(again.items[0].id, snap.id);
});

test("端到端：正常完成先写历史再删快照，历史与详情里都没有 interrupted", async (t) => {
  const { service, cfg } = await boot(t, {
    providers: [{ id: "p1", name: "P1", off: false }],
    models: [gwModel("p1/chat-mini")],
    dispatch: dispatchByModel({ "p1/chat-mini": okChat() }),
  });

  const started = await postCheck(service.url, { mode: "selected" });
  assert.equal(started.status, 202);
  const state = await waitForFinish(service.url);
  assert.equal(state.error, "");
  assert.equal(state.results[0].status, "ok");
  assert.equal(existsSync(snapshotFile(cfg)), false, "正常完成后不应留下快照");

  const list = await getHistory(service.url);
  assert.equal(list.items.length, 1);
  assert.equal(JSON.stringify(list.items).includes("interrupted"), false, "正常完成的记录不应出现 interrupted");
  const record = await getRecord(service.url, list.items[0].id);
  assert.equal(record.results[0].status, "ok");
  assert.equal(JSON.stringify(record).includes("interrupted"), false);
  assert.equal(record.error, "");
});

test("待命实例不误收尾：端口被占用时不消费旧宿主快照，接管端口后才收尾", async (t) => {
  const probe = http.createServer();
  await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const port = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));

  const cfg = makeConfigDir(t, []);
  // A：先占住端口（相当于还在跑检测的旧宿主）
  const host = await startServiceFor(t, cfg, { port });
  assert.equal(host.port, port);

  // 模拟 A 检测进行中留下的快照
  writeSnapshot(cfg, {
    id: "standby-run",
    startedAt: "2026-12-17T02:00:00.000Z",
    mode: "selected",
    results: [
      {
        id: "p1",
        name: "P1",
        status: "pending",
        label: "检测中",
        models: [{ model: "m1", status: "pending", label: "检测中" }],
      },
    ],
  });

  // B：同端口同 configDir → 端口被占用，进入待命
  const standby = await startServiceFor(t, cfg, { port });
  await sleep(300);
  assert.equal(existsSync(snapshotFile(cfg)), true, "待命实例不应消费 / 删除旧宿主的快照");
  const before = await getHistory(host.url);
  assert.equal(before.items.length, 0, "待命实例启动不应新增历史");

  // A 退出 → B 接管端口 → 这时才把快照收尾
  await host.close();
  let taken = null;
  for (let i = 0; i < 80; i++) {
    await sleep(150);
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/history`);
      if (res.ok) {
        taken = await res.json();
        break;
      }
    } catch {
      // 端口还没被接管，继续等（待命实例每 2 秒重试一次）
    }
  }
  assert.ok(taken, "待命实例应在旧宿主退出后接管端口");
  assert.equal(taken.items.length, 1, "接管端口后应把快照收尾成 1 条「已中断」记录");
  assert.equal(taken.items[0].id, "standby-run");
  assert.ok(taken.items[0].error.includes("被中断"));
  assert.equal(taken.items[0].summary.bad, 1, "未完成的供应商应计入异常");
  assert.equal(existsSync(snapshotFile(cfg)), false, "收尾成功后快照应被删除");
  assert.equal(standby.port, port);
});

// ============================================================
// 3. providerScope：自定义多选模型的来源范围
// ============================================================
test("单元：parseCheckBody 的 providerScope 校验与顺序（mode → timeoutMs → providerScope → providers → models）", () => {
  // 合法值
  assert.equal(parseCheckBody(JSON.stringify({ providerScope: "all" })).providerScope, "all");
  assert.equal(parseCheckBody(JSON.stringify({ providerScope: "enabled" })).providerScope, "enabled");
  assert.equal(parseCheckBody(JSON.stringify({ providerScope: null })).providerScope, null, "null 表示不启用该语义");
  assert.equal(parseCheckBody(JSON.stringify({})).providerScope, null, "缺省为 null");
  assert.equal(parseCheckBody("").providerScope, null);

  // 非法值：非 all / enabled 的取值（含非字符串、大小写不符、空串、带空格）
  for (const providerScope of ["bad", "ALL", "Enabled", "", " ", "all ", "enabled ", 123, 0, true, {}, []]) {
    const out = parseCheckBody(JSON.stringify({ providerScope }));
    assert.equal(out.ok, false, `providerScope=${JSON.stringify(providerScope)} 应被拒绝`);
    assert.equal(out.error, "bad_request");
    assert.ok(out.message.includes("providerScope"), `错误文案应点名 providerScope，实际：${out.message}`);
    assert.ok(out.message.includes("all") && out.message.includes("enabled"), "错误文案应说明只能是 all 或 enabled");
  }

  // 与其它字段同时出现时都保留
  const full = parseCheckBody(
    JSON.stringify({ mode: "selected", timeoutMs: 15000, providerScope: "enabled", models: ["a/b"] }),
  );
  assert.deepEqual(full, {
    ok: true,
    providers: null,
    mode: "selected",
    timeoutMs: 15000,
    providerScope: "enabled",
    models: ["a/b"],
  });

  // 校验顺序：mode 最先
  assert.match(
    parseCheckBody(JSON.stringify({ mode: "bad", timeoutMs: 1, providerScope: "bad", providers: [], models: [] })).message,
    /mode/,
  );
  // 其次 timeoutMs
  assert.match(
    parseCheckBody(JSON.stringify({ timeoutMs: 1, providerScope: "bad", providers: [], models: [] })).message,
    /timeoutMs/,
  );
  // 再 providerScope（在 providers 的空选择 / 非法类型与 models 之前）
  assert.match(parseCheckBody(JSON.stringify({ providerScope: "bad", providers: [], models: [] })).message, /providerScope/);
  assert.match(parseCheckBody(JSON.stringify({ providerScope: "bad", providers: "x", models: [] })).message, /providerScope/);
  assert.match(parseCheckBody(JSON.stringify({ providerScope: "bad", models: [] })).message, /providerScope/);
  // 然后 providers，最后 models
  const emptyProviders = parseCheckBody(JSON.stringify({ providerScope: "all", providers: [], models: [] }));
  assert.equal(emptyProviders.error, "empty_selection");
  assert.match(emptyProviders.message, /供应商/);
  assert.match(parseCheckBody(JSON.stringify({ providerScope: "all", models: [] })).message, /模型/);
});

const SCOPE_PROVIDERS = [
  { id: "p-ok", name: "P OK", off: false },
  { id: "p-a", name: "P A", off: false },
  { id: "p-b", name: "P B", off: false },
  { id: "p-off", name: "P Off", off: true },
];
const SCOPE_MODELS = [gwModel("p-ok/chat-mini"), gwModel("p-a/m1"), gwModel("p-b/m1"), gwModel("p-off/m1")];
const SCOPE_HANDLERS = {
  "p-ok/chat-mini": okChat(),
  "p-a/m1": okChat(),
  "p-b/m1": okChat(),
  "p-off/m1": okChat(),
};

test("providerScope: all 忽略请求里的 providers 子集，命中未勾选供应商的模型；不传时旧交集语义不变", async (t) => {
  const { gateway, service } = await boot(t, {
    providers: SCOPE_PROVIDERS,
    models: SCOPE_MODELS,
    dispatch: dispatchByModel(SCOPE_HANDLERS),
  });

  // 只带 models + providerScope（不带 providers）
  let started = await postCheck(service.url, { models: ["p-b/m1"], providerScope: "all" });
  assert.equal(started.status, 202);
  assert.deepEqual(started.body, {
    started: true,
    selected: ["p-b"],
    mode: "selected",
    models: ["p-b/m1"],
    providerScope: "all",
    timeoutMs: 30000,
  });
  let state = await waitForFinish(service.url);
  assert.equal(state.error, "");
  assert.equal(state.providerScope, "all", "state.providerScope 应记下本次模型来源范围");
  assert.deepEqual(state.modelFilter, ["p-b/m1"]);
  assert.deepEqual(state.selected, ["p-b"]);
  assert.deepEqual(state.results.map((r) => r.id), ["p-b"], "结果只应含命中模型的供应商");
  assert.equal(state.results[0].status, "ok");
  assert.deepEqual(gateway.models(), ["p-b/m1"], "只应探测指定的模型");

  // providerScope 存在时忽略 providers：即使 providers 里没有该模型所属供应商，仍然命中
  started = await postCheck(service.url, { models: ["p-b/m1"], providerScope: "all", providers: ["p-a"] });
  assert.equal(started.status, 202);
  assert.deepEqual(started.body.selected, ["p-b"], "providerScope 存在时应忽略 providers 子集");
  assert.deepEqual(started.body.models, ["p-b/m1"]);
  assert.equal(started.body.providerScope, "all");
  state = await waitForFinish(service.url);
  assert.deepEqual(state.results.map((r) => r.id), ["p-b"]);

  // 对比：不传 providerScope 时旧交集语义仍生效 → 400 invalid_selection
  const rejected = await postCheck(service.url, { models: ["p-b/m1"], providers: ["p-a"] });
  assert.equal(rejected.status, 400);
  assert.equal(rejected.body.error, "invalid_selection");
  assert.equal((await getState(service.url)).running, false, "invalid_selection 不应启动检测");

  // 旧语义：providers 子集 + models 求交集，providerScope 回显 null
  started = await postCheck(service.url, { models: ["p-a/m1", "p-b/m1"], providers: ["p-a"] });
  assert.equal(started.status, 202);
  assert.deepEqual(started.body.models, ["p-a/m1"], "mock-b 的模型应被忽略");
  assert.equal(started.body.providerScope, null);
  state = await waitForFinish(service.url);
  assert.equal(state.providerScope, null);
  assert.deepEqual(state.results.map((r) => r.id), ["p-a"]);
});

test("providerScope: enabled 只允许未停用的供应商；all 下停用供应商的模型命中后仍是 skipped 且不发请求", async (t) => {
  const { gateway, service } = await boot(t, {
    providers: SCOPE_PROVIDERS,
    models: SCOPE_MODELS,
    dispatch: dispatchByModel(SCOPE_HANDLERS),
  });

  // enabled：只选停用供应商的模型 → 400 invalid_selection
  let res = await postCheck(service.url, { models: ["p-off/m1"], providerScope: "enabled" });
  assert.equal(res.status, 400);
  assert.equal(res.body.error, "invalid_selection");
  assert.equal((await getState(service.url)).running, false);

  // enabled：混合请求 → 只命中启用的供应商，停用供应商的模型被剔除
  res = await postCheck(service.url, { models: ["p-off/m1", "p-ok/chat-mini", "p-a/m1"], providerScope: "enabled" });
  assert.equal(res.status, 202);
  assert.deepEqual(res.body.models, ["p-ok/chat-mini", "p-a/m1"], "顺序按 providers.json + 网关顺序，停用的被剔除");
  assert.deepEqual(res.body.selected, ["p-ok", "p-a"]);
  assert.equal(res.body.providerScope, "enabled");
  let state = await waitForFinish(service.url);
  assert.equal(state.error, "");
  assert.equal(state.providerScope, "enabled");
  assert.deepEqual(state.results.map((r) => r.id), ["p-ok", "p-a"]);
  assert.deepEqual([...gateway.models()].sort(), ["p-a/m1", "p-ok/chat-mini"], "停用供应商不应被请求");

  // all：停用供应商的模型能命中，但结果仍是 skipped 且不发请求
  gateway.calls.length = 0;
  res = await postCheck(service.url, { models: ["p-off/m1"], providerScope: "all" });
  assert.equal(res.status, 202);
  assert.deepEqual(res.body.selected, ["p-off"], "selected 应收敛到命中模型所属供应商（含停用的）");
  assert.deepEqual(res.body.models, ["p-off/m1"]);
  state = await waitForFinish(service.url);
  assert.equal(state.error, "");
  assert.equal(state.providerScope, "all");
  assert.deepEqual(state.selected, ["p-off"]);
  assert.deepEqual(state.modelFilter, ["p-off/m1"]);
  assert.equal(state.results.length, 1);
  assert.equal(state.results[0].id, "p-off");
  assert.equal(state.results[0].status, "skipped");
  assert.equal(state.results[0].label, "已停用");
  assert.deepEqual(gateway.models(), [], "停用供应商不应发出探测请求");
});

test("providerScope 只与 models 一起生效：没有 models 时被忽略（全量 / 子集行为不变，回显 null）", async (t) => {
  const { service } = await boot(t, {
    providers: SCOPE_PROVIDERS,
    models: SCOPE_MODELS,
    dispatch: dispatchByModel(SCOPE_HANDLERS),
  });

  // 初始 state：尚无检测 → providerScope 为 null
  assert.equal((await getState(service.url)).providerScope, null, "尚无检测时 state.providerScope 应为 null");

  // 全量 + providerScope: enabled → providerScope 不适用
  let res = await postCheck(service.url, { providerScope: "enabled" });
  assert.equal(res.status, 202);
  assert.deepEqual(res.body, {
    started: true,
    selected: null,
    mode: "representative",
    models: null,
    providerScope: null,
    timeoutMs: 30000,
  });
  let state = await waitForFinish(service.url);
  assert.equal(state.providerScope, null, "没有 models 时 state.providerScope 应为 null");
  assert.equal(state.modelFilter, null);
  assert.deepEqual(
    state.results.map((r) => r.id),
    SCOPE_PROVIDERS.map((p) => p.id),
    "仍按全量检测（含停用供应商）",
  );
  assert.equal(state.results.find((r) => r.id === "p-off").status, "skipped");

  // 子集 + providerScope → 子集照常生效，providerScope 仍为 null
  res = await postCheck(service.url, { providerScope: "enabled", providers: ["p-a"] });
  assert.equal(res.status, 202);
  assert.deepEqual(res.body.selected, ["p-a"]);
  assert.equal(res.body.providerScope, null, "没有 models 时 providerScope 不适用");
  state = await waitForFinish(service.url);
  assert.equal(state.providerScope, null);
  assert.deepEqual(state.results.map((r) => r.id), ["p-a"]);
});

test("历史：providerScope 落盘（摘要 / 详情 / 文件），无模型过滤与旧记录一律规整为 null", async (t) => {
  const { service, cfg } = await boot(t, {
    providers: SCOPE_PROVIDERS,
    models: SCOPE_MODELS,
    dispatch: dispatchByModel(SCOPE_HANDLERS),
  });

  // 1) 带 providerScope 的按模型过滤检测
  let started = await postCheck(service.url, { models: ["p-b/m1"], providerScope: "all" });
  assert.equal(started.status, 202);
  await waitForFinish(service.url);

  // 2) 不按模型过滤的检测（providerScope 不适用 → null）
  started = await postCheck(service.url, { mode: "selected", providerScope: "all" });
  assert.equal(started.status, 202);
  assert.equal(started.body.providerScope, null, "没有 models 时 202 里应为 null");
  let state = await waitForFinish(service.url);
  assert.equal(state.providerScope, null);
  assert.equal(state.modelFilter, null);

  const list = await getHistory(service.url);
  assert.equal(list.items.length, 2);
  const [newest, older] = list.items;
  assert.equal(newest.providerScope, null, "未按模型过滤的记录 providerScope 应为 null");
  assert.equal(older.providerScope, "all", "摘要应带 providerScope");
  assert.deepEqual(older.modelFilter, ["p-b/m1"]);

  const record = await getRecord(service.url, older.id);
  assert.equal(record.providerScope, "all", "详情应带 providerScope");

  const stored = JSON.parse(readFileSync(join(cfg, HISTORY_FILE), "utf8")).records.find((r) => r.id === older.id);
  assert.equal(stored.providerScope, "all", "落盘文件里也应带 providerScope");

  // 旧记录 / 非法值规整为 null
  writeFileSync(
    join(cfg, HISTORY_FILE),
    JSON.stringify({
      version: 1,
      records: [
        { id: "legacy-scope", scope: "all", results: [{ id: "p", status: "ok" }] },
        { id: "scope-without-filter", scope: "all", providerScope: "all", results: [{ id: "p", status: "ok" }] },
        { id: "scope-bad", scope: "all", modelFilter: ["p-a/m1"], providerScope: "weird", results: [{ id: "p", status: "ok" }] },
        { id: "scope-kept", scope: "all", modelFilter: ["p-a/m1"], providerScope: "enabled", results: [{ id: "p", status: "ok" }] },
      ],
    }),
    "utf8",
  );
  const service2 = await startServiceFor(t, cfg);
  const list2 = await getHistory(service2.url);
  const byId = Object.fromEntries(list2.items.map((i) => [i.id, i]));
  assert.equal(byId["legacy-scope"].providerScope, null, "旧记录 providerScope 应为 null");
  assert.equal(byId["scope-without-filter"].providerScope, null, "没有 modelFilter 时 providerScope 应规整为 null");
  assert.equal(byId["scope-bad"].providerScope, null, "非法 providerScope 应规整为 null");
  assert.equal(byId["scope-kept"].providerScope, "enabled", "合法 providerScope 应保留");
  const detail = await getRecord(service2.url, "scope-kept");
  assert.equal(detail.providerScope, "enabled");

  // 单元：normalizeProviderScope / buildRecord / toHistorySummary / normalizeRecord
  assert.equal(normalizeProviderScope("all", true), "all");
  assert.equal(normalizeProviderScope("enabled", true), "enabled");
  assert.equal(normalizeProviderScope("all", false), null, "没有 modelFilter 时一律 null");
  assert.equal(normalizeProviderScope("bad", true), null);
  assert.equal(normalizeProviderScope(null, true), null);

  const built = buildRecord({ results: [], modelFilter: ["p-a/m1"], providerScope: "all", startedAt: "t", finishedAt: "t" }, null, "id-1");
  assert.equal(built.providerScope, "all");
  assert.equal(toHistorySummary(built).providerScope, "all");
  const noFilter = buildRecord({ results: [], modelFilter: null, providerScope: "all" }, null, "id-2");
  assert.equal(noFilter.providerScope, null, "没有 modelFilter 时 buildRecord 的 providerScope 应为 null");
  assert.equal(toHistorySummary(noFilter).providerScope, null);
  assert.equal(
    normalizeRecord({ id: "n1", modelFilter: ["a/b"], providerScope: "enabled", results: [] }).providerScope,
    "enabled",
  );
  assert.equal(normalizeRecord({ id: "n2", providerScope: "enabled", results: [] }).providerScope, null);
});

// ============================================================
// 4. 前端静态检查（布局 / 新控件 / 模型范围 / 刷新修复）
// ============================================================
// 按 id 截出元素的整段标签（到最近的同名闭合标签为止；input 这类空元素只取单个标签）。
const VOID_TAGS = new Set(["input", "img", "br", "hr", "meta", "link"]);
function htmlElement(html, id) {
  const marker = html.indexOf(`id="${id}"`);
  assert.notEqual(marker, -1, `index.html 缺少 id="${id}"`);
  const open = html.lastIndexOf("<", marker);
  const tag = /^<([a-zA-Z0-9]+)/.exec(html.slice(open));
  assert.ok(tag, `index.html 里 id="${id}" 前面找不到开标签`);
  if (VOID_TAGS.has(tag[1])) {
    const end = html.indexOf(">", open);
    assert.notEqual(end, -1, `index.html 里 <${tag[1]} id="${id}"> 没有闭合`);
    return html.slice(open, end + 1);
  }
  const closeTag = `</${tag[1]}>`;
  const end = html.indexOf(closeTag, marker);
  assert.notEqual(end, -1, `index.html 里 <${tag[1]} id="${id}"> 没有闭合`);
  return html.slice(open, end + closeTag.length);
}

function stripCommentsAndThemeBlocks(css) {
  const withoutComments = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const kept = [];
  let i = 0;
  while (i < withoutComments.length) {
    const open = withoutComments.indexOf("{", i);
    if (open === -1) {
      kept.push(withoutComments.slice(i));
      break;
    }
    const prelude = withoutComments.slice(i, open);
    let depth = 1;
    let j = open + 1;
    for (; j < withoutComments.length; j++) {
      if (withoutComments[j] === "{") depth++;
      else if (withoutComments[j] === "}") {
        depth--;
        if (depth === 0) break;
      }
    }
    const allowed = /(^|[\s,}])(:root|html\[data-theme)/.test(prelude);
    if (!allowed) kept.push(prelude + withoutComments.slice(open, j + 1));
    i = j + 1;
  }
  return kept.join("");
}

test("前端静态（布局与新控件）：#picker 分区、#picker-toggle、#pick-note、模型来源范围、搜索与提示 DOM 齐备", () => {
  const appPath = join(APP_DIR, "app.js");
  const appJs = readFileSync(appPath, "utf8");
  const html = readFileSync(join(APP_DIR, "index.html"), "utf8");

  // 回归：语法、无弹窗、零 innerHTML
  execFileSync(process.execPath, ["--check", appPath], { stdio: "pipe" });
  assert.equal(/\balert\s*\(/.test(appJs), false, "app.js 不应调用 alert()");
  assert.equal(/\bconfirm\s*\(/.test(appJs), false, "app.js 不应调用 confirm()");
  assert.equal(/\bprompt\s*\(/.test(appJs), false, "app.js 不应调用 prompt()");
  assert.equal((appJs.match(/innerHTML/g) || []).length, 0, "app.js 应保持零 innerHTML");

  // 新控件：app.js 用 $("id") 取用，且 id 都在 index.html 里
  for (const id of [
    "picker-toggle",
    "pick-note",
    "mode-hint",
    "model-scope-all",
    "model-scope-on",
    "model-search",
    "model-toggle",
    "model-panel",
    "model-list",
    "model-count",
  ]) {
    assert.ok(appJs.includes(`$("${id}")`), `app.js 应通过 $("${id}") 取用该元素`);
    assert.ok(html.includes(`id="${id}"`), `index.html 缺少 id="${id}"`);
  }
  const usedIds = new Set([...appJs.matchAll(/\$\("([^"]+)"\)/g)].map((m) => m[1]));
  for (const id of usedIds) {
    assert.ok(html.includes(`id="${id}"`), `index.html 缺少 id="${id}"`);
  }

  // ---- #picker 分区 ----
  const pickerStart = html.indexOf('<section class="card picker" id="picker"');
  assert.notEqual(pickerStart, -1, "index.html 应有 #picker");
  const pickerEnd = html.indexOf('<div class="tabs"', pickerStart);
  assert.notEqual(pickerEnd, -1, "#picker 之后应有 .tabs 区块");
  const picker = html.slice(pickerStart, pickerEnd);
  assert.ok(picker.includes("<h2>检测范围</h2>"), "#picker 的标题应为「检测范围」");
  // 两个 section.picker-block（供应商范围 / 自定义模型检测），第三组（检测粒度 + 单模型超时）用 .modebar
  assert.equal(
    (picker.match(/<section class="picker-block"/g) || []).length,
    2,
    "#picker 里应有 2 个 section.picker-block",
  );
  assert.deepEqual(
    [...picker.matchAll(/<h3 class="block-title">([^<]+)<\/h3>/g)].map((m) => m[1]),
    ["供应商范围", "自定义模型检测"],
    "分区标题应为「供应商范围」与「自定义模型检测」",
  );
  assert.ok(picker.includes('<span class="modebar-label">检测粒度</span>'), "检测选项区应有「检测粒度」标签");
  assert.ok(picker.includes('<span class="modebar-label">单模型超时</span>'), "超时标签应为「单模型超时」");

  // ---- 供应商 chips 默认折叠 + #picker-toggle ----
  const list = htmlElement(html, "picker-list");
  assert.match(list, /^<div class="picker-list collapsed" id="picker-list"/, "#picker-list 初始应为折叠态");
  const pickerToggle = htmlElement(html, "picker-toggle");
  assert.match(pickerToggle, /^<button[^>]*type="button"/, "#picker-toggle 应是 type=button 的按钮");
  assert.ok(pickerToggle.includes('aria-expanded="false"'), "#picker-toggle 初始 aria-expanded 应为 false");
  assert.ok(pickerToggle.includes('aria-controls="picker-list"'), "#picker-toggle 应指向 #picker-list");
  assert.ok(pickerToggle.includes("hidden"), "#picker-toggle 初始应隐藏（供应商超过阈值才显示）");
  assert.ok(pickerToggle.includes("展开全部"), "#picker-toggle 初始文案应为「展开全部…」");

  // ---- #pick-note ----
  const pickNote = htmlElement(html, "pick-note");
  assert.ok(pickNote.includes('class="pick-note"'), "#pick-note 应带 .pick-note 类");
  assert.ok(pickNote.includes("hidden"), "#pick-note 初始应隐藏");

  // ---- 模型来源范围分段按钮 ----
  const scopeGroup = htmlElement(html, "model-scope-group");
  assert.ok(scopeGroup.includes('role="group"'), "#model-scope-group 应为 role=group");
  assert.ok(scopeGroup.includes('aria-label="模型来源范围"'), "#model-scope-group 应有 aria-label");
  assert.ok(scopeGroup.includes("model-scope"), "#model-scope-group 应带 .model-scope 类");
  const scopeAll = htmlElement(html, "model-scope-all");
  assert.match(scopeAll, /^<button[^>]*type="button"/, "#model-scope-all 应是按钮");
  assert.ok(scopeAll.includes('aria-pressed="true"'), "#model-scope-all 默认应激活");
  assert.ok(scopeAll.includes("不限供应商"), "#model-scope-all 文案应为「不限供应商」");
  const scopeOn = htmlElement(html, "model-scope-on");
  assert.ok(scopeOn.includes('aria-pressed="false"'), "#model-scope-on 默认不应激活");
  assert.ok(scopeOn.includes("启用的供应商"), "#model-scope-on 文案应为「启用的供应商」");
  assert.ok(scopeGroup.includes('id="model-scope-all"') && scopeGroup.includes('id="model-scope-on"'), "两个范围按钮应位于分段组内");

  // ---- 搜索框 / 动作区 / 提示 ----
  const search = htmlElement(html, "model-search");
  assert.ok(search.includes('placeholder="搜索模型名或供应商，如 gpt-6.1-sol"'), "#model-search 的 placeholder 应含 gpt-6.1-sol 示例");
  assert.ok(html.includes('<div class="model-actions">'), "应有 .model-actions 动作区");
  const modeHint = htmlElement(html, "mode-hint");
  assert.ok(modeHint.includes('class="mode-hint"'), "#mode-hint 应带 .mode-hint 类（独立提示条）");

  // ---- #model-toggle 初始文案 ----
  const modelToggle = htmlElement(html, "model-toggle");
  assert.ok(modelToggle.includes("自定义模型检测（可选）"), "#model-toggle 初始文案应为「自定义模型检测（可选）」");
  assert.ok(modelToggle.includes('aria-controls="model-panel"'), "#model-toggle 应指向 #model-panel");
});

test("前端静态（模型范围与刷新修复）：app.js 标记、POST 载荷、已指定模型的联动与结束后刷新逻辑齐备", () => {
  const appJs = readFileSync(join(APP_DIR, "app.js"), "utf8");

  for (const needle of [
    "providerScope",
    "modelScope",
    "effectiveModelKeys",
    "scopedModelEntries",
    "visibleModelEntries",
    "providerInModelScope",
    "pruneSelectedModels",
    "setModelScope",
    "modelsOverrideProviders",
    "PICKER_COLLAPSE_THRESHOLD",
    "pickerExpanded",
    "自定义模型检测（可选）",
    "已指定 ",
    " 个模型",
    "忽略上方供应商勾选",
    "模型范围",
    "不限供应商",
    "仅启用的供应商",
    "模型来源范围",
    "已中断",
    "interrupted",
    "展开全部 ",
    "收起",
    "mgroup-off",
  ]) {
    assert.ok(appJs.includes(needle), `app.js 缺少标记「${needle}」`);
  }

  // 主按钮 / 面板开关文案
  assert.match(
    appJs,
    /runBtn\.textContent\s*=\s*"检测 "\s*\+\s*chosenModels\.length\s*\+\s*" 个模型"/,
    "指定模型时主按钮应为「检测 N 个模型」",
  );
  assert.match(
    appJs,
    /modelToggle\.textContent\s*=\s*keys\.length\s*\?\s*"已指定 "\s*\+\s*keys\.length\s*\+\s*" 个模型"\s*:\s*"自定义模型检测（可选）"/,
    "#model-toggle 文案应随已指定模型数量切换",
  );
  assert.match(
    appJs,
    /pickerToggle\.textContent\s*=\s*collapsible && pickerExpanded \?\s*"收起"\s*:\s*"展开全部 "\s*\+\s*providers\.length\s*\+\s*" 个"/,
    "#picker-toggle 文案应为「展开全部 N 个」/「收起」",
  );
  assert.match(appJs, /pickerToggle\.setAttribute\("aria-expanded"/, "#picker-toggle 应同步 aria-expanded");
  assert.match(appJs, /pickerList\.classList\.toggle\("collapsed"/, "供应商 chips 折叠态应可切换");
  assert.match(
    appJs,
    /const collapsible = providers\.length > PICKER_COLLAPSE_THRESHOLD/,
    "供应商超过阈值时才折叠",
  );

  // 已指定模型：供应商 chips 弱化 + 禁用，并显示 #pick-note
  assert.match(appJs, /pickerList\.classList\.toggle\("muted", forced\)/, "已指定模型时 chips 应弱化");
  assert.match(appJs, /box\.disabled\s*=\s*running \|\| forced/, "已指定模型时供应商 chips 应禁用");
  assert.match(appJs, /pickNote\.hidden = false/, "已指定模型时应显示 #pick-note");
  assert.match(appJs, /忽略上方供应商勾选/);

  // 已指定模型：强制逐个模型检测（快速模式按钮禁用）
  assert.match(appJs, /btn\.disabled\s*=\s*running \|\| \(forced && key === "representative"\)/, "指定模型时应禁用快速模式");
  assert.match(appJs, /modeRep\.title = forced \?/, "快速模式按钮的 title 应随指定模型切换");

  // 提示条：已指定模型时给出模型数与来源范围
  assert.match(appJs, /将检测指定的 "\s*\+\s*pickedModels\.length\s*\+\s*" 个模型（来自 "/, "#mode-hint 应给出指定模型的数量与来源供应商数");
  assert.match(appJs, /const scopeText = modelScope === "enabled" \? "仅启用的供应商" : "不限供应商"/, "#mode-hint 应写明模型来源范围");

  // POST 载荷：models + providerScope + mode=selected；未指定模型时才带 providers
  assert.match(appJs, /payload\.models\s*=\s*chosenModels/);
  assert.match(appJs, /payload\.providerScope\s*=\s*modelScope/, "payload 应带上模型来源范围");
  assert.match(appJs, /payload\.mode\s*=\s*"selected"/);
  assert.match(appJs, /if \(chosenModels\.length\) \{/, "指定模型时应单独组装载荷");
  assert.match(
    appJs,
    /if \(!chosenModels\.length && providers\.length\)/,
    "未指定模型时才按供应商子集组装 providers",
  );

  // 切换范围剔除不属于新范围的已选模型
  assert.match(appJs, /function pruneSelectedModels\(\)/);
  assert.match(appJs, /for \(const key of \[\.\.\.selectedModels\]\)/, "pruneSelectedModels 应逐个校验已选模型");
  assert.match(appJs, /function setModelScope\(scope\)/);
  assert.match(appJs, /modelScopeAll\.addEventListener\("click", \(\) => setModelScope\("all"\)\)/);
  assert.match(appJs, /modelScopeOn\.addEventListener\("click", \(\) => setModelScope\("enabled"\)\)/);
  assert.match(appJs, /modelScope === "enabled"\) return !p\.off/, "enabled 范围只含未停用的供应商");
  // 未选模型时 pickNone 不再清空模型；pickAll / pickOn 不剔除模型
  assert.match(appJs, /清空供应商勾选不再清空模型勾选/, "pickNone 不应再清空模型");
  assert.match(appJs, /selectedModels = new Set\(\)/, "只有 #model-none 才清空模型勾选");

  // 详情元信息与页脚：模型范围
  assert.match(appJs, /addMeta\("模型范围", scopeRangeLabel\(record\.providerScope\)\)/, "详情元信息应有「模型范围」");
  assert.match(appJs, /parts\.push\("模型范围：" \+ scopeRangeLabel\(job\.providerScope\)\)/, "页脚应显示「模型范围：…」");
  assert.match(appJs, /if \(scope === "all"\) return "不限供应商";/, "scopeRangeLabel 应映射 all → 不限供应商");
  assert.match(appJs, /if \(scope === "enabled"\) return "启用的供应商";/, "scopeRangeLabel 应映射 enabled → 启用的供应商");

  // 已中断的视觉分类与筛选
  assert.match(appJs, /interrupted: "bad"/, "CLASS.interrupted 应为 bad");
  assert.match(appJs, /interrupted: "已中断"/, "STATUS_LABEL.interrupted 应为「已中断」");
  assert.match(appJs, /const BAD = new Set\(\[[\s\S]*?"interrupted"[\s\S]*?\]\)/, "BAD 集合应含 interrupted");

  // 检测记录刷新修复：结束后先退出详情，再刷新供应商与历史；运行中持续轮询
  assert.match(
    appJs,
    /function onRunFinished\(\) \{\s*if \(detailId\) closeDetail\(\);\s*refreshProviders\(\);\s*loadHistory\(\);/,
    "onRunFinished 应先关闭详情再刷新供应商与历史",
  );
  assert.match(appJs, /if \(job\.running\) schedulePoll\(\)/, "运行中应持续轮询");
  assert.match(appJs, /if \(!running && \(sawRunning \|\| awaitingFinish\)\)/, "运行结束（含初始化就 running）应触发 onRunFinished");
});

test("前端样式（布局 / 模型范围 / 中断）：新选择器齐备、main.wrap 限定、主题块外零硬编码色值、窄屏与动效降级保留", () => {
  const css = readFileSync(join(APP_DIR, "style.css"), "utf8");
  const code = stripCommentsAndThemeBlocks(css);

  // 主题块之外不许出现硬编码色值
  const hex = code.match(/#[0-9a-fA-F]{3,8}\b/g) || [];
  assert.deepEqual(hex, [], "主题块之外不应出现硬编码 #hex 色值：" + hex.join(", "));
  const rgb = code.match(/rgba?\(/g) || [];
  assert.deepEqual(rgb, [], "主题块之外不应出现硬编码 rgb()/rgba()：" + rgb.join(", "));

  for (const sel of [
    ".picker-block",
    ".block-title",
    ".picker-list.collapsed",
    ".picker-list.muted",
    ".picker-toggle",
    ".pick-note",
    ".model-scope",
    ".model-actions",
    ".mgroup-off",
    ".mode-hint",
    ".pill.bad",
    "main.wrap",
    ".detail-meta b.wrap",
  ]) {
    assert.ok(css.includes(sel), `style.css 缺少 ${sel} 规则`);
  }

  // main.wrap 精确限定（不再与 .detail-meta b.wrap 冲突）
  assert.match(css, /main\.wrap\s*\{[^}]*max-width/, "main.wrap 应收窄（max-width）");
  assert.match(css, /\.detail-meta b\.wrap\s*\{[^}]*white-space:\s*normal/, ".detail-meta b.wrap 应仍可换行");
  assert.ok(!/(^|\n)\.wrap\s*\{/m.test(code), "不应再有用裸 .wrap 定义页面容器（会与 .detail-meta b.wrap 冲突）");

  assert.match(css, /\.picker-list\.collapsed\s*\{[^}]*overflow:\s*hidden/, "折叠态应裁掉溢出行");
  assert.match(css, /\.picker-list\.muted\s*\{[^}]*opacity/, "弱化态应降低不透明度");
  assert.match(css, /\.picker-toggle\[aria-expanded="true"\]/, "展开态应有 aria-expanded 样式");
  assert.match(css, /\.mgroup-off\s*\{/, "已停用标记应有样式");

  // 亮 / 暗双主题（主题块已被 strip 掉，这里直接看原文）
  assert.ok(css.includes(":root"), "应有默认（暗色）主题变量块");
  assert.ok(css.includes('html[data-theme="light"]'), "应有亮色主题变量块");

  // 窄屏与动效降级
  assert.ok(css.includes("@media (max-width: 720px)"), "应保留 720px 窄屏规则");
  assert.ok(css.includes("@media (max-width: 420px)"), "应有 420px 超窄屏规则");
  assert.ok(css.includes("@media (prefers-reduced-motion: reduce)"), "应保留 prefers-reduced-motion 规则");
});

// ============================================================
// 5. 文档一致性（中断恢复 / 模型范围 / 布局）
// ============================================================
function countTests() {
  const files = readdirSync(TEST_DIR)
    .filter((f) => f.endsWith(".test.mjs"))
    .sort();
  let total = 0;
  for (const f of files) {
    const text = readFileSync(join(TEST_DIR, f), "utf8");
    total += (text.match(/^test\(/gm) || []).length;
  }
  return { total, files };
}

test("文档一致性（中断恢复 / 模型范围 / 布局）：两份 README、CHANGELOG 0.1.0 段、preview.svg 与测试数量同步", () => {
  const zh = readFileSync(join(ROOT, "README.md"), "utf8");
  const en = readFileSync(join(ROOT, "README.en.md"), "utf8");
  const changelog = readFileSync(join(ROOT, "CHANGELOG.md"), "utf8");
  const svg = readFileSync(join(ROOT, "docs", "preview.svg"), "utf8");
  const { total, files } = countTests();

  // ---- 中文 README ----
  for (const needle of [
    "providerScope",
    "不限供应商",
    "启用的供应商",
    "已中断",
    "interrupted",
    "provider-health-current.json",
    "自定义模型检测",
    "模型范围",
    "17 种细分状态",
    "test/recovery-scope.test.mjs",
  ]) {
    assert.ok(zh.includes(needle), `README.md 缺少说明「${needle}」`);
  }

  // ---- 英文 README（UI 标签保留中文，说明文字用英文表述）----
  for (const needle of [
    "providerScope",
    "不限供应商",
    "启用的供应商",
    "已中断",
    "interrupted",
    "provider-health-current.json",
    "自定义模型检测",
    "17 fine-grained statuses",
    "any provider",
    "enabled providers",
    "test/recovery-scope.test.mjs",
  ]) {
    assert.ok(en.includes(needle), `README.en.md 缺少说明「${needle}」`);
  }

  // ---- CHANGELOG：0.1.0 初始发布段里要有这一批改动（其上依次是 0.1.1 介绍精简段与 0.1.2 截图刷新段）----
  const start = changelog.indexOf("## [0.1.0]");
  assert.notEqual(start, -1, "CHANGELOG 缺少 0.1.0 段落");
  assert.match(changelog, /^## \[0\.1\.2\] - 2026-12-18$/m, "最上面的版本段应为 ## [0.1.2] - 2026-12-18");
  assert.match(changelog, /^## \[0\.1\.1\] - 2026-12-18$/m, "0.1.1 段应顶格为 ## [0.1.1] - 2026-12-18");
  assert.ok(
    changelog.indexOf("## [0.1.2]") < changelog.indexOf("## [0.1.1]") &&
      changelog.indexOf("## [0.1.1]") < start,
    "版本段顺序应为 0.1.2 → 0.1.1 → 0.1.0",
  );
  assert.equal(
    (changelog.match(/^## \[/gm) || []).length,
    3,
    "CHANGELOG 版本段应为 3 个（0.1.2 截图刷新 + 0.1.1 介绍精简 + 0.1.0 初始发布段）",
  );
  const next = changelog.indexOf("## [", start + 1);
  const section = next === -1 ? changelog.slice(start) : changelog.slice(start, next);
  for (const needle of [
    "providerScope",
    "不限供应商",
    "启用的供应商",
    "已中断",
    "interrupted",
    "provider-health-current.json",
    "自定义模型检测",
    "17 fine-grained statuses",
    "recoverInterrupted",
    "markInterrupted",
    "SNAPSHOT_INTERVAL_MS",
    "CURRENT_FILE",
    "buildRecord",
    "toHistorySummary",
    "normalizeProviderScope",
    "#picker-toggle",
    "#pick-note",
    ".model-scope",
    ".mgroup-off",
    ".picker-list.muted",
    "test/recovery-scope.test.mjs",
  ]) {
    assert.ok(section.includes(needle), `CHANGELOG 0.1.0 条目缺少「${needle}」`);
  }

  // ---- preview.svg：纯矢量、无脚本 / 外链 / 位图，且画出了新控件 ----
  assert.match(svg, /<svg[\s>]/, "docs/preview.svg 应是 SVG");
  assert.ok(!/<script/i.test(svg), "docs/preview.svg 不应含 <script>");
  assert.ok(!/base64|data:image/i.test(svg), "docs/preview.svg 不应内嵌 base64 位图");
  assert.ok(!/\.png/i.test(svg), "docs/preview.svg 不应引用位图");
  const urls = (svg.match(/https?:\/\/[^"' )]+/g) || []).filter((u) => !u.startsWith("http://www.w3.org/"));
  assert.deepEqual(urls, [], "docs/preview.svg 不应含外部链接");
  for (const needle of ["自定义模型检测", "不限供应商", "启用的供应商"]) {
    assert.ok(svg.includes(needle), `docs/preview.svg 应画出「${needle}」`);
  }

  // ---- 测试数量 / 文件列表与真实一致 ----
  assert.equal(files.length, 7, `测试文件应为 7 个，实际：${files.join(", ")}`);
  assert.ok(files.includes("recovery-scope.test.mjs"), "应包含 test/recovery-scope.test.mjs");
  assert.ok(zh.includes(`${total} 个用例`), `README.md 应写明「${total} 个用例」`);
  assert.ok(en.includes(`${total} cases`), `README.en.md 应写明「${total} cases」`);
  assert.ok(zh.includes("7 个测试文件"), "README.md 应写明「7 个测试文件」");
  assert.ok(en.includes("Seven test files"), "README.en.md 应写明「Seven test files」");
  assert.ok(changelog.includes(`**${total} tests**`), `CHANGELOG 应写明 **${total} tests**`);
  assert.ok(changelog.includes("seven files"), "CHANGELOG 应写明 seven files");
  for (const f of files) {
    for (const [name, text] of [
      ["README.md", zh],
      ["README.en.md", en],
      ["CHANGELOG.md", changelog],
    ]) {
      assert.ok(text.includes(`test/${f}`), `${name} 应列出 test/${f}`);
    }
  }
});
