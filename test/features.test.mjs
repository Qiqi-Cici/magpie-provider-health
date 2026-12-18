// 增量功能测试：自定义选择供应商检测 + 检测历史 + 前端 / 文档一致性（summary 口径、modelCount / mode / 四元组 summary 与 5 张卡片）。
// 与 test/plugin.test.mjs 互补：那边覆盖状态分类、模型选型与基础端到端流程，这里覆盖新增接口与边界。
// 多协议 / 能力选型 / 批量删除见 test/protocols.test.mjs；逐个检测所选模型 / partial / baseAPI 见 test/selected-models.test.mjs；
// 超时 / 指定模型 / magpie 多版本兼容见 test/options-compat.test.mjs。
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { startService } from "../lib/server.mjs";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const APP_DIR = join(ROOT, "app");
const HISTORY_FILE = "provider-health-history.json";
const HISTORY_LIMIT = 50;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---- 测试夹具 ----
// providers.json 里故意带上敏感字段，用来验证 /api/providers 与历史都不泄露密钥。
const FIXTURE_PROVIDERS = [
  { id: "mock-ok", name: "Mock OK", off: false, apiKey: "sk-secret-ok", baseUrl: "https://secret.example" },
  { id: "mock-500", name: "Mock Upstream", off: false, apiKey: "sk-secret-500" },
  { id: "mock-auth", name: "Mock Auth", off: false, apiKey: "sk-secret-auth" },
  { id: "mock-off", name: "Mock Off", off: true, apiKey: "sk-secret-off" },
  { id: "mock-nomodel", name: "", off: false, apiKey: "sk-secret-nomodel" },
];
const FIXTURE_PLUGIN_PROVIDERS = [{ id: "mock-nomodel", name: "Mock Nomodel Plugin" }];
const FIXTURE_IDS = FIXTURE_PROVIDERS.map((p) => p.id);

// 与实现独立的汇总口径：ok=可用；partial=部分可用；bad=各类异常；idle=停用 / 无模型 / 仅非文本模型。
// （region / risk 归 bad、nontext 归 idle；partial 单独一类，口径与 README 一致。）
const BAD_STATUS = new Set([
  "auth",
  "quota",
  "rate",
  "region",
  "risk",
  "model",
  "upstream",
  "bad",
  "timeout",
  "network",
  "empty",
]);
const IDLE_STATUS = new Set(["skipped", "nomodel", "nontext"]);
function countSummary(results) {
  const summary = { ok: 0, partial: 0, bad: 0, idle: 0 };
  for (const r of Array.isArray(results) ? results : []) {
    if (r.status === "ok") summary.ok++;
    else if (r.status === "partial") summary.partial++;
    else if (BAD_STATUS.has(r.status)) summary.bad++;
    else if (IDLE_STATUS.has(r.status)) summary.idle++;
  }
  return summary;
}

function makeConfigDir(t, { providers = FIXTURE_PROVIDERS, pluginProviders = FIXTURE_PLUGIN_PROVIDERS } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "ph-feat-"));
  writeFileSync(join(dir, "providers.json"), JSON.stringify({ providers }));
  if (pluginProviders) writeFileSync(join(dir, "plugin-providers.json"), JSON.stringify(pluginProviders));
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

async function startServiceFor(t, cfg, log) {
  const service = await startService({ port: 0, configDir: cfg, log: log || (() => {}) });
  t.after(() => service.close());
  return service;
}

// 模拟网关：/v1/models 给出各供应商可用模型，/v1/chat/completions 按供应商返回固定答案，
// 并把实际被请求的 model 记在 calls 里（用来断言「没选中的供应商真的没被请求」）。
function createMockGateway({ delayMs = 0 } = {}) {
  const answers = {
    "mock-ok": [
      200,
      "application/json",
      { id: "mock", choices: [{ index: 0, message: { role: "assistant", content: "pong" }, finish_reason: "stop" }] },
    ],
    "mock-auth": [401, "application/json", { error: { message: "Invalid API key" } }],
    "mock-500": [500, "application/json", { error: { message: "upstream exploded" } }],
  };
  const models = [
    { id: "mock-ok/chat-mini", modalities: { input: ["text"] }, pricing: { prompt: "0.000002" }, reasoning: false },
    { id: "mock-ok/chat-pro", modalities: { input: ["text"] }, pricing: { prompt: "0.000003" }, reasoning: false },
    { id: "mock-auth/m1", modalities: { input: ["text"] }, pricing: { prompt: "0.000001" } },
    { id: "mock-500/m1", modalities: { input: ["text"] }, pricing: { prompt: "0.000001" } },
    // mock-off 已停用、mock-nomodel 故意不出现在模型列表里
  ];
  const calls = [];

  const server = http.createServer((req, res) => {
    if (req.method === "GET" && req.url === "/v1/models") {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ object: "list", data: models }));
    }
    if (req.method === "POST" && req.url === "/v1/chat/completions") {
      let raw = "";
      req.on("data", (chunk) => (raw += chunk));
      req.on("end", () => {
        let model = "";
        try {
          model = JSON.parse(raw).model || "";
        } catch {
          // 解析失败按未知模型处理
        }
        calls.push(String(model));
        const pid = String(model).split("/")[0];
        const answer = answers[pid];
        const respond = () => {
          if (!answer) {
            res.writeHead(404, { "content-type": "application/json" });
            return res.end(JSON.stringify({ error: { message: "no mock for " + pid } }));
          }
          res.writeHead(answer[0], { "content-type": answer[1] });
          res.end(typeof answer[2] === "string" ? answer[2] : JSON.stringify(answer[2]));
        };
        if (delayMs) setTimeout(respond, delayMs);
        else respond();
      });
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: "not found" } }));
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({
        server,
        port: server.address().port,
        calls,
        prefixes: () => [...new Set(calls.map((m) => m.split("/")[0]))].sort(),
        close: () => new Promise((done) => server.close(done)),
      });
    });
  });
}

async function useMockGateway(t, options) {
  const gateway = await createMockGateway(options);
  t.after(() => gateway.close());
  useGatewayAddr(t, `127.0.0.1:${gateway.port}`);
  return gateway;
}

// ---- 请求辅助 ----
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

async function waitForFinish(base, tries = 200) {
  let state = null;
  for (let i = 0; i < tries; i++) {
    await sleep(50);
    state = await getState(base);
    if (!state.running && state.finishedAt) return state;
  }
  return state;
}

function rawRequest(port, path, method = "GET") {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path, method }, (res) => {
      let body = "";
      res.on("data", (c) => (body += c));
      res.on("end", () => resolve({ status: res.statusCode, body }));
    });
    req.on("error", reject);
    req.end();
  });
}

// ============================================================
// 1. 供应商列表
// ============================================================
test("GET /api/providers：顺序与 providers.json 一致、字段仅 id/name/off/modelCount/models、名称回退、不泄露密钥", async (t) => {
  const cfg = makeConfigDir(t);
  const service = await startServiceFor(t, cfg);

  const res = await fetch(service.url + "api/providers");
  assert.equal(res.status, 200);
  const body = await res.json();

  assert.deepEqual(
    body.providers.map((p) => p.id),
    FIXTURE_IDS,
  );
  for (const p of body.providers) {
    // modelCount：网关可见的模型数，读不到网关时为 null
    // models：该供应商在网关里的模型列表，读不到网关时为空数组
    assert.deepEqual(Object.keys(p).sort(), ["id", "modelCount", "models", "name", "off"], `字段白名单被破坏：${p.id}`);
    assert.equal(typeof p.off, "boolean");
    assert.ok(
      p.modelCount === null || (Number.isInteger(p.modelCount) && p.modelCount >= 0),
      `${p.id} 的 modelCount 应为非负整数或 null，实际 ${JSON.stringify(p.modelCount)}`,
    );
    assert.ok(Array.isArray(p.models), `${p.id} 的 models 应为数组`);
    assert.equal(p.models.length, 0, "网关不可达时 models 应为空数组");
  }
  // 响应顶层有 defaultTimeoutMs 与 magpieVersion（没有 gateway.json 时为空串）
  assert.deepEqual(Object.keys(body).sort(), ["defaultTimeoutMs", "magpieVersion", "providers"]);
  assert.equal(body.defaultTimeoutMs, 30000, "缺省单模型超时应为 30000 毫秒");
  assert.equal(body.magpieVersion, "", "没有 gateway.json 时 magpieVersion 应为空串");
  assert.equal(body.providers.find((p) => p.id === "mock-nomodel").name, "Mock Nomodel Plugin");
  assert.equal(body.providers.find((p) => p.id === "mock-off").off, true);
  assert.equal(body.providers.find((p) => p.id === "mock-ok").off, false);

  // 任何密钥 / 额外字段都不能出现在响应里
  const text = JSON.stringify(body);
  assert.equal(text.includes("sk-secret"), false, "响应里泄露了 apiKey");
  assert.equal(text.includes("secret.example"), false, "响应里泄露了 baseUrl");

  // 初始 state：selected 为 null、mode 为 null（尚无检测），模型级进度为 0
  const state = await getState(service.url);
  assert.equal(state.selected, null);
  assert.equal(state.mode, null, "尚无检测时 state.mode 应为 null");
  // 尚无检测时 modelFilter / timeoutMs 为 null，magpieVersion 为空串（无 gateway.json）
  assert.equal(state.modelFilter, null);
  assert.equal(state.timeoutMs, null);
  assert.equal(state.magpieVersion, "");
  assert.equal(state.modelTotal, 0);
  assert.equal(state.modelDone, 0);
  assert.equal(state.running, false);
});

// ============================================================
// 2. 自定义选择
// ============================================================
test("自定义选择：只检测选中的供应商，按 providers.json 顺序、去重、忽略未知 id，未选中的不被请求", async (t) => {
  const gateway = await useMockGateway(t);
  const cfg = makeConfigDir(t);
  const service = await startServiceFor(t, cfg);

  // 请求数组乱序 + 重复 + 混入未知 id
  const started = await postCheck(service.url, {
    providers: ["mock-500", "mock-ok", "mock-ok", "no-such-provider", "mock-500"],
  });
  assert.equal(started.status, 202);
  // 缺省 mode 保持向后兼容行为（representative），202 里回显实际采用的粒度
  // 202 body 带 models（未指定模型过滤时为 null）、providerScope（未按模型过滤时为 null）与 timeoutMs（服务默认 30000）
  assert.deepEqual(started.body, {
    started: true,
    selected: ["mock-ok", "mock-500"],
    mode: "representative",
    models: null,
    providerScope: null,
    timeoutMs: 30000,
  });

  const state = await waitForFinish(service.url);
  assert.equal(state.running, false);
  assert.equal(state.error, "");
  assert.equal(state.mode, "representative", "缺省 mode 应为 representative");
  assert.equal(state.total, 2, "子集检测的 total 只应包含选中的供应商");
  assert.equal(state.done, 2);
  assert.equal(state.modelTotal, 2, "representative 模式每个供应商 1 个模型：2 个供应商 → 2 个模型任务");
  assert.equal(state.modelDone, state.modelTotal, "结束后 modelDone 应等于 modelTotal");
  assert.deepEqual(state.selected, ["mock-ok", "mock-500"]);
  assert.deepEqual(
    state.results.map((r) => r.id),
    ["mock-ok", "mock-500"],
    "结果顺序应跟随 providers.json，而不是请求数组的顺序",
  );

  const byId = Object.fromEntries(state.results.map((r) => [r.id, r]));
  assert.equal(byId["mock-ok"].status, "ok");
  assert.equal(byId["mock-ok"].model, "chat-mini");
  assert.equal(byId["mock-500"].status, "upstream");

  // 网关只收到这两个供应商的推理请求
  assert.deepEqual(gateway.prefixes(), ["mock-500", "mock-ok"]);
  assert.equal(
    gateway.calls.some((m) => m.startsWith("mock-auth/") || m.startsWith("mock-nomodel/") || m.startsWith("mock-off/")),
    false,
    "未选中的供应商不应被请求",
  );
});

test("自定义选择：子集里选中已停用的供应商仍为 skipped，只选它也不会出错", async (t) => {
  const gateway = await useMockGateway(t);
  const cfg = makeConfigDir(t);
  const service = await startServiceFor(t, cfg);

  const started = await postCheck(service.url, { providers: ["mock-off"] });
  assert.equal(started.status, 202);
  assert.deepEqual(started.body.selected, ["mock-off"]);

  const state = await waitForFinish(service.url);
  assert.equal(state.error, "");
  assert.equal(state.total, 1);
  assert.equal(state.done, 1, "没有 pending 队列时 done 应等于 total");
  assert.equal(state.results.length, 1);
  assert.equal(state.results[0].id, "mock-off");
  assert.equal(state.results[0].status, "skipped");
  assert.equal(state.results[0].label, "已停用");
  assert.equal(state.results[0].model, "");
  assert.deepEqual(gateway.calls, [], "停用的供应商不应发起推理请求");
});

test("自定义选择：子集里只有无模型供应商时为 nomodel", async (t) => {
  await useMockGateway(t);
  const cfg = makeConfigDir(t);
  const service = await startServiceFor(t, cfg);

  const started = await postCheck(service.url, { providers: ["mock-nomodel"] });
  assert.equal(started.status, 202);

  const state = await waitForFinish(service.url);
  assert.equal(state.total, 1);
  assert.equal(state.results[0].status, "nomodel");
  assert.equal(state.results[0].name, "Mock Nomodel Plugin");
  assert.equal(state.done, 1);
});

test("POST /api/check 非法请求体：400 / 413，且都不会启动检测", async (t) => {
  await useMockGateway(t);
  const cfg = makeConfigDir(t);
  const service = await startServiceFor(t, cfg);

  const cases = [
    [{ providers: [] }, "empty_selection"],
    [{ providers: ["no-such-a", "no-such-b"] }, "invalid_selection"],
    [{ providers: "mock-ok" }, "bad_request"],
    [{ providers: [1] }, "bad_request"],
    [{ providers: { a: 1 } }, "bad_request"],
    ["{ this is not json", "bad_request"],
    ["[]", "bad_request"],
    ['"mock-ok"', "bad_request"],
    ["123", "bad_request"],
  ];

  for (const [body, expected] of cases) {
    const label = typeof body === "string" ? body : JSON.stringify(body);
    const res = await postCheck(service.url, body);
    assert.equal(res.status, 400, `请求体 ${label} 应返回 400`);
    assert.equal(res.body.error, expected, `请求体 ${label} 的错误码不对`);
    assert.equal(typeof res.body.message, "string");

    const state = await getState(service.url);
    assert.equal(state.running, false, `请求体 ${label} 不应启动检测`);
    assert.equal(state.results.length, 0);
    assert.equal(state.selected, null);
  }

  // 超过 64KB 的请求体
  const oversized = JSON.stringify({ providers: ["mock-ok"], pad: "x".repeat(70 * 1024) });
  const big = await postCheck(service.url, oversized);
  assert.equal(big.status, 413);
  assert.equal(big.body.error, "payload_too_large");

  const state = await getState(service.url);
  assert.equal(state.running, false, "413 之后不应启动检测");
  assert.equal(state.results.length, 0);
});

test("回归：无 body、{}、providers:null 都按全量检测执行", async (t) => {
  await useMockGateway(t);
  const cfg = makeConfigDir(t);
  const service = await startServiceFor(t, cfg);

  for (const body of [undefined, {}, { providers: null }]) {
    const started = await postCheck(service.url, body);
    assert.equal(started.status, 202, `body=${JSON.stringify(body)} 应被接受`);
    assert.deepEqual(started.body, {
      started: true,
      selected: null,
      mode: "representative",
      models: null,
      providerScope: null,
      timeoutMs: 30000,
    });

    const state = await waitForFinish(service.url);
    assert.equal(state.selected, null, "全量检测的 selected 应为 null");
    assert.equal(state.mode, "representative", "缺省 mode 应回落到 representative（向后兼容）");
    assert.equal(state.total, FIXTURE_IDS.length);
    assert.equal(state.modelTotal, state.modelDone, "结束后模型级进度应已归零");
    assert.deepEqual(state.results.map((r) => r.id), FIXTURE_IDS);
    const byId = Object.fromEntries(state.results.map((r) => [r.id, r]));
    assert.equal(byId["mock-ok"].status, "ok");
    assert.equal(byId["mock-auth"].status, "auth");
    assert.equal(byId["mock-off"].status, "skipped");
    assert.equal(byId["mock-nomodel"].status, "nomodel");
  }
});

test("检测进行中再次 POST /api/check 返回 409", async (t) => {
  await useMockGateway(t, { delayMs: 400 });
  const cfg = makeConfigDir(t);
  const service = await startServiceFor(t, cfg);

  const first = await postCheck(service.url, { providers: ["mock-ok", "mock-500"] });
  assert.equal(first.status, 202);
  const second = await postCheck(service.url, {});
  assert.equal(second.status, 409);
  assert.equal(second.body.error, "running");

  const state = await waitForFinish(service.url);
  assert.equal(state.running, false);
  assert.equal(state.total, 2, "被拒绝的第二次请求不应改变本次范围");
});

// ============================================================
// 3. 检测历史
// ============================================================
test("检测历史：全量 + 子集各记一条，摘要不含 results，详情与本次结果一致", async (t) => {
  await useMockGateway(t);
  const cfg = makeConfigDir(t);
  const service = await startServiceFor(t, cfg);

  // 初始没有历史
  assert.deepEqual(await getHistory(service.url), { items: [] });

  // ---- 第一次：全量检测 ----
  assert.equal((await postCheck(service.url, {})).status, 202);
  const fullState = await waitForFinish(service.url);
  assert.equal(fullState.total, FIXTURE_IDS.length);

  let list = await getHistory(service.url);
  assert.equal(list.items.length, 1, "全量检测结束后应有 1 条历史");
  const fullItem = list.items[0];
  assert.equal("results" in fullItem, false, "列表摘要不应包含 results");
  assert.equal(fullItem.scope, "all");
  assert.equal(fullItem.selected, null);
  assert.equal(fullItem.total, fullState.total);
  assert.deepEqual(fullItem.summary, countSummary(fullState.results));
  assert.deepEqual(
    fullItem.summary,
    { ok: 1, partial: 0, bad: 2, idle: 2 },
    "可用 1 / 部分可用 0 / 异常 2 / 停用与无模型 2",
  );
  assert.equal(fullItem.mode, "representative", "缺省检测的摘要应带 mode");
  assert.equal(fullItem.error, "");
  assert.equal(typeof fullItem.id, "string");
  assert.ok(fullItem.startedAt && fullItem.finishedAt);
  assert.match(fullItem.gateway, /^http:\/\/127\.0\.0\.1:\d+$/);

  // 详情：results 与本次结果一致，且不含 pending
  const detailRes = await fetch(service.url + "api/history/" + encodeURIComponent(fullItem.id));
  assert.equal(detailRes.status, 200);
  const { record } = await detailRes.json();
  assert.equal(record.id, fullItem.id);
  assert.equal(record.results.length, fullState.results.length);
  assert.deepEqual(
    record.results.map((r) => [r.id, r.status]),
    fullState.results.map((r) => [r.id, r.status]),
  );
  assert.equal(record.results.some((r) => r.status === "pending"), false, "历史里不应残留 pending");
  assert.deepEqual(record.summary, countSummary(record.results));
  assert.equal(record.mode, "representative", "详情记录应带 mode");
  assert.equal(record.total, record.results.length);
  assert.equal(JSON.stringify(record).includes("sk-secret"), false, "历史记录里不应有密钥");
  // 详情里的每条结果都带 models[] / okModels / totalModels（单模型时镜像该模型）
  for (const r of record.results) {
    assert.ok(Array.isArray(r.models), `${r.id} 应有 models 数组`);
    assert.equal(typeof r.okModels, "number");
    assert.equal(typeof r.totalModels, "number");
  }

  // ---- 第二次：子集检测 ----
  const subset = ["mock-ok", "mock-off"];
  assert.equal((await postCheck(service.url, { providers: subset })).status, 202);
  const subsetState = await waitForFinish(service.url);
  assert.equal(subsetState.total, 2);

  list = await getHistory(service.url);
  assert.equal(list.items.length, 2, "子集检测后应有 2 条历史");
  const newItem = list.items[0];
  assert.notEqual(newItem.id, fullItem.id, "新记录应排在最前面");
  assert.equal(newItem.scope, "selected");
  assert.deepEqual(newItem.selected, subset);
  assert.equal(newItem.total, 2);
  assert.deepEqual(newItem.summary, countSummary(subsetState.results));
  assert.deepEqual(newItem.summary, { ok: 1, partial: 0, bad: 0, idle: 1 }, "子集只统计选中的供应商");
  assert.equal(newItem.mode, "representative");
  assert.equal("results" in newItem, false);
  assert.equal(list.items[1].id, fullItem.id, "旧记录仍应保留在后面");
});

test("检测历史：删除单条 / 删除不存在 / 非法 id 都不会误删，清空后文件同步为空", async (t) => {
  await useMockGateway(t);
  const cfg = makeConfigDir(t);
  const service = await startServiceFor(t, cfg);

  assert.equal((await postCheck(service.url, {})).status, 202);
  await waitForFinish(service.url);
  assert.equal((await postCheck(service.url, { providers: ["mock-ok"] })).status, 202);
  await waitForFinish(service.url);

  let list = await getHistory(service.url);
  assert.equal(list.items.length, 2);
  const [newest, oldest] = list.items;

  // 非法 id：不能误删任何记录
  for (const bad of ["bad%2Fid", "..%2Fevil", "%2e%2e%2fevil", "a%20b", "x".repeat(80)]) {
    const res = await fetch(service.url + "api/history/" + bad);
    assert.equal(res.status, 404, `GET 非法 id ${bad} 应返回 404`);

    const del = await fetch(service.url + "api/history/" + bad, { method: "DELETE" });
    assert.equal(del.status, 404, `DELETE 非法 id ${bad} 应返回 404`);
  }
  // 含字面量 ".." 的路径（客户端不会自动规范化）
  const dotdot = await rawRequest(service.port, "/api/history/../api/history", "DELETE");
  assert.equal(dotdot.status, 404);

  list = await getHistory(service.url);
  assert.equal(list.items.length, 2, "非法 id 的删除请求不应删掉任何记录");

  // 删除不存在的 id
  const missing = await fetch(service.url + "api/history/no-such-id", { method: "DELETE" });
  assert.equal(missing.status, 404);
  assert.equal((await fetch(service.url + "api/history/no-such-id")).status, 404);

  // 删除一条
  const delOne = await fetch(service.url + "api/history/" + encodeURIComponent(newest.id), { method: "DELETE" });
  assert.equal(delOne.status, 200);
  assert.deepEqual(await delOne.json(), { deleted: true });

  assert.equal((await fetch(service.url + "api/history/" + encodeURIComponent(newest.id))).status, 404);
  list = await getHistory(service.url);
  assert.equal(list.items.length, 1);
  assert.equal(list.items[0].id, oldest.id);

  // 清空
  const cleared = await fetch(service.url + "api/history", { method: "DELETE" });
  assert.equal(cleared.status, 200);
  assert.deepEqual(await cleared.json(), { cleared: true, removed: 1 });

  assert.deepEqual(await getHistory(service.url), { items: [] });
  const onDisk = JSON.parse(readFileSync(join(cfg, HISTORY_FILE), "utf8"));
  assert.equal(onDisk.version, 1);
  assert.deepEqual(onDisk.records, []);
});

test("检测历史：重启后仍能读到（含详情），删除后重启不复活", async (t) => {
  await useMockGateway(t);
  const cfg = makeConfigDir(t);
  const holder = { service: null };
  t.after(async () => {
    if (holder.service) await holder.service.close();
  });

  // 第一次运行：全量检测
  holder.service = await startService({ port: 0, configDir: cfg, log: () => {} });
  assert.equal((await postCheck(holder.service.url, {})).status, 202);
  const state = await waitForFinish(holder.service.url);
  const firstList = await getHistory(holder.service.url);
  assert.equal(firstList.items.length, 1);
  const recordId = firstList.items[0].id;
  await holder.service.close();

  // 重启：历史仍在，详情里的 results 也还在
  holder.service = await startService({ port: 0, configDir: cfg, log: () => {} });
  const afterRestart = await getHistory(holder.service.url);
  assert.equal(afterRestart.items.length, 1, "重启后历史应保留");
  assert.equal(afterRestart.items[0].id, recordId);
  assert.deepEqual(afterRestart.items[0].summary, countSummary(state.results));

  const detail = await (await fetch(holder.service.url + "api/history/" + encodeURIComponent(recordId))).json();
  assert.equal(detail.record.results.length, state.results.length);
  assert.deepEqual(
    detail.record.results.map((r) => r.status),
    state.results.map((r) => r.status),
  );

  // 删除后再重启：不复活
  assert.equal((await fetch(holder.service.url + "api/history/" + encodeURIComponent(recordId), { method: "DELETE" })).status, 200);
  await holder.service.close();

  holder.service = await startService({ port: 0, configDir: cfg, log: () => {} });
  assert.deepEqual(await getHistory(holder.service.url), { items: [] });
  assert.equal((await fetch(holder.service.url + "api/history/" + encodeURIComponent(recordId))).status, 404);
});

test("检测历史容错：文件缺失 / 非法 JSON / 结构不对 → 空历史；坏记录被丢弃、summary 与 total 重算", async (t) => {
  // 1) 文件不存在
  const missingCfg = makeConfigDir(t);
  const s1 = await startServiceFor(t, missingCfg);
  assert.deepEqual(await getHistory(s1.url), { items: [] });
  assert.equal(existsSync(join(missingCfg, HISTORY_FILE)), false, "只读历史不应主动写盘");

  // 2) 非法 JSON
  const brokenCfg = makeConfigDir(t);
  writeFileSync(join(brokenCfg, HISTORY_FILE), "{ not json at all ]]", "utf8");
  const s2 = await startServiceFor(t, brokenCfg);
  assert.deepEqual(await getHistory(s2.url), { items: [] });

  // 3) 结构不对
  const wrongCfg = makeConfigDir(t);
  writeFileSync(join(wrongCfg, HISTORY_FILE), JSON.stringify({ foo: 1 }), "utf8");
  const s3 = await startServiceFor(t, wrongCfg);
  assert.deepEqual(await getHistory(s3.url), { items: [] });

  // 4) 记录里混入非法 id、伪造的 summary / total
  const mixedCfg = makeConfigDir(t);
  writeFileSync(
    join(mixedCfg, HISTORY_FILE),
    JSON.stringify({
      version: 1,
      records: [
        { id: "../x", results: [] },
        { id: "bad id", results: [] },
        { id: "", results: [] },
        "not-an-object",
        { id: "ok-1", scope: "selected", selected: ["a"], results: [{ id: "a", status: "ok" }] },
        {
          id: "recalc-1",
          scope: "weird",
          selected: ["a"],
          total: 99,
          summary: { ok: 9, bad: 9, idle: 9 },
          results: [
            { id: "b", status: "upstream" },
            { id: "c", status: "skipped" },
            { id: "d", status: "ok" },
          ],
        },
      ],
    }),
    "utf8",
  );
  const s4 = await startServiceFor(t, mixedCfg);
  const list = await getHistory(s4.url);
  assert.deepEqual(
    list.items.map((i) => i.id),
    ["ok-1", "recalc-1"],
    "非法 id 的记录应被丢弃，合法记录保持原顺序",
  );

  const ok1 = list.items[0];
  assert.equal(ok1.scope, "selected");
  assert.deepEqual(ok1.selected, ["a"]);
  assert.equal(ok1.total, 1);
  assert.deepEqual(ok1.summary, { ok: 1, partial: 0, bad: 0, idle: 0 });

  const recalc = list.items[1];
  assert.equal(recalc.scope, "all", "非法 scope 应回落到 all");
  assert.equal(recalc.selected, null, "scope=all 时 selected 应为 null");
  assert.equal(recalc.total, 3, "total 应重算为 results 长度");
  assert.deepEqual(recalc.summary, { ok: 1, partial: 0, bad: 1, idle: 1 }, "summary 应重算");

  const detail = await (await fetch(s4.url + "api/history/ok-1")).json();
  assert.equal(detail.record.results.length, 1);
  assert.equal(detail.record.results[0].status, "ok");
});

test("历史 summary 口径：ok / partial / bad / idle 四类划分覆盖全部状态", async (t) => {
  // 把 16 种状态各放一条进历史文件，启动后看重算出来的 summary
  // （region / risk 归 bad、nontext 归 idle；partial 单独一类）
  const statuses = [
    "ok",
    "partial",
    "auth",
    "quota",
    "rate",
    "region",
    "risk",
    "model",
    "upstream",
    "bad",
    "timeout",
    "network",
    "empty",
    "nomodel",
    "skipped",
    "nontext",
  ];
  const cfg = makeConfigDir(t);
  writeFileSync(
    join(cfg, HISTORY_FILE),
    JSON.stringify({
      version: 1,
      records: [
        {
          id: "all-status",
          scope: "all",
          results: statuses.map((status) => ({ id: "p-" + status, status })),
        },
      ],
    }),
    "utf8",
  );
  const service = await startServiceFor(t, cfg);

  const list = await getHistory(service.url);
  assert.equal(list.items.length, 1);
  const item = list.items[0];
  assert.equal(item.total, statuses.length);
  assert.deepEqual(item.summary, { ok: 1, partial: 1, bad: 11, idle: 3 });
  assert.deepEqual(item.summary, countSummary(statuses.map((status) => ({ status }))));
});

function seedRecords(count) {
  const records = [];
  for (let i = 0; i < count; i++) {
    const id = "r-" + String(i).padStart(3, "0");
    records.push({
      id,
      startedAt: "2026-12-17T00:00:00.000Z",
      finishedAt: "2026-12-17T00:00:01.000Z",
      gateway: "http://127.0.0.1:3425",
      error: "",
      scope: "all",
      selected: null,
      total: 1,
      summary: { ok: 1, bad: 0, idle: 0 },
      results: [{ id: "p" + i, name: "P" + i, status: "ok", label: "可用", model: "m", latencyMs: 1, httpStatus: 200, detail: "pong", at: "2026-12-17T00:00:01.000Z" }],
    });
  }
  return records;
}

test("检测历史上限 50 条：新的挤掉最旧的，文件里超过 50 条只保留前 50", async (t) => {
  await useMockGateway(t);

  // 预置 50 条，再做一次检测 → 仍是 50 条，最新在最前，最旧被挤掉
  const cfg = makeConfigDir(t);
  writeFileSync(join(cfg, HISTORY_FILE), JSON.stringify({ version: 1, records: seedRecords(50) }), "utf8");
  const service = await startServiceFor(t, cfg);

  let list = await getHistory(service.url);
  assert.equal(list.items.length, 50);
  assert.equal(list.items[0].id, "r-000");
  assert.equal(list.items[49].id, "r-049");

  assert.equal((await postCheck(service.url, { providers: ["mock-ok"] })).status, 202);
  const state = await waitForFinish(service.url);

  list = await getHistory(service.url);
  assert.equal(list.items.length, HISTORY_LIMIT, "超过上限时应丢弃最旧的");
  assert.equal(list.items[0].scope, "selected", "本次检测应排在最前");
  assert.deepEqual(list.items[0].selected, ["mock-ok"]);
  assert.deepEqual(list.items[0].summary, countSummary(state.results));
  assert.equal(list.items[0].id.startsWith("r-"), false);
  assert.equal(list.items.some((i) => i.id === "r-049"), false, "最旧的一条应被挤掉");
  assert.equal(list.items.some((i) => i.id === "r-000"), true);

  const onDisk = JSON.parse(readFileSync(join(cfg, HISTORY_FILE), "utf8"));
  assert.equal(onDisk.records.length, HISTORY_LIMIT, "写盘后文件里也只保留 50 条");
  assert.equal(onDisk.records[0].id, list.items[0].id);

  // 预置 60 条 → 启动后只保留前 50 条
  const cfg2 = makeConfigDir(t);
  writeFileSync(join(cfg2, HISTORY_FILE), JSON.stringify({ version: 1, records: seedRecords(60) }), "utf8");
  const service2 = await startServiceFor(t, cfg2);
  const list2 = await getHistory(service2.url);
  assert.equal(list2.items.length, HISTORY_LIMIT);
  assert.equal(list2.items[0].id, "r-000");
  assert.equal(list2.items[49].id, "r-049");
  assert.equal(list2.items.some((i) => i.id === "r-050"), false);
});

test("检测历史写盘失败：检测仍正常完成，内存历史仍可读，接口不报 500", async (t) => {
  await useMockGateway(t);
  const cfg = makeConfigDir(t);
  // 把历史文件路径预先创建成目录，让写盘 / rename 必然失败
  mkdirSync(join(cfg, HISTORY_FILE));

  const logs = [];
  const service = await startServiceFor(t, cfg, (level, msg) => logs.push(`${level}: ${msg}`));

  assert.equal((await postCheck(service.url, { providers: ["mock-ok"] })).status, 202);
  const state = await waitForFinish(service.url);
  assert.equal(state.error, "", "写盘失败不应影响检测本身");
  assert.equal(state.total, 1);
  assert.equal(state.results[0].status, "ok");

  const res = await fetch(service.url + "api/history");
  assert.equal(res.status, 200, "写盘失败不应让接口 500");
  const list = await res.json();
  assert.equal(list.items.length, 1, "内存里仍应有本次记录");
  assert.deepEqual(list.items[0].summary, countSummary(state.results));
  assert.equal(list.items[0].scope, "selected");
  assert.ok(
    logs.some((line) => /history write failed/.test(line)),
    "写盘失败应记日志，实际日志：" + JSON.stringify(logs),
  );
});

test("只有报错没有结果时不记历史", async (t) => {
  // 拿一个确定没人监听的端口当网关
  const probe = http.createServer();
  await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const deadPort = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  useGatewayAddr(t, `127.0.0.1:${deadPort}`);

  const cfg = makeConfigDir(t);
  const service = await startServiceFor(t, cfg);

  assert.equal((await postCheck(service.url, {})).status, 202);
  const state = await waitForFinish(service.url);
  assert.equal(state.running, false);
  assert.notEqual(state.error, "", "连不上网关时 state.error 应有内容");
  assert.equal(state.results.length, 0);

  assert.deepEqual(await getHistory(service.url), { items: [] }, "没有结果的运行不应进历史");
  const onDisk = existsSync(join(cfg, HISTORY_FILE)) ? JSON.parse(readFileSync(join(cfg, HISTORY_FILE), "utf8")) : null;
  assert.equal(onDisk, null, "没有结果的运行不应写历史文件");
});

// ============================================================
// 4. CORS
// ============================================================
test("CORS：预检放行 DELETE，DELETE /api/history 在 Origin: null 下返回 allow-origin: null", async (t) => {
  const cfg = makeConfigDir(t);
  const service = await startServiceFor(t, cfg);

  const preflight = await fetch(service.url + "api/history", {
    method: "OPTIONS",
    headers: {
      origin: "null",
      "access-control-request-method": "DELETE",
      "access-control-request-headers": "content-type",
    },
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get("access-control-allow-origin"), "null");
  assert.match(preflight.headers.get("access-control-allow-methods") || "", /DELETE/);
  assert.match(preflight.headers.get("access-control-allow-methods") || "", /POST/);
  assert.match(preflight.headers.get("access-control-allow-methods") || "", /GET/);
  assert.match(preflight.headers.get("access-control-allow-headers") || "", /content-type/);

  const cleared = await fetch(service.url + "api/history", { method: "DELETE", headers: { origin: "null" } });
  assert.equal(cleared.status, 200);
  assert.equal(cleared.headers.get("access-control-allow-origin"), "null");
  assert.equal(cleared.headers.get("vary"), "Origin");
  assert.deepEqual(await cleared.json(), { cleared: true, removed: 0 });

  // 其他来源依旧不放行
  const other = await fetch(service.url + "api/history", { headers: { origin: "https://example.com" } });
  assert.equal(other.headers.get("access-control-allow-origin"), null);
});

// ============================================================
// 5. 前端静态检查
// ============================================================
test("前端静态检查：app.js 语法通过、无弹窗、无 innerHTML 注入、元素 id 与 index.html 一致", () => {
  const appPath = join(APP_DIR, "app.js");
  const appJs = readFileSync(appPath, "utf8");
  const html = readFileSync(join(APP_DIR, "index.html"), "utf8");

  // 语法检查
  execFileSync(process.execPath, ["--check", appPath], { stdio: "pipe" });

  // 沙箱 iframe 里弹窗会被拦截：不得使用 alert / confirm / prompt
  assert.equal(/\balert\s*\(/.test(appJs), false, "app.js 不应调用 alert()");
  assert.equal(/\bconfirm\s*\(/.test(appJs), false, "app.js 不应调用 confirm()");
  assert.equal(/\bprompt\s*\(/.test(appJs), false, "app.js 不应调用 prompt()");

  // 数据渲染只能走 textContent / createElement；innerHTML 只允许用于清空
  const innerHtmlLines = appJs.match(/^.*innerHTML.*$/gm) || [];
  for (const line of innerHtmlLines) {
    assert.match(line.trim(), /innerHTML\s*=\s*(""|'')\s*;?$/, "innerHTML 只允许清空：" + line.trim());
  }

  // app.js 引用的 id 必须都在 index.html 里
  const usedIds = new Set([...appJs.matchAll(/\$\("([^"]+)"\)/g)].map((m) => m[1]));
  assert.ok(usedIds.size >= 40, "应能提取到足够多的元素 id，实际 " + usedIds.size);
  for (const id of usedIds) {
    assert.ok(html.includes(`id="${id}"`), `index.html 缺少 id="${id}"`);
  }

  // 关键 UI 文案
  for (const kw of ["检测历史", "检测范围", "一键检测", "全选", "仅启用", "清空", "本次结果"]) {
    assert.ok(html.includes(kw), `index.html 缺少文案「${kw}」`);
  }
  const ui = html + "\n" + appJs;
  for (const kw of ["检测所选", "全量", "检测中", "再点一次确认"]) {
    assert.ok(ui.includes(kw), `前端缺少文案「${kw}」`);
  }

  // 页面与脚本必须通过本地服务可达
  assert.match(html, /<script src="app\.js" defer><\/script>/);
});

// ============================================================
// 6. 文档一致性
// ============================================================
test("文档一致性：版本号 0.1.2、CHANGELOG 0.1.2 / 0.1.1 / 0.1.0 三段并存、README 接口表 / 新状态 / 新字段 / 50 条上限", () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  assert.equal(pkg.version, "0.1.2", "package.json 版本号应为 0.1.2");
  // 插件介绍精简为中文：仍要点出供应商 / 检测 / 可用，且不再是长英文段落
  const description = String(pkg.description);
  assert.ok(
    description.includes("供应商") && description.includes("检测") && description.includes("可用"),
    "package.json 描述应点出供应商 / 检测 / 可用",
  );
  assert.ok(
    (description.match(/[\u4e00-\u9fff]/g) || []).length >= 8,
    "package.json 描述应以中文为主",
  );
  assert.ok(description.length <= 90, `package.json 描述应精简（≤ 90 字符），实际 ${description.length}`);
  assert.ok(
    !description.includes("automatic fallback") && !description.includes("Responses / Messages"),
    "package.json 描述不应再是长英文段落",
  );
  // 摘要与描述要提到逐个检测勾选的模型 / 部分可用 / 快速模式
  const summary = pkg.magpie && pkg.magpie.summary ? pkg.magpie.summary : {};
  assert.ok(String(summary.zh).includes("逐个检测"), "package.json magpie.summary.zh 应提到逐个检测");
  assert.ok(String(summary.zh).includes("勾选的模型"), "package.json magpie.summary.zh 应提到勾选的模型");
  assert.ok(String(summary.zh).includes("部分可用"), "package.json magpie.summary.zh 应提到部分可用");
  assert.ok(String(summary.zh).includes("快速模式"), "package.json magpie.summary.zh 应提到快速模式");
  assert.ok(String(summary.en).includes("selected"), "package.json magpie.summary.en 应提到 selected models");
  assert.ok(String(summary.en).includes("partial"), "package.json magpie.summary.en 应提到 partial");

  const changelog = readFileSync(join(ROOT, "CHANGELOG.md"), "utf8");
  assert.match(changelog, /## \[0\.1\.0\]/);
  assert.match(changelog, /## \[0\.1\.0\] - 2026-12-17/, "CHANGELOG 应保留 [0.1.0] - 2026-12-17 历史段");
  assert.ok(changelog.includes("/api/history/delete"), "CHANGELOG 应记录批量删除接口");
  assert.ok(changelog.includes("attempts"), "CHANGELOG 应记录 attempts 字段");
  for (const needle of ["mode", "partial", "modelCount", "baseAPI", "models", "modelTotal", "modelDone"]) {
    assert.ok(changelog.includes(needle), `CHANGELOG 应记录「${needle}」`);
  }

  // 中英两份 README 都要覆盖：老接口 + 多协议 / 批量删除等内容
  const shared = [
    "/api/providers",
    "/api/history",
    "/api/history/:id",
    "/api/history/delete",
    "DELETE",
    "POST",
    "provider-health-history.json",
    "50",
    "empty_selection",
    "invalid_selection",
    "413",
    "attempts",
    "protocol",
    "test/protocols.test.mjs",
    "Responses",
    "Messages",
    "Gemini",
    "Embeddings",
    "Retry-After",
  ];
  // 三个新状态在两份 README 里各自的写法
  const perReadme = {
    "README.md": ["地区受限", "账号受限", "仅非文本模型"],
    "README.en.md": ["Region blocked", "Account restricted", "Non-text models only"],
  };
  for (const name of ["README.md", "README.en.md"]) {
    const text = readFileSync(join(ROOT, name), "utf8");
    for (const needle of [...shared, ...perReadme[name]]) {
      assert.ok(text.includes(needle), `${name} 缺少「${needle}」`);
    }
  }

  // 两份 README 都要写明逐个检测所选模型 / 快速模式 / 部分可用 / baseAPI / 新字段
  const zh = readFileSync(join(ROOT, "README.md"), "utf8");
  for (const needle of [
    "逐个检测所选模型",
    "快速模式",
    "部分可用",
    "baseAPI",
    "modelCount",
    "modelTotal",
    "modelDone",
    "models",
    "mode",
    "partial",
    "检测粒度",
  ]) {
    assert.ok(zh.includes(needle), `README.md 缺少说明「${needle}」`);
  }
  const en = readFileSync(join(ROOT, "README.en.md"), "utf8");
  for (const needle of [
    "selected model",
    "Quick mode",
    "Partial",
    "baseAPI",
    "modelCount",
    "modelTotal",
    "modelDone",
    "models",
    "mode",
    "granularity",
  ]) {
    assert.ok(en.includes(needle), `README.en.md 缺少说明「${needle}」`);
  }

  // ---- 0.1.0 正式发布：版本收敛 / CHANGELOG 版本段 / 文档章节与预览图 ----
  // CHANGELOG 保留 0.1.0 初始发布段，其上依次是 0.1.1（介绍精简）与 0.1.2（截图刷新）两段
  const versions = changelog.match(/^## \[/gm) || [];
  assert.equal(versions.length, 3, "CHANGELOG 应有 3 个版本段（0.1.2 在最上，0.1.1 / 0.1.0 历史段仍在）");
  assert.match(changelog, /^## \[0\.1\.2\] - 2026-12-18$/m, "最上面的版本段应顶格为 ## [0.1.2] - 2026-12-18");
  assert.match(changelog, /^## \[0\.1\.1\] - 2026-12-18$/m, "0.1.1 段应顶格为 ## [0.1.1] - 2026-12-18");
  assert.match(changelog, /^## \[0\.1\.0\] - 2026-12-17$/m, "0.1.0 历史段应顶格为 ## [0.1.0] - 2026-12-17");
  assert.ok(
    changelog.indexOf("## [0.1.2]") < changelog.indexOf("## [0.1.1]") &&
      changelog.indexOf("## [0.1.1]") < changelog.indexOf("## [0.1.0]"),
    "版本段顺序应为 0.1.2 → 0.1.1 → 0.1.0",
  );
  assert.ok(!/^## \[0\.(2|3|4|5)\.0\]/m.test(changelog), "CHANGELOG 不应有 0.2.0 / 0.3.0 / 0.4.0 / 0.5.0 段落");
  // 0.1.2 段记录本次截图刷新（docs/history.svg 随 npm 包发布）
  const topStart = changelog.indexOf("## [0.1.2]");
  const topNext = changelog.indexOf("## [", topStart + 1);
  const top = changelog.slice(topStart, topNext === -1 ? undefined : topNext);
  for (const needle of ["Refreshed check-records illustration", "docs/history.svg", "README", "illustration", "npm"]) {
    assert.ok(top.includes(needle), `CHANGELOG 0.1.2 段应记录「${needle}」`);
  }
  // 0.1.1 段记录介绍精简（description / summary / README 简介），切片到下一个版本段之前
  const latestStart = changelog.indexOf("## [0.1.1]");
  const latestNext = changelog.indexOf("## [", latestStart + 1);
  const latest = changelog.slice(latestStart, latestNext === -1 ? undefined : latestNext);
  for (const needle of ["Shorter plugin introduction", "description", "summary", "README"]) {
    assert.ok(latest.includes(needle), `CHANGELOG 0.1.1 段应记录「${needle}」`);
  }

  // package.json：版本与插件默认选项
  assert.equal(pkg.version, "0.1.2", "package.json 版本号应为 0.1.2");
  assert.equal(pkg.magpie.options.timeoutMs, 30000, "magpie.options.timeoutMs 默认值应为 30000");
  assert.equal(pkg.magpie.options.port, 3498, "magpie.options.port 默认值应为 3498");
  assert.equal(pkg.magpie.page.service.port, 3498, "magpie.page.service.port 应为 3498");
  assert.ok(pkg.files.includes("docs"), "package.json files 应包含 docs（预览图随包发布）");
  assert.ok(pkg.files.includes("test"), "package.json files 应包含 test");
  for (const f of ["index.mjs", "lib", "page", "app", "README.md", "README.en.md", "CHANGELOG.md", "LICENSE"]) {
    assert.ok(pkg.files.includes(f), `package.json files 应包含 ${f}`);
  }
  assert.equal(pkg.engines.magpie, ">=0.1.1340", "engines.magpie 应声明最低版本");
  assert.equal(pkg.license, "MIT", "license 应为 MIT");

  // 两份 README：关键章节 + 免责声明
  for (const [name, headings] of [
    [
      "README.md",
      ["## 项目简介", "## 界面预览", "## 功能特性", "## 工作原理", "## 环境要求与安装", "## 使用方法", "## 配置", "## magpie 版本兼容", "## 隐私与安全", "## 本地接口", "## 常见问题", "## 开发与测试", "## 参与贡献", "## 致谢", "## 免责声明", "## License"],
    ],
    [
      "README.en.md",
      ["## Overview", "## Screenshots", "## Features", "## How it works", "## Requirements & Installation", "## Usage", "## Configuration", "## magpie version compatibility", "## Privacy & Security", "## Local API", "## FAQ", "## Development & Testing", "## Contributing", "## Acknowledgements", "## Disclaimer", "## License"],
    ],
  ]) {
    const text = readFileSync(join(ROOT, name), "utf8");
    for (const h of headings) {
      assert.ok(text.split("\n").includes(h), `${name} 缺少章节「${h}」`);
    }
  }
  for (const needle of ["免责声明", "第三方", "不承担", "LICENSE"]) {
    assert.ok(zh.includes(needle), `README.md 免责声明应提到「${needle}」`);
  }
  for (const needle of ["Disclaimer", "third-party", "accepts no liability", "LICENSE"]) {
    assert.ok(en.includes(needle), `README.en.md 免责声明应提到「${needle}」`);
  }

  // 预览图：只引用两张 SVG，不再引用已删除的 PNG
  for (const [name, text] of [["README.md", zh], ["README.en.md", en]]) {
    assert.ok(text.includes('<img src="docs/preview.svg"'), `${name} 应以内嵌图片引用 docs/preview.svg`);
    assert.ok(text.includes('<img src="docs/history.svg"'), `${name} 应以内嵌图片引用 docs/history.svg`);
    assert.ok(!text.includes("preview.png"), `${name} 不应再引用已删除的 docs/preview.png`);
    // 目录树列出 7 个测试文件与两张 SVG
    for (const f of [
      "test/plugin.test.mjs",
      "test/features.test.mjs",
      "test/protocols.test.mjs",
      "test/selected-models.test.mjs",
      "test/options-compat.test.mjs",
      "test/recovery-scope.test.mjs",
      "test/settings-ui.test.mjs",
      "docs/preview.svg",
      "docs/history.svg",
    ]) {
      assert.ok(text.includes(f), `${name} 的目录树应列出 ${f}`);
    }
    // 用例数：中文写「160 个用例」，英文写「160 cases」
    const countText = name === "README.md" ? "160 个用例" : "160 cases";
    assert.ok(text.includes(countText), `${name} 应写明「${countText}」`);
  }
  // 两张 SVG 真实存在、纯文本、无脚本 / 外链 / 位图；docs/ 下只有这两张图
  for (const f of ["docs/preview.svg", "docs/history.svg"]) {
    assert.ok(existsSync(join(ROOT, f)), `${f} 应存在`);
    const svg = readFileSync(join(ROOT, f), "utf8");
    assert.ok(svg.length > 1000, `${f} 内容不应为空`);
    assert.match(svg, /<svg[\s>]/, `${f} 应是 SVG`);
    assert.ok(!/<script/i.test(svg), `${f} 不应含 <script>`);
    assert.ok(!/base64|data:image/i.test(svg), `${f} 不应内嵌 base64 位图`);
    assert.ok(!/\.png/i.test(svg), `${f} 不应引用位图`);
    const urls = (svg.match(/https?:\/\/[^"' )]+/g) || []).filter((u) => !u.startsWith("http://www.w3.org/"));
    assert.deepEqual(urls, [], `${f} 不应含外部链接`);
  }
  assert.ok(!existsSync(join(ROOT, "docs", "preview.png")), "docs/preview.png 应已删除");
  assert.deepEqual(readdirSync(join(ROOT, "docs")).sort(), ["history.svg", "preview.svg"], "docs/ 下应只有两张 SVG");
});

// ============================================================
// 7. 文档一致性：汇总卡片可点击筛选（交互）
// ============================================================
test("文档一致性（汇总卡片交互）：两份 README 都写明汇总卡片可点击筛选，CHANGELOG 有对应条目，版本号为 0.1.2", () => {
  const zh = readFileSync(join(ROOT, "README.md"), "utf8");
  const en = readFileSync(join(ROOT, "README.en.md"), "utf8");
  const changelog = readFileSync(join(ROOT, "CHANGELOG.md"), "utf8");
  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));

  // 中文 README：汇总卡片 = 状态筛选器
  assert.ok(zh.includes("汇总卡片"), "README.md 应提到汇总卡片");
  assert.match(zh, /汇总卡片[^\n]*筛选/, "README.md 应说明汇总卡片可点击筛选");
  assert.ok(zh.includes("点击"), "README.md 应说明卡片是「点击」触发");
  assert.ok(zh.includes("再点一次"), "README.md 应说明再点一次回到全部");
  assert.ok(zh.includes("查看全部"), "README.md 应说明空筛选时的「查看全部」");

  // 英文 README：对应说法
  assert.ok(en.includes("Clickable summary cards"), "README.en.md 应提到 Clickable summary cards");
  assert.match(en, /Clickable summary cards[\s\S]*?status filter/, "README.en.md 应说明卡片即 status filter");
  assert.ok(en.includes("press it again"), "README.en.md 应说明再按一次回到全部");
  assert.ok(en.toLowerCase().includes("filter"), "README.en.md 应提到 filter");

  // CHANGELOG 的初始发布段（## [0.1.0] 段落）里要有这条改动
  const start = changelog.indexOf("## [0.1.0]");
  assert.notEqual(start, -1, "CHANGELOG 缺少 0.1.0 段落");
  const next = changelog.indexOf("## [", start + 1);
  const section = next === -1 ? changelog.slice(start) : changelog.slice(start, next);
  assert.ok(section.includes("Clickable summary cards"), "CHANGELOG 0.1.0 应记录 Clickable summary cards");
  for (const needle of ["data-filter", "aria-pressed", "filter-empty", "仅停用"]) {
    assert.ok(section.includes(needle), `CHANGELOG 0.1.0 条目缺少「${needle}」`);
  }
  assert.ok(section.includes("查看全部"), "CHANGELOG 0.1.0 应记录空筛选时的「查看全部」");

  // 版本号跟随 package.json：0.1.2 在最上，0.1.1 / 0.1.0 历史段仍在
  assert.equal(pkg.version, "0.1.2", "版本号应为 0.1.2");
  assert.match(changelog, /^## \[0\.1\.2\] - 2026-12-18$/m, "最上面的版本段应为 ## [0.1.2] - 2026-12-18");
  assert.match(changelog, /## \[0\.1\.1\] - 2026-12-18/);
  assert.match(changelog, /## \[0\.1\.0\] - 2026-12-17/);
  assert.equal(
    (changelog.match(/^## \[/gm) || []).length,
    3,
    "CHANGELOG 应有 0.1.2、0.1.1 与 0.1.0 三个版本段",
  );
});

// ============================================================
// 8. 文档一致性：结果模糊搜索 + 整体打磨
// ============================================================
test("文档一致性（模糊搜索与打磨）：两份 README 都写明模糊搜索，CHANGELOG 有搜索与打磨条目，版本号为 0.1.2", () => {
  const zh = readFileSync(join(ROOT, "README.md"), "utf8");
  const en = readFileSync(join(ROOT, "README.en.md"), "utf8");
  const changelog = readFileSync(join(ROOT, "CHANGELOG.md"), "utf8");
  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));

  // ---- 中文 README：功能特性 + 使用说明两处都写了模糊搜索 ----
  assert.ok(zh.includes("模糊搜索"), "README.md 应提到模糊搜索");
  for (const needle of ["搜索框", "子序列", "高亮", "大小写不敏感", "搜索「", "已筛选：", "Esc", "清空搜索"]) {
    assert.ok(zh.includes(needle), `README.md 缺少搜索相关说明「${needle}」`);
  }
  // 举例（子序列）与搜索范围（名称 / provider id / 模型）说明
  assert.ok(zh.includes("dsv4") && zh.includes("deepseek-v4.1-flash"), "README.md 应给出子序列匹配的例子");
  assert.ok(zh.includes("provider id"), "README.md 应说明搜索覆盖 provider id");

  // ---- 英文 README：与中文一致的说明 ----
  assert.ok(en.includes("Fuzzy search"), "README.en.md 应提到 Fuzzy search");
  for (const needle of ["search box", "subsequence", "highlight", "case-insensitive", "Esc", "provider id"]) {
    assert.ok(en.includes(needle), `README.en.md 缺少搜索相关说明「${needle}」`);
  }
  assert.ok(en.includes("dsv4") && en.includes("deepseek-v4.1-flash"), "README.en.md 应给出子序列匹配的例子");

  // ---- CHANGELOG 的 0.1.0 段落（初始发布段，历史保留）----
  const start = changelog.indexOf("## [0.1.0]");
  assert.notEqual(start, -1, "CHANGELOG 缺少 0.1.0 段落");
  const next = changelog.indexOf("## [", start + 1);
  const section = next === -1 ? changelog.slice(start) : changelog.slice(start, next);

  assert.ok(section.includes("Fuzzy search over results"), "CHANGELOG 0.1.0 应记录 Fuzzy search over results");
  for (const needle of ["#run-search", "#detail-search", "mark", "hit", "IME", "Esc", "no-rows"]) {
    assert.ok(section.includes(needle), `CHANGELOG 0.1.0 条目缺少「${needle}」`);
  }
  // 记录行的汇总徽标可点击（旧版用 .sumbadge 类描述，现在写在 Check records 条目里）
  assert.ok(section.includes("four clickable badges"), "CHANGELOG 0.1.0 应记录记录行的可点击汇总徽标");
  assert.ok(section.includes('role="status"'), "CHANGELOG 0.1.0 应记录 role=\"status\" 的无障碍打磨");
  // 整体打磨条目现在归在 Layout and themes 一节
  assert.ok(section.includes("Layout and themes"), "CHANGELOG 0.1.0 应记录整体打磨条目（Layout and themes）");
  assert.ok(section.includes("prefers-reduced-motion"), "CHANGELOG 0.1.0 应记录动效降级");

  // ---- 版本号：0.1.2 在最上，0.1.1 / 0.1.0 历史段保留 ----
  assert.equal(pkg.version, "0.1.2", "版本号应为 0.1.2");
  const versions = (changelog.match(/^## \[/gm) || []).length;
  assert.equal(versions, 3, "CHANGELOG 版本段数量应为 3（0.1.2 截图刷新 + 0.1.1 介绍精简 + 0.1.0 初始发布）");
  assert.match(changelog, /^## \[0\.1\.2\] - 2026-12-18$/m, "最上面的版本段应为 ## [0.1.2] - 2026-12-18");
  assert.ok(
    changelog.indexOf("## [0.1.2]") < changelog.indexOf("## [0.1.1]") &&
      changelog.indexOf("## [0.1.1]") < changelog.indexOf("## [0.1.0]"),
    "版本段顺序应为 0.1.2 → 0.1.1 → 0.1.0",
  );
  assert.match(changelog, /## \[0\.1\.0\] - 2026-12-17/);
  assert.match(changelog, /## \[0\.1\.1\] - 2026-12-18/);

  // ---- package.json 的 magpie.summary 中英文都提到了搜索 ----
  const summary = pkg.magpie && pkg.magpie.summary ? pkg.magpie.summary : {};
  assert.ok(String(summary.zh).includes("模糊搜索"), "package.json magpie.summary.zh 应提到模糊搜索");
  assert.ok(String(summary.en).toLowerCase().includes("fuzzy search"), "package.json magpie.summary.en 应提到 fuzzy search");
});
