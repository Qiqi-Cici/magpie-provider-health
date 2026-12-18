// 超时 / 指定模型 / 多版本兼容测试：单模型超时可调（插件选项 / 页面下拉 / POST timeoutMs）、按供应商指定模型检测（models）、
// 刷新模型与 magpie 多版本兼容加固（providers.json 对象映射、baseAPI 别名、/v1/models 畸形响应、gateway.json 版本）。
// 与 test/plugin.test.mjs（基础分类 / 选型 / 端到端）、test/features.test.mjs（自定义选择 + 检测历史）、
// test/protocols.test.mjs（多协议回退 / 批量删除）和 test/selected-models.test.mjs（逐个检测所选模型 / partial）
// 互补：这里只覆盖超时 / 指定模型 / 多版本兼容这一组契约。
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { startService, _internal } from "../lib/server.mjs";

const {
  DEFAULT_TIMEOUT_MS,
  MIN_TIMEOUT_MS,
  MAX_TIMEOUT_MS,
  parseTimeout,
  gatewayVersion,
  normalizeBaseAPI,
  modelKindOf,
  loadProviders,
  fetchModels,
  providerListPayload,
  parseCheckBody,
  LABELS,
} = _internal;

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const APP_DIR = join(ROOT, "app");
const HISTORY_FILE = "provider-health-history.json";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ============================================================
// 测试夹具与请求辅助
// ============================================================
function makeConfigDir(t, providers = []) {
  const dir = mkdtempSync(join(tmpdir(), "ph-opt-"));
  writeFileSync(join(dir, "providers.json"), JSON.stringify({ providers }));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// 直接写入任意 providers.json / plugin-providers.json 内容（用于对象映射等形态）。
function makeRawConfigDir(t, files) {
  const dir = mkdtempSync(join(tmpdir(), "ph-opt-"));
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(dir, name), typeof content === "string" ? content : JSON.stringify(content));
  }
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

async function startServiceFor(t, cfg, options = {}) {
  const service = await startService({ port: 0, configDir: cfg, log: () => {}, ...options });
  t.after(() => service.close());
  return service;
}

const jsonRes = (status, body, headers = {}) => ({ status, body, headers });
const htmlRes = (status, text) => ({ status, body: text, headers: { "content-type": "text/html; charset=utf-8" } });
// 缺省应答：404 + 「模型不存在」文案 → 属于「协议 / 模型不匹配」，会触发回退。
const modelMismatch = () => jsonRes(404, { error: { message: "no such model on this protocol" } });
const okChat = () =>
  jsonRes(200, {
    id: "mock",
    choices: [{ index: 0, message: { role: "assistant", content: "pong" }, finish_reason: "stop" }],
  });
const okEmbeddings = () => jsonRes(200, { data: [{ index: 0, embedding: [0.1, 0.2] }] });
const authFail = () => jsonRes(401, { error: { message: "Invalid API key" } });

function protocolOf(call) {
  if (call.path === "/v1/chat/completions") return "chat";
  if (call.path === "/v1/responses") return "responses";
  if (call.path === "/v1/messages") return "messages";
  if (call.path.startsWith("/v1beta/models/")) return "gemini";
  if (call.path === "/v1/embeddings") return "embeddings";
  return "";
}

// 一次探测请求对应的完整模型 id（provider/model）与协议：gemini 的模型名在路径里（/ 被编码成 %2F）。
function callInfo(call) {
  const protocol = protocolOf(call);
  let model = "";
  if (protocol === "gemini") {
    const encoded = call.path.slice("/v1beta/models/".length).replace(/:generateContent$/, "");
    model = decodeURIComponent(encoded);
  } else {
    model = call.body && typeof call.body.model === "string" ? call.body.model : "";
  }
  return { protocol, model, provider: model.split("/")[0] };
}

// handlers["provider/model"][protocol] 可以是应答对象，也可以是 (call) => 应答对象；缺省走 fallback。
function dispatchByModel(handlers, fallback = modelMismatch) {
  return (call) => {
    const info = callInfo(call);
    const entry = handlers[info.model];
    const handler = entry ? entry[info.protocol] : null;
    if (!handler) return fallback(call);
    return typeof handler === "function" ? handler(call) : handler;
  };
}

// 模拟网关：/v1/models 给出模型列表（可用 modelsRaw / modelsFail 造畸形与故障），其余路径交给 dispatch。
// delay 可以是毫秒数或 (call) => 毫秒数，用来模拟慢供应商。
function createMockGateway({ models = [], dispatch, delay = 0, modelsFail = false, modelsRaw = null } = {}) {
  const calls = [];
  const server = http.createServer((req, res) => {
    if (req.method === "GET" && req.url === "/v1/models") {
      if (modelsFail) {
        res.writeHead(500, { "content-type": "application/json" });
        return res.end(JSON.stringify({ error: { message: "models endpoint exploded" } }));
      }
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(modelsRaw != null ? modelsRaw : JSON.stringify({ object: "list", data: models }));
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
      const call = { path: req.url, headers: req.headers, body };
      calls.push(call);
      const out =
        (dispatch ? dispatch(call) : null) || jsonRes(404, { error: { message: "no route for " + req.url } });
      const send = () => {
        try {
          if (res.destroyed || res.writableEnded) return;
          res.writeHead(out.status || 200, { "content-type": "application/json", ...(out.headers || {}) });
          res.end(typeof out.body === "string" ? out.body : JSON.stringify(out.body === undefined ? {} : out.body));
        } catch {
          // 客户端已超时断开：忽略写回错误
        }
      };
      const wait = typeof delay === "function" ? delay(call) : delay || 0;
      if (wait > 0) setTimeout(send, wait);
      else send();
    });
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({
        server,
        port: server.address().port,
        calls,
        infos: () => calls.map(callInfo),
        paths: () => calls.map((c) => c.path),
        models: () => calls.map((c) => callInfo(c).model),
        close: () => new Promise((done) => server.close(done)),
      });
    });
  });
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
    // 非 JSON 响应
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

async function getProviders(base) {
  const res = await fetch(base + "api/providers");
  assert.equal(res.status, 200);
  return res.json();
}

async function waitForFinish(base, tries = 400) {
  let state = null;
  for (let i = 0; i < tries; i++) {
    await sleep(50);
    state = await getState(base);
    if (!state.running && state.finishedAt) return state;
  }
  return state;
}

// 起网关 + 配置目录 + 服务（默认不发起检测）。
async function boot(t, { providers = [], models = [], dispatch, delay = 0, modelsFail = false, modelsRaw = null, files = null, serviceOptions = {} } = {}) {
  const gateway = await createMockGateway({ models, dispatch, delay, modelsFail, modelsRaw });
  t.after(() => gateway.close());
  useGatewayAddr(t, `127.0.0.1:${gateway.port}`);
  const cfg = files ? makeRawConfigDir(t, files) : makeConfigDir(t, providers);
  const service = await startServiceFor(t, cfg, serviceOptions);
  return { gateway, cfg, service };
}

// 网关模型条目：带完整模态 / 价格（常规形态）。
const gwModel = (id, price = "0.000001") => ({
  id,
  modalities: { input: ["text"] },
  pricing: { prompt: price },
  reasoning: false,
});

// ---- 指定模型夹具 ----
// providers.json 顺序：mock-ok → mock-a → mock-b；网关 /v1/models 顺序故意打乱（mock-b 在前）。
const MF_PROVIDERS = [
  { id: "mock-ok", name: "Mock OK", off: false },
  { id: "mock-a", name: "Mock A", off: false },
  { id: "mock-b", name: "Mock B", off: false },
];
const MF_MODELS = [
  gwModel("mock-b/m1"),
  gwModel("mock-ok/chat-pro", "0.000003"),
  gwModel("mock-ok/chat-mini", "0.000002"),
  { id: "mock-ok/gpt-image-1" },
  gwModel("mock-a/m1"),
  gwModel("mock-a/m2"),
  gwModel("mock-b/m2"),
  { id: "mock-ok/text-embedding-3-small" },
];
const MF_HANDLERS = {
  "mock-b/m1": { chat: okChat() },
  "mock-b/m2": { chat: okChat() },
  "mock-ok/chat-pro": { chat: okChat() },
  "mock-ok/chat-mini": { chat: okChat() },
  "mock-a/m1": { chat: okChat() },
  "mock-a/m2": { chat: okChat() },
  "mock-ok/text-embedding-3-small": { embeddings: okEmbeddings() },
};

// ============================================================
// 1. 单元：超时与兼容相关的内部纯函数
// ============================================================
test("单元：parseTimeout 只接受 [1000, 300000] 之间的整数", () => {
  assert.equal(DEFAULT_TIMEOUT_MS, 30000);
  assert.equal(MIN_TIMEOUT_MS, 1000);
  assert.equal(MAX_TIMEOUT_MS, 300000);

  // 合法边界与常见取值
  for (const value of [1000, 5000, 15000, 30000, 60000, 90000, 300000]) {
    assert.equal(parseTimeout(value), value, `${value} 应为合法超时`);
  }
  // 越界 / 非整数 / 非数字一律非法
  for (const value of [999, 0, -1, 300001, 1.5, 1000.0001, NaN, Infinity, -Infinity, "30000", null, undefined, true, {}, []]) {
    assert.equal(parseTimeout(value), null, `${JSON.stringify(value)} 应为非法超时`);
  }
});

test("单元：normalizeBaseAPI 归一 baseAPI 别名（大小写 / 空白不敏感，未知为空串）", () => {
  const cases = [
    ["chat", "chat"],
    ["openai", "chat"],
    ["openai-compatible", "chat"],
    ["openai_compatible", "chat"],
    ["OpenAI-Compatible", "chat"],
    ["  openai  ", "chat"],
    ["responses", "responses"],
    ["openai-responses", "responses"],
    ["response", "responses"],
    ["anthropic", "messages"],
    ["Anthropic", "messages"],
    ["claude", "messages"],
    ["messages", "messages"],
    ["gemini", "gemini"],
    ["google", "gemini"],
    ["  GOOGLE ", "gemini"],
  ];
  for (const [input, expected] of cases) {
    assert.equal(normalizeBaseAPI(input), expected, `normalizeBaseAPI(${JSON.stringify(input)}) 应为 ${expected}`);
  }
  for (const input of ["", "   ", null, undefined, "weird", "openai-chat", "azure"]) {
    assert.equal(normalizeBaseAPI(input), "", `normalizeBaseAPI(${JSON.stringify(input)}) 应为空串（无偏好）`);
  }
});

test("单元：modelKindOf 先判向量再判非文本，与 targetKindOf 口径一致", () => {
  assert.equal(modelKindOf({ model: "chat-mini" }), "chat");
  assert.equal(modelKindOf({ model: "gpt-4o-mini" }), "chat");
  assert.equal(modelKindOf({ model: "deepseek-v4.1-flash" }), "chat");
  // 向量名同时命中 NON_CHAT 的 embed 词根，但必须归为 embedding
  assert.equal(modelKindOf({ model: "text-embedding-3-small" }), "embedding");
  assert.equal(modelKindOf({ model: "bge-m3" }), "embedding");
  assert.equal(modelKindOf({ model: "jina-embed-v2" }), "embedding");
  // 非文本
  assert.equal(modelKindOf({ model: "gpt-image-1" }), "nontext");
  assert.equal(modelKindOf({ model: "tts-1" }), "nontext");
  assert.equal(modelKindOf({ model: "whisper-1" }), "nontext");
  assert.equal(modelKindOf({ model: "dall-e-3" }), "nontext");
  // 没有模型名 → 非文本（targetKindOf 返回 null，页面不提供勾选）
  assert.equal(modelKindOf({ model: "" }), "nontext");
  assert.equal(modelKindOf({}), "nontext");
});

test("单元：gatewayVersion 读 gateway.json 的 version（trim，缺失 / 非字符串 / 坏 JSON → 空串）", (t) => {
  const withVersion = makeRawConfigDir(t, { "gateway.json": { version: "  0.1.4572  " } });
  assert.equal(gatewayVersion(withVersion), "0.1.4572", "version 应被 trim");

  const numeric = makeRawConfigDir(t, { "gateway.json": { version: 123 } });
  assert.equal(gatewayVersion(numeric), "", "非字符串 version 应为空串");

  const blank = makeRawConfigDir(t, { "gateway.json": { version: "   " } });
  assert.equal(gatewayVersion(blank), "", "空白 version 应为空串");

  const missingField = makeRawConfigDir(t, { "gateway.json": { addr: "127.0.0.1:3425" } });
  assert.equal(gatewayVersion(missingField), "", "没有 version 字段应为空串");

  const noFile = makeRawConfigDir(t, { "providers.json": { providers: [] } });
  assert.equal(gatewayVersion(noFile), "", "没有 gateway.json 应为空串");

  const broken = makeRawConfigDir(t, { "gateway.json": "{ not json ]] " });
  assert.equal(gatewayVersion(broken), "", "gateway.json 不是合法 JSON 应为空串");
});

test("单元：parseCheckBody 校验顺序 mode → timeoutMs → providerScope → providers → models", () => {
  // 空 / 空白 / null / {} 都按缺省处理
  for (const raw of ["", "   ", "null", "{}"]) {
    assert.deepEqual(parseCheckBody(raw), {
      ok: true,
      providers: null,
      mode: "representative",
      timeoutMs: null,
      providerScope: null,
      models: null,
    });
  }

  assert.equal(parseCheckBody(JSON.stringify({ mode: "selected" })).mode, "selected");
  assert.equal(parseCheckBody(JSON.stringify({ timeoutMs: 15000 })).timeoutMs, 15000);
  assert.deepEqual(parseCheckBody(JSON.stringify({ models: ["a/b"] })).models, ["a/b"]);
  assert.deepEqual(parseCheckBody(JSON.stringify({ models: null })).models, null, "models:null 表示不过滤");
  // providerScope 缺省 / null → null（不启用模型来源范围语义）
  assert.equal(parseCheckBody(JSON.stringify({ mode: "selected" })).providerScope, null);
  assert.equal(parseCheckBody(JSON.stringify({ providerScope: null })).providerScope, null);
  assert.equal(parseCheckBody(JSON.stringify({ providerScope: "all" })).providerScope, "all");
  assert.equal(parseCheckBody(JSON.stringify({ providerScope: "enabled" })).providerScope, "enabled");

  // mode 非法
  assert.equal(parseCheckBody(JSON.stringify({ mode: "bad" })).error, "bad_request");
  // timeoutMs 非法
  for (const timeoutMs of [0, -1, 999, 300001, 1.5, "10000", true, {}, []]) {
    assert.equal(
      parseCheckBody(JSON.stringify({ timeoutMs })).error,
      "bad_request",
      `timeoutMs=${JSON.stringify(timeoutMs)} 应报 bad_request`,
    );
  }
  // providers / models 非法
  assert.equal(parseCheckBody(JSON.stringify({ providers: [] })).error, "empty_selection");
  assert.equal(parseCheckBody(JSON.stringify({ providers: "a" })).error, "bad_request");
  assert.equal(parseCheckBody(JSON.stringify({ providers: [1] })).error, "bad_request");
  assert.equal(parseCheckBody(JSON.stringify({ models: [] })).error, "empty_selection");
  assert.equal(parseCheckBody(JSON.stringify({ models: "a/b" })).error, "bad_request");
  assert.equal(parseCheckBody(JSON.stringify({ models: ["a/b", 2] })).error, "bad_request");

  // 校验顺序：mode 最先
  assert.equal(parseCheckBody(JSON.stringify({ mode: "bad", timeoutMs: 1, providers: [], models: [] })).error, "bad_request");
  // 其次 timeoutMs（在 providers 的空选择之前）
  assert.equal(parseCheckBody(JSON.stringify({ timeoutMs: 1, providers: [], models: [] })).error, "bad_request");
  // 再 providers，最后 models
  assert.equal(parseCheckBody(JSON.stringify({ providers: [], models: [] })).error, "empty_selection");
  assert.match(parseCheckBody(JSON.stringify({ providers: [], models: [] })).message, /供应商/);
  assert.match(parseCheckBody(JSON.stringify({ models: [] })).message, /模型/);
});

test("单元：fetchModels / providerListPayload 直接调用（正常 / 故障 / 畸形 / 无网关）", async (t) => {
  const { gateway, cfg } = await boot(t, { providers: MF_PROVIDERS, models: MF_MODELS });
  const base = `http://127.0.0.1:${gateway.port}`;

  const by = await fetchModels(base);
  assert.deepEqual([...by.keys()], ["mock-b", "mock-ok", "mock-a"], "应按网关 /v1/models 顺序分组");
  assert.deepEqual(
    by.get("mock-ok").map((m) => m.model),
    ["chat-pro", "chat-mini", "gpt-image-1", "text-embedding-3-small"],
    "组内保持网关顺序",
  );

  const payload = await providerListPayload(cfg, 60000);
  assert.equal(payload.defaultTimeoutMs, 60000, "第二个参数应作为 defaultTimeoutMs 回显");
  assert.equal(payload.magpieVersion, "", "没有 gateway.json 时为空串");
  assert.deepEqual(
    payload.providers.map((p) => p.id),
    ["mock-ok", "mock-a", "mock-b"],
    "顺序应与 providers.json 一致",
  );

  // 畸形响应：{} / data 非数组 / 非 JSON（HTML）
  for (const raw of ["{}", JSON.stringify({ data: "x" }), "<html>oops</html>"]) {
    const bad = await createMockGateway({ modelsRaw: raw });
    t.after(() => bad.close());
    await assert.rejects(
      () => fetchModels(`http://127.0.0.1:${bad.port}`),
      /GET \/v1\/models 返回格式无法识别（可能 magpie 版本不兼容）/,
      `响应 ${raw} 应抛出格式无法识别的错误`,
    );
  }

  // HTTP 错误
  const failing = await createMockGateway({ modelsFail: true });
  t.after(() => failing.close());
  await assert.rejects(() => fetchModels(`http://127.0.0.1:${failing.port}`), /HTTP 500/);

  // 网关不可达：providerListPayload 降级为 models: [] / modelCount: null，不抛错
  const probe = http.createServer();
  await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const deadPort = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  const previous = process.env.MAGPIE_ADDR;
  process.env.MAGPIE_ADDR = `127.0.0.1:${deadPort}`;
  t.after(() => {
    if (previous === undefined) delete process.env.MAGPIE_ADDR;
    else process.env.MAGPIE_ADDR = previous;
  });
  const degraded = await providerListPayload(cfg, 30000);
  for (const p of degraded.providers) {
    assert.equal(p.modelCount, null, "网关不可达时 modelCount 应为 null");
    assert.deepEqual(p.models, [], "网关不可达时 models 应为空数组");
  }
});

// ============================================================
// 2. 超时设置：插件选项 / 页面 / POST /api/check
// ============================================================
test("超时：startService({ timeoutMs }) 成为服务默认（/api/providers 与 202 / state / 历史一致）", async (t) => {
  const { service } = await boot(t, {
    providers: MF_PROVIDERS,
    models: MF_MODELS,
    dispatch: dispatchByModel(MF_HANDLERS),
    serviceOptions: { timeoutMs: 60000 },
  });

  const providers = await getProviders(service.url);
  assert.equal(providers.defaultTimeoutMs, 60000, "插件选项 timeoutMs 应成为 defaultTimeoutMs");

  const started = await postCheck(service.url, { providers: ["mock-a"] });
  assert.equal(started.status, 202);
  assert.equal(started.body.timeoutMs, 60000, "202 body 应回显本次使用的超时");

  const state = await waitForFinish(service.url);
  assert.equal(state.error, "");
  assert.equal(state.timeoutMs, 60000, "state.timeoutMs 应为本次实际使用的超时");

  const list = await getHistory(service.url);
  assert.equal(list.items.length, 1);
  assert.equal(list.items[0].timeoutMs, 60000, "历史摘要应带 timeoutMs");

  const record = await getRecord(service.url, list.items[0].id);
  assert.equal(record.timeoutMs, 60000, "历史详情应带 timeoutMs");
});

test("超时：startService 缺省 / 非法 timeoutMs 一律回落到 30000", async (t) => {
  const gateway = await createMockGateway({ models: MF_MODELS, dispatch: dispatchByModel(MF_HANDLERS) });
  t.after(() => gateway.close());
  useGatewayAddr(t, `127.0.0.1:${gateway.port}`);

  for (const timeoutMs of [undefined, 500, 0, 999, 300001, 1.5, "abc", "30000", null, true]) {
    const cfg = makeConfigDir(t, MF_PROVIDERS);
    const service = await startService({ port: 0, configDir: cfg, log: () => {}, timeoutMs });
    try {
      const providers = await getProviders(service.url);
      assert.equal(
        providers.defaultTimeoutMs,
        30000,
        `timeoutMs=${JSON.stringify(timeoutMs)} 应回落到 30000`,
      );
      const started = await postCheck(service.url, { providers: ["mock-a"] });
      assert.equal(started.body.timeoutMs, 30000, `timeoutMs=${JSON.stringify(timeoutMs)} 的 202 应为 30000`);
    } finally {
      await service.close();
    }
  }
});

test("超时：POST timeoutMs 合法值生效，非法值 400 bad_request 且不启动", async (t) => {
  const { service } = await boot(t, {
    providers: MF_PROVIDERS,
    models: MF_MODELS,
    dispatch: dispatchByModel(MF_HANDLERS),
  });

  // ---- 合法值 ----
  const started = await postCheck(service.url, { providers: ["mock-a"], timeoutMs: 15000 });
  assert.equal(started.status, 202);
  assert.equal(started.body.timeoutMs, 15000);
  let state = await waitForFinish(service.url);
  assert.equal(state.timeoutMs, 15000, "state.timeoutMs 应记下请求里的超时");
  let list = await getHistory(service.url);
  assert.equal(list.items[0].timeoutMs, 15000, "历史摘要应带本次超时");

  // 边界值：1000 与 300000 都合法
  for (const timeoutMs of [1000, 300000]) {
    const res = await postCheck(service.url, { providers: ["mock-a"], timeoutMs });
    assert.equal(res.status, 202, `timeoutMs=${timeoutMs} 应被接受`);
    assert.equal(res.body.timeoutMs, timeoutMs);
    state = await waitForFinish(service.url);
    assert.equal(state.timeoutMs, timeoutMs);
  }

  // 下一次不带 timeoutMs → 回到服务默认 30000
  const back = await postCheck(service.url, { providers: ["mock-a"] });
  assert.equal(back.body.timeoutMs, 30000);
  state = await waitForFinish(service.url);
  assert.equal(state.timeoutMs, 30000, "请求未带 timeoutMs 时应使用服务默认");
  assert.equal(state.results[0].status, "ok");

  // ---- 非法值：400 且不启动检测 ----
  const before = await getState(service.url);
  for (const timeoutMs of [0, -1, 999, 300001, 1.5, "10000", true, {}, [], "abc"]) {
    const res = await postCheck(service.url, { timeoutMs });
    assert.equal(res.status, 400, `timeoutMs=${JSON.stringify(timeoutMs)} 应返回 400`);
    assert.equal(res.body.error, "bad_request", `timeoutMs=${JSON.stringify(timeoutMs)} 的错误码应为 bad_request`);
    assert.equal(typeof res.body.message, "string");
    const current = await getState(service.url);
    assert.equal(current.running, false, `timeoutMs=${JSON.stringify(timeoutMs)} 不应启动检测`);
    assert.equal(current.timeoutMs, before.timeoutMs, "非法 timeoutMs 不应改动 state.timeoutMs");
    assert.equal(current.results.length, before.results.length, "非法 timeoutMs 不应产生新结果");
  }
  list = await getHistory(service.url);
  assert.equal(list.items.length, 4, "只有 4 次合法检测进了历史（非法请求一条都不记）");
});

test("超时与其它校验共存：mode → timeoutMs → providers → models 的顺序", async (t) => {
  const { service } = await boot(t, {
    providers: MF_PROVIDERS,
    models: MF_MODELS,
    dispatch: dispatchByModel(MF_HANDLERS),
  });

  // mode 最先：同时非法时仍报 mode 的 bad_request
  let res = await postCheck(service.url, { mode: "bad", timeoutMs: 0 });
  assert.equal(res.status, 400);
  assert.equal(res.body.error, "bad_request");
  assert.match(res.body.message, /mode/);

  // timeoutMs 在 providers 之前
  res = await postCheck(service.url, { timeoutMs: 0, providers: [] });
  assert.equal(res.status, 400);
  assert.equal(res.body.error, "bad_request");
  assert.match(res.body.message, /timeoutMs/);

  // timeoutMs 合法时，providers 的空选择照旧生效
  res = await postCheck(service.url, { timeoutMs: 1000, providers: [] });
  assert.equal(res.status, 400);
  assert.equal(res.body.error, "empty_selection");

  // models 的空选择
  res = await postCheck(service.url, { timeoutMs: 1000, models: [] });
  assert.equal(res.status, 400);
  assert.equal(res.body.error, "empty_selection");
  assert.match(res.body.message, /模型/);

  // models 不属于所选 providers → invalid_selection
  res = await postCheck(service.url, { timeoutMs: 1000, providers: ["mock-a"], models: ["mock-b/m1"] });
  assert.equal(res.status, 400);
  assert.equal(res.body.error, "invalid_selection");

  // 全程未启动
  const state = await getState(service.url);
  assert.equal(state.running, false);
  assert.equal(state.results.length, 0);
  assert.equal(state.timeoutMs, null, "校验失败的请求不应写入 state.timeoutMs");
  assert.equal(state.modelFilter, null);
  assert.deepEqual(await getHistory(service.url), { items: [] });
});

test("超时真实行为：网关延迟 1200ms 时 timeoutMs=1000 判 timeout（detail 含「超过 1 秒」），timeoutMs=5000 则可用", async (t) => {
  const { gateway, service } = await boot(t, {
    providers: [{ id: "slow", name: "Slow Provider", off: false }],
    models: [gwModel("slow/m1")],
    dispatch: dispatchByModel({ "slow/m1": { chat: okChat() } }),
    delay: 1200,
  });

  // ---- timeoutMs=1000：延迟 1200ms 的应答来不及回来 ----
  let started = await postCheck(service.url, { providers: ["slow"], timeoutMs: 1000 });
  assert.equal(started.status, 202);
  assert.equal(started.body.timeoutMs, 1000);

  let state = await waitForFinish(service.url);
  assert.equal(state.error, "");
  assert.equal(state.timeoutMs, 1000);
  assert.equal(state.results.length, 1);
  assert.equal(state.results[0].status, "timeout", "超过 timeoutMs 应判为 timeout");
  assert.equal(state.results[0].label, LABELS.timeout);
  assert.match(state.results[0].detail, /超过 1 秒/, "detail 应写明超过 1 秒：" + state.results[0].detail);
  assert.equal(state.results[0].attempts.length, 1, "超时是供应商级问题，不应触发协议回退");
  assert.equal(state.results[0].attempts[0].protocol, "chat");

  // ---- timeoutMs=5000：同一个延迟下可以正常拿到结果 ----
  started = await postCheck(service.url, { providers: ["slow"], timeoutMs: 5000 });
  assert.equal(started.status, 202);
  assert.equal(started.body.timeoutMs, 5000);

  state = await waitForFinish(service.url);
  assert.equal(state.error, "");
  assert.equal(state.results[0].status, "ok", "放宽超时后同一个供应商应可用");
  assert.equal(state.results[0].detail, "pong");
  assert.ok(state.results[0].latencyMs >= 1000, "延迟应真实反映网关的 1200ms");
  assert.equal(gateway.models().every((m) => m === "slow/m1"), true);
});

// ============================================================
// 3. 指定模型检测
// ============================================================
test("指定模型：只探测指定模型，state / 202 / 结果 / 网关请求都对得上", async (t) => {
  const { gateway, service } = await boot(t, {
    providers: MF_PROVIDERS,
    models: MF_MODELS,
    dispatch: dispatchByModel(MF_HANDLERS),
  });

  const started = await postCheck(service.url, { models: ["mock-ok/chat-mini"] });
  assert.equal(started.status, 202);
  assert.deepEqual(started.body, {
    started: true,
    selected: ["mock-ok"],
    mode: "selected",
    models: ["mock-ok/chat-mini"],
    providerScope: null,
    timeoutMs: 30000,
  });

  const state = await waitForFinish(service.url);
  assert.equal(state.error, "");
  assert.deepEqual(state.modelFilter, ["mock-ok/chat-mini"], "state.modelFilter 应记下命中键");
  assert.equal(state.mode, "selected", "指定模型时有效 mode 强制为 selected");
  assert.deepEqual(state.selected, ["mock-ok"], "selected 应收敛为命中模型所属供应商");
  assert.deepEqual(
    state.results.map((r) => r.id),
    ["mock-ok"],
    "结果只应含有命中模型的供应商",
  );
  assert.equal(state.total, 1);
  assert.equal(state.done, 1);
  assert.equal(state.modelTotal, 1, "只有一个模型待探测");
  assert.equal(state.modelDone, 1);

  const row = state.results[0];
  assert.equal(row.status, "ok");
  assert.equal(row.totalModels, 1);
  assert.equal(row.okModels, 1);
  assert.equal(row.model, "chat-mini", "单模型时供应商行镜像该模型");
  assert.deepEqual(row.models.map((m) => m.model), ["chat-mini"]);

  // 网关只收到这一个模型的请求
  assert.deepEqual(gateway.models(), ["mock-ok/chat-mini"], "只应探测指定的模型");
  assert.deepEqual(gateway.paths(), ["/v1/chat/completions"]);
});

test("指定模型：命中键按 providers.json 供应商序 + 网关模型序排列并去重（不是请求序）", async (t) => {
  const { gateway, service } = await boot(t, {
    providers: MF_PROVIDERS,
    models: MF_MODELS,
    dispatch: dispatchByModel(MF_HANDLERS),
  });

  // 请求顺序故意打乱、带重复
  const started = await postCheck(service.url, {
    models: ["mock-b/m2", "mock-a/m1", "mock-a/m1", "mock-b/m1", "mock-b/m2"],
  });
  assert.equal(started.status, 202);
  assert.deepEqual(
    started.body.models,
    ["mock-a/m1", "mock-b/m1", "mock-b/m2"],
    "顺序应为 providers.json 供应商序（mock-a → mock-b）+ 网关模型序（m1 → m2），重复去掉",
  );
  assert.deepEqual(started.body.selected, ["mock-a", "mock-b"]);
  assert.equal(started.body.mode, "selected");

  const state = await waitForFinish(service.url);
  assert.equal(state.error, "");
  assert.deepEqual(state.modelFilter, ["mock-a/m1", "mock-b/m1", "mock-b/m2"]);
  assert.deepEqual(state.selected, ["mock-a", "mock-b"]);
  assert.deepEqual(state.results.map((r) => r.id), ["mock-a", "mock-b"]);
  assert.equal(state.total, 2);
  assert.equal(state.modelTotal, 3, "三个命中模型 → 三个探测任务");
  assert.equal(state.modelDone, 3);

  const byId = Object.fromEntries(state.results.map((r) => [r.id, r]));
  assert.equal(byId["mock-a"].okModels, 1);
  assert.equal(byId["mock-a"].totalModels, 1);
  assert.equal(byId["mock-b"].status, "ok");
  assert.equal(byId["mock-b"].okModels, 2);
  assert.equal(byId["mock-b"].totalModels, 2);
  assert.deepEqual(byId["mock-b"].models.map((m) => m.model), ["m1", "m2"], "模型顺序跟随网关");

  assert.deepEqual([...gateway.models()].sort(), ["mock-a/m1", "mock-b/m1", "mock-b/m2"]);
  assert.equal(gateway.calls.length, 3, "每个命中模型只探一次（去重生效）");
});

test("指定模型与 providers 子集求交集；全不属于所选供应商 → 400 invalid_selection", async (t) => {
  const { gateway, service } = await boot(t, {
    providers: MF_PROVIDERS,
    models: MF_MODELS,
    dispatch: dispatchByModel(MF_HANDLERS),
  });

  const started = await postCheck(service.url, {
    providers: ["mock-a"],
    models: ["mock-a/m1", "mock-b/m1"],
  });
  assert.equal(started.status, 202);
  assert.deepEqual(started.body.models, ["mock-a/m1"], "mock-b 的模型应被忽略");
  assert.deepEqual(started.body.selected, ["mock-a"]);
  assert.equal(started.body.mode, "selected");

  const state = await waitForFinish(service.url);
  assert.equal(state.error, "");
  assert.deepEqual(state.modelFilter, ["mock-a/m1"]);
  assert.deepEqual(state.selected, ["mock-a"]);
  assert.deepEqual(state.results.map((r) => r.id), ["mock-a"]);
  assert.deepEqual(gateway.models(), ["mock-a/m1"], "被忽略的供应商模型不应被请求");

  // 所选模型全不属于所选供应商 → 400，不启动
  const rejected = await postCheck(service.url, { providers: ["mock-a"], models: ["mock-b/m1", "mock-b/m2"] });
  assert.equal(rejected.status, 400);
  assert.equal(rejected.body.error, "invalid_selection");
  assert.equal(typeof rejected.body.message, "string");
  const after = await getState(service.url);
  assert.equal(after.running, false, "invalid_selection 不应启动检测");
  assert.deepEqual(after.modelFilter, ["mock-a/m1"], "state 保持上一次检测的 modelFilter");
});

test("指定模型校验：全未知键 / 空数组 / 非数组 / 含非字符串，全部 400 且不启动", async (t) => {
  const { gateway, service } = await boot(t, {
    providers: MF_PROVIDERS,
    models: MF_MODELS,
    dispatch: dispatchByModel(MF_HANDLERS),
  });

  const cases = [
    [{ models: ["mock-ok/nope"] }, "invalid_selection"],
    [{ models: ["no-such-provider/m1", "mock-ok/nope"] }, "invalid_selection"],
    [{ models: ["mock-ok"] }, "invalid_selection", "缺 / 的键不算命中"],
    [{ models: [] }, "empty_selection"],
    [{ models: "mock-ok/chat-mini" }, "bad_request"],
    [{ models: { a: 1 } }, "bad_request"],
    [{ models: [1] }, "bad_request"],
    [{ models: ["mock-ok/chat-mini", 2] }, "bad_request"],
    [{ models: [null] }, "bad_request"],
    [{ providers: ["mock-ok"], models: [] }, "empty_selection"],
  ];

  for (const [body, expected, note] of cases) {
    const res = await postCheck(service.url, body);
    assert.equal(res.status, 400, `${JSON.stringify(body)} 应返回 400${note ? "（" + note + "）" : ""}`);
    assert.equal(res.body.error, expected, `${JSON.stringify(body)} 的错误码应为 ${expected}`);
    assert.equal(typeof res.body.message, "string");
    const state = await getState(service.url);
    assert.equal(state.running, false, `${JSON.stringify(body)} 不应启动检测`);
    assert.equal(state.results.length, 0);
    assert.equal(state.modelFilter, null, "校验失败不应写入 state.modelFilter");
  }
  assert.deepEqual(gateway.calls, [], "校验失败不应发出任何探测请求");
  assert.deepEqual(await getHistory(service.url), { items: [] }, "校验失败不应产生历史");
});

test("指定模型 + mode:representative → 有效 mode 强制 selected（202 / state / 历史一致）", async (t) => {
  const { service } = await boot(t, {
    providers: MF_PROVIDERS,
    models: MF_MODELS,
    dispatch: dispatchByModel(MF_HANDLERS),
  });

  const started = await postCheck(service.url, { mode: "representative", models: ["mock-a/m1"] });
  assert.equal(started.status, 202);
  assert.equal(started.body.mode, "selected", "202 body 的 mode 应为 selected");
  assert.deepEqual(started.body.models, ["mock-a/m1"]);

  const state = await waitForFinish(service.url);
  assert.equal(state.mode, "selected", "state.mode 应为 selected");
  assert.deepEqual(state.modelFilter, ["mock-a/m1"]);
  assert.equal(state.modelTotal, 1, "代表模型模式不会生效：只探指定的 1 个模型");
  assert.deepEqual(state.results[0].models.map((m) => m.model), ["m1"]);

  const list = await getHistory(service.url);
  assert.equal(list.items[0].mode, "selected", "历史摘要的 mode 应为 selected");
  assert.deepEqual(list.items[0].modelFilter, ["mock-a/m1"]);
  const record = await getRecord(service.url, list.items[0].id);
  assert.equal(record.mode, "selected", "历史详情的 mode 应为 selected");
});

test("指定非文本模型：不发请求，全为非文本的供应商记 nontext 且仍在结果里", async (t) => {
  const { gateway, service } = await boot(t, {
    providers: MF_PROVIDERS,
    models: MF_MODELS,
    dispatch: dispatchByModel(MF_HANDLERS),
  });

  // 只指定生图模型：零探测请求，供应商结果为 nontext
  let started = await postCheck(service.url, { models: ["mock-ok/gpt-image-1"] });
  assert.equal(started.status, 202);
  assert.deepEqual(started.body.models, ["mock-ok/gpt-image-1"]);
  assert.deepEqual(started.body.selected, ["mock-ok"]);

  let state = await waitForFinish(service.url);
  assert.equal(state.error, "");
  assert.equal(state.modelTotal, 0, "非文本模型不进入探测队列");
  assert.equal(state.modelDone, 0);
  assert.equal(state.total, 1, "供应商仍应出现在结果里");
  assert.equal(state.done, 1, "nontext 供应商立即算完成");
  assert.equal(state.results.length, 1);
  assert.equal(state.results[0].id, "mock-ok");
  assert.equal(state.results[0].status, "nontext");
  assert.equal(state.results[0].label, LABELS.nontext);
  assert.deepEqual(state.results[0].models, [], "非文本模型不进 models[]");
  assert.equal(state.results[0].totalModels, 0);
  assert.equal(state.results[0].okModels, 0);
  assert.deepEqual(gateway.calls, [], "非文本模型不应产生任何探测请求");

  // 同时指定非文本与聊天模型：只探聊天模型，totalModels 不含非文本
  started = await postCheck(service.url, { models: ["mock-ok/gpt-image-1", "mock-ok/chat-mini"] });
  assert.equal(started.status, 202);
  assert.deepEqual(started.body.models, ["mock-ok/chat-mini", "mock-ok/gpt-image-1"], "命中键仍按网关顺序列出");

  state = await waitForFinish(service.url);
  assert.equal(state.modelTotal, 1, "只有聊天模型进入探测队列");
  assert.equal(state.results[0].status, "ok");
  assert.equal(state.results[0].totalModels, 1, "totalModels 不含非文本模型");
  assert.equal(state.results[0].okModels, 1);
  assert.deepEqual(state.results[0].models.map((m) => m.model), ["chat-mini"]);
  assert.deepEqual(gateway.models(), ["mock-ok/chat-mini"], "只应探测聊天模型");
});

test("指定模型：命中模型鉴权失败按 auth 归类且不触发协议回退", async (t) => {
  const { gateway, service } = await boot(t, {
    providers: [{ id: "p-auth", name: "Auth Provider", off: false }],
    models: [gwModel("p-auth/m1")],
    dispatch: dispatchByModel({ "p-auth/m1": { chat: authFail() } }),
  });

  const started = await postCheck(service.url, { models: ["p-auth/m1"] });
  assert.equal(started.status, 202);
  const state = await waitForFinish(service.url);
  assert.equal(state.error, "");
  assert.equal(state.results[0].status, "auth", "鉴权失败属于供应商级问题，直接定论");
  assert.equal(state.results[0].attempts.length, 1, "auth 不应触发协议回退");
  assert.equal(state.results[0].detail, "Invalid API key");
  assert.deepEqual(gateway.paths(), ["/v1/chat/completions"], "只应尝试 chat 一种协议");
});

test("指定向量模型：走 /v1/embeddings 且结果正确", async (t) => {
  const { gateway, service } = await boot(t, {
    providers: MF_PROVIDERS,
    models: MF_MODELS,
    dispatch: dispatchByModel(MF_HANDLERS),
  });

  const started = await postCheck(service.url, { models: ["mock-ok/text-embedding-3-small"] });
  assert.equal(started.status, 202);
  assert.deepEqual(started.body.models, ["mock-ok/text-embedding-3-small"]);

  const state = await waitForFinish(service.url);
  assert.equal(state.error, "");
  assert.equal(state.results[0].status, "ok");
  assert.equal(state.results[0].protocol, "embeddings", "向量模型应命中 embeddings 协议");
  assert.equal(state.results[0].models[0].protocol, "embeddings");
  assert.equal(state.results[0].models[0].model, "text-embedding-3-small");
  assert.match(state.results[0].detail, /embedding/);
  assert.deepEqual(gateway.paths(), ["/v1/embeddings"], "只应走 /v1/embeddings");
  assert.deepEqual(gateway.models(), ["mock-ok/text-embedding-3-small"]);
});

test("指定模型 + /v1/models 不可达：照常 202，runCheck 写 state.error 且不记历史", async (t) => {
  const { service } = await boot(t, {
    providers: MF_PROVIDERS,
    models: MF_MODELS,
    dispatch: dispatchByModel(MF_HANDLERS),
    modelsFail: true,
  });

  const started = await postCheck(service.url, { models: ["mock-ok/chat-mini"] });
  assert.equal(started.status, 202, "读不到网关模型列表时不应拦下请求");
  assert.equal(started.body.models, null, "无法对齐网关模型列表时 modelFilter 为空");

  const state = await waitForFinish(service.url);
  assert.equal(state.running, false);
  assert.notEqual(state.error, "", "runCheck 应把读取模型列表失败写进 state.error");
  assert.match(state.error, /无法读取网关模型列表/);
  assert.equal(state.results.length, 0);
  assert.deepEqual(await getHistory(service.url), { items: [] }, "没有结果的运行不进历史");

  // /api/providers 仍 200，降级为 models: [] / modelCount: null
  const providers = await getProviders(service.url);
  for (const p of providers.providers) {
    assert.equal(p.modelCount, null);
    assert.deepEqual(p.models, []);
  }
});

test("指定模型 + /v1/models 畸形：state.error 含「格式无法识别」，/api/providers 降级", async (t) => {
  for (const raw of ["{}", JSON.stringify({ data: "x" }), "<html>not an api</html>"]) {
    const { service } = await boot(t, {
      providers: MF_PROVIDERS,
      models: MF_MODELS,
      dispatch: dispatchByModel(MF_HANDLERS),
      modelsRaw: raw,
    });

    const started = await postCheck(service.url, { models: ["mock-ok/chat-mini"] });
    assert.equal(started.status, 202, `响应 ${raw} 时仍应 202 启动`);

    const state = await waitForFinish(service.url);
    assert.notEqual(state.error, "", `响应 ${raw} 时 state.error 应有内容`);
    assert.ok(
      state.error.includes("格式无法识别"),
      `响应 ${raw} 时 state.error 应含「格式无法识别」，实际：${state.error}`,
    );
    assert.equal(state.results.length, 0);
    assert.deepEqual(await getHistory(service.url), { items: [] });

    const providers = await getProviders(service.url);
    assert.equal(providers.providers.length, MF_PROVIDERS.length, "供应商列表本身不受影响");
    for (const p of providers.providers) {
      assert.equal(p.modelCount, null, "畸形响应时 modelCount 应为 null");
      assert.deepEqual(p.models, [], "畸形响应时 models 应为空数组");
    }
  }
});

test("指定模型的历史：记录带 modelFilter / timeoutMs，摘要不含 results / attempts / 嵌套 models，旧记录规整为 null", async (t) => {
  const { service, cfg } = await boot(t, {
    providers: MF_PROVIDERS,
    models: MF_MODELS,
    dispatch: dispatchByModel(MF_HANDLERS),
  });

  const started = await postCheck(service.url, { models: ["mock-a/m1", "mock-a/m2"], timeoutMs: 15000 });
  assert.equal(started.status, 202);
  const state = await waitForFinish(service.url);
  assert.equal(state.results.length, 1);

  const list = await getHistory(service.url);
  assert.equal(list.items.length, 1);
  const item = list.items[0];
  assert.deepEqual(Object.keys(item).sort(), [
    "error",
    "finishedAt",
    "gateway",
    "id",
    "mode",
    "modelFilter",
    "providerScope",
    "scope",
    "selected",
    "startedAt",
    "summary",
    "timeoutMs",
    "total",
  ]);
  assert.equal(item.providerScope, null, "未传 providerScope 时摘要里应为 null");
  assert.deepEqual(item.modelFilter, ["mock-a/m1", "mock-a/m2"]);
  assert.equal(item.timeoutMs, 15000);
  assert.equal(item.mode, "selected");
  assert.equal(item.scope, "selected");
  assert.deepEqual(item.selected, ["mock-a"]);
  assert.equal(item.total, 1);
  assert.deepEqual(item.summary, { ok: 1, partial: 0, bad: 0, idle: 0 });
  const summaryText = JSON.stringify(item);
  for (const needle of ["results", "attempts", "models"]) {
    assert.equal(summaryText.includes(needle), false, `摘要里不应出现「${needle}」`);
  }

  const record = await getRecord(service.url, item.id);
  assert.deepEqual(record.modelFilter, ["mock-a/m1", "mock-a/m2"]);
  assert.equal(record.timeoutMs, 15000);
  assert.deepEqual(record.results.map((r) => r.id), ["mock-a"], "详情 results 只含命中供应商");
  assert.deepEqual(record.results[0].models.map((m) => m.model), ["m1", "m2"]);

  // ---- 旧记录（无 modelFilter / timeoutMs）与非法字段规整 ----
  writeFileSync(
    join(cfg, HISTORY_FILE),
    JSON.stringify({
      version: 1,
      records: [
        { id: "legacy-1", scope: "all", results: [{ id: "p", status: "ok" }] },
        {
          id: "bad-fields",
          scope: "all",
          timeoutMs: 999,
          modelFilter: "mock-a/m1",
          results: [{ id: "p", status: "ok" }],
        },
        {
          id: "kept-fields",
          scope: "selected",
          selected: ["mock-a"],
          mode: "selected",
          timeoutMs: 60000,
          modelFilter: ["mock-a/m1", 2],
          results: [{ id: "mock-a", status: "ok" }],
        },
      ],
    }),
    "utf8",
  );
  const service2 = await startServiceFor(t, cfg);
  const list2 = await getHistory(service2.url);
  const byId = Object.fromEntries(list2.items.map((i) => [i.id, i]));

  assert.equal(byId["legacy-1"].timeoutMs, null, "旧记录的 timeoutMs 应为 null");
  assert.equal(byId["legacy-1"].modelFilter, null, "旧记录的 modelFilter 应为 null");
  assert.equal(byId["bad-fields"].timeoutMs, null, "越界 timeoutMs 应规整为 null");
  assert.equal(byId["bad-fields"].modelFilter, null, "非数组 modelFilter 应规整为 null");
  assert.equal(byId["kept-fields"].timeoutMs, 60000, "合法 timeoutMs 应保留");
  assert.deepEqual(byId["kept-fields"].modelFilter, ["mock-a/m1"], "modelFilter 里的非字符串应被过滤");

  const legacyDetail = await getRecord(service2.url, "legacy-1");
  assert.equal(legacyDetail.timeoutMs, null);
  assert.equal(legacyDetail.modelFilter, null);
});

// ============================================================
// 4. /api/providers：models[].kind / defaultTimeoutMs / magpieVersion
// ============================================================
test("/api/providers：models[].kind 分类、网关顺序、defaultTimeoutMs、magpieVersion 与不泄露密钥", async (t) => {
  const providers = [
    { id: "mock-ok", name: "Mock OK", off: false, apiKey: "sk-secret-ok", baseAPI: "openai-responses" },
    { id: "mock-a", name: "Mock A", off: false, apiKey: "sk-secret-a" },
    { id: "mock-none", name: "Mock None", off: false, baseURL: "https://secret.example" },
    { id: "mock-off", name: "Mock Off", off: true },
  ];
  const models = [...MF_MODELS, { id: "mock-off/tts-1" }, { id: "mock-off/image-1" }];

  const { service, cfg } = await boot(t, {
    providers,
    models,
    dispatch: dispatchByModel(MF_HANDLERS),
    serviceOptions: { timeoutMs: 45000 },
  });
  // 服务启动后再写入 gateway.json：GET /api/providers 与 GET /api/state 都应现读版本号
  writeFileSync(join(cfg, "gateway.json"), JSON.stringify({ version: " 0.1.4572 " }), "utf8");

  const body = await getProviders(service.url);
  assert.deepEqual(Object.keys(body).sort(), ["defaultTimeoutMs", "magpieVersion", "providers"]);
  assert.equal(body.defaultTimeoutMs, 45000, "defaultTimeoutMs 应回显插件选项");
  assert.equal(body.magpieVersion, "0.1.4572", "magpieVersion 应来自 gateway.json 并 trim");
  assert.equal((await getState(service.url)).magpieVersion, "0.1.4572", "GET /api/state 应刷新 magpieVersion");

  assert.deepEqual(
    body.providers.map((p) => p.id),
    ["mock-ok", "mock-a", "mock-none", "mock-off"],
    "顺序应与 providers.json 一致",
  );
  const byId = Object.fromEntries(body.providers.map((p) => [p.id, p]));

  // mock-ok：网关顺序 + kind 分类（chat / nontext / embedding）
  assert.deepEqual(byId["mock-ok"].models, [
    { id: "mock-ok/chat-pro", kind: "chat" },
    { id: "mock-ok/chat-mini", kind: "chat" },
    { id: "mock-ok/gpt-image-1", kind: "nontext" },
    { id: "mock-ok/text-embedding-3-small", kind: "embedding" },
  ]);
  assert.equal(byId["mock-ok"].modelCount, 4);
  assert.deepEqual(byId["mock-a"].models, [
    { id: "mock-a/m1", kind: "chat" },
    { id: "mock-a/m2", kind: "chat" },
  ]);
  assert.equal(byId["mock-a"].modelCount, 2);

  // 网关正常但没有该供应商的模型 → models: [] / modelCount: 0
  assert.deepEqual(byId["mock-none"].models, []);
  assert.equal(byId["mock-none"].modelCount, 0);

  // 停用供应商在网关里仍可能列着模型，照实列出
  assert.deepEqual(byId["mock-off"].models, [
    { id: "mock-off/tts-1", kind: "nontext" },
    { id: "mock-off/image-1", kind: "nontext" },
  ]);
  assert.equal(byId["mock-off"].modelCount, 2);
  assert.equal(byId["mock-off"].off, true);

  for (const p of body.providers) {
    assert.deepEqual(Object.keys(p).sort(), ["id", "modelCount", "models", "name", "off"], "字段白名单被破坏");
    for (const m of p.models) {
      assert.deepEqual(Object.keys(m).sort(), ["id", "kind"], "models[] 元素只应有 id / kind");
      assert.ok(["chat", "embedding", "nontext"].includes(m.kind), "kind 只能是 chat / embedding / nontext");
    }
  }

  // 不泄露 baseAPI / 密钥 / baseURL
  const text = JSON.stringify(body);
  for (const needle of ["sk-secret", "secret.example", "baseAPI", "openai-responses", "apiKey", "baseUrl"]) {
    assert.equal(text.includes(needle), false, `响应里不应出现「${needle}」`);
  }
});

test("magpieVersion：缺失 / 非字符串 / 坏 JSON 都返回空串；检测启动时也会刷新 state.magpieVersion", async (t) => {
  const { service, cfg } = await boot(t, {
    providers: MF_PROVIDERS,
    models: MF_MODELS,
    dispatch: dispatchByModel(MF_HANDLERS),
  });

  // 启动时没有 gateway.json → 空串
  assert.equal((await getProviders(service.url)).magpieVersion, "");
  assert.equal((await getState(service.url)).magpieVersion, "");

  // 写入非字符串 version → 仍是空串
  writeFileSync(join(cfg, "gateway.json"), JSON.stringify({ version: 123 }), "utf8");
  assert.equal((await getProviders(service.url)).magpieVersion, "");
  assert.equal((await getState(service.url)).magpieVersion, "");

  // 坏 JSON → 空串
  writeFileSync(join(cfg, "gateway.json"), "{ not json ]]", "utf8");
  assert.equal((await getProviders(service.url)).magpieVersion, "");

  // 合法 version → 检测启动时写入 state.magpieVersion
  writeFileSync(join(cfg, "gateway.json"), JSON.stringify({ version: "0.1.4572" }), "utf8");
  const started = await postCheck(service.url, { providers: ["mock-a"] });
  assert.equal(started.status, 202);
  const state = await waitForFinish(service.url);
  assert.equal(state.magpieVersion, "0.1.4572", "检测启动时应刷新 state.magpieVersion");
  assert.equal((await getProviders(service.url)).magpieVersion, "0.1.4572");
});

// ============================================================
// 5. 兼容加固
// ============================================================
test("兼容：providers.json 支持数组 / { providers } / 对象映射，plugin-providers.json 支持对象映射，非法项跳过", (t) => {
  // ---- 对象映射（键名兜底 id、name 回退到插件名 / id）----
  const mapped = makeRawConfigDir(t, {
    "providers.json": {
      "p-map": { name: "Mapped", off: false, baseAPI: "openai-responses" },
      "p-noname": { off: true },
      "p-plugin": { off: false },
      "p-bad": "not-an-object",
      "p-null": null,
      "p-num": 42,
    },
    "plugin-providers.json": {
      "p-plugin": { name: "Plugin Named" },
      "p-map": { name: "Should Not Win" },
      "p-bad2": "nope",
      "p-noname": { name: "   " },
    },
  });
  assert.deepEqual(loadProviders(mapped), [
    { id: "p-map", name: "Mapped", off: false, baseAPI: "responses" },
    { id: "p-noname", name: "p-noname", off: true, baseAPI: "" },
    { id: "p-plugin", name: "Plugin Named", off: false, baseAPI: "" },
  ]);

  // ---- 裸数组 ----
  const arrayShape = makeRawConfigDir(t, {
    "providers.json": [
      { id: "arr-1", name: "Arr One", off: false, baseAPI: "claude" },
      { id: "arr-2", off: false },
      "bad-entry",
    ],
  });
  assert.deepEqual(loadProviders(arrayShape), [
    { id: "arr-1", name: "Arr One", off: false, baseAPI: "messages" },
    { id: "arr-2", name: "arr-2", off: false, baseAPI: "" },
  ]);

  // ---- { providers: [...] } ----
  const wrapped = makeRawConfigDir(t, {
    "providers.json": { providers: [{ id: "wrap-1", name: "Wrapped", off: false, baseApi: "google" }] },
  });
  assert.deepEqual(loadProviders(wrapped), [{ id: "wrap-1", name: "Wrapped", off: false, baseAPI: "gemini" }]);

  // ---- 缺失 / 坏 JSON / 空配置 → 空列表，不抛错 ----
  const empty = makeRawConfigDir(t, { "providers.json": "{ broken", "plugin-providers.json": "[]" });
  assert.deepEqual(loadProviders(empty), []);
  const nothing = makeRawConfigDir(t, { "providers.json": { providers: [] } });
  assert.deepEqual(loadProviders(nothing), []);
});

test("兼容：对象映射形态的 providers.json 也能端到端检测（id 兜底键名、名称回退插件名）", async (t) => {
  const { service } = await boot(t, {
    models: [gwModel("m1/chat-x"), gwModel("m2/chat-y")],
    dispatch: dispatchByModel({ "m1/chat-x": { chat: okChat() }, "m2/chat-y": { chat: okChat() } }),
    files: {
      "providers.json": {
        m1: { name: "Mapped One", off: false },
        m2: { off: false },
      },
      "plugin-providers.json": { m2: { name: "Plugin Two" } },
    },
  });

  const providers = await getProviders(service.url);
  assert.deepEqual(
    providers.providers.map((p) => [p.id, p.name, p.modelCount]),
    [
      ["m1", "Mapped One", 1],
      ["m2", "Plugin Two", 1],
    ],
  );

  const started = await postCheck(service.url, { mode: "selected" });
  assert.equal(started.status, 202);
  const state = await waitForFinish(service.url);
  assert.equal(state.error, "");
  assert.deepEqual(state.results.map((r) => [r.id, r.name, r.status]), [
    ["m1", "Mapped One", "ok"],
    ["m2", "Plugin Two", "ok"],
  ]);
});

test("兼容：baseAPI 别名决定首选协议（openai / openai-compatible / claude / google / openai-responses / 未知）", async (t) => {
  // 网关对所有协议都回「模型不存在」→ 走完整条回退链，attempts[0] 即首选协议
  const { gateway, service, cfg } = await boot(t, {
    providers: [{ id: "p", name: "P", off: false }],
    models: [gwModel("p/m1")],
    dispatch: () => modelMismatch(),
  });

  const cases = [
    ["openai", "chat", "/v1/chat/completions"],
    ["openai-compatible", "chat", "/v1/chat/completions"],
    ["openai_compatible", "chat", "/v1/chat/completions"],
    ["chat", "chat", "/v1/chat/completions"],
    ["claude", "messages", "/v1/messages"],
    ["anthropic", "messages", "/v1/messages"],
    ["messages", "messages", "/v1/messages"],
    ["google", "gemini", "/v1beta/models/p%2Fm1:generateContent"],
    ["gemini", "gemini", "/v1beta/models/p%2Fm1:generateContent"],
    ["openai-responses", "responses", "/v1/responses"],
    ["responses", "responses", "/v1/responses"],
    ["response", "responses", "/v1/responses"],
    ["weird-unknown", "chat", "/v1/chat/completions"],
  ];

  for (const [baseAPI, expectedProtocol, expectedPath] of cases) {
    writeFileSync(
      join(cfg, "providers.json"),
      JSON.stringify({ providers: [{ id: "p", name: "P", off: false, baseAPI }] }),
      "utf8",
    );
    const before = gateway.calls.length;
    const started = await postCheck(service.url, {});
    assert.equal(started.status, 202, `baseAPI=${baseAPI} 应被接受`);
    const state = await waitForFinish(service.url);
    assert.equal(state.error, "");
    const row = state.results[0];
    assert.equal(row.status, "model", `baseAPI=${baseAPI}：全部协议都 404 时最终取首尝试`);
    assert.equal(
      row.attempts[0].protocol,
      expectedProtocol,
      `baseAPI=${baseAPI} 的首选协议应为 ${expectedProtocol}`,
    );
    assert.equal(row.attempts.length, 4, `baseAPI=${baseAPI}：应走完 4 种聊天协议`);
    assert.equal(
      gateway.calls[before].path,
      expectedPath,
      `baseAPI=${baseAPI} 的首个请求路径应为 ${expectedPath}`,
    );
    assert.equal(protocolOf(gateway.calls[before]), expectedProtocol);
  }
});

test("兼容：旧版网关只有 /v1/models + /v1/chat/completions，其它协议 404 HTML 时仍能成功 / 不崩", async (t) => {
  const { service } = await boot(t, {
    providers: [
      { id: "old-ok", name: "Old OK", off: false },
      { id: "old-bad", name: "Old Bad", off: false },
    ],
    models: [gwModel("old-ok/m1"), gwModel("old-bad/m1")],
    dispatch: (call) => {
      const info = callInfo(call);
      if (info.protocol !== "chat") return htmlRes(404, "<html>404</html>");
      if (info.model === "old-ok/m1") return okChat();
      return jsonRes(404, { error: { message: "no such model" } });
    },
  });

  const started = await postCheck(service.url, { mode: "selected" });
  assert.equal(started.status, 202);
  const state = await waitForFinish(service.url);
  assert.equal(state.error, "", "旧版网关的 404 HTML 不应让检测报错");
  assert.equal(state.running, false);
  assert.equal(state.results.length, 2);

  const byId = Object.fromEntries(state.results.map((r) => [r.id, r]));
  assert.equal(byId["old-ok"].status, "ok", "只支持 chat 的旧网关仍能经 chat 成功");
  assert.equal(byId["old-ok"].protocol, "chat");
  assert.equal(byId["old-ok"].detail, "pong");

  // chat 是 model 类失败 → 回退链上的 404 HTML 也按 model 类处理，最终取首尝试
  const bad = byId["old-bad"];
  assert.equal(bad.status, "model", "全部失败时取第一次尝试（chat）的状态");
  assert.equal(bad.protocol, "chat");
  assert.equal(bad.httpStatus, 404);
  assert.equal(bad.attempts.length, 4, "四种协议都试了一遍");
  assert.deepEqual(
    bad.attempts.map((a) => a.protocol),
    ["chat", "responses", "messages", "gemini"],
  );
  for (const attempt of bad.attempts) {
    assert.equal(attempt.status, "model", "404 HTML 也应按 model 类归类：" + attempt.protocol);
    assert.equal(attempt.httpStatus, 404);
  }
  assert.equal(bad.attempts[1].detail, "<html>404</html>", "HTML 响应体原样进 detail");
});

test("兼容：/v1/models 条目缺少 modalities / pricing / reasoning 时仍可选型并探测成功", async (t) => {
  const bare = [{ id: "bare/m1" }];
  const { service } = await boot(t, {
    providers: [{ id: "bare", name: "Bare", off: false }],
    models: bare,
    dispatch: dispatchByModel({ "bare/m1": { chat: okChat() } }),
  });

  const providers = await getProviders(service.url);
  assert.equal(providers.providers[0].modelCount, 1);
  assert.deepEqual(providers.providers[0].models, [{ id: "bare/m1", kind: "chat" }]);

  // 逐个检测模式
  let started = await postCheck(service.url, { mode: "selected" });
  assert.equal(started.status, 202);
  let state = await waitForFinish(service.url);
  assert.equal(state.error, "");
  assert.equal(state.results[0].status, "ok");
  assert.equal(state.results[0].model, "m1");

  // 代表模型模式（pickModel 依赖 modalities / pricing 的兜底排序）
  started = await postCheck(service.url, { mode: "representative" });
  assert.equal(started.status, 202);
  state = await waitForFinish(service.url);
  assert.equal(state.error, "");
  assert.equal(state.results[0].status, "ok");
  assert.equal(state.results[0].model, "m1");

  // 指定模型也照常工作
  started = await postCheck(service.url, { models: ["bare/m1"] });
  assert.equal(started.status, 202);
  assert.deepEqual(started.body.models, ["bare/m1"]);
  state = await waitForFinish(service.url);
  assert.equal(state.results[0].status, "ok");
});

test("兼容：gateway.json 缺失时仍可用 MAGPIE_ADDR 连接，magpieVersion 为空串", async (t) => {
  // boot 只写 providers.json，不写 gateway.json；地址完全来自 MAGPIE_ADDR 环境变量
  const { service, cfg } = await boot(t, {
    providers: [{ id: "env-p", name: "Env Provider", off: false }],
    models: [gwModel("env-p/m1")],
    dispatch: dispatchByModel({ "env-p/m1": { chat: okChat() } }),
  });

  const providers = await getProviders(service.url);
  assert.equal(providers.magpieVersion, "");
  assert.equal(providers.providers[0].modelCount, 1, "应通过 MAGPIE_ADDR 读到网关模型");
  assert.equal(providers.defaultTimeoutMs, 30000);

  const started = await postCheck(service.url, {});
  assert.equal(started.status, 202);
  const state = await waitForFinish(service.url);
  assert.equal(state.error, "");
  assert.equal(state.magpieVersion, "");
  assert.match(state.gateway, /^http:\/\/127\.0\.0\.1:\d+$/, "网关地址应来自 MAGPIE_ADDR");
  assert.equal(state.results[0].status, "ok");
  assert.equal(readFileSync(join(cfg, "providers.json"), "utf8").includes("env-p"), true);
});

// ============================================================
// 6. 前端静态检查（超时下拉 / 刷新模型 / 指定模型面板）
// ============================================================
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
    let depth = 0;
    let j = open;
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

// 按 id 截出元素的整段标签（到最近的同名闭合标签为止）。
function htmlElement(html, id) {
  const marker = html.indexOf(`id="${id}"`);
  assert.notEqual(marker, -1, `index.html 缺少 id="${id}"`);
  const open = html.lastIndexOf("<", marker);
  const tag = /^<([a-zA-Z0-9]+)/.exec(html.slice(open));
  assert.ok(tag, `index.html 里 id="${id}" 前面找不到开标签`);
  const closeTag = `</${tag[1]}>`;
  const end = html.indexOf(closeTag, marker);
  assert.notEqual(end, -1, `index.html 里 <${tag[1]} id="${id}"> 没有闭合`);
  return html.slice(open, end + closeTag.length);
}

test("前端静态检查（超时下拉与指定模型）：超时下拉 / 刷新模型 / 指定模型面板的 DOM 与 app.js 标记齐备", () => {
  const appPath = join(APP_DIR, "app.js");
  const appJs = readFileSync(appPath, "utf8");
  const html = readFileSync(join(APP_DIR, "index.html"), "utf8");

  // ---- 回归：语法、无弹窗、零 innerHTML、id 对齐 ----
  execFileSync(process.execPath, ["--check", appPath], { stdio: "pipe" });
  assert.equal(/\balert\s*\(/.test(appJs), false, "app.js 不应调用 alert()");
  assert.equal(/\bconfirm\s*\(/.test(appJs), false, "app.js 不应调用 confirm()");
  assert.equal(/\bprompt\s*\(/.test(appJs), false, "app.js 不应调用 prompt()");
  assert.equal((appJs.match(/innerHTML/g) || []).length, 0, "app.js 应保持零 innerHTML");

  const usedIds = new Set([...appJs.matchAll(/\$\("([^"]+)"\)/g)].map((m) => m[1]));
  assert.ok(usedIds.size >= 45, "应能提取到足够多的元素 id，实际 " + usedIds.size);
  for (const id of usedIds) {
    assert.ok(html.includes(`id="${id}"`), `index.html 缺少 id="${id}"`);
  }

  // ---- 超时下拉：4 档 10 / 30 / 60 / 90 秒，默认选中 30000 ----
  const select = htmlElement(html, "timeout-select");
  assert.match(select, /^<select[^>]*id="timeout-select"/, "#timeout-select 应是 <select>");
  assert.ok(select.includes('aria-label="单模型超时时间"'), "#timeout-select 应有 aria-label");
  const options = [...select.matchAll(/<option\b[^>]*value="(\d+)"[^>]*>/g)].map((m) => m[1]);
  assert.deepEqual(options, ["10000", "30000", "60000", "90000"], "超时档位应为 10 / 30 / 60 / 90 秒");
  assert.match(select, /<option value="30000" selected>/, "默认应选中 30000");
  assert.equal((select.match(/<option/g) || []).length, 4, "初始只有 4 个 option（动态项由 app.js 补）");
  assert.ok(html.includes("秒"), "option 文案应写明秒");

  // ---- 刷新模型 ----
  const refresh = htmlElement(html, "refresh-models");
  assert.match(refresh, /^<button[^>]*type="button"/, "#refresh-models 应是 type=button 的按钮");
  assert.ok(refresh.includes("刷新模型"), "#refresh-models 文案应为「刷新模型」");
  assert.ok(html.includes('id="refresh-models"'), "index.html 应有 #refresh-models");

  // ---- 指定模型面板 ----
  const toggle = htmlElement(html, "model-toggle");
  assert.match(toggle, /^<button[^>]*type="button"/, "#model-toggle 应是按钮");
  assert.ok(toggle.includes('aria-expanded="false"'), "#model-toggle 初始应 aria-expanded=false");
  assert.ok(toggle.includes('aria-controls="model-panel"'), "#model-toggle 应指向 #model-panel");
  assert.ok(toggle.includes("自定义模型检测（可选）"), "#model-toggle 初始文案应为「自定义模型检测（可选）」");

  const panelStart = html.indexOf('id="model-panel"');
  assert.notEqual(panelStart, -1, "index.html 应有 #model-panel");
  const panelEnd = html.indexOf('<div class="modebar">', panelStart);
  assert.notEqual(panelEnd, -1, "#model-panel 后面应有 .modebar 区块");
  const panel = html.slice(panelStart, panelEnd);
  assert.match(panel, /^id="model-panel"[^>]*hidden/, "#model-panel 初始应 hidden");
  for (const id of ["model-search", "model-all", "model-none", "model-count", "model-list"]) {
    assert.ok(html.includes(`id="${id}"`), `#model-panel 里缺少 #${id}`);
    assert.ok(panel.includes(`id="${id}"`), `#${id} 应位于 #model-panel 内`);
  }
  assert.ok(htmlElement(html, "model-all").includes("全选可见"), "#model-all 文案应为「全选可见」");
  assert.ok(htmlElement(html, "model-none").includes("清空"), "#model-none 文案应为「清空」");
  assert.ok(htmlElement(html, "model-count").includes("未指定"), "#model-count 初始应显示未指定提示");

  // ---- app.js 标记 ----
  for (const needle of [
    "timeoutMs",
    "models",
    "modelFilter",
    "defaultTimeoutMs",
    "magpieVersion",
    "dataset.model",
    "TIMEOUT_CHOICES",
    "secondsLabel",
    'data-dynamic',
    'aria-expanded',
    "已指定 ",
    "将检测指定的 ",
    "刷新中…",
    "指定模型 ",
    "modelFilter.length",
    "非文本 · 跳过",
    "向量",
    "dataset.filter",
  ]) {
    assert.ok(appJs.includes(needle), `app.js 缺少标记「${needle}」`);
  }
  // 模型 chip 的 data-model 属性由 dataset.model 赋值（DOM 里即 data-model="provider/model"）
  assert.equal((appJs.match(/dataset\.model\s*=\s*m\.id/g) || []).length, 2, "chip 与 checkbox 都应带 dataset.model");
  assert.match(appJs, /chip\.dataset\.model\s*=\s*m\.id/, "模型 chip 应带 data-model=\"provider/model\"");
  assert.match(appJs, /box\.disabled\s*=\s*nonText \|\| running/, "非文本模型不可勾选");
  // POST payload 组装：models + mode 强制 selected + timeoutMs
  assert.match(appJs, /payload\.models\s*=/, "主按钮应把 models 放进 payload");
  assert.match(appJs, /payload\.mode\s*=\s*"selected"/, "指定模型时 payload.mode 应强制 selected");
  assert.match(appJs, /payload\.timeoutMs\s*=/, "主按钮应把 timeoutMs 放进 payload");
  assert.match(appJs, /payload\.providers\s*=/, "子集检测时 payload.providers 应带上所选供应商");
  // 运行中禁用
  assert.match(appJs, /timeoutSelect\.disabled\s*=\s*running/, "运行中应禁用超时下拉");
  assert.match(appJs, /modelToggle\.disabled\s*=\s*running/, "运行中应禁用指定模型开关");
  // 历史详情元信息
  assert.match(appJs, /addMeta\("超时"/, "详情元信息应有「超时」");
  assert.match(appJs, /addMeta\("指定模型"/, "详情元信息应有「指定模型」");
});

test("前端样式（超时与指定模型）：指定模型面板 / 超时下拉 / 刷新按钮的规则齐备，无硬编码色值，窄屏换行", () => {
  const css = readFileSync(join(APP_DIR, "style.css"), "utf8");
  const code = stripCommentsAndThemeBlocks(css);

  // 主题块之外不许出现硬编码色值
  const hex = code.match(/#[0-9a-fA-F]{3,8}\b/g) || [];
  assert.deepEqual(hex, [], "主题块之外不应出现硬编码 #hex 色值：" + hex.join(", "));
  const rgb = code.match(/rgba?\(/g) || [];
  assert.deepEqual(rgb, [], "主题块之外不应出现硬编码 rgb()/rgba()：" + rgb.join(", "));

  // 指定模型面板相关规则
  for (const sel of [
    ".model-toggle",
    ".model-panel",
    ".model-tools",
    ".search-input.model-search",
    ".model-count-tip",
    ".model-list",
    ".mgroup",
    ".mgroup-name",
    ".mgroup-count",
    ".mgrid",
    ".mchip",
    ".mchip.on",
    ".mchip.off",
    ".mchip-box",
    ".mchip-name",
    ".mchip-tag",
    ".mchip-tag.skip",
    ".model-empty",
    ".picker-quick",
    ".picker-actions",
  ]) {
    assert.ok(css.includes(sel), `style.css 缺少 ${sel} 规则`);
  }
  assert.match(css, /\.mchip\.on\s*\{[^}]*var\(--accent\)/, ".mchip.on 应使用 --accent");
  assert.match(css, /\.mchip\.off\s*\{[^}]*cursor:\s*not-allowed/, "非文本模型 chip 应不可点");
  assert.match(css, /\.mchip-tag\.skip\s*\{[^}]*var\(--idle\)/, ".mchip-tag.skip 应使用 --idle");
  assert.match(css, /\.model-list\s*\{[^}]*overflow-y:\s*auto/, "模型列表应可滚动");
  assert.match(css, /\.mgrid\s*\{[^}]*flex-wrap:\s*wrap/, "模型 chips 应自动换行");
  assert.match(css, /\.model-toggle\[aria-expanded="true"\]/, "折叠态应有 aria-expanded 样式");

  // 超时下拉
  for (const sel of [".timeout", ".timeout-select"]) {
    assert.ok(css.includes(sel), `style.css 缺少 ${sel} 规则`);
  }
  assert.match(css, /\.timeout\s*\{[^}]*margin-left:\s*auto/, ".timeout 应靠右对齐");

  // 窄屏：≤720px 规则齐备（避免横向溢出）
  const narrowStart = css.indexOf("@media (max-width: 720px)");
  assert.notEqual(narrowStart, -1, "缺少 720px 窄屏媒体查询");
  const narrowEnd = css.indexOf("@media (prefers-reduced-motion", narrowStart);
  const narrow = css.slice(narrowStart, narrowEnd === -1 ? undefined : narrowEnd);
  assert.match(narrow, /\.search-input\.model-search\s*\{[^}]*flex:\s*1 1 100%/, "窄屏下模型搜索框应占满一行");
  assert.match(narrow, /\.model-tools\s*\{[^}]*flex-wrap:\s*wrap/, "窄屏下模型工具行应换行");
  assert.match(narrow, /\.mchip-name\s*\{[^}]*max-width/, "窄屏下模型名应限制宽度");
  assert.match(narrow, /\.mgroup-name\s*\{[^}]*max-width/, "窄屏下分组标题应限制宽度");
  assert.match(narrow, /\.timeout\s*\{[^}]*margin-left:\s*0/, "窄屏下超时下拉不应靠右推");

  // 减少动效仍然保留
  assert.ok(css.includes("@media (prefers-reduced-motion: reduce)"), "应保留 prefers-reduced-motion 规则");
});

// ============================================================
// 7. 文档一致性（超时 / 指定模型 / 多版本兼容）
// ============================================================
test("文档一致性（超时 / 指定模型 / 兼容）：版本号 0.1.2、CHANGELOG 0.1.2 / 0.1.1 / 0.1.0 三段并存、timeoutMs 选项与两份 README 关键词齐备", () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  const changelog = readFileSync(join(ROOT, "CHANGELOG.md"), "utf8");
  const zh = readFileSync(join(ROOT, "README.md"), "utf8");
  const en = readFileSync(join(ROOT, "README.en.md"), "utf8");

  // ---- package.json ----
  assert.equal(pkg.version, "0.1.2", "package.json 版本号应为 0.1.2");
  assert.equal(pkg.magpie.options.timeoutMs, 30000, "magpie.options.timeoutMs 应为 30000");
  assert.equal(pkg.magpie.options.port, 3498, "既有 port 选项不应被改动");
  const summary = pkg.magpie.summary || {};
  for (const needle of ["超时", "指定", "timeoutMs", "刷新模型"]) {
    assert.ok(String(summary.zh).includes(needle), `package.json magpie.summary.zh 应提到「${needle}」`);
  }
  for (const needle of ["timeout", "hand-pick", "timeoutMs", "refresh-models"]) {
    assert.ok(String(summary.en).includes(needle), `package.json magpie.summary.en 应提到「${needle}」`);
  }

  // ---- CHANGELOG：0.1.0 是初始发布段（其上依次是 0.1.1 介绍精简段与 0.1.2 截图刷新段），全部能力都写在这一段里 ----
  assert.match(changelog, /## \[0\.1\.0\] - 2026-12-17/, "CHANGELOG 应保留 [0.1.0] - 2026-12-17 历史段");
  assert.match(changelog, /^## \[0\.1\.2\] - 2026-12-18$/m, "最上面的版本段应为 ## [0.1.2] - 2026-12-18");
  assert.match(changelog, /^## \[0\.1\.1\] - 2026-12-18$/m, "0.1.1 段应顶格为 ## [0.1.1] - 2026-12-18");
  assert.ok(
    changelog.indexOf("## [0.1.2]") < changelog.indexOf("## [0.1.1]") &&
      changelog.indexOf("## [0.1.1]") < changelog.indexOf("## [0.1.0]"),
    "版本段顺序应为 0.1.2 → 0.1.1 → 0.1.0",
  );
  assert.equal(
    (changelog.match(/^## \[/gm) || []).length,
    3,
    "CHANGELOG 版本段应为 3 个（0.1.2 截图刷新 + 0.1.1 介绍精简 + 0.1.0 初始发布段）",
  );
  const start = changelog.indexOf("## [0.1.0]");
  assert.notEqual(start, -1, "CHANGELOG 缺少 0.1.0 段落");
  const next = changelog.indexOf("## [", start + 1);
  const section = changelog.slice(start, next === -1 ? undefined : next);
  for (const needle of [
    "timeoutMs",
    "timeout-select",
    "defaultTimeoutMs",
    "parseTimeout",
    "DEFAULT_TIMEOUT_MS",
    "MIN_TIMEOUT_MS",
    "MAX_TIMEOUT_MS",
    "#refresh-models",
    "#model-toggle",
    "#model-panel",
    "#model-search",
    "#model-all",
    "#model-none",
    "#model-count",
    "data-model",
    ".mchip",
    "modelFilter",
    "empty_selection",
    "invalid_selection",
    "nontext",
    "gatewayVersion",
    "normalizeBaseAPI",
    "modelKindOf",
    "providerListPayload",
    "parseCheckBody",
    "openai-compatible",
    "格式无法识别",
    "magpieVersion",
  ]) {
    assert.ok(section.includes(needle), `CHANGELOG 0.1.0 条目缺少「${needle}」`);
  }

  // ---- 中文 README ----
  for (const needle of [
    "timeoutMs",
    "超时",
    "10 / 30 / 60 / 90",
    "默认（N 秒）",
    "指定模型",
    "全选可见",
    "非文本 · 跳过",
    "modelFilter",
    "刷新模型",
    "defaultTimeoutMs",
    "magpieVersion",
    "gateway.json",
    "magpie 版本兼容",
    "0.1.4572",
    ">= 0.1.1340",
    "对象映射",
    "格式无法识别",
    "test/options-compat.test.mjs",
  ]) {
    assert.ok(zh.includes(needle), `README.md 缺少说明「${needle}」`);
  }

  // ---- 英文 README ----
  for (const needle of [
    "timeoutMs",
    "timeout",
    "hand-picked",
    "modelFilter",
    "Refresh models",
    "defaultTimeoutMs",
    "magpieVersion",
    "gateway.json",
    "magpie version compatibility",
    "0.1.4572",
    ">= 0.1.1340",
    "object map",
    "test/options-compat.test.mjs",
  ]) {
    assert.ok(en.includes(needle), `README.en.md 缺少说明「${needle}」`);
  }

  // ---- 目录树里列出了本文件 ----
  assert.ok(zh.includes("test/options-compat.test.mjs"), "README.md 的目录树应包含 test/options-compat.test.mjs");
  assert.ok(en.includes("test/options-compat.test.mjs"), "README.en.md 的目录树应包含 test/options-compat.test.mjs");
});
