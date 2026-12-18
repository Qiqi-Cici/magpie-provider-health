// 逐个检测所选模型测试：逐个检测供应商所选模型（mode: "selected"）、供应商分组与 partial 汇总、
// baseAPI 协议优先、/api/providers 的 modelCount、历史记录结构与旧记录兼容、前端 / 文档一致性。
// 与 test/plugin.test.mjs（基础分类 / 选型 / 端到端）、test/features.test.mjs（自定义选择 + 检测历史）
// 和 test/protocols.test.mjs（多协议回退 / 能力选型 / 批量删除）互补。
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
  preferredProtocol,
  chainFor,
  targetKindOf,
  representativeTargets,
  selectedTargets,
  rollupProvider,
  summarizeResults,
  normalizeResult,
  normalizeRecord,
  LABELS,
  MODES,
  CONCURRENCY,
  CHAT_CHAIN,
  EMBED_CHAIN,
} = _internal;

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const APP_DIR = join(ROOT, "app");
const HISTORY_FILE = "provider-health-history.json";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ============================================================
// 测试夹具与请求辅助
// ============================================================
function makeConfigDir(t, providers = []) {
  const dir = mkdtempSync(join(tmpdir(), "ph-sel-"));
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

async function startServiceFor(t, cfg) {
  const service = await startService({ port: 0, configDir: cfg, log: () => {} });
  t.after(() => service.close());
  return service;
}

const jsonRes = (status, body, headers = {}) => ({ status, body, headers });
// 缺省应答：404 + 「模型不存在」文案 → 属于「协议 / 模型不匹配」，会触发回退。
const modelMismatch = () => jsonRes(404, { error: { message: "no such model on this protocol" } });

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

function createMockGateway({ models = [], dispatch, delayMs = 0, modelsFail = false } = {}) {
  const calls = [];
  const server = http.createServer((req, res) => {
    if (req.method === "GET" && req.url === "/v1/models") {
      if (modelsFail) {
        res.writeHead(500, { "content-type": "application/json" });
        return res.end(JSON.stringify({ error: { message: "models endpoint exploded" } }));
      }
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
      const call = { path: req.url, headers: req.headers, body };
      calls.push(call);
      const out =
        (dispatch ? dispatch(call) : null) || jsonRes(404, { error: { message: "no route for " + req.url } });
      const send = () => {
        res.writeHead(out.status || 200, { "content-type": "application/json", ...(out.headers || {}) });
        res.end(typeof out.body === "string" ? out.body : JSON.stringify(out.body === undefined ? {} : out.body));
      };
      if (delayMs) setTimeout(send, delayMs);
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
        callsFor: (provider) => calls.filter((c) => callInfo(c).provider === provider),
        callFor: (protocol) => calls.find((c) => protocolOf(c) === protocol) || null,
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

async function waitForFinish(base, tries = 300) {
  let state = null;
  for (let i = 0; i < tries; i++) {
    await sleep(50);
    state = await getState(base);
    if (!state.running && state.finishedAt) return state;
  }
  return state;
}

// 起网关 + 服务 + 跑一次检测（默认带 mode），返回全部上下文。
// post: false 时只起网关与服务、不发起检测（用于校验 400 之类的用例）。
async function runCheck(t, { providers, models = [], dispatch, body = {}, delayMs = 0, modelsFail = false, post = true } = {}) {
  const gateway = await createMockGateway({ models, dispatch, delayMs, modelsFail });
  t.after(() => gateway.close());
  useGatewayAddr(t, `127.0.0.1:${gateway.port}`);
  const cfg = makeConfigDir(t, providers);
  const service = await startServiceFor(t, cfg);
  const started = post ? await postCheck(service.url, body) : null;
  return { gateway, cfg, service, started };
}

// ---- 响应体 ----
const okChat = () =>
  jsonRes(200, {
    id: "mock",
    choices: [{ index: 0, message: { role: "assistant", content: "pong" }, finish_reason: "stop" }],
  });
const okResponses = () => jsonRes(200, { output: [{ content: [{ type: "output_text", text: "pong" }] }] });
const okMessages = () => jsonRes(200, { type: "message", content: [{ type: "text", text: "pong" }] });
const okGemini = () => jsonRes(200, { candidates: [{ content: { parts: [{ text: "pong" }] } }] });
const okEmbeddings = () => jsonRes(200, { data: [{ index: 0, embedding: [0.1, 0.2] }] });
const authFail = () => jsonRes(401, { error: { message: "Invalid API key" } });
const upstreamFail = () => jsonRes(500, { error: { message: "upstream exploded" } });

// ============================================================
// 1. 单元：逐个检测相关的内部纯函数与常量
// ============================================================
test("单元：preferredProtocol / chainFor 按 baseAPI 把协议提到回退链最前面", () => {
  // baseAPI → 协议 id（大小写不敏感；未知 / 空 → 无偏好）
  assert.equal(preferredProtocol("chat"), "chat");
  assert.equal(preferredProtocol("responses"), "responses");
  assert.equal(preferredProtocol("anthropic"), "messages");
  assert.equal(preferredProtocol("gemini"), "gemini");
  assert.equal(preferredProtocol("  Anthropic  "), "messages", "baseAPI 应忽略大小写与空白");
  assert.equal(preferredProtocol(""), "");
  assert.equal(preferredProtocol(null), "");
  assert.equal(preferredProtocol(undefined), "");
  assert.equal(preferredProtocol("nope"), "");

  // 聊天类：首选协议提到第一位，其余按 CHAT_CHAIN 原序补齐、去重
  assert.deepEqual(chainFor("chat", ""), CHAT_CHAIN);
  assert.deepEqual(chainFor("chat", undefined), CHAT_CHAIN);
  assert.deepEqual(chainFor("chat", "unknown-base"), CHAT_CHAIN);
  assert.deepEqual(chainFor("chat", "chat"), ["chat", "responses", "messages", "gemini"]);
  assert.deepEqual(chainFor("chat", "responses"), ["responses", "chat", "messages", "gemini"]);
  assert.deepEqual(chainFor("chat", "anthropic"), ["messages", "chat", "responses", "gemini"]);
  assert.deepEqual(chainFor("chat", "gemini"), ["gemini", "chat", "responses", "messages"]);
  for (const base of ["", "chat", "responses", "anthropic", "gemini", "unknown"]) {
    const chain = chainFor("chat", base);
    assert.equal(new Set(chain).size, chain.length, `chainFor("chat", "${base}") 不应有重复协议`);
    assert.deepEqual([...chain].sort(), [...CHAT_CHAIN].sort(), `chainFor("chat", "${base}") 应覆盖整条聊天链`);
  }
  // 返回的是新数组，改它不会污染 CHAT_CHAIN
  const chain = chainFor("chat", "responses");
  chain.push("hack");
  assert.deepEqual(CHAT_CHAIN, ["chat", "responses", "messages", "gemini"]);

  // 向量模型只走 embeddings，与 baseAPI 无关
  for (const base of ["", "chat", "responses", "anthropic", "gemini", "unknown"]) {
    assert.deepEqual(chainFor("embedding", base), EMBED_CHAIN);
  }
  assert.deepEqual(EMBED_CHAIN, ["embeddings"]);
});

test("单元：targetKindOf 先判向量再排除非文本，selectedTargets 保序、representativeTargets 只挑 1 个", () => {
  assert.equal(targetKindOf({ model: "chat-mini" }), "chat");
  assert.equal(targetKindOf({ model: "deepseek-v4.1-flash" }), "chat", "deepseek 不应被误判为向量模型");
  assert.equal(targetKindOf({ model: "text-embedding-3-small" }), "embedding", "向量名先于 NON_CHAT 判定");
  assert.equal(targetKindOf({ model: "bge-m3" }), "embedding");
  assert.equal(targetKindOf({ model: "gpt-image-1" }), null);
  assert.equal(targetKindOf({ model: "tts-1" }), null);
  assert.equal(targetKindOf({ model: "whisper-1" }), null);
  assert.equal(targetKindOf({ model: "" }), null);
  assert.equal(targetKindOf({}), null);
  assert.equal(targetKindOf(null), null);

  const list = [
    { model: "chat-a", prompt: 0.000003, text: true },
    { model: "gpt-image-1" },
    { model: "text-embedding-3-small", prompt: 0.0000001, text: true },
    { model: "chat-b", prompt: 0.000001, text: true },
    { model: "tts-1" },
  ];
  const targets = selectedTargets(list, "anthropic");
  assert.deepEqual(
    targets.map((x) => [x.model, x.kind]),
    [
      ["chat-a", "chat"],
      ["text-embedding-3-small", "embedding"],
      ["chat-b", "chat"],
    ],
    "selectedTargets 应保持网关顺序、跳过非文本模型",
  );
  assert.deepEqual(targets[0].chain, ["messages", "chat", "responses", "gemini"], "聊天模型链按 baseAPI 排首位");
  assert.deepEqual(targets[1].chain, ["embeddings"], "向量模型只走 embeddings");
  assert.deepEqual(selectedTargets([], "responses"), []);
  assert.deepEqual(selectedTargets([{ model: "gpt-image-1" }], "responses"), [], "只有非文本模型时没有待探测目标");

  // 快速模式：只挑 1 个代表模型（聊天优先，其次向量，都没有 → 空数组）
  const rep = representativeTargets(list, "responses");
  assert.equal(rep.length, 1);
  assert.equal(rep[0].model, "chat-b", "同档里应挑最便宜的聊天模型");
  assert.equal(rep[0].kind, "chat");
  assert.deepEqual(rep[0].chain, ["responses", "chat", "messages", "gemini"]);
  const repEmbed = representativeTargets([{ model: "bge-m3", prompt: 0.0000001, text: true }], "gemini");
  assert.deepEqual(repEmbed.map((x) => [x.model, x.kind]), [["bge-m3", "embedding"]]);
  assert.deepEqual(repEmbed[0].chain, ["embeddings"], "向量模型在快速模式里也走 embeddings");
  assert.deepEqual(representativeTargets([{ model: "gpt-image-1" }, { model: "tts-1" }], "chat"), []);
});

test("单元：rollupProvider 汇总 ok / partial / 全失败 / pending，单模型镜像该模型", () => {
  const model = (over = {}) => ({
    model: "m",
    protocol: "chat",
    status: "ok",
    label: "可用",
    latencyMs: 100,
    httpStatus: 200,
    detail: "pong",
    attempts: [{ protocol: "chat", status: "ok", httpStatus: 200, latencyMs: 100, detail: "pong" }],
    at: "2026-12-17T00:00:01.000Z",
    ...over,
  });
  const provider = (models) => ({
    id: "p",
    name: "P",
    status: "pending",
    label: "检测中",
    model: "",
    protocol: "",
    latencyMs: null,
    httpStatus: null,
    detail: "",
    attempts: [],
    at: "",
    okModels: 0,
    totalModels: 0,
    models,
  });

  // 没有模型：不动（skipped / nomodel / nontext 由调用方直接填好）
  const empty = provider([]);
  rollupProvider(empty);
  assert.equal(empty.status, "pending");
  assert.equal(empty.okModels, 0);
  assert.equal(empty.totalModels, 0);

  // 单模型：供应商行镜像该模型全部字段
  const single = provider([model({ model: "only", protocol: "responses", latencyMs: 42, detail: "hello" })]);
  rollupProvider(single);
  assert.equal(single.status, "ok");
  assert.equal(single.label, "可用");
  assert.equal(single.model, "only");
  assert.equal(single.protocol, "responses");
  assert.equal(single.latencyMs, 42);
  assert.equal(single.httpStatus, 200);
  assert.equal(single.detail, "hello");
  assert.equal(single.attempts.length, 1);
  assert.equal(single.okModels, 1);
  assert.equal(single.totalModels, 1);

  // 多模型全可用 → ok
  const allOk = provider([model({ model: "a", latencyMs: 100 }), model({ model: "b", latencyMs: 200 })]);
  rollupProvider(allOk);
  assert.equal(allOk.status, "ok");
  assert.equal(allOk.label, "可用");
  assert.equal(allOk.okModels, 2);
  assert.equal(allOk.totalModels, 2);
  assert.equal(allOk.model, "");
  assert.equal(allOk.protocol, "");
  assert.equal(allOk.httpStatus, null);
  assert.deepEqual(allOk.attempts, []);
  assert.equal(allOk.latencyMs, 150, "多模型延迟应取可用模型平均延迟");
  assert.ok(allOk.detail.includes("2 / 2"), "detail 应含「2 / 2 个模型可用」，实际：" + allOk.detail);

  // 多模型部分可用 → partial
  const someBad = provider([
    model({ model: "a", latencyMs: 100 }),
    model({ model: "b", status: "auth", label: "密钥 / 登录失效", httpStatus: 401, detail: "Invalid API key", latencyMs: 30, attempts: [] }),
    model({ model: "c", latencyMs: 200 }),
  ]);
  rollupProvider(someBad);
  assert.equal(someBad.status, "partial");
  assert.equal(someBad.label, "部分可用");
  assert.equal(someBad.okModels, 2);
  assert.equal(someBad.totalModels, 3);
  assert.equal(someBad.latencyMs, 150, "平均延迟只算可用模型（100 与 200）");
  assert.ok(someBad.detail.includes("2 / 3"), "detail 应含「2 / 3 个模型可用」，实际：" + someBad.detail);
  assert.ok(someBad.detail.includes("首个异常：b"), "detail 应点出首个异常模型，实际：" + someBad.detail);
  assert.ok(someBad.detail.includes("Invalid API key"), "detail 应带上首个异常的报错摘要");

  // 多模型全部失败 → 取第一个模型的状态与文案
  const allBad = provider([
    model({ model: "a", status: "auth", label: "密钥 / 登录失效", httpStatus: 401, detail: "Invalid API key", latencyMs: 10, attempts: [] }),
    model({ model: "b", status: "upstream", label: "上游故障", httpStatus: 500, detail: "boom", latencyMs: 90, attempts: [] }),
  ]);
  rollupProvider(allBad);
  assert.equal(allBad.status, "auth", "全部失败应取第一个模型的状态");
  assert.equal(allBad.label, "密钥 / 登录失效");
  assert.equal(allBad.okModels, 0);
  assert.equal(allBad.totalModels, 2);
  assert.equal(allBad.latencyMs, 10, "没有可用模型时延迟取第一个模型");
  assert.ok(allBad.detail.includes("0 / 2"), "detail 应含「0 / 2 个模型可用」，实际：" + allBad.detail);
  assert.ok(allBad.detail.includes("首个异常：a"));

  // 还有模型没测完 → 供应商保持 pending，detail 报已完成数
  const pending = provider([
    model({ model: "a", latencyMs: 100 }),
    model({ model: "b", status: "pending", label: "检测中", latencyMs: null, httpStatus: null, detail: "", attempts: [] }),
    model({ model: "c", status: "pending", label: "检测中", latencyMs: null, httpStatus: null, detail: "", attempts: [] }),
  ]);
  rollupProvider(pending);
  assert.equal(pending.status, "pending");
  assert.equal(pending.label, "检测中");
  assert.equal(pending.okModels, 1);
  assert.equal(pending.totalModels, 3);
  assert.equal(pending.detail, "已完成 1 / 3 个模型");
});

test("单元：summarizeResults / normalizeResult / normalizeRecord 覆盖嵌套 models 结构与旧记录", () => {
  // summarizeResults：四元组，partial 单独计数
  assert.deepEqual(summarizeResults([]), { ok: 0, partial: 0, bad: 0, idle: 0 });
  assert.deepEqual(
    summarizeResults([
      { status: "ok" },
      { status: "partial" },
      { status: "auth" },
      { status: "upstream" },
      { status: "skipped" },
      { status: "nontext" },
      { status: "nomodel" },
    ]),
    { ok: 1, partial: 1, bad: 2, idle: 3 },
  );
  assert.deepEqual(summarizeResults(null), { ok: 0, partial: 0, bad: 0, idle: 0 });
  assert.equal(LABELS.partial, "部分可用");
  assert.equal(MODES.has("selected") && MODES.has("representative") && MODES.size, 2, "MODES 只有两种粒度");
  assert.equal(CONCURRENCY, 8, "模型级工作池并发应为 8");

  // normalizeResult：新记录（带 models[]）原样保留并规整字段
  const nested = normalizeResult({
    id: "p1",
    name: "P1",
    status: "partial",
    label: "部分可用",
    okModels: 1,
    totalModels: 2,
    models: [
      { model: "a", protocol: "chat", status: "ok", label: "可用", latencyMs: 12, httpStatus: 200, detail: "pong", attempts: [{ protocol: "chat", status: "ok", httpStatus: 200, latencyMs: 12, detail: "pong" }], at: "t1" },
      { model: "b", status: "auth", attempts: "not-an-array" },
    ],
  });
  assert.equal(nested.status, "partial");
  assert.equal(nested.okModels, 1);
  assert.equal(nested.totalModels, 2);
  assert.equal(nested.models.length, 2);
  assert.equal(nested.models[0].model, "a");
  assert.equal(nested.models[0].protocol, "chat");
  assert.equal(nested.models[0].attempts.length, 1);
  assert.deepEqual(nested.models[1].attempts, [], "非数组 attempts 应规整为 []");
  assert.equal(nested.models[1].label, "");

  // normalizeResult：旧记录（无 models / okModels / totalModels）
  const legacyOk = normalizeResult({ id: "old", status: "ok", model: "m", protocol: "chat", latencyMs: 5, detail: "pong", attempts: [{ protocol: "chat", status: "ok" }] });
  assert.deepEqual(legacyOk.models, []);
  assert.equal(legacyOk.totalModels, 0);
  assert.equal(legacyOk.okModels, 1, "status=ok 的旧记录 okModels 应回推为 1");
  assert.equal(legacyOk.attempts.length, 1, "旧记录的 attempts 应保留");
  assert.equal(legacyOk.protocol, "chat");
  const legacyBad = normalizeResult({ id: "old2", status: "auth" });
  assert.equal(legacyBad.okModels, 0);
  assert.equal(legacyBad.totalModels, 0);

  // normalizeRecord：mode 缺失 / 非法 → representative；selected 保留
  const oldRecord = normalizeRecord({
    id: "rec-old",
    results: [{ id: "a", status: "ok" }, { id: "b", status: "partial" }],
    summary: { ok: 9, bad: 9, idle: 9 },
    total: 99,
  });
  assert.equal(oldRecord.mode, "representative");
  assert.equal(oldRecord.total, 2);
  assert.deepEqual(oldRecord.summary, { ok: 1, partial: 1, bad: 0, idle: 0 }, "summary 应重算成四元组");
  assert.equal(oldRecord.scope, "all");
  assert.equal(oldRecord.selected, null);

  const selRecord = normalizeRecord({ id: "rec-sel", mode: "selected", scope: "selected", selected: ["a"], results: [] });
  assert.equal(selRecord.mode, "selected");
  assert.deepEqual(selRecord.selected, ["a"]);
  assert.equal(normalizeRecord({ id: "bad id", results: [] }), null, "非法 id 的记录应丢弃");
  assert.equal(normalizeRecord({ id: "rec-x", mode: "weird", results: [] }).mode, "representative");
});

// ============================================================
// 2. mode 校验：POST /api/check
// ============================================================
test("mode 校验：selected / representative / 缺省与 null，非法值 400 且不启动检测", async (t) => {
  const { service } = await runCheck(t, {
    providers: [{ id: "p1", name: "P1", off: false }],
    models: [{ id: "p1/chat-mini", modalities: { input: ["text"] }, pricing: { prompt: "0.000001" }, reasoning: false }],
    dispatch: dispatchByModel({ "p1/chat-mini": { chat: okChat() } }),
    post: false,
  });

  // 初始：尚无检测 → mode 为 null
  let state = await getState(service.url);
  assert.equal(state.mode, null);

  // ---- 非法 mode：400 bad_request，且不启动检测 ----
  const badModes = ["bad", "SELECTED", "", 123, true, {}, [], "select"];
  for (const mode of badModes) {
    const res = await postCheck(service.url, { mode });
    assert.equal(res.status, 400, `mode=${JSON.stringify(mode)} 应返回 400`);
    assert.equal(res.body.error, "bad_request", `mode=${JSON.stringify(mode)} 的错误码应为 bad_request`);
    assert.equal(typeof res.body.message, "string");
    state = await getState(service.url);
    assert.equal(state.running, false, `mode=${JSON.stringify(mode)} 不应启动检测`);
    assert.equal(state.results.length, 0);
    assert.equal(state.mode, null, `mode=${JSON.stringify(mode)} 不应写入 state.mode`);
  }
  // mode 与 providers 校验并存：providers 也不合法时仍是 400，且不启动
  const bothBad = await postCheck(service.url, { mode: "bad", providers: ["p1"] });
  assert.equal(bothBad.status, 400);
  assert.equal(bothBad.body.error, "bad_request");
  const emptySel = await postCheck(service.url, { mode: "selected", providers: [] });
  assert.equal(emptySel.status, 400);
  assert.equal(emptySel.body.error, "empty_selection", "空选择仍应优先报 empty_selection");
  assert.equal((await getState(service.url)).running, false);

  // ---- mode: "selected" ----
  let started = await postCheck(service.url, { mode: "selected" });
  assert.equal(started.status, 202);
  // 202 body 追加 models（未指定模型过滤时为 null）、providerScope（未按模型过滤时为 null）与 timeoutMs（服务默认 30000）
  assert.deepEqual(started.body, {
    started: true,
    selected: null,
    mode: "selected",
    models: null,
    providerScope: null,
    timeoutMs: 30000,
  });
  state = await waitForFinish(service.url);
  assert.equal(state.mode, "selected", "state.mode 应记下本次粒度");
  assert.equal(state.error, "");
  assert.equal(state.total, 1);
  assert.equal(state.done, 1);
  assert.equal(state.modelTotal, 1);
  assert.equal(state.modelDone, 1);
  assert.equal(state.results[0].models.length, 1);

  // ---- mode: "representative" ----
  started = await postCheck(service.url, { mode: "representative" });
  assert.equal(started.status, 202);
  assert.deepEqual(started.body, {
    started: true,
    selected: null,
    mode: "representative",
    models: null,
    providerScope: null,
    timeoutMs: 30000,
  });
  state = await waitForFinish(service.url);
  assert.equal(state.mode, "representative");

  // ---- 缺省 / null → representative（API 默认保持向后兼容行为）----
  for (const body of [{}, { providers: null }, { mode: null }, { mode: undefined }]) {
    started = await postCheck(service.url, body);
    assert.equal(started.status, 202, `body=${JSON.stringify(body)} 应被接受`);
    assert.equal(started.body.mode, "representative", `body=${JSON.stringify(body)} 的 mode 应为 representative`);
    assert.equal(started.body.selected, null);
    state = await waitForFinish(service.url);
    assert.equal(state.mode, "representative");
  }

  // ---- selected + providers 子集：两者同时生效 ----
  started = await postCheck(service.url, { mode: "selected", providers: ["p1"] });
  assert.equal(started.status, 202);
  assert.deepEqual(started.body, {
    started: true,
    selected: ["p1"],
    mode: "selected",
    models: null,
    providerScope: null,
    timeoutMs: 30000,
  });
  state = await waitForFinish(service.url);
  assert.equal(state.mode, "selected");
  assert.deepEqual(state.selected, ["p1"]);
});

// ============================================================
// 3. selected 模式端到端：多模型汇总（ok / partial / 全失败）
// ============================================================
const MULTI_PROVIDERS = [
  { id: "multi-ok", name: "Multi OK", off: false },
  { id: "multi-partial", name: "Multi Partial", off: false },
  { id: "multi-fail", name: "Multi Fail", off: false },
  { id: "mix-ce", name: "Chat + Embed", off: false },
  { id: "mix-img", name: "Chat + Image", off: false },
  { id: "img-only", name: "Image Only", off: false },
  { id: "off-one", name: "Off One", off: true },
  { id: "no-models", name: "No Models", off: false },
];

const gwModel = (id, price = "0.000001") => ({
  id,
  modalities: { input: ["text"] },
  pricing: { prompt: price },
  reasoning: false,
});

const MULTI_MODELS = [
  gwModel("multi-ok/chat-a", "0.000001"),
  gwModel("multi-ok/chat-b", "0.000002"),
  gwModel("multi-ok/chat-c", "0.000003"),
  gwModel("multi-partial/ok-model", "0.000001"),
  gwModel("multi-partial/bad-auth", "0.000002"),
  gwModel("multi-partial/bad-model", "0.000003"),
  gwModel("multi-fail/fail-auth", "0.000001"),
  gwModel("multi-fail/fail-upstream", "0.000002"),
  gwModel("mix-ce/chat-x", "0.000001"),
  gwModel("mix-ce/text-embedding-3-small", "0.0000001"),
  gwModel("mix-img/chat-y", "0.000001"),
  { id: "mix-img/gpt-image-1" },
  { id: "img-only/gpt-image-1" },
  { id: "img-only/tts-1" },
];

const MULTI_HANDLERS = {
  "multi-ok/chat-a": { chat: okChat() },
  "multi-ok/chat-b": { chat: okChat() },
  "multi-ok/chat-c": { chat: okChat() },
  "multi-partial/ok-model": { chat: okChat() },
  "multi-partial/bad-auth": { chat: authFail() },
  // 模型类失败 → 4 种协议都试一遍，最终取第一次尝试（chat）的 model
  "multi-partial/bad-model": {
    chat: modelMismatch(),
    responses: modelMismatch(),
    messages: modelMismatch(),
    gemini: modelMismatch(),
  },
  "multi-fail/fail-auth": { chat: authFail() },
  "multi-fail/fail-upstream": { chat: upstreamFail() },
  "mix-ce/chat-x": { chat: okChat() },
  "mix-ce/text-embedding-3-small": { embeddings: okEmbeddings() },
  "mix-img/chat-y": { chat: okChat() },
};

test("selected 模式：多模型供应商按 ok / partial / 全失败汇总，单模型行镜像、明细字段齐备", async (t) => {
  const { gateway, service, started } = await runCheck(t, {
    providers: MULTI_PROVIDERS,
    models: MULTI_MODELS,
    dispatch: dispatchByModel(MULTI_HANDLERS),
    body: { mode: "selected" },
  });
  assert.equal(started.status, 202);
  assert.equal(started.body.mode, "selected");

  const state = await waitForFinish(service.url);
  assert.equal(state.running, false);
  assert.equal(state.error, "");
  assert.equal(state.mode, "selected");
  assert.equal(state.total, MULTI_PROVIDERS.length, "total 仍按供应商数计");
  assert.equal(state.done, MULTI_PROVIDERS.length);
  assert.deepEqual(
    state.results.map((r) => r.id),
    MULTI_PROVIDERS.map((p) => p.id),
    "结果顺序应与 providers.json 一致",
  );
  const byId = Object.fromEntries(state.results.map((r) => [r.id, r]));

  // ---- multi-ok：3 个聊天模型全可用 ----
  const ok = byId["multi-ok"];
  assert.equal(ok.status, "ok");
  assert.equal(ok.label, "可用");
  assert.equal(ok.models.length, 3);
  assert.equal(ok.okModels, 3);
  assert.equal(ok.totalModels, 3);
  assert.equal(ok.model, "", "多模型时供应商行不再绑定单个模型");
  assert.equal(ok.protocol, "");
  assert.deepEqual(ok.attempts, [], "多模型时供应商行不再带逐次尝试");
  assert.equal(ok.httpStatus, null);
  assert.equal(typeof ok.latencyMs, "number", "多模型延迟应为数字（可用模型平均延迟）");
  assert.ok(ok.detail.includes("3 / 3"), "detail 应含「3 / 3 个模型可用」，实际：" + ok.detail);
  assert.deepEqual(
    ok.models.map((m) => m.model),
    ["chat-a", "chat-b", "chat-c"],
    "models 顺序应与 /v1/models 一致",
  );
  for (const m of ok.models) {
    assert.equal(m.protocol, "chat", `${m.model} 应命中 chat 协议`);
    assert.equal(m.status, "ok");
    assert.equal(m.label, "可用");
    assert.equal(typeof m.latencyMs, "number");
    assert.equal(typeof m.httpStatus, "number");
    assert.equal(typeof m.detail, "string");
    assert.ok(Array.isArray(m.attempts) && m.attempts.length === 1, `${m.model} 应有 1 条 attempts`);
    assert.equal(m.attempts[0].protocol, "chat");
    assert.equal(m.attempts[0].status, "ok");
    assert.ok(m.at, `${m.model} 应有 at 时间戳`);
  }

  // ---- multi-partial：1 个可用 + 2 个失败 → partial ----
  const partial = byId["multi-partial"];
  assert.equal(partial.status, "partial", "有可用有失败应汇总为 partial");
  assert.equal(partial.label, "部分可用");
  assert.equal(partial.okModels, 1);
  assert.equal(partial.totalModels, 3);
  assert.equal(partial.models.length, 3);
  assert.equal(partial.model, "");
  assert.equal(partial.protocol, "");
  assert.deepEqual(partial.attempts, []);
  assert.ok(partial.detail.includes("1 / 3"), "detail 应含「1 / 3 个模型可用」，实际：" + partial.detail);
  assert.ok(partial.detail.includes("bad-auth"), "detail 应含首个异常模型名，实际：" + partial.detail);
  assert.ok(partial.detail.includes("Invalid API key"), "detail 应含首个异常的报错摘要");
  const pModels = Object.fromEntries(partial.models.map((m) => [m.model, m]));
  assert.deepEqual(Object.keys(pModels), ["ok-model", "bad-auth", "bad-model"], "models 顺序应与 /v1/models 一致");
  assert.equal(pModels["ok-model"].status, "ok");
  assert.equal(pModels["bad-auth"].status, "auth");
  assert.equal(pModels["bad-auth"].label, "密钥 / 登录失效");
  assert.equal(pModels["bad-auth"].httpStatus, 401);
  assert.equal(pModels["bad-model"].status, "model");
  assert.equal(pModels["bad-model"].protocol, "chat", "全协议失败时 protocol 取第一次尝试");
  assert.equal(pModels["bad-model"].attempts.length, 4, "模型类失败应把 4 种协议都试一遍");
  assert.deepEqual(
    pModels["bad-model"].attempts.map((a) => a.protocol),
    ["chat", "responses", "messages", "gemini"],
  );
  assert.equal(typeof partial.latencyMs, "number", "部分可用时延迟取可用模型的平均延迟");

  // ---- multi-fail：2 个模型全失败 → 取第一个模型的状态 ----
  const fail = byId["multi-fail"];
  assert.equal(fail.status, "auth", "全部失败应取第一个模型的状态");
  assert.equal(fail.label, "密钥 / 登录失效");
  assert.equal(fail.okModels, 0);
  assert.equal(fail.totalModels, 2);
  assert.equal(fail.models.length, 2);
  assert.equal(fail.model, "");
  assert.equal(fail.protocol, "");
  assert.deepEqual(fail.attempts, []);
  assert.equal(fail.httpStatus, null);
  assert.ok(fail.detail.includes("0 / 2"), "detail 应含「0 / 2 个模型可用」，实际：" + fail.detail);
  assert.ok(fail.detail.includes("fail-auth"), "detail 应含首个异常模型名");
  assert.deepEqual(
    fail.models.map((m) => [m.model, m.status]),
    [
      ["fail-auth", "auth"],
      ["fail-upstream", "upstream"],
    ],
  );

  // ---- 历史摘要：partial 单独计数（ok 3 / partial 1 / bad 1 / idle 3）----
  const list = await getHistory(service.url);
  assert.equal(list.items.length, 1);
  assert.deepEqual(
    list.items[0].summary,
    { ok: 3, partial: 1, bad: 1, idle: 3 },
    "ok: multi-ok / mix-ce / mix-img；partial: multi-partial；bad: multi-fail；idle: img-only / off-one / no-models",
  );
});

test("selected 模式：混合能力（chat + embedding 都测、chat + image 只测 chat）、非文本 / 停用 / 无模型", async (t) => {
  const { gateway, service, started } = await runCheck(t, {
    providers: MULTI_PROVIDERS,
    models: MULTI_MODELS,
    dispatch: dispatchByModel(MULTI_HANDLERS),
    body: { mode: "selected" },
  });
  assert.equal(started.status, 202);
  const state = await waitForFinish(service.url);
  const byId = Object.fromEntries(state.results.map((r) => [r.id, r]));
  const infos = gateway.infos();

  // ---- mix-ce：1 聊天 + 1 向量 → 两者都探测，各走各的协议 ----
  const ce = byId["mix-ce"];
  assert.equal(ce.status, "ok");
  assert.equal(ce.okModels, 2);
  assert.equal(ce.totalModels, 2);
  assert.equal(ce.models.length, 2);
  assert.deepEqual(
    ce.models.map((m) => [m.model, m.protocol, m.status]),
    [
      ["chat-x", "chat", "ok"],
      ["text-embedding-3-small", "embeddings", "ok"],
    ],
  );
  assert.ok(ce.detail.includes("2 / 2"), "detail 应含「2 / 2 个模型可用」，实际：" + ce.detail);
  assert.ok(
    infos.some((i) => i.model === "mix-ce/chat-x" && i.protocol === "chat"),
    "聊天模型应走 /v1/chat/completions",
  );
  assert.ok(
    infos.some((i) => i.model === "mix-ce/text-embedding-3-small" && i.protocol === "embeddings"),
    "向量模型应走 /v1/embeddings",
  );
  const embedCall = gateway.calls.find((c) => callInfo(c).model === "mix-ce/text-embedding-3-small");
  assert.deepEqual(embedCall.body, { model: "mix-ce/text-embedding-3-small", input: "ping" }, "embeddings 请求体应最小");
  assert.equal(
    infos.some((i) => i.model === "mix-ce/text-embedding-3-small" && i.protocol === "chat"),
    false,
    "向量模型不应走 chat 协议",
  );

  // ---- mix-img：1 聊天 + 1 生图 → 只探测聊天模型，生图模型不进入 models、零请求 ----
  const img = byId["mix-img"];
  assert.equal(img.models.length, 1, "生图模型不应进入 models");
  assert.equal(img.totalModels, 1);
  assert.equal(img.okModels, 1);
  assert.equal(img.status, "ok");
  assert.deepEqual(img.models.map((m) => [m.model, m.protocol]), [["chat-y", "chat"]]);
  // 只探测了 1 个模型 → 供应商行镜像该模型（单模型直接镜像）
  assert.equal(img.model, "chat-y", "单模型供应商行应镜像模型名");
  assert.equal(img.protocol, "chat");
  assert.equal(img.attempts.length, 1);
  assert.equal(img.attempts[0].protocol, "chat");
  assert.equal(img.models[0].detail, img.detail, "单模型时供应商行 detail 应镜像该模型");
  assert.equal(
    gateway.calls.some((c) => callInfo(c).model === "mix-img/gpt-image-1"),
    false,
    "生图模型不应收到任何请求",
  );

  // ---- img-only：仅非文本模型 → nontext、零请求、无模型明细 ----
  const nontext = byId["img-only"];
  assert.equal(nontext.status, "nontext");
  assert.equal(nontext.label, "仅非文本模型");
  assert.deepEqual(nontext.models, []);
  assert.equal(nontext.okModels, 0);
  assert.equal(nontext.totalModels, 0);
  assert.equal(nontext.model, "");
  assert.equal(nontext.protocol, "");
  assert.deepEqual(nontext.attempts, []);
  assert.equal(nontext.latencyMs, null);
  assert.equal(nontext.httpStatus, null);
  assert.equal(
    gateway.calls.some((c) => callInfo(c).provider === "img-only"),
    false,
    "仅非文本模型的供应商不应收到任何请求",
  );

  // ---- off-one：已停用 → skipped，无模型明细、零请求 ----
  const off = byId["off-one"];
  assert.equal(off.status, "skipped");
  assert.equal(off.label, "已停用");
  assert.deepEqual(off.models, []);
  assert.equal(off.okModels, 0);
  assert.equal(off.totalModels, 0);
  assert.equal(gateway.calls.some((c) => callInfo(c).provider === "off-one"), false);

  // ---- no-models：网关没有该供应商的模型 → nomodel ----
  const none = byId["no-models"];
  assert.equal(none.status, "nomodel");
  assert.equal(none.label, "无可用模型");
  assert.deepEqual(none.models, []);
  assert.equal(none.okModels, 0);
  assert.equal(none.totalModels, 0);
  assert.equal(gateway.calls.some((c) => callInfo(c).provider === "no-models"), false);

  // ---- 模型级进度：modelTotal = 各供应商待探测模型数之和 ----
  const expectedModels = state.results.reduce((n, r) => n + r.totalModels, 0);
  assert.equal(state.modelTotal, 11, "3 + 3 + 2 + 2 + 1 = 11 个待探测模型");
  assert.equal(state.modelTotal, expectedModels, "modelTotal 应等于各供应商 totalModels 之和");
  assert.equal(state.modelDone, state.modelTotal, "结束后 modelDone 应等于 modelTotal");
  assert.equal(state.total, MULTI_PROVIDERS.length);
  assert.equal(state.done, MULTI_PROVIDERS.length);

  // 网关侧：生图 / 语音模型零请求
  assert.equal(
    infos.some((i) => /gpt-image-1|tts-1/.test(i.model)),
    false,
    "非文本模型一律不发请求",
  );
  // 每个聊天模型各 1 条 chat 请求（bad-model 额外回退 3 次）
  const chatCallsFor = (provider) =>
    infos.filter((i) => i.provider === provider && i.protocol === "chat").length;
  assert.equal(chatCallsFor("multi-ok"), 3, "multi-ok 的 3 个模型各探测 1 次");
  assert.equal(chatCallsFor("multi-partial"), 3, "multi-partial 的 3 个模型各探测 1 次");
  assert.equal(chatCallsFor("multi-fail"), 2);
  assert.equal(chatCallsFor("mix-img"), 1, "mix-img 只有聊天模型被探测");
});

test("selected 模式：运行中 total / modelTotal / modelDone 反映供应商级与模型级进度", async (t) => {
  const { service, started } = await runCheck(t, {
    providers: MULTI_PROVIDERS,
    models: MULTI_MODELS,
    dispatch: dispatchByModel(MULTI_HANDLERS),
    body: { mode: "selected" },
    delayMs: 250,
  });
  assert.equal(started.status, 202);

  // 探测有 250ms 延迟：第一波还没回来时观察中间态
  let mid = null;
  for (let i = 0; i < 40; i++) {
    await sleep(20);
    const s = await getState(service.url);
    if (s.results.length === MULTI_PROVIDERS.length && s.modelTotal > 0) {
      mid = s;
      break;
    }
  }
  assert.ok(mid, "应能观察到检测进行中的中间态");
  assert.equal(mid.running, true, "中间态应仍是 running");
  assert.equal(mid.total, MULTI_PROVIDERS.length, "total 在开始时即为供应商数");
  assert.equal(mid.modelTotal, 11, "modelTotal 在开始时即为待探测模型总数");
  assert.equal(mid.modelDone, 0, "还没有模型探测完成");
  assert.equal(mid.done, 3, "skipped / nomodel / nontext 的 3 个供应商应立即算完成");
  assert.equal(mid.results.filter((r) => r.status === "pending").length, 5, "5 个供应商仍在 pending");

  const state = await waitForFinish(service.url);
  assert.equal(state.running, false);
  assert.equal(state.done, MULTI_PROVIDERS.length, "结束时 done 应等于供应商数");
  assert.equal(state.modelDone, state.modelTotal, "结束时 modelDone 应等于 modelTotal");
});

// ============================================================
// 4. representative 模式（快速）
// ============================================================
test("representative 模式：每供应商只测 1 个代表模型，供应商行镜像该模型、不会出现 partial", async (t) => {
  const { gateway, service, started } = await runCheck(t, {
    providers: MULTI_PROVIDERS,
    models: MULTI_MODELS,
    dispatch: dispatchByModel(MULTI_HANDLERS),
    body: { mode: "representative" },
  });
  assert.equal(started.status, 202);
  assert.equal(started.body.mode, "representative");

  const state = await waitForFinish(service.url);
  assert.equal(state.mode, "representative");
  assert.equal(state.total, MULTI_PROVIDERS.length);
  assert.equal(state.done, MULTI_PROVIDERS.length);
  assert.equal(state.modelTotal, 5, "每供应商 1 个代表模型：multi-ok / multi-partial / multi-fail / mix-ce / mix-img");
  assert.equal(state.modelDone, 5);
  const byId = Object.fromEntries(state.results.map((r) => [r.id, r]));

  // 任何供应商都不应是 partial，且最多 1 个模型
  for (const r of state.results) {
    assert.notEqual(r.status, "partial", `${r.id} 在快速模式下不应出现 partial`);
    assert.ok(r.models.length <= 1, `${r.id} 最多只有 1 个模型明细`);
    assert.equal(r.totalModels, r.models.length);
  }

  // multi-ok：挑最便宜的聊天模型 chat-a
  const ok = byId["multi-ok"];
  assert.equal(ok.status, "ok");
  assert.equal(ok.models.length, 1);
  assert.equal(ok.models[0].model, "chat-a", "应挑最便宜的聊天模型");
  assert.equal(ok.model, "chat-a", "单模型时供应商行应镜像模型名");
  assert.equal(ok.protocol, "chat");
  assert.equal(ok.detail, ok.models[0].detail, "供应商行 detail 应镜像该模型");
  assert.equal(ok.latencyMs, ok.models[0].latencyMs);
  assert.deepEqual(ok.attempts, ok.models[0].attempts, "供应商行 attempts 应镜像该模型");
  assert.equal(ok.okModels, 1);
  assert.equal(ok.totalModels, 1);

  // multi-partial：最便宜的是 ok-model（可用）→ 整家 ok
  const partial = byId["multi-partial"];
  assert.equal(partial.models.length, 1);
  assert.equal(partial.models[0].model, "ok-model");
  assert.equal(partial.status, "ok");

  // multi-fail：最便宜的是 fail-auth → auth
  const fail = byId["multi-fail"];
  assert.equal(fail.models.length, 1);
  assert.equal(fail.models[0].model, "fail-auth");
  assert.equal(fail.status, "auth");
  assert.equal(fail.label, "密钥 / 登录失效");
  assert.equal(fail.detail, fail.models[0].detail);

  // mix-ce：聊天优先 → chat-x
  const ce = byId["mix-ce"];
  assert.equal(ce.models.length, 1);
  assert.equal(ce.models[0].model, "chat-x");
  assert.equal(ce.models[0].protocol, "chat");
  assert.equal(ce.status, "ok");

  // 其余三家：nontext / skipped / nomodel
  assert.equal(byId["img-only"].status, "nontext");
  assert.equal(byId["off-one"].status, "skipped");
  assert.equal(byId["no-models"].status, "nomodel");

  // 网关侧：每个供应商只收到 1 条请求
  const infos = gateway.infos();
  for (const provider of ["multi-ok", "multi-partial", "multi-fail", "mix-ce", "mix-img"]) {
    const calls = infos.filter((i) => i.provider === provider);
    assert.equal(calls.length, 1, `${provider} 在快速模式下只应收到 1 条请求，实际 ${calls.length}`);
  }
  assert.deepEqual(
    infos.map((i) => i.model).sort(),
    [
      "mix-ce/chat-x",
      "mix-img/chat-y",
      "multi-fail/fail-auth",
      "multi-ok/chat-a",
      "multi-partial/ok-model",
    ],
    "只探测每个供应商的 1 个代表模型",
  );
  assert.equal(infos.some((i) => i.protocol === "embeddings"), false, "快速模式聊天优先，不会去测向量模型");
});

test("representative 模式：缺省 mode（无 body）与显式 mode 行为一致", async (t) => {
  const { gateway, service } = await runCheck(t, {
    providers: MULTI_PROVIDERS,
    models: MULTI_MODELS,
    dispatch: dispatchByModel(MULTI_HANDLERS),
    body: undefined,
  });
  const state = await waitForFinish(service.url);
  assert.equal(state.mode, "representative");
  assert.equal(state.modelTotal, 5);
  assert.equal(state.modelDone, 5);
  for (const r of state.results) assert.ok(r.models.length <= 1);
  const infos = gateway.infos();
  assert.equal(infos.length, 5, "缺省模式与快速模式一致：5 条请求");
  assert.equal(infos.some((i) => i.protocol === "embeddings"), false);
});

// ============================================================
// 5. baseAPI 协议优先
// ============================================================
test("baseAPI 协议优先：responses / anthropic / gemini 首选各自协议，无或未知 baseAPI 仍从 chat 开始", async (t) => {
  const providers = [
    { id: "api-resp", name: "Responses API", off: false, baseAPI: "responses" },
    { id: "api-anth", name: "Anthropic API", off: false, baseAPI: "anthropic" },
    { id: "api-gem", name: "Gemini API", off: false, baseAPI: "gemini" },
    { id: "api-chat", name: "Chat API", off: false, baseAPI: "chat" },
    { id: "api-plain", name: "Plain API", off: false },
    { id: "api-unknown", name: "Unknown API", off: false, baseAPI: "whatever" },
  ];
  const models = providers.map((p) => gwModel(p.id + "/m1"));
  const handlers = {
    "api-resp/m1": { responses: okResponses(), chat: upstreamFail() },
    "api-anth/m1": { messages: okMessages(), chat: upstreamFail() },
    "api-gem/m1": { gemini: okGemini(), chat: upstreamFail() },
    "api-chat/m1": { chat: okChat() },
    "api-plain/m1": { chat: okChat() },
    "api-unknown/m1": { chat: okChat() },
  };

  const { gateway, service, started } = await runCheck(t, {
    providers,
    models,
    dispatch: dispatchByModel(handlers),
    body: { mode: "selected" },
  });
  assert.equal(started.status, 202);
  const state = await waitForFinish(service.url);
  assert.equal(state.error, "");
  const byId = Object.fromEntries(state.results.map((r) => [r.id, r]));

  // responses 优先
  const resp = byId["api-resp"];
  assert.equal(resp.status, "ok");
  assert.equal(resp.protocol, "responses");
  assert.equal(resp.attempts.length, 1, "首选协议成功时只应有 1 次尝试");
  assert.equal(resp.attempts[0].protocol, "responses");
  assert.equal(resp.models[0].protocol, "responses");
  assert.equal(resp.models[0].attempts.length, 1);
  assert.equal(
    gateway.calls.some((c) => callInfo(c).provider === "api-resp" && protocolOf(c) === "chat"),
    false,
    "responses 成功时不应再打 chat 端点",
  );

  // anthropic → messages（带 anthropic-version 头）
  const anth = byId["api-anth"];
  assert.equal(anth.status, "ok");
  assert.equal(anth.protocol, "messages");
  assert.equal(anth.attempts.length, 1);
  assert.equal(anth.attempts[0].protocol, "messages");
  const anthCall = gateway.calls.find((c) => callInfo(c).provider === "api-anth");
  assert.equal(protocolOf(anthCall), "messages");
  assert.equal(anthCall.headers["anthropic-version"], "2023-06-01", "messages 请求应带 anthropic-version 头");
  assert.equal(
    gateway.calls.some((c) => callInfo(c).provider === "api-anth" && protocolOf(c) === "chat"),
    false,
    "messages 成功时不应再打 chat 端点",
  );

  // gemini → gemini（模型名在路径里，/ 编码成 %2F）
  const gem = byId["api-gem"];
  assert.equal(gem.status, "ok");
  assert.equal(gem.protocol, "gemini");
  assert.equal(gem.attempts.length, 1);
  assert.equal(gem.attempts[0].protocol, "gemini");
  const gemCall = gateway.calls.find((c) => callInfo(c).provider === "api-gem");
  assert.equal(gemCall.path, "/v1beta/models/api-gem%2Fm1:generateContent");

  // baseAPI: chat / 无 baseAPI / 未知 baseAPI → 都从 chat 开始
  for (const id of ["api-chat", "api-plain", "api-unknown"]) {
    const r = byId[id];
    assert.equal(r.status, "ok", `${id} 应可用`);
    assert.equal(r.protocol, "chat", `${id} 应命中 chat`);
    assert.equal(r.attempts.length, 1, `${id} 只应有 1 次尝试`);
    assert.equal(r.attempts[0].protocol, "chat", `${id} 的第一个尝试应是 chat`);
  }
  assert.equal(byId["api-plain"].attempts.length, 1, "无 baseAPI 的供应商仍从 chat 开始");
});

test("baseAPI 协议优先：首选协议模型类失败 → 按 CHAT_CHAIN 剩余顺序回退", async (t) => {
  const providers = [
    { id: "fb-chat", name: "Fallback to Chat", off: false, baseAPI: "responses" },
    { id: "fb-messages", name: "Fallback to Messages", off: false, baseAPI: "responses" },
    { id: "fb-all", name: "All Fail", off: false, baseAPI: "anthropic" },
  ];
  const models = providers.map((p) => gwModel(p.id + "/m1"));
  const handlers = {
    // responses 模型类失败 → chat 成功
    "fb-chat/m1": { responses: modelMismatch(), chat: okChat() },
    // responses → chat 都模型类失败 → messages 成功
    "fb-messages/m1": { responses: modelMismatch(), chat: modelMismatch(), messages: okMessages() },
    // 4 种协议都失败
    "fb-all/m1": {
      messages: modelMismatch(),
      chat: modelMismatch(),
      responses: modelMismatch(),
      gemini: modelMismatch(),
    },
  };

  const { gateway, service, started } = await runCheck(t, {
    providers,
    models,
    dispatch: dispatchByModel(handlers),
    body: { mode: "selected" },
  });
  assert.equal(started.status, 202);
  const state = await waitForFinish(service.url);
  const byId = Object.fromEntries(state.results.map((r) => [r.id, r]));

  const fbChat = byId["fb-chat"];
  assert.equal(fbChat.status, "ok");
  assert.equal(fbChat.protocol, "chat");
  assert.deepEqual(
    fbChat.attempts.map((a) => a.protocol),
    ["responses", "chat"],
    "baseAPI=responses 时回退顺序应为 responses → chat → …",
  );
  assert.deepEqual(
    fbChat.attempts.map((a) => a.status),
    ["model", "ok"],
  );

  const fbMsg = byId["fb-messages"];
  assert.equal(fbMsg.status, "ok");
  assert.equal(fbMsg.protocol, "messages");
  assert.deepEqual(
    fbMsg.attempts.map((a) => a.protocol),
    ["responses", "chat", "messages"],
    "回退链应为 responses → chat → messages → gemini",
  );

  // 全失败：取第一次尝试（baseAPI 对应的 messages）
  const all = byId["fb-all"];
  assert.equal(all.status, "model");
  assert.equal(all.protocol, "messages", "全失败时取第一次尝试的协议");
  assert.deepEqual(
    all.attempts.map((a) => a.protocol),
    ["messages", "chat", "responses", "gemini"],
  );
  assert.equal(all.attempts.length, 4);
  assert.equal(all.models[0].attempts.length, 4, "模型级 attempts 也应记满 4 条");

  // 网关侧顺序核对：fb-chat 的第一次请求就是 /v1/responses
  const fbCalls = gateway.calls.filter((c) => callInfo(c).provider === "fb-chat");
  assert.deepEqual(
    fbCalls.map((c) => protocolOf(c)),
    ["responses", "chat"],
  );
});

// ============================================================
// 6. 历史：嵌套 models 记录结构 + 旧记录兼容
// ============================================================
test("历史记录（嵌套 models）：摘要带 mode 且不含明细，详情 record 含嵌套 models[]，summary 四元组正确", async (t) => {
  const providers = [
    { id: "multi-ok", name: "Multi OK", off: false },
    { id: "multi-partial", name: "Multi Partial", off: false },
  ];
  const models = [
    gwModel("multi-ok/chat-a"),
    gwModel("multi-ok/chat-b"),
    gwModel("multi-ok/chat-c"),
    gwModel("multi-partial/ok-model"),
    gwModel("multi-partial/bad-auth"),
    gwModel("multi-partial/bad-model"),
  ];
  const { service, cfg, started } = await runCheck(t, {
    providers,
    models,
    dispatch: dispatchByModel(MULTI_HANDLERS),
    body: { mode: "selected" },
  });
  assert.equal(started.status, 202);
  const state = await waitForFinish(service.url);

  // ---- 列表摘要 ----
  const list = await getHistory(service.url);
  assert.equal(list.items.length, 1);
  const item = list.items[0];
  assert.equal(item.mode, "selected", "摘要应带本次检测的粒度");
  assert.equal(item.scope, "all");
  assert.equal(item.selected, null);
  assert.equal(item.total, 2);
  assert.deepEqual(item.summary, { ok: 1, partial: 1, bad: 0, idle: 0 }, "1 个可用 + 1 个部分可用");
  assert.equal("results" in item, false, "列表摘要不应包含 results");
  const itemText = JSON.stringify(item);
  for (const needle of ["attempts", "models", "chat-a", "bad-auth"]) {
    assert.equal(itemText.includes(needle), false, `列表摘要不应包含「${needle}」明细`);
  }

  // ---- 详情记录 ----
  const record = await getRecord(service.url, item.id);
  assert.equal(record.mode, "selected");
  assert.deepEqual(record.summary, { ok: 1, partial: 1, bad: 0, idle: 0 });
  assert.equal(record.total, record.results.length);
  assert.equal(record.results.length, state.results.length);
  for (let i = 0; i < record.results.length; i++) {
    const stored = record.results[i];
    const live = state.results[i];
    assert.equal(stored.id, live.id);
    assert.equal(stored.status, live.status);
    assert.equal(stored.label, live.label);
    assert.equal(stored.okModels, live.okModels);
    assert.equal(stored.totalModels, live.totalModels);
    assert.equal(stored.detail, live.detail);
    assert.deepEqual(stored.models, live.models, `${live.id} 的嵌套 models[] 应与本次结果一致`);
    assert.equal(stored.models.length, live.models.length);
  }
  // 嵌套 models[] 里的每个模型都带 attempts 明细
  const partial = record.results.find((r) => r.id === "multi-partial");
  assert.equal(partial.models.length, 3);
  for (const m of partial.models) {
    assert.ok(Array.isArray(m.attempts), `${m.model} 应持久化 attempts`);
    assert.ok(m.attempts.length >= 1);
    for (const a of m.attempts) {
      assert.deepEqual(Object.keys(a).sort(), ["detail", "httpStatus", "latencyMs", "protocol", "status"]);
    }
  }
  assert.equal(JSON.stringify(record).includes("sk-secret"), false, "历史记录不应含密钥");

  // ---- 落盘文件里同样带 mode 与嵌套 models ----
  const onDisk = JSON.parse(readFileSync(join(cfg, HISTORY_FILE), "utf8"));
  assert.equal(onDisk.records.length, 1);
  assert.equal(onDisk.records[0].mode, "selected", "落盘记录应带 mode");
  assert.deepEqual(onDisk.records[0].summary, { ok: 1, partial: 1, bad: 0, idle: 0 });
  const onDiskPartial = onDisk.records[0].results.find((r) => r.id === "multi-partial");
  assert.equal(onDiskPartial.models.length, 3, "落盘记录应带嵌套 models[]");
  assert.equal(onDiskPartial.status, "partial");
});

test("历史兼容：旧记录（无 mode / models、三元组 summary、带 attempts）启动后被规整", async (t) => {
  const cfg = makeConfigDir(t, []);
  writeFileSync(
    join(cfg, HISTORY_FILE),
    JSON.stringify({
      version: 1,
      records: [
        {
          id: "old-1",
          startedAt: "2026-12-16T00:00:00.000Z",
          finishedAt: "2026-12-16T00:00:05.000Z",
          gateway: "http://127.0.0.1:3425",
          error: "",
          scope: "all",
          selected: null,
          total: 2,
          summary: { ok: 1, bad: 1, idle: 0 },
          results: [
            {
              id: "p-old-ok",
              name: "Old OK",
              status: "ok",
              label: "可用",
              model: "m1",
              protocol: "chat",
              latencyMs: 12,
              httpStatus: 200,
              detail: "pong",
              attempts: [{ protocol: "chat", status: "ok", httpStatus: 200, latencyMs: 12, detail: "pong" }],
              at: "2026-12-16T00:00:05.000Z",
            },
            {
              id: "p-old-bad",
              name: "Old Bad",
              status: "auth",
              label: "密钥 / 登录失效",
              model: "m2",
              protocol: "chat",
              latencyMs: 8,
              httpStatus: 401,
              detail: "Invalid API key",
              attempts: [{ protocol: "chat", status: "auth", httpStatus: 401, latencyMs: 8, detail: "Invalid API key" }],
              at: "2026-12-16T00:00:05.000Z",
            },
          ],
        },
      ],
    }),
    "utf8",
  );
  const service = await startServiceFor(t, cfg);

  // 摘要：mode 回落 representative，summary 重算为四元组
  const list = await getHistory(service.url);
  assert.equal(list.items.length, 1);
  const item = list.items[0];
  assert.equal(item.mode, "representative", "旧记录没有 mode 应回落到 representative");
  assert.equal(item.total, 2);
  assert.deepEqual(item.summary, { ok: 1, partial: 0, bad: 1, idle: 0 }, "summary 应重算并补 partial: 0");
  assert.equal("results" in item, false);

  // 详情：mode / models / okModels / totalModels 补齐，旧字段与 attempts 保留
  const record = await getRecord(service.url, "old-1");
  assert.equal(record.mode, "representative");
  assert.deepEqual(record.summary, { ok: 1, partial: 0, bad: 1, idle: 0 });
  const [ok, bad] = record.results;
  for (const r of record.results) {
    assert.deepEqual(r.models, [], "旧记录没有 models[] 时应补空数组");
    assert.equal(r.totalModels, 0, "旧记录缺 totalModels 时应补 0");
    assert.equal(r.protocol, "chat", "旧字段 protocol 应保留");
    assert.equal(r.attempts.length, 1, "旧记录 attempts 应保留");
  }
  assert.equal(ok.okModels, 1, "status=ok 的旧记录 okModels 回推为 1");
  assert.equal(ok.model, "m1");
  assert.equal(ok.latencyMs, 12);
  assert.equal(ok.detail, "pong");
  assert.equal(bad.okModels, 0, "status=auth 的旧记录 okModels 回推为 0");
  assert.equal(bad.detail, "Invalid API key");
});

// ============================================================
// 7. /api/providers 的 modelCount
// ============================================================
test("/api/providers：modelCount 等于网关里该供应商的模型数（无模型为 0），不暴露 baseAPI", async (t) => {
  const providers = [
    { id: "p-two", name: "Two Models", off: false, apiKey: "sk-secret-a", baseAPI: "responses" },
    { id: "p-one", name: "One Model", off: false, baseAPI: "anthropic" },
    { id: "p-zero", name: "Zero Models", off: false },
    { id: "p-off", name: "Off", off: true },
  ];
  const models = [gwModel("p-two/m1"), gwModel("p-two/m2"), gwModel("p-one/m1"), { id: "p-off/image-1" }];
  const { service } = await runCheck(t, { providers, models, dispatch: () => jsonRes(500, {}), post: false });

  const res = await fetch(service.url + "api/providers");
  assert.equal(res.status, 200);
  const body = await res.json();
  const byId = Object.fromEntries(body.providers.map((p) => [p.id, p]));
  assert.deepEqual(
    body.providers.map((p) => p.id),
    ["p-two", "p-one", "p-zero", "p-off"],
    "顺序应与 providers.json 一致",
  );
  assert.equal(byId["p-two"].modelCount, 2);
  assert.equal(byId["p-one"].modelCount, 1);
  assert.equal(byId["p-zero"].modelCount, 0, "网关正常但该供应商没有模型 → 0");
  assert.equal(byId["p-off"].modelCount, 1, "停用供应商在网关里仍可能列着模型，照实计数");
  for (const p of body.providers) {
    // 字段白名单追加 models（该供应商在网关里的模型列表，元素为 { id, kind }）
    assert.deepEqual(Object.keys(p).sort(), ["id", "modelCount", "models", "name", "off"], "字段白名单不应被破坏");
  }
  // baseAPI 只在服务端内部用于协议优先级，不能出现在响应里
  const text = JSON.stringify(body);
  for (const needle of ["baseAPI", "responses", "anthropic", "sk-secret"]) {
    assert.equal(text.includes(needle), false, `响应里不应出现「${needle}」`);
  }
});

test("/api/providers：网关不可达或 /v1/models 失败时仍 200，modelCount 一律 null", async (t) => {
  const providers = [
    { id: "p-a", name: "A", off: false },
    { id: "p-b", name: "B", off: true },
  ];

  // 1) 网关 /v1/models 返回 500
  const failing = await runCheck(t, {
    providers,
    models: [],
    dispatch: () => jsonRes(500, {}),
    modelsFail: true,
    post: false,
  });
  const res1 = await fetch(failing.service.url + "api/providers");
  assert.equal(res1.status, 200);
  const body1 = await res1.json();
  assert.equal(body1.providers.length, 2);
  for (const p of body1.providers) assert.equal(p.modelCount, null, "读不到模型列表时 modelCount 应为 null");

  // 2) 网关完全连不上（没人监听的端口）
  const probe = http.createServer();
  await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const deadPort = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  useGatewayAddr(t, `127.0.0.1:${deadPort}`);
  const cfg = makeConfigDir(t, providers);
  const service = await startServiceFor(t, cfg);
  const res2 = await fetch(service.url + "api/providers");
  assert.equal(res2.status, 200, "网关不可达不应让 /api/providers 报错");
  const body2 = await res2.json();
  assert.equal(body2.providers.length, 2);
  for (const p of body2.providers) {
    assert.equal(p.modelCount, null, "网关不可达时 modelCount 应为 null");
    assert.equal(typeof p.off, "boolean");
    assert.equal(typeof p.name, "string");
  }
});

// ============================================================
// 8. 前端静态检查（粒度控件 / 5 张卡片 / partial 筛选）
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

test("前端静态检查（粒度与 partial）：粒度切换控件、5 张卡片、#filter-partial 与 app.js 标记齐备", () => {
  const appPath = join(APP_DIR, "app.js");
  const appJs = readFileSync(appPath, "utf8");
  const html = readFileSync(join(APP_DIR, "index.html"), "utf8");

  // ---- 回归：语法、无弹窗、零 innerHTML ----
  execFileSync(process.execPath, ["--check", appPath], { stdio: "pipe" });
  assert.equal(/\balert\s*\(/.test(appJs), false, "app.js 不应调用 alert()");
  assert.equal(/\bconfirm\s*\(/.test(appJs), false, "app.js 不应调用 confirm()");
  assert.equal(/\bprompt\s*\(/.test(appJs), false, "app.js 不应调用 prompt()");
  assert.equal((appJs.match(/innerHTML/g) || []).length, 0, "app.js 不应出现 innerHTML");

  // ---- $("id") 引用的元素必须都在 index.html 里 ----
  const usedIds = new Set([...appJs.matchAll(/\$\("([^"]+)"\)/g)].map((m) => m[1]));
  assert.ok(usedIds.size >= 60, "应能提取到足够多的元素 id，实际 " + usedIds.size);
  for (const id of usedIds) {
    assert.ok(html.includes(`id="${id}"`), `index.html 缺少 id="${id}"`);
  }
  for (const id of [
    "mode-selected",
    "mode-rep",
    "mode-hint",
    "c-partial",
    "d-partial",
    "filter-partial",
  ]) {
    assert.ok(usedIds.has(id), `app.js 应通过 $("${id}") 取用该元素`);
  }

  // ---- 粒度切换：容器 role=group + aria-label="检测粒度"，两个分段按钮 ----
  const group = htmlElement(html, "mode-group");
  assert.match(group, /role="group"/, "#mode-group 应带 role=\"group\"");
  assert.ok(group.includes('aria-label="检测粒度"'), "#mode-group 的 aria-label 应为「检测粒度」");
  const selectedBtn = htmlElement(html, "mode-selected");
  assert.match(selectedBtn, /^<button\b/, "#mode-selected 应是 <button>");
  assert.match(selectedBtn, /type="button"/, "#mode-selected 应为 type=\"button\"");
  assert.ok(selectedBtn.includes('aria-pressed="true"'), "#mode-selected 初始应激活（aria-pressed=\"true\"）");
  assert.ok(selectedBtn.includes("逐个检测所选模型"), "#mode-selected 的文案应为「逐个检测所选模型」");
  const repBtn = htmlElement(html, "mode-rep");
  assert.match(repBtn, /^<button\b/, "#mode-rep 应是 <button>");
  assert.match(repBtn, /type="button"/, "#mode-rep 应为 type=\"button\"");
  assert.ok(repBtn.includes('aria-pressed="false"'), "#mode-rep 初始应未激活");
  assert.ok(repBtn.includes("快速"), "#mode-rep 的文案应提到快速模式");
  // 预估提示行
  const hintTag = /<p[^>]*id="mode-hint"[^>]*>/.exec(html);
  assert.ok(hintTag, "index.html 缺少 #mode-hint");
  assert.match(hintTag[0], /class="mode-hint"/, "#mode-hint 应使用 .mode-hint 类");
  // 粒度控件位于检测范围面板内（在 #picker 之后、标签页之前）
  const iPicker = html.indexOf('id="picker"');
  const iMode = html.indexOf('id="mode-group"');
  const iTabs = html.indexOf('class="tabs"');
  assert.ok(iPicker !== -1 && iMode !== -1 && iTabs !== -1);
  assert.ok(iPicker < iMode && iMode < iTabs, "粒度控件应位于检测范围面板内、标签页之前");

  // ---- 5 张汇总卡片：#chips / #d-chips 各 5 个 button.chip[data-filter] ----
  for (const [id, where] of [
    ["chips", "本次结果"],
    ["d-chips", "记录详情"],
  ]) {
    const block = htmlElement(html, id);
    assert.match(block, /role="group"/, `${where} 的 #${id} 应带 role="group"`);
    const buttons = block.match(/<button\b[\s\S]*?<\/button>/g) || [];
    assert.equal(buttons.length, 5, `${where} 的 #${id} 应有 5 个筛选按钮，实际 ${buttons.length}`);
    for (const kind of ["all", "ok", "partial", "bad", "idle"]) {
      const btn = buttons.find((b) => b.includes(`data-filter="${kind}"`));
      assert.ok(btn, `${where} 的 #${id} 缺少 data-filter="${kind}" 的卡片`);
      assert.match(btn, /class="chip\b/, `#${id} 的 ${kind} 卡片应使用 .chip 类`);
      assert.match(btn, /aria-pressed="(true|false)"/, `#${id} 的 ${kind} 卡片应带 aria-pressed`);
      const expected = kind === "all" ? "true" : "false";
      assert.ok(btn.includes(`aria-pressed="${expected}"`), `#${id} 的 ${kind} 卡片初始 aria-pressed 应为 ${expected}`);
    }
    const partialBtn = buttons.find((b) => b.includes('data-filter="partial"'));
    assert.match(partialBtn, /class="chip partial"/, `#${id} 的 partial 卡片应使用 .chip.partial 类`);
    assert.ok(partialBtn.includes("部分可用"), `#${id} 的 partial 卡片文案应为「部分可用」`);
  }
  for (const id of ["c-total", "c-ok", "c-partial", "c-bad", "c-idle", "d-total", "d-ok", "d-partial", "d-bad", "d-idle"]) {
    assert.ok(html.includes(`id="${id}"`), `index.html 缺少计数元素 id="${id}"`);
  }

  // ---- 详情分段筛选新增 #filter-partial ----
  const filterPartial = htmlElement(html, "filter-partial");
  assert.match(filterPartial, /^<button\b/, "#filter-partial 应是 <button>");
  assert.match(filterPartial, /type="button"/, "#filter-partial 应为 type=\"button\"");
  assert.match(filterPartial, /aria-pressed="(true|false)"/, "#filter-partial 应带 aria-pressed");
  assert.ok(filterPartial.includes("仅部分可用"), "#filter-partial 的文案应为「仅部分可用」");

  // ---- app.js：分组表格 / 模型子行 / 展开态 key / 搜索 / 粒度 / POST mode ----
  assert.ok(appJs.includes("function matchProvider(provider, tokens)"), "app.js 应有 matchProvider(provider, tokens)");
  assert.ok(appJs.includes("matchProvider(r, tokens)"), "renderRows 应用 matchProvider 做搜索命中");
  assert.ok(appJs.includes('row.className = "model-row"'), "模型明细子行应使用 tr.model-row");
  assert.ok(appJs.includes('attemptsRow.className = "sub-row model-attempts"'), "模型级 attempts 子行应使用 .model-attempts");
  assert.ok(appJs.includes('const key = "p:" + String(r.id || "")'), "供应商行的展开态 key 应为 p:id");
  assert.ok(appJs.includes('providerKey + "::m:" + String(m.model || "")'), "模型行的展开态 key 应为 p:id::m:model");
  assert.ok(appJs.includes("expanded.has(key)"), "展开态应从 Set 里恢复");
  assert.ok(appJs.includes('btn.setAttribute("aria-expanded", String(open))'), "供应商行应维护 aria-expanded");
  assert.ok(appJs.includes('mBtn.setAttribute("aria-expanded", String(open))'), "模型行应维护自己的 aria-expanded");
  assert.ok(appJs.includes("const openDefault = searching && models.length > 0"), "搜索激活时应自动展开命中的供应商");
  assert.ok(appJs.includes("const multi = models.length > 1"), "多模型与单模型走不同的主行渲染");
  assert.ok(appJs.includes('countText.textContent = models.length + " 个模型 · "'), "多模型主行应显示「N 个模型 · M 可用」");
  assert.ok(appJs.includes('" 可用"'), "多模型主行应显示可用模型数");
  // 旧记录（无 models 但有 attempts）仍是供应商级 attempts 面板
  assert.ok(appJs.includes("} else if (attempts.length) {"), "没有 models 但有 attempts 时仍渲染供应商级 attempts 面板");
  // 搜索命中行数：只有模型名命中时只渲染命中的模型子行
  assert.ok(appJs.includes("if (searching && !nameHit && !(modelHits && modelHits.has(i))) continue;"), "模型名命中时只渲染命中的模型子行");

  // ---- 粒度：状态、文案、切换、运行中禁用、POST 带 mode ----
  assert.ok(appJs.includes('let checkMode = "selected"'), "页面默认粒度应为 selected");
  assert.ok(appJs.includes('selected: "逐个检测所选模型"'), "MODE_LABEL 应有 selected 文案");
  assert.ok(appJs.includes('representative: "快速（代表模型）"'), "MODE_LABEL 应有 representative 文案");
  assert.ok(appJs.includes("function modeLabel(mode)"), "应有 modeLabel(mode)");
  assert.ok(appJs.includes("function syncModeButtons()"), "应有 syncModeButtons()");
  assert.ok(appJs.includes("function setCheckMode(mode)"), "应有 setCheckMode(mode)");
  assert.ok(appJs.includes("function updateModeHint()"), "应有 updateModeHint()");
  assert.ok(appJs.includes('modeSelected.addEventListener("click", () => setCheckMode("selected"))'));
  assert.ok(appJs.includes('modeRep.addEventListener("click", () => setCheckMode("representative"))'));
  assert.ok(appJs.includes("btn.disabled = running"), "运行中应禁用粒度按钮");
  assert.ok(appJs.includes("将逐个检测 "), "预估文案应含「将逐个检测 N 个供应商已勾选的 M 个模型」");
  assert.ok(appJs.includes("每个供应商只测 1 个代表模型"), "预估文案应含快速模式说法");
  // modelCount 含非文本模型（生图 / 语音），是请求量的上界，提示行必须点明非文本模型会被跳过
  assert.ok(
    appJs.includes("（生图 / 语音等非文本模型会自动跳过）"),
    "逐个检测的预估文案应说明非文本模型会被跳过（modelCount 是上界）",
  );
  assert.ok(appJs.includes("const payload = { mode: checkMode };"), "POST /api/check 的 body 应显式带 mode");
  assert.ok(appJs.includes("payload.providers = providers.filter"), "子集检测应带上选中的供应商 id");
  assert.ok(appJs.includes("Number.isFinite(p.modelCount)"), "前端应读取 /api/providers 的 modelCount");
  assert.ok(appJs.includes("modelCount: Number.isFinite(p.modelCount) ? p.modelCount : null"), "modelCount 缺失应回落到 null");

  // ---- 进度 / 页脚 / 详情元信息 / 历史徽标 / 范围文案 ----
  assert.ok(appJs.includes('" · 模型 " + modelDone + " / " + modelTotal'), "进度文案应含「· 模型 y / M」");
  assert.ok(appJs.includes('parts.push("模式：" + modeLabel(job.mode))'), "页脚应显示本次检测的模式");
  assert.ok(appJs.includes('addMeta("模式", modeLabel(record.mode))'), "记录详情元信息应含「模式」");
  assert.ok(appJs.includes('["partial", "部分", sum.partial]'), "记录列表应有 4 个汇总徽标（含 partial）");
  assert.ok(appJs.includes('mode === "selected" ? "逐个模型" : "快速"'), "范围文案应带粒度后缀");
  assert.ok(appJs.includes('MODE_LABEL.selected'), "MODE_LABEL 应被 modeLabel 使用");
  assert.ok(appJs.includes("partial: 0") || appJs.includes("let partial = 0"), "countSummary 应统计 partial");
  assert.ok(appJs.includes("if (kind === \"partial\") return \"partial\";"), "normalizeFilter 应接受 partial");
  assert.ok(appJs.includes('partial: "部分可用"'), "FILTER_LABEL 应有 partial 文案");
  assert.ok(appJs.includes('if (kind === "partial") return status === "partial";'), "matchFilter 应支持 partial 分类");
  assert.ok(appJs.includes('partial: "partial"'), "CLASS 应把 partial 映射到 partial 视觉类");
  assert.ok(appJs.includes('partial: "部分可用"'), "STATUS_LABEL 应有 partial 文案");

  // ---- 页面文案 ----
  for (const kw of ["逐个检测所选模型", "快速", "部分可用", "仅部分可用", "检测粒度"]) {
    assert.ok(html.includes(kw), `index.html 缺少文案「${kw}」`);
  }
});

// 回归守卫（真实浏览器发现）：style.css 的列宽与 ≤720px 隐藏规则只认列类
// （结果表 c-exp / c-name / c-model / c-status / c-lat / c-detail，历史表 col-check / col-time / col-scope / col-sum / col-actions）。
// 表头与模型子行带了这些类，但供应商主行 / 历史行曾经用旧类名（name / model / latency / detail、time / scope / sum / actions），
// 于是窄屏隐藏一列后「表头少一列、行还多一列」：表头与行错位，最后一列被挤成 0 宽（供应商详情不可见、历史「查看 / 删除」点不到）。
// 这里静态守住：三类行（供应商主行 / 模型子行 / 历史行）的 <td> 列类必须与对应 thead 的 <th> 列类集合与顺序完全一致。
test("前端静态回归（窄屏列类）：三类行的 td 列类与 thead 逐列一致（含展开列与 attempts 占位类）", () => {
  const appJs = readFileSync(join(APP_DIR, "app.js"), "utf8");
  const html = readFileSync(join(APP_DIR, "index.html"), "utf8");
  const css = readFileSync(join(APP_DIR, "style.css"), "utf8");

  // ---- 1. 从 index.html 取两张表的表头列类（顺序即列顺序）----
  const resultHead = [...htmlElement(html, "tbl").matchAll(/<th class="([^"]+)"/g)].map((m) => m[1].trim());
  assert.deepEqual(
    resultHead,
    ["c-exp", "c-name", "c-model", "c-status", "c-lat", "c-detail"],
    "结果表表头的列类应与 style.css 的列宽规则一致",
  );
  const historyHead = [...htmlElement(html, "history-tbl").matchAll(/<th class="([^"]+)"/g)].map((m) => m[1].trim());
  assert.deepEqual(
    historyHead,
    ["col-check", "col-time", "col-scope", "col-sum", "col-actions"],
    "历史表表头的列类应与 style.css 的列宽规则一致",
  );

  // ---- 2. 建「td 变量名 → className 字面量」映射 ----
  // 允许同一个变量名在不同函数里重复定义（tdModel / tdStatus / tdLatency / tdDetail 各出现两次），
  // 只要它们的列类一致即可（下面按列类做集合比较，不看自定义类名）。
  const tdClassByName = new Map();
  for (const m of appJs.matchAll(/const (td[A-Za-z0-9]*) = document\.createElement\("td"\)[\s\S]{0,400}?\1\.className = "([^"]*)"/g)) {
    tdClassByName.set(m[1], m[2].trim());
  }
  assert.ok(tdClassByName.size >= 10, "应能提取到足够多的 <td> 类名赋值，实际 " + tdClassByName.size);

  // ---- 3. 取三处行组装（模型子行 / 供应商主行 / 历史行）的单元格顺序 ----
  const rowAppends = [...appJs.matchAll(/\b(?:row|tr)\.append\(([^)]*)\)/g)].map((m) =>
    m[1].split(",").map((s) => s.trim()),
  );
  assert.equal(rowAppends.length, 3, "应有 3 处行组装（模型子行 / 供应商主行 / 历史行），实际 " + rowAppends.length);

  // 把每个 td 变量的类名收敛成「它属于哪一列」（只保留 thead 里出现过的列类）
  const columnsOf = (vars, headTokens) =>
    vars.map((v) => {
      const cls = tdClassByName.get(v);
      assert.ok(cls !== undefined, `找不到 ${v} 的 className 赋值（行组装用了未定义类名的 <td>）`);
      return cls.split(/\s+/).filter((c) => headTokens.includes(c));
    });
  const describe = (vars) => vars.join(", ");

  const historyAppend = rowAppends.find((vars) => vars.includes("tdCheck"));
  assert.ok(historyAppend, "找不到历史行的组装（应含 tdCheck）");
  const modelAppend = rowAppends.find((vars) => vars.includes("tdSpacer"));
  assert.ok(modelAppend, "找不到模型子行的组装（应含 tdSpacer 占位列）");
  const providerAppend = rowAppends.find((vars) => vars !== historyAppend && vars !== modelAppend);
  assert.ok(providerAppend, "找不到供应商主行的组装");

  // ---- 4. 逐列比对：集合与顺序都必须与 thead 一致 ----
  const providerCols = columnsOf(providerAppend, resultHead);
  assert.deepEqual(
    providerCols.map((cols) => cols[0]),
    resultHead,
    `供应商主行的 td 列类顺序应与表头一致（实际组装：${describe(providerAppend)}）`,
  );
  assert.ok(
    providerCols.every((cols) => cols.length === 1),
    "供应商主行的每个 td 应恰好带一个表头列类：" + JSON.stringify(providerCols),
  );

  const modelCols = columnsOf(modelAppend, resultHead);
  assert.deepEqual(
    modelCols.map((cols) => cols[0]),
    resultHead,
    `模型子行的 td 列类顺序应与表头一致（实际组装：${describe(modelAppend)}）`,
  );
  assert.ok(
    modelCols.every((cols) => cols.length === 1),
    "模型子行的每个 td 应恰好带一个表头列类（占位列是 c-name spacer、模型格是 c-model model-name）：" +
      JSON.stringify(modelCols),
  );
  // 模型子行：占位列 + 模型名格的具体写法（窄屏规则依赖它们）
  assert.ok(appJs.includes('tdSpacer.className = "c-name spacer"'), "模型子行的占位格应为 c-name spacer");
  assert.ok(appJs.includes('tdModel.className = "c-model model model-name"'), "模型子行的模型格应为 c-model model model-name");

  const historyCols = columnsOf(historyAppend, historyHead);
  assert.deepEqual(
    historyCols.map((cols) => cols[0]),
    historyHead,
    `历史行的 td 列类顺序应与表头一致（实际组装：${describe(historyAppend)}）`,
  );
  assert.ok(
    historyCols.every((cols) => cols.length === 1),
    "历史行的每个 td 应恰好带一个表头列类：" + JSON.stringify(historyCols),
  );

  // ---- 5. attempts 子行：跨列占位（colspan=6）与占位类 ----
  assert.ok(appJs.includes('attemptsRow.className = "sub-row model-attempts"'), "模型级 attempts 行应为 sub-row model-attempts");
  assert.ok(appJs.includes('subRow.className = "sub-row"'), "供应商级 attempts 行应为 sub-row");
  assert.ok(appJs.includes('tdSub.className = "sub-cell"'), "供应商级 attempts 单元格应为 sub-cell");
  assert.ok(appJs.includes('td.className = "sub-cell"'), "模型级 attempts 单元格应为 sub-cell");
  assert.equal(
    (appJs.match(/\.colSpan = 6;/g) || []).length,
    2,
    "两种 attempts 面板都应以 colSpan = 6 跨满整行",
  );

  // ---- 6. 窄屏规则仍按列类隐藏（守住「隐藏哪一列」与上面类名的一致性）----
  assert.match(css, /\.result-tbl th\.c-model,\s*\.result-tbl td\.c-model\s*\{[^}]*display:\s*none/, "窄屏应隐藏模型列（表头 + 行）");
  assert.match(css, /\.history-tbl th\.col-scope,\s*\.history-tbl td\.col-scope\s*\{[^}]*display:\s*none/, "窄屏应隐藏历史「范围」列（表头 + 行）");
  // 窄屏把模型名放进「供应商」列、占位列隐藏
  assert.match(css, /\.result-tbl tr\.model-row td\.model-name\s*\{[^}]*display:\s*table-cell/, "窄屏应把模型名显示在供应商列");
  assert.match(css, /\.result-tbl tr\.model-row td\.spacer\s*\{[^}]*display:\s*none/, "窄屏应隐藏模型子行占位列");
});

test("前端样式（partial 与模型子行）：partial 色系、粒度控件、模型子行与嵌套 attempts 规则齐备，无硬编码色值", () => {
  const css = readFileSync(join(APP_DIR, "style.css"), "utf8");
  const code = stripCommentsAndThemeBlocks(css);

  // 主题块之外不许出现硬编码色值
  const hex = code.match(/#[0-9a-fA-F]{3,8}\b/g) || [];
  assert.deepEqual(hex, [], "主题块之外不应出现硬编码 #hex 色值：" + hex.join(", "));
  const rgb = code.match(/rgba?\(/g) || [];
  assert.deepEqual(rgb, [], "主题块之外不应出现硬编码 rgb()/rgba()：" + rgb.join(", "));

  // partial 相关：卡片计数 / 状态胶囊 / 记录列表徽标（warn 色系）
  for (const sel of [".chip.partial b", ".pill.partial", ".sumbadge.partial"]) {
    assert.ok(css.includes(sel), `style.css 缺少 ${sel} 规则`);
  }
  assert.match(css, /\.chip\.partial b\s*\{[^}]*var\(--warn\)/, ".chip.partial b 应使用 --warn");
  assert.match(css, /\.pill\.partial\s*\{[^}]*var\(--warn\)/, ".pill.partial 应使用 --warn");
  assert.match(css, /\.sumbadge\.partial\s*\{[^}]*var\(--warn\)/, ".sumbadge.partial 应使用 --warn");

  // 粒度控件
  for (const sel of [".modebar", ".modebar-label", ".mode-hint"]) {
    assert.ok(css.includes(sel), `style.css 缺少 ${sel} 规则`);
  }
  assert.match(css, /\.modebar\s*\{[^}]*display:\s*flex/, ".modebar 应是横向布局");

  // 模型子行与嵌套 attempts 面板
  for (const sel of ["tr.model-row", ".model-attempts", ".model-count", ".nested", ".model-name"]) {
    assert.ok(css.includes(sel), `style.css 缺少 ${sel} 规则`);
  }
  assert.match(css, /tr\.model-row td\.spacer\s*\{[^}]*padding:\s*0/, "模型子行的占位列应去掉内边距");
  assert.match(css, /\.model-attempts td\.sub-cell\s*\{[^}]*padding-left/, "模型级 attempts 应有更深的缩进");

  // 窄屏：隐藏模型子行占位列，避免横向溢出
  const narrowStart = css.indexOf("@media (max-width: 720px)");
  assert.notEqual(narrowStart, -1, "缺少 720px 窄屏媒体查询");
  const narrowEnd = css.indexOf("@media (prefers-reduced-motion", narrowStart);
  const narrow = css.slice(narrowStart, narrowEnd === -1 ? undefined : narrowEnd);
  assert.match(narrow, /tr\.model-row td\.spacer\s*\{[^}]*display:\s*none/, "窄屏应隐藏模型子行的占位列");
  assert.match(narrow, /\.result-tbl tr\.model-row td\.model-name\s*\{[^}]*display:\s*table-cell/, "窄屏下模型名仍应显示");
  assert.match(narrow, /\.nested\s*\{[^}]*margin-left:\s*0/, "窄屏下嵌套面板应去掉左侧缩进");
});

// ============================================================
// 9. 文档一致性（逐个检测所选模型 / partial / baseAPI）
// ============================================================
test("文档一致性（逐个检测 / partial / baseAPI）：版本号 0.1.2、CHANGELOG 0.1.2 / 0.1.1 / 0.1.0 三段并存与两份 README 关键词齐备", () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  const changelog = readFileSync(join(ROOT, "CHANGELOG.md"), "utf8");
  const zh = readFileSync(join(ROOT, "README.md"), "utf8");
  const en = readFileSync(join(ROOT, "README.en.md"), "utf8");

  assert.equal(pkg.version, "0.1.2", "package.json 版本号应为 0.1.2");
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

  // 0.1.0 段落（初始发布段）覆盖这一组改动
  const start = changelog.indexOf("## [0.1.0]");
  assert.notEqual(start, -1, "CHANGELOG 缺少 0.1.0 段落");
  const next = changelog.indexOf("## [", start + 1);
  const section = changelog.slice(start, next === -1 ? undefined : next);
  for (const needle of [
    "mode",
    "selected",
    "representative",
    "partial",
    "modelCount",
    "baseAPI",
    "models",
    "okModels",
    "totalModels",
    "modelTotal",
    "modelDone",
    "#mode-selected",
    "#filter-partial",
    "matchProvider",
  ]) {
    assert.ok(section.includes(needle), `CHANGELOG 0.1.0 条目缺少「${needle}」`);
  }

  // 中文 README
  for (const needle of [
    "逐个检测所选模型",
    "快速模式",
    "部分可用",
    "检测粒度",
    "baseAPI",
    "modelCount",
    "modelTotal",
    "modelDone",
    "models",
    "mode",
    "partial",
    "N 个模型 · M 可用",
    "已筛选：",
    // modelCount 是上界：提示行会说明非文本模型被跳过，README 也要写明
    "生图 / 语音等非文本模型会自动跳过",
    "上界",
  ]) {
    assert.ok(zh.includes(needle), `README.md 缺少说明「${needle}」`);
  }

  // 英文 README
  for (const needle of [
    "selected model",
    "Quick mode",
    "Partial",
    "granularity",
    "baseAPI",
    "modelCount",
    "modelTotal",
    "modelDone",
    "models",
    "mode",
    "partial",
    "N 个模型 · M 可用",
    "生图 / 语音等非文本模型会自动跳过",
    "upper bound",
  ]) {
    assert.ok(en.includes(needle), `README.en.md 缺少说明「${needle}」`);
  }
});
