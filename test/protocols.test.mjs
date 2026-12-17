// 多协议与批量删除测试：多协议探测与回退、能力感知选型、新状态分类、批量删除、前端静态检查。
// 与 test/plugin.test.mjs（基础分类 / 选型 / 端到端）和 test/features.test.mjs（自定义选择 + 检测历史）互补。
// summary 为四元组（ok / partial / bad / idle），#chips / #d-chips 为 5 张卡片；
// 逐个检测所选模型 / partial 汇总 / baseAPI 协议优先 / modelCount 的用例见 test/selected-models.test.mjs。
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { startService, _internal } from "../lib/server.mjs";

const { classify, pickTarget, pickModel, PROTOCOLS, protocolName, CHAT_CHAIN, EMBED_CHAIN, EMBED_RE } = _internal;

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const APP_DIR = join(ROOT, "app");
const HISTORY_FILE = "provider-health-history.json";
const ATTEMPT_KEYS = ["detail", "httpStatus", "latencyMs", "protocol", "status"];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ============================================================
// 测试夹具
// ============================================================
function makeConfigDir(t, providers = []) {
  const dir = mkdtempSync(join(tmpdir(), "ph-proto-"));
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

// ---- 可编程模拟网关 ----
// /v1/models 返回给定模型列表；其余请求按 dispatch({ path, headers, body }) 的返回值应答，
// 并把每次请求的 { path, headers, body } 记进 calls（GET /v1/models 不计入，避免干扰断言）。
const jsonRes = (status, body, headers = {}) => ({ status, body, headers });
// 缺省应答：404 + 「模型不存在」文案，属于「协议 / 模型不匹配」，会触发回退。
const modelMismatch = () => jsonRes(404, { error: { message: "no such model on this protocol" } });

function protocolOf(call) {
  if (call.path === "/v1/chat/completions") return "chat";
  if (call.path === "/v1/responses") return "responses";
  if (call.path === "/v1/messages") return "messages";
  if (call.path.startsWith("/v1beta/models/")) return "gemini";
  if (call.path === "/v1/embeddings") return "embeddings";
  return "";
}

// gemini 请求体里没有 model 字段，供应商要从路径里解出来（路径中的 / 被编码成 %2F）。
function providerOf(call) {
  if (call.path.startsWith("/v1beta/models/")) {
    const encoded = call.path.slice("/v1beta/models/".length).replace(/:generateContent$/, "");
    return decodeURIComponent(encoded).split("/")[0];
  }
  const model = call.body && typeof call.body.model === "string" ? call.body.model : "";
  return model.split("/")[0];
}

// spec[providerId][protocol] 可以是应答对象，也可以是 (call) => 应答对象；缺省走 fallback。
function scriptedDispatch(spec, fallback = modelMismatch) {
  return (call) => {
    const entry = spec[providerOf(call)];
    const handler = entry ? entry[protocolOf(call)] : null;
    if (!handler) return fallback(call);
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
        // 非 JSON 请求体：按 null 处理
      }
      const call = { path: req.url, headers: req.headers, body };
      calls.push(call);
      const out =
        (dispatch ? dispatch(call) : null) || jsonRes(404, { error: { message: "no route for " + req.url } });
      res.writeHead(out.status || 200, { "content-type": "application/json", ...(out.headers || {}) });
      res.end(typeof out.body === "string" ? out.body : JSON.stringify(out.body === undefined ? {} : out.body));
    });
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({
        server,
        port: server.address().port,
        calls,
        paths: () => calls.map((c) => c.path),
        protocols: () => [...new Set(calls.map((c) => protocolOf(c)))].sort(),
        callFor: (protocol) => calls.find((c) => protocolOf(c) === protocol) || null,
        close: () => new Promise((done) => server.close(done)),
      });
    });
  });
}

// ---- 请求辅助 ----
async function postJson(base, path, body) {
  const res = await fetch(base + path, {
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

const postCheck = (base, body) => postJson(base, "api/check", body);
const postDelete = (base, body) => postJson(base, "api/history/delete", body);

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

// 起网关 + 服务，跑一次全量检测，返回结果索引。
async function runFullCheck(t, { providers, models = [], spec = {}, dispatch } = {}) {
  const gateway = await createMockGateway({ models, dispatch: dispatch || scriptedDispatch(spec) });
  t.after(() => gateway.close());
  useGatewayAddr(t, `127.0.0.1:${gateway.port}`);
  const cfg = makeConfigDir(t, providers);
  const service = await startServiceFor(t, cfg);

  const started = await postCheck(service.url, {});
  assert.equal(started.status, 202);
  const state = await waitForFinish(service.url);
  assert.equal(state.running, false);
  assert.equal(state.error, "", "检测过程不应有整体错误");
  return {
    gateway,
    cfg,
    service,
    state,
    byId: Object.fromEntries(state.results.map((r) => [r.id, r])),
  };
}

// 单个聊天模型的供应商（名字不带任何非聊天 / 向量特征）。
const chatModel = (pid, model = "chat-mini") => ({
  id: pid + "/" + model,
  modalities: { input: ["text"] },
  pricing: { prompt: "0.000001" },
  reasoning: false,
});

const okChat = () =>
  jsonRes(200, {
    id: "mock",
    choices: [{ index: 0, message: { role: "assistant", content: "pong" }, finish_reason: "stop" }],
  });
const okResponses = () =>
  jsonRes(200, { output: [{ content: [{ type: "output_text", text: "pong" }] }] });
const okMessages = () => jsonRes(200, { type: "message", content: [{ type: "text", text: "pong" }] });
const okGemini = () => jsonRes(200, { candidates: [{ content: { parts: [{ text: "pong" }] } }] });

// ============================================================
// 1. 单元：classify 新增 region / risk（含既有 10 条回归）
// ============================================================
test("classify：新增 region / risk，且既有 10 条断言不回归", () => {
  // ---- 既有 10 条（与 test/plugin.test.mjs 完全一致，防止本轮改动带偏老口径）----
  assert.equal(classify(401, "Invalid API key"), "auth");
  assert.equal(classify(403, "forbidden"), "auth");
  assert.equal(classify(403, "额度不足，请充值"), "quota");
  assert.equal(classify(402, "Insufficient balance"), "quota");
  assert.equal(classify(429, "Rate limit reached"), "rate");
  assert.equal(classify(429, "You exceeded your current quota"), "quota");
  assert.equal(classify(404, "model not found"), "model");
  assert.equal(classify(400, "The model `m1` does not exist"), "model");
  assert.equal(classify(400, "invalid request"), "bad");
  assert.equal(classify(500, "upstream error"), "upstream");
  assert.equal(classify(504, "gateway timeout"), "timeout");

  // ---- 新增 risk：封禁 / 冻结 / 停用 ----
  assert.equal(classify(403, "Your account has been suspended"), "risk");
  assert.equal(classify(401, "account deactivated"), "risk");
  assert.equal(classify(400, "account frozen"), "risk");
  assert.equal(classify(403, "账号已被封禁"), "risk");

  // ---- 新增 region：地区 / 国家不受支持 ----
  assert.equal(classify(403, "not available in your country"), "region");
  assert.equal(classify(403, "该地区不支持"), "region");
  assert.equal(classify(451, "Unavailable For Legal Reasons - not available in your country"), "region");
  // 451 但没有地区文案时按 bad 处理（README：451 且报错含地区词才归 region）
  assert.equal(classify(451, "Unavailable For Legal Reasons"), "bad");

  // ---- 新增 auth：400 里的鉴权文案（含 2xx 带 error 体时拼进来的 error.type）----
  assert.equal(classify(400, "invalid api key"), "auth");
  assert.equal(classify(400, "invalid x-api-key"), "auth");
  assert.equal(classify(400, "Unauthorized"), "auth");
  assert.equal(classify(400, "令牌无效"), "auth");
  assert.equal(classify(400, "密钥无效，请检查"), "auth");
  assert.equal(classify(400, "invalid x-api-key authentication_error"), "auth");
  // 模型 / 渠道类文案不受影响，且鉴权不会盖过配额（配额优先判定）
  assert.equal(classify(400, "no available channel"), "model");
  assert.equal(classify(400, "authentication failed: 余额不足"), "quota");

  // risk 优先于 region：403 + 同时含两类词时仍判为账号受限
  assert.equal(classify(403, "account suspended in your region"), "risk");
});

test("classify 文档约定：400 +「无可用渠道」应归为 model（README 状态表口径）", () => {
  // README（zh/en）状态表：模型不可用 = 「404；405 / 501；400 且报错指向模型不存在 / 无可用渠道」。
  assert.equal(classify(400, "无可用渠道"), "model", "400 + 无可用渠道 应归为 model");
  assert.equal(
    classify(400, "当前分组 default 下对于模型 gpt-4 无可用渠道"),
    "model",
    "带前缀的中文「无可用渠道」同样应归为 model",
  );
});

// ============================================================
// 2. 单元：pickTarget / 协议常量
// ============================================================
test("pickTarget：聊天优先 → 向量回退 → 非文本 none，向量名不会被误选成 chat", () => {
  // 聊天 + 向量混合 → 选聊天
  const mixed = pickTarget([
    { model: "text-embedding-3-small", reasoning: false, prompt: 0.0000001, text: true },
    { model: "gpt-4o", reasoning: false, prompt: 0.000005, text: true },
  ]);
  assert.deepEqual(mixed, { kind: "chat", model: "gpt-4o" });

  // 只有 bge-m3（名字没被 NON_CHAT 覆盖，只能靠 EMBED_RE 识别）→ embedding，不能当聊天模型测
  assert.deepEqual(pickTarget([{ model: "bge-m3", reasoning: false, prompt: NaN, text: null }]), {
    kind: "embedding",
    model: "bge-m3",
  });

  // 只有 text-embedding-3-small → embedding
  assert.deepEqual(pickTarget([{ model: "text-embedding-3-small", reasoning: false, prompt: 0.0000001, text: true }]), {
    kind: "embedding",
    model: "text-embedding-3-small",
  });

  // 向量名合集都不会被选成 chat
  for (const name of ["bge-m3", "m3e-base", "gte-large", "voyage-3", "jina-embeddings-v3", "text-embedding-3-large"]) {
    assert.equal(EMBED_RE.test(name), true, `${name} 应命中 EMBED_RE`);
    const out = pickTarget([{ model: name, reasoning: false, prompt: 0, text: true }]);
    assert.equal(out.kind, "embedding", `${name} 应选为 embedding`);
    assert.equal(out.model, name);
  }
  // 普通聊天模型不会被 EMBED_RE 误伤
  for (const name of ["gpt-4o", "deepseek-chat", "claude-3-5-sonnet", "qwen-max"]) {
    assert.equal(EMBED_RE.test(name), false, `${name} 不应命中 EMBED_RE`);
  }

  // 只有非文本模型 → none
  assert.deepEqual(pickTarget([{ model: "gpt-image-1" }, { model: "tts-1" }]), { kind: "none", model: "" });

  // 空 / 非法入参 → none
  assert.deepEqual(pickTarget([]), { kind: "none", model: "" });
  assert.deepEqual(pickTarget(undefined), { kind: "none", model: "" });
  assert.deepEqual(pickTarget([null, {}, { model: "" }]), { kind: "none", model: "" });

  // 旧 pickModel 行为不变（非聊天模型全被排除时退回全量）
  assert.equal(pickModel([{ model: "gpt-image-1", reasoning: false, prompt: NaN, text: true }]).model, "gpt-image-1");
});

test("协议常量：PROTOCOLS / protocolName / CHAT_CHAIN / EMBED_CHAIN", () => {
  assert.deepEqual(
    PROTOCOLS.map((p) => [p.id, p.name]),
    [
      ["chat", "Chat"],
      ["responses", "Responses"],
      ["messages", "Messages"],
      ["gemini", "Gemini"],
      ["embeddings", "Embeddings"],
    ],
  );
  assert.deepEqual(CHAT_CHAIN, ["chat", "responses", "messages", "gemini"]);
  assert.deepEqual(EMBED_CHAIN, ["embeddings"]);

  assert.equal(protocolName("chat"), "Chat");
  assert.equal(protocolName("responses"), "Responses");
  assert.equal(protocolName("messages"), "Messages");
  assert.equal(protocolName("gemini"), "Gemini");
  assert.equal(protocolName("embeddings"), "Embeddings");
  // 未知协议原样返回，空值返回空串
  assert.equal(protocolName("weird"), "weird");
  assert.equal(protocolName(""), "");
  assert.equal(protocolName(undefined), "");
});

// ============================================================
// 3. 端到端：多协议探测与回退
// ============================================================
test("多协议：chat 成功即停止，只发一次 /v1/chat/completions", async (t) => {
  const { gateway, state, byId } = await runFullCheck(t, {
    providers: [{ id: "mock-chat", name: "Chat OK", off: false }],
    models: [chatModel("mock-chat")],
    spec: { "mock-chat": { chat: okChat() } },
  });

  const r = byId["mock-chat"];
  assert.equal(r.status, "ok");
  assert.equal(r.label, "可用");
  assert.equal(r.model, "chat-mini");
  assert.equal(r.detail, "pong");
  assert.equal(r.protocol, "chat");
  assert.equal(r.attempts.length, 1);
  assert.deepEqual(Object.keys(r.attempts[0]).sort(), ATTEMPT_KEYS);
  assert.deepEqual(
    { ...r.attempts[0], latencyMs: typeof r.attempts[0].latencyMs },
    { protocol: "chat", status: "ok", httpStatus: 200, latencyMs: "number", detail: "pong" },
  );
  assert.equal(r.attempts[0].latencyMs, r.latencyMs);
  assert.equal(r.httpStatus, 200);

  // 只走了一种协议，且只发了一次请求
  assert.deepEqual(gateway.paths(), ["/v1/chat/completions"]);
  assert.equal(state.results.length, 1);

  // 请求形态与鉴权头
  const call = gateway.calls[0];
  assert.equal(call.headers["content-type"], "application/json");
  assert.equal(call.headers.authorization, "Bearer magpie");
  assert.deepEqual(call.body, {
    model: "mock-chat/chat-mini",
    messages: [{ role: "user", content: "ping" }],
    max_tokens: 16,
    stream: false,
  });
});

test("多协议：chat 模型类失败 → 回退 responses 成功，不再尝试 messages / gemini", async (t) => {
  const { gateway, byId } = await runFullCheck(t, {
    providers: [{ id: "mock-resp", name: "Responses Only", off: false }],
    models: [chatModel("mock-resp", "resp-mini")],
    spec: { "mock-resp": { chat: modelMismatch(), responses: okResponses() } },
  });

  const r = byId["mock-resp"];
  assert.equal(r.status, "ok");
  assert.equal(r.protocol, "responses");
  assert.equal(r.detail, "pong");
  assert.equal(r.httpStatus, 200);
  assert.equal(r.attempts.length, 2);
  assert.deepEqual(
    r.attempts.map((a) => [a.protocol, a.status, a.httpStatus]),
    [
      ["chat", "model", 404],
      ["responses", "ok", 200],
    ],
  );
  assert.equal(r.attempts[1].detail, "pong");

  // 只调用了 chat 与 responses
  assert.deepEqual(gateway.paths(), ["/v1/chat/completions", "/v1/responses"]);

  const respCall = gateway.callFor("responses");
  assert.deepEqual(respCall.body, { model: "mock-resp/resp-mini", input: "ping", max_output_tokens: 16 });
});

test("多协议：chat / responses 都失败 → 回退 messages 成功，且带 anthropic-version 头", async (t) => {
  const { gateway, byId } = await runFullCheck(t, {
    providers: [{ id: "mock-msg", name: "Messages Only", off: false }],
    models: [chatModel("mock-msg", "msg-mini")],
    spec: { "mock-msg": { chat: modelMismatch(), responses: modelMismatch(), messages: okMessages() } },
  });

  const r = byId["mock-msg"];
  assert.equal(r.status, "ok");
  assert.equal(r.protocol, "messages");
  assert.equal(r.detail, "pong");
  assert.equal(r.attempts.length, 3);
  assert.deepEqual(
    r.attempts.map((a) => [a.protocol, a.status]),
    [
      ["chat", "model"],
      ["responses", "model"],
      ["messages", "ok"],
    ],
  );
  assert.deepEqual(gateway.paths(), ["/v1/chat/completions", "/v1/responses", "/v1/messages"]);

  const msgCall = gateway.callFor("messages");
  assert.equal(msgCall.headers["anthropic-version"], "2023-06-01");
  assert.equal(msgCall.headers.authorization, "Bearer magpie");
  assert.deepEqual(msgCall.body, {
    model: "mock-msg/msg-mini",
    max_tokens: 16,
    messages: [{ role: "user", content: "ping" }],
  });
});

test("多协议：前三种都失败 → 回退 gemini 成功，路径里的模型名按 %2F 编码", async (t) => {
  const { gateway, byId } = await runFullCheck(t, {
    providers: [{ id: "mock-gem", name: "Gemini Only", off: false }],
    models: [chatModel("mock-gem", "gem-pro")],
    spec: {
      "mock-gem": {
        chat: modelMismatch(),
        responses: modelMismatch(),
        messages: modelMismatch(),
        gemini: okGemini(),
      },
    },
  });

  const r = byId["mock-gem"];
  assert.equal(r.status, "ok");
  assert.equal(r.protocol, "gemini");
  assert.equal(r.detail, "pong");
  assert.equal(r.attempts.length, 4);
  assert.deepEqual(
    r.attempts.map((a) => [a.protocol, a.status]),
    [
      ["chat", "model"],
      ["responses", "model"],
      ["messages", "model"],
      ["gemini", "ok"],
    ],
  );

  const expectedPath = `/v1beta/models/${encodeURIComponent("mock-gem/gem-pro")}:generateContent`;
  assert.equal(expectedPath, "/v1beta/models/mock-gem%2Fgem-pro:generateContent");
  assert.deepEqual(gateway.paths(), [
    "/v1/chat/completions",
    "/v1/responses",
    "/v1/messages",
    expectedPath,
  ]);

  const gemCall = gateway.callFor("gemini");
  assert.deepEqual(gemCall.body, {
    contents: [{ role: "user", parts: [{ text: "ping" }] }],
    generationConfig: { maxOutputTokens: 16 },
  });
});

test("多协议：四种协议全失败 → 取第一次尝试的状态 / 详情，attempts 记满 4 条", async (t) => {
  const { gateway, byId } = await runFullCheck(t, {
    providers: [{ id: "mock-none", name: "None Works", off: false }],
    models: [chatModel("mock-none", "m1")],
    spec: {
      "mock-none": {
        chat: () => jsonRes(404, { error: { message: "chat: no such model" } }),
        responses: () => jsonRes(404, { error: { message: "responses: no such model" } }),
        messages: () => jsonRes(404, { error: { message: "messages: no such model" } }),
        gemini: () => jsonRes(404, { error: { message: "gemini: no such model" } }),
      },
    },
  });

  const r = byId["mock-none"];
  assert.equal(r.status, "model");
  assert.equal(r.label, "模型不可用");
  assert.equal(r.protocol, "chat", "全部失败时 protocol 取第一次尝试的协议");
  assert.equal(r.httpStatus, 404);
  assert.equal(r.detail, "chat: no such model", "全部失败时 detail 取第一次尝试的详情");
  assert.equal(r.attempts.length, 4);
  assert.deepEqual(
    r.attempts.map((a) => a.protocol),
    CHAT_CHAIN,
  );
  for (const a of r.attempts) {
    assert.deepEqual(Object.keys(a).sort(), ATTEMPT_KEYS, "attempt 字段应为 protocol/status/httpStatus/latencyMs/detail");
    assert.equal(a.status, "model");
    assert.equal(a.httpStatus, 404);
    assert.equal(typeof a.latencyMs, "number");
    assert.ok(a.latencyMs >= 0);
    assert.equal(typeof a.detail, "string");
    assert.ok(a.detail.includes("no such model"));
  }
  assert.equal(r.attempts[3].detail, "gemini: no such model");
  assert.equal(r.latencyMs, r.attempts[0].latencyMs);
  assert.deepEqual(gateway.paths().length, 4);
});

test("多协议：HTTP 405 / 501 同样触发下一种协议（网关不支持该接口）", async (t) => {
  const { gateway, byId } = await runFullCheck(t, {
    providers: [
      { id: "mock-405", name: "405", off: false },
      { id: "mock-501", name: "501", off: false },
    ],
    models: [chatModel("mock-405", "m1"), chatModel("mock-501", "m1")],
    spec: {
      "mock-405": {
        chat: () => jsonRes(405, { error: { message: "Method Not Allowed" } }),
        responses: okResponses(),
      },
      "mock-501": {
        chat: () => jsonRes(501, { error: { message: "Not Implemented" } }),
        responses: okResponses(),
      },
    },
  });

  for (const [pid, code] of [
    ["mock-405", 405],
    ["mock-501", 501],
  ]) {
    const r = byId[pid];
    assert.equal(r.status, "ok", `${code} 之后应回退到 responses 并成功`);
    assert.equal(r.protocol, "responses");
    assert.equal(r.attempts.length, 2, `${code} 应只多试一次`);
    assert.equal(r.attempts[0].httpStatus, code);
    assert.equal(r.attempts[1].protocol, "responses");
  }
  assert.equal(gateway.protocols().includes("messages"), false);
});

test("不回退：auth / rate / quota / region / risk / upstream / empty 都不换协议", async (t) => {
  const providers = [
    { id: "mock-auth", name: "Auth", off: false },
    { id: "mock-400auth", name: "400 Auth", off: false },
    { id: "mock-401risk", name: "401 Risk", off: false },
    { id: "mock-rate", name: "Rate", off: false },
    { id: "mock-quota", name: "Quota", off: false },
    { id: "mock-402", name: "402", off: false },
    { id: "mock-region", name: "Region", off: false },
    { id: "mock-risk", name: "Risk", off: false },
    { id: "mock-500", name: "500", off: false },
    { id: "mock-html", name: "HTML", off: false },
  ];
  const models = providers.map((p) => chatModel(p.id, "m1"));
  const spec = {
    "mock-auth": { chat: () => jsonRes(401, { error: { message: "Invalid API key" } }) },
    "mock-400auth": { chat: () => jsonRes(400, { error: { message: "invalid api key" } }) },
    "mock-401risk": { chat: () => jsonRes(401, { error: { message: "account deactivated" } }) },
    "mock-rate": {
      chat: () =>
        jsonRes(429, { error: { message: "Rate limit reached for requests" } }, { "retry-after": "37" }),
    },
    "mock-quota": {
      chat: () =>
        jsonRes(429, { error: { message: "You exceeded your current quota" } }, { "retry-after": "12" }),
    },
    "mock-402": { chat: () => jsonRes(402, { error: { message: "Insufficient balance" } }) },
    "mock-region": { chat: () => jsonRes(403, { error: { message: "not available in your country" } }) },
    "mock-risk": { chat: () => jsonRes(403, { error: { message: "Your account has been suspended" } }) },
    "mock-500": { chat: () => jsonRes(500, { error: { message: "upstream exploded" } }) },
    "mock-html": {
      chat: () => jsonRes(200, "<html><body>New API</body></html>", { "content-type": "text/html" }),
    },
  };

  const { gateway, byId } = await runFullCheck(t, { providers, models, spec });

  const expect = {
    "mock-auth": ["auth", 401],
    "mock-400auth": ["auth", 400],
    "mock-401risk": ["risk", 401],
    "mock-rate": ["rate", 429],
    "mock-quota": ["quota", 429],
    "mock-402": ["quota", 402],
    "mock-region": ["region", 403],
    "mock-risk": ["risk", 403],
    "mock-500": ["upstream", 500],
    "mock-html": ["empty", 200],
  };
  for (const [pid, [status, httpStatus]] of Object.entries(expect)) {
    const r = byId[pid];
    assert.equal(r.status, status, `${pid} 状态应为 ${status}`);
    assert.equal(r.httpStatus, httpStatus, `${pid} httpStatus 应为 ${httpStatus}`);
    assert.equal(r.attempts.length, 1, `${pid} 不应换协议重试`);
    assert.equal(r.attempts[0].protocol, "chat");
    assert.equal(r.protocol, "chat");
    assert.equal(r.attempts[0].status, status);
  }

  // 429 的 Retry-After（秒数）只追加在 rate / quota 的详情末尾
  assert.match(byId["mock-rate"].detail, /（建议等待 37s）$/);
  assert.match(byId["mock-quota"].detail, /（建议等待 12s）$/);
  assert.equal(byId["mock-auth"].detail.includes("建议等待"), false, "非 429 不应追加等待建议");
  assert.equal(byId["mock-500"].detail.includes("建议等待"), false);

  // 全程只打了 chat 端点
  assert.deepEqual(gateway.protocols(), ["chat"]);
  assert.equal(gateway.calls.length, providers.length, "每个供应商只应发一条请求");
});

test("2xx 带 error 体：按 classify(400, 文案 + error.type) 归类，且不因 200 而误判为可用", async (t) => {
  const { gateway, byId } = await runFullCheck(t, {
    providers: [
      { id: "mock-200quota", name: "200 Quota", off: false },
      { id: "mock-200auth", name: "200 Auth", off: false },
      { id: "mock-200ratetype", name: "200 Rate Type", off: false },
      { id: "mock-200quoatype", name: "200 Quota Type", off: false },
      { id: "mock-200rate", name: "200 Rate", off: false },
    ],
    models: [
      chatModel("mock-200quota", "m1"),
      chatModel("mock-200auth", "m1"),
      chatModel("mock-200ratetype", "m1"),
      chatModel("mock-200quoatype", "m1"),
      chatModel("mock-200rate", "m1"),
    ],
    spec: {
      // OpenAI 风格 {error:{message}} + 余额文案 → quota
      "mock-200quota": { chat: () => jsonRes(200, { error: { message: "Insufficient balance" } }) },
      // Anthropic 风格 {type:"error",error:{type,message}}：error.type 的 authentication_error
      // 会被拼进分类文案 → auth（README：密钥失效含 2xx 鉴权文案）；detail 仍只回原始 message
      "mock-200auth": {
        chat: () =>
          jsonRes(200, { type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } }),
      },
      // 文案里没有关键字，只靠 error.type 认出限流 / 额度
      "mock-200ratetype": {
        chat: () => jsonRes(200, { error: { type: "rate_limit_error", message: "please slow down" } }),
      },
      "mock-200quoatype": {
        chat: () => jsonRes(200, { error: { type: "insufficient_quota", message: "please top up" } }),
      },
      // chat 先模型不匹配，responses 再返回 200 + status:"failed" + 限流文案 → rate
      "mock-200rate": {
        chat: modelMismatch(),
        responses: () => jsonRes(200, { status: "failed", error: { message: "rate limit reached" } }),
      },
    },
  });

  const quota = byId["mock-200quota"];
  assert.equal(quota.status, "quota");
  assert.equal(quota.detail, "Insufficient balance");
  assert.equal(quota.protocol, "chat");
  assert.equal(quota.attempts.length, 1, "2xx 带 error 体不是模型类失败，不应回退");

  const auth = byId["mock-200auth"];
  assert.notEqual(auth.status, "ok", "2xx 带 error 体绝不能算可用");
  assert.equal(auth.status, "auth", "Anthropic authentication_error → auth");
  assert.equal(auth.label, "密钥 / 登录失效");
  assert.equal(auth.detail, "invalid x-api-key", "detail 只保留原始 message，不拼接 error.type");
  assert.equal(auth.protocol, "chat");
  assert.equal(auth.attempts.length, 1, "auth 是供应商级问题，不应换协议重试");
  assert.equal(auth.attempts[0].status, "auth");

  const rateType = byId["mock-200ratetype"];
  assert.equal(rateType.status, "rate");
  assert.equal(rateType.detail, "please slow down");
  assert.equal(rateType.attempts.length, 1);

  const quotaType = byId["mock-200quoatype"];
  assert.equal(quotaType.status, "quota");
  assert.equal(quotaType.detail, "please top up");
  assert.equal(quotaType.attempts.length, 1);

  // responses 的 status:"failed" 走 classify(400, 文案) → rate；rate 不再回退，
  // 全部失败时最终结果取第一次尝试（chat 的 model），rate 记在 attempts[1]。
  const rate = byId["mock-200rate"];
  assert.equal(rate.attempts.length, 2);
  assert.deepEqual(
    rate.attempts.map((a) => [a.protocol, a.status, a.httpStatus]),
    [
      ["chat", "model", 404],
      ["responses", "rate", 200],
    ],
  );
  assert.equal(rate.attempts[1].detail, "rate limit reached");
  assert.equal(rate.status, "model", "全部失败时最终状态取第一次尝试");
  assert.equal(rate.protocol, "chat");

  assert.equal(gateway.protocols().includes("messages"), false);
  assert.equal(gateway.protocols().includes("gemini"), false);
});

test("gemini 内容被拦截：promptFeedback.blockReason → bad「内容被拦截」", async (t) => {
  const { gateway, byId } = await runFullCheck(t, {
    providers: [{ id: "mock-gem", name: "Gemini Blocked", off: false }],
    models: [chatModel("mock-gem", "gem-pro")],
    spec: {
      "mock-gem": {
        chat: modelMismatch(),
        responses: modelMismatch(),
        messages: modelMismatch(),
        gemini: () => jsonRes(200, { promptFeedback: { blockReason: "SAFETY" } }),
      },
    },
  });

  const r = byId["mock-gem"];
  assert.equal(r.attempts.length, 4, "被拦截后不应再换协议");
  const last = r.attempts[3];
  assert.equal(last.protocol, "gemini");
  assert.equal(last.status, "bad");
  assert.equal(last.httpStatus, 200);
  assert.match(last.detail, /内容被拦截/);
  assert.match(last.detail, /SAFETY/);
  // 四次尝试都没拿到 ok，最终结果取第一次尝试（chat 的模型不匹配）
  assert.equal(r.status, "model");
  assert.equal(r.protocol, "chat");
  assert.equal(r.attempts.some((a) => a.status === "ok"), false);
  assert.equal(gateway.paths().length, 4);
});

// ============================================================
// 4. 端到端：能力选型（embedding-only / nontext-only / 混合）
// ============================================================
test("embedding-only 供应商：只走 /v1/embeddings，chat 端点零调用", async (t) => {
  const { gateway, byId } = await runFullCheck(t, {
    providers: [{ id: "mock-emb", name: "Embed Only", off: false }],
    models: [
      {
        id: "mock-emb/text-embedding-3-small",
        modalities: { input: ["text"] },
        pricing: { prompt: "0.0000001" },
        reasoning: false,
      },
    ],
    dispatch: (call) => {
      if (protocolOf(call) === "embeddings") return jsonRes(200, { data: [{ index: 0, embedding: [0.1, 0.2] }] });
      // 走错协议就明确报错，避免「碰巧也算 ok」
      return jsonRes(500, { error: { message: "unexpected " + call.path } });
    },
  });

  const r = byId["mock-emb"];
  assert.equal(r.status, "ok");
  assert.equal(r.label, "可用");
  assert.equal(r.model, "text-embedding-3-small");
  assert.equal(r.protocol, "embeddings");
  assert.equal(r.attempts.length, 1);
  assert.equal(r.attempts[0].protocol, "embeddings");
  assert.equal(r.attempts[0].status, "ok");
  assert.match(r.detail, /1 条 embedding/);
  assert.match(r.attempts[0].detail, /1 条 embedding/);

  assert.deepEqual(gateway.paths(), ["/v1/embeddings"], "只应调用 embeddings 端点");
  assert.equal(gateway.calls.some((c) => c.path === "/v1/chat/completions"), false, "chat 端点必须零调用");
  assert.deepEqual(gateway.calls[0].body, { model: "mock-emb/text-embedding-3-small", input: "ping" });
  assert.equal(gateway.calls[0].headers.authorization, "Bearer magpie");
});

test("nontext-only 供应商：状态 nontext、不发任何请求、summary 归 idle", async (t) => {
  const { gateway, service, byId } = await runFullCheck(t, {
    providers: [{ id: "mock-img", name: "Image Only", off: false }],
    models: [{ id: "mock-img/gpt-image-1" }, { id: "mock-img/tts-1" }],
    dispatch: () => jsonRes(500, { error: { message: "should never be called" } }),
  });

  const r = byId["mock-img"];
  assert.equal(r.status, "nontext");
  assert.equal(r.label, "仅非文本模型");
  assert.ok(r.label.includes("非文本"), "label 应含「非文本」");
  assert.equal(r.protocol, "");
  assert.deepEqual(r.attempts, []);
  assert.equal(r.model, "");
  assert.equal(r.httpStatus, null);
  assert.equal(r.latencyMs, null);
  assert.equal(typeof r.detail, "string");
  assert.notEqual(r.detail, "");
  // 不发请求的供应商没有模型明细
  assert.deepEqual(r.models, [], "nontext 的 models 应为空数组");
  assert.equal(r.okModels, 0);
  assert.equal(r.totalModels, 0);

  assert.deepEqual(gateway.calls, [], "仅非文本模型的供应商不应收到任何请求");

  // summary 口径：nontext 归 idle（四元组多一个 partial）
  const list = await getHistory(service.url);
  assert.equal(list.items.length, 1);
  assert.deepEqual(list.items[0].summary, { ok: 0, partial: 0, bad: 0, idle: 1 });
});

test("多供应商混合一次全量：结果顺序跟随 providers.json，各自 status / protocol / attempts 正确", async (t) => {
  const providers = [
    { id: "mock-chat", name: "Chat OK", off: false },
    { id: "mock-resp", name: "Responses Only", off: false },
    { id: "mock-emb", name: "Embed Only", off: false },
    { id: "mock-img", name: "Image Only", off: false },
    { id: "mock-empty", name: "No Models", off: false },
  ];
  const models = [
    chatModel("mock-chat", "chat-mini"),
    chatModel("mock-resp", "resp-mini"),
    { id: "mock-emb/bge-m3", modalities: { input: ["text"] }, pricing: { prompt: "0.0000001" } },
    { id: "mock-img/gpt-image-1" },
    { id: "mock-img/tts-1" },
    // mock-empty 故意不出现在模型列表里
  ];
  const spec = {
    "mock-chat": { chat: okChat() },
    "mock-resp": { chat: modelMismatch(), responses: okResponses() },
    "mock-emb": {
      embeddings: () => jsonRes(200, { data: [{ index: 0, embedding: [0.5] }] }),
      chat: () => jsonRes(500, { error: { message: "unexpected chat for embedding model" } }),
    },
  };

  const { gateway, service, state, byId } = await runFullCheck(t, { providers, models, spec });

  assert.equal(state.total, 5);
  assert.deepEqual(
    state.results.map((r) => r.id),
    ["mock-chat", "mock-resp", "mock-emb", "mock-img", "mock-empty"],
    "结果顺序应与 providers.json 一致",
  );

  assert.equal(byId["mock-chat"].status, "ok");
  assert.equal(byId["mock-chat"].protocol, "chat");
  assert.equal(byId["mock-chat"].attempts.length, 1);

  assert.equal(byId["mock-resp"].status, "ok");
  assert.equal(byId["mock-resp"].protocol, "responses");
  assert.equal(byId["mock-resp"].attempts.length, 2);
  assert.deepEqual(
    byId["mock-resp"].attempts.map((a) => a.protocol),
    ["chat", "responses"],
  );

  assert.equal(byId["mock-emb"].status, "ok");
  assert.equal(byId["mock-emb"].protocol, "embeddings");
  assert.equal(byId["mock-emb"].model, "bge-m3");
  assert.equal(byId["mock-emb"].attempts.length, 1);

  assert.equal(byId["mock-img"].status, "nontext");
  assert.equal(byId["mock-img"].protocol, "");
  assert.deepEqual(byId["mock-img"].attempts, []);

  assert.equal(byId["mock-empty"].status, "nomodel");
  assert.equal(byId["mock-empty"].protocol, "");
  assert.deepEqual(byId["mock-empty"].attempts, []);

  // 网关侧：chat / responses / embeddings 各一条，image-only 与 nomodel 供应商零请求
  assert.deepEqual(
    gateway.protocols(),
    ["chat", "embeddings", "responses"],
  );
  assert.equal(gateway.calls.length, 4, "chat-ok 1 条 + resp-only 2 条 + emb-only 1 条");
  assert.equal(
    gateway.calls.some((c) => c.path.startsWith("/v1beta/models/") || c.path === "/v1/messages"),
    false,
    "不应走到 messages / gemini",
  );

  const list = await getHistory(service.url);
  assert.equal(list.items.length, 1);
  assert.deepEqual(
    list.items[0].summary,
    { ok: 3, partial: 0, bad: 0, idle: 2 },
    "可用 3（chat/responses/embeddings），停用 2（nontext/nomodel），部分可用 0",
  );
});

test("文档约定：400 +「无可用渠道」应触发回退到 responses", async (t) => {
  // README 状态表把「400 且报错指向模型不存在 / 无可用渠道」列为「模型不可用」，
  // 而回退条件正是 status === "model"：只支持 Responses 的中转站通常就返回这条文案。
  const { byId } = await runFullCheck(t, {
    providers: [{ id: "mock-relay", name: "Responses Relay", off: false }],
    models: [chatModel("mock-relay", "relay-mini")],
    spec: {
      "mock-relay": {
        chat: () => jsonRes(400, { error: { message: "无可用渠道" } }),
        responses: okResponses(),
      },
    },
  });

  const r = byId["mock-relay"];
  assert.equal(r.attempts.length, 2, "chat 返回 400「无可用渠道」应被当成模型类失败并回退");
  assert.equal(r.attempts[0].status, "model");
  assert.equal(r.status, "ok");
  assert.equal(r.protocol, "responses");
});

// ============================================================
// 5. 历史与多协议
// ============================================================
test("历史与多协议：摘要仍不含 results/attempts，详情保留 protocol 与 attempts", async (t) => {
  const { service, state } = await runFullCheck(t, {
    providers: [
      { id: "mock-chat", name: "Chat OK", off: false },
      { id: "mock-resp", name: "Responses Only", off: false },
    ],
    models: [chatModel("mock-chat"), chatModel("mock-resp", "resp-mini")],
    spec: {
      "mock-chat": { chat: okChat() },
      "mock-resp": { chat: modelMismatch(), responses: okResponses() },
    },
  });

  // 本次结果里每项都带 protocol / attempts
  for (const r of state.results) {
    assert.equal(typeof r.protocol, "string");
    assert.ok(Array.isArray(r.attempts) && r.attempts.length >= 1, `${r.id} 应有 attempts`);
  }

  const list = await getHistory(service.url);
  assert.equal(list.items.length, 1);
  const item = list.items[0];
  assert.equal("results" in item, false, "列表摘要不应包含 results");
  assert.equal("attempts" in item, false, "列表摘要不应包含 attempts");
  assert.equal(JSON.stringify(item).includes("attempts"), false);

  const record = await getRecord(service.url, item.id);
  assert.equal(record.results.length, state.results.length);
  for (let i = 0; i < record.results.length; i++) {
    const stored = record.results[i];
    const live = state.results[i];
    assert.equal(stored.id, live.id);
    assert.equal(stored.protocol, live.protocol, `${live.id} 的 protocol 应持久化`);
    assert.deepEqual(stored.attempts, live.attempts, `${live.id} 的 attempts 应与本次结果一致`);
    for (const a of stored.attempts) {
      assert.deepEqual(Object.keys(a).sort(), ATTEMPT_KEYS);
    }
  }
  // 回退过的那条：attempts 两条，protocol 是命中的 responses
  const resp = record.results.find((r) => r.id === "mock-resp");
  assert.equal(resp.protocol, "responses");
  assert.equal(resp.attempts.length, 2);
  assert.deepEqual(
    resp.attempts.map((a) => [a.protocol, a.status]),
    [
      ["chat", "model"],
      ["responses", "ok"],
    ],
  );
});

test("历史规整：新状态按 ok1 / partial0 / bad11 / idle3 重算，旧记录 protocol 补空、attempts 补空数组", async (t) => {
  const STATUSES = [
    "ok",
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
    "skipped",
    "nomodel",
    "nontext",
  ];
  const cfg = makeConfigDir(t, []);
  writeFileSync(
    join(cfg, HISTORY_FILE),
    JSON.stringify({
      version: 1,
      records: [
        {
          id: "rec-15",
          scope: "all",
          total: 999,
          summary: { ok: 9, bad: 9, idle: 9 },
          results: STATUSES.map((status) => ({ id: "p-" + status, name: "P " + status, status })),
        },
        {
          id: "rec-legacy",
          scope: "all",
          results: [
            // 更早版本写下的老记录：没有 protocol / attempts 字段
            {
              id: "old-1",
              name: "Old",
              status: "ok",
              label: "可用",
              model: "m",
              latencyMs: 12,
              httpStatus: 200,
              detail: "pong",
              at: "2026-12-16T00:00:00.000Z",
            },
            // attempts 不是数组 → 规整为 []
            { id: "old-2", name: "Old 2", status: "ok", attempts: "not-an-array" },
            // 合法 attempts 原样保留
            {
              id: "old-3",
              name: "Old 3",
              status: "ok",
              protocol: "responses",
              attempts: [
                { protocol: "chat", status: "model", httpStatus: 404, latencyMs: 3, detail: "nope" },
                { protocol: "responses", status: "ok", httpStatus: 200, latencyMs: 9, detail: "pong" },
              ],
            },
          ],
        },
      ],
    }),
    "utf8",
  );
  const service = await startServiceFor(t, cfg);

  const list = await getHistory(service.url);
  assert.deepEqual(
    list.items.map((i) => i.id),
    ["rec-15", "rec-legacy"],
  );

  const rec15 = list.items[0];
  assert.equal(rec15.total, 15, "total 应重算为 results 长度");
  assert.deepEqual(
    rec15.summary,
    { ok: 1, partial: 0, bad: 11, idle: 3 },
    "11 种异常 / 3 种停用 / 1 种可用 / 0 种部分可用",
  );
  assert.equal("results" in rec15, false);
  assert.equal(rec15.mode, "representative", "旧记录没有 mode 时应回落到 representative");

  assert.deepEqual(list.items[1].summary, { ok: 3, partial: 0, bad: 0, idle: 0 });

  // 详情：15 种状态的记录里，老结果缺的 protocol / attempts 被补成 "" / []
  const detail15 = await getRecord(service.url, "rec-15");
  assert.equal(detail15.results.length, 15);
  for (const r of detail15.results) {
    assert.equal(r.protocol, "", `${r.id} 缺 protocol 时应补空串`);
    assert.deepEqual(r.attempts, [], `${r.id} 缺 attempts 时应补空数组`);
    // 旧记录没有 models[] / okModels / totalModels
    assert.deepEqual(r.models, [], `${r.id} 缺 models 时应补空数组`);
    assert.equal(r.totalModels, 0, `${r.id} 缺 totalModels 时应补 0`);
    assert.equal(r.okModels, r.status === "ok" ? 1 : 0, `${r.id} 的 okModels 应按 status 回推`);
  }
  assert.equal(detail15.mode, "representative");
  assert.equal(detail15.summary.partial, 0);

  const legacy = await getRecord(service.url, "rec-legacy");
  assert.equal(legacy.mode, "representative", "旧记录缺 mode 时回落到 representative");
  assert.equal(legacy.results[0].protocol, "");
  assert.deepEqual(legacy.results[0].attempts, []);
  assert.equal(legacy.results[0].detail, "pong", "老字段应原样保留");
  assert.equal(legacy.results[0].latencyMs, 12);
  assert.equal(legacy.results[0].okModels, 1, "status=ok 的旧记录 okModels 应为 1");
  assert.equal(legacy.results[0].totalModels, 0);
  assert.deepEqual(legacy.results[0].models, []);
  assert.equal(legacy.results[1].protocol, "");
  assert.deepEqual(legacy.results[1].attempts, [], "非数组 attempts 应规整为 []");
  assert.equal(legacy.results[2].protocol, "responses");
  assert.deepEqual(legacy.results[2].attempts, [
    { protocol: "chat", status: "model", httpStatus: 404, latencyMs: 3, detail: "nope" },
    { protocol: "responses", status: "ok", httpStatus: 200, latencyMs: 9, detail: "pong" },
  ]);
});

// ============================================================
// 6. 批量删除 POST /api/history/delete
// ============================================================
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
      results: [
        {
          id: "p" + i,
          name: "P" + i,
          status: "ok",
          label: "可用",
          model: "m",
          protocol: "chat",
          latencyMs: 1,
          httpStatus: 200,
          detail: "pong",
          attempts: [{ protocol: "chat", status: "ok", httpStatus: 200, latencyMs: 1, detail: "pong" }],
          at: "2026-12-17T00:00:01.000Z",
        },
      ],
    });
  }
  return records;
}

function seedHistoryFile(t, count) {
  const cfg = makeConfigDir(t, []);
  writeFileSync(join(cfg, HISTORY_FILE), JSON.stringify({ version: 1, records: seedRecords(count) }), "utf8");
  return cfg;
}

test("批量删除：一次删多条、只落一次盘，重启后不复活", async (t) => {
  const cfg = seedHistoryFile(t, 3);
  const holder = { service: null };
  t.after(async () => {
    if (holder.service) await holder.service.close();
  });

  holder.service = await startService({ port: 0, configDir: cfg, log: () => {} });
  const list = await getHistory(holder.service.url);
  assert.deepEqual(
    list.items.map((i) => i.id),
    ["r-000", "r-001", "r-002"],
  );

  const res = await postDelete(holder.service.url, { ids: ["r-000", "r-002"] });
  assert.equal(res.status, 200);
  assert.equal(res.body.deleted, 2);
  assert.deepEqual([...res.body.ids].sort(), ["r-000", "r-002"], "ids 应列出真正被删掉的 id");

  const after = await getHistory(holder.service.url);
  assert.deepEqual(
    after.items.map((i) => i.id),
    ["r-001"],
    "只剩没被选中的那条",
  );

  const onDisk = JSON.parse(readFileSync(join(cfg, HISTORY_FILE), "utf8"));
  assert.equal(onDisk.version, 1);
  assert.deepEqual(
    onDisk.records.map((r) => r.id),
    ["r-001"],
    "文件里也应只剩 r-001",
  );
  // 原子写（tmp + rename）不应留下临时文件
  assert.equal(existsSync(join(cfg, HISTORY_FILE + ".tmp")), false, "落盘后不应残留 .tmp 临时文件");

  // 重启后仍只剩 r-001
  await holder.service.close();
  holder.service = await startService({ port: 0, configDir: cfg, log: () => {} });
  const restarted = await getHistory(holder.service.url);
  assert.deepEqual(
    restarted.items.map((i) => i.id),
    ["r-001"],
  );
  assert.equal((await fetch(holder.service.url + "api/history/r-000")).status, 404);
});

test("批量删除：混合存在 / 不存在只删存在的；全不存在返回 deleted:0 且不破坏历史文件", async (t) => {
  const cfg = seedHistoryFile(t, 3);
  const service = await startServiceFor(t, cfg);

  const mixed = await postDelete(service.url, { ids: ["r-000", "nope-1", "nope-2"] });
  assert.equal(mixed.status, 200);
  assert.deepEqual(mixed.body, { deleted: 1, ids: ["r-000"] });

  let list = await getHistory(service.url);
  assert.deepEqual(
    list.items.map((i) => i.id),
    ["r-001", "r-002"],
  );

  // 全不存在：200 幂等，且不写盘（文件内容逐字节不变）
  const before = readFileSync(join(cfg, HISTORY_FILE), "utf8");
  const ghost = await postDelete(service.url, { ids: ["ghost-1", "ghost-2"] });
  assert.equal(ghost.status, 200);
  assert.deepEqual(ghost.body, { deleted: 0, ids: [] });
  const after = readFileSync(join(cfg, HISTORY_FILE), "utf8");
  assert.equal(after, before, "没有命中任何记录时不应改写历史文件");
  assert.equal(JSON.parse(after).records.length, 2);

  list = await getHistory(service.url);
  assert.deepEqual(
    list.items.map((i) => i.id),
    ["r-001", "r-002"],
  );
});

test("批量删除：非法字符 id（../x 等）被忽略，不会误删任何记录", async (t) => {
  const cfg = seedHistoryFile(t, 2);
  const service = await startServiceFor(t, cfg);

  for (const bad of ["../x", "..", "a b", "x".repeat(80), "", "a/b", "a:b"]) {
    const res = await postDelete(service.url, { ids: [bad] });
    assert.equal(res.status, 200, `ids=[${JSON.stringify(bad)}] 应被忽略而不是报错`);
    assert.deepEqual(res.body, { deleted: 0, ids: [] }, `非法 id ${JSON.stringify(bad)} 不应删掉任何记录`);
  }

  // 混着合法 id 时，只删合法的那条
  const mixed = await postDelete(service.url, { ids: ["../x", "r-001"] });
  assert.equal(mixed.status, 200);
  assert.deepEqual(mixed.body, { deleted: 1, ids: ["r-001"] });

  const list = await getHistory(service.url);
  assert.deepEqual(
    list.items.map((i) => i.id),
    ["r-000"],
  );
});

test("批量删除：请求体校验 400 / 413", async (t) => {
  const cfg = seedHistoryFile(t, 2);
  const service = await startServiceFor(t, cfg);

  const cases = [
    [undefined, "无 body"],
    ["{ this is not json", "非法 JSON"],
    ["{}", "缺 ids"],
    ['{"ids":"x"}', "ids 不是数组"],
    ['{"ids":[]}', "ids 空数组"],
    ['{"ids":[1]}', "ids 含非字符串"],
    ['{"ids":["r-000", 2]}', "ids 混合非字符串"],
    ["[1,2]", "顶层数组"],
    ["null", "null"],
    ["123", "数字"],
    ['"r-000"', "字符串"],
  ];
  for (const [body, label] of cases) {
    const res = await postDelete(service.url, body);
    assert.equal(res.status, 400, `${label} 应返回 400`);
    assert.equal(res.body.error, "bad_request", `${label} 的错误码应为 bad_request`);
    assert.equal(typeof res.body.message, "string");
  }

  // 超过 64KB
  const oversized = JSON.stringify({ ids: ["r-000"], pad: "x".repeat(70 * 1024) });
  const big = await postDelete(service.url, oversized);
  assert.equal(big.status, 413);
  assert.equal(big.body.error, "payload_too_large");

  // 以上都不应删掉任何记录
  const list = await getHistory(service.url);
  assert.equal(list.items.length, 2);
});

test("批量删除：Origin: null 时返回 access-control-allow-origin: null", async (t) => {
  const cfg = seedHistoryFile(t, 1);
  const service = await startServiceFor(t, cfg);

  const res = await fetch(service.url + "api/history/delete", {
    method: "POST",
    headers: { "content-type": "application/json", origin: "null" },
    body: JSON.stringify({ ids: ["r-000"] }),
  });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("access-control-allow-origin"), "null");
  assert.equal(res.headers.get("vary"), "Origin");
  assert.deepEqual(await res.json(), { deleted: 1, ids: ["r-000"] });

  // 其他来源仍不放行
  const other = await fetch(service.url + "api/history/delete", {
    method: "POST",
    headers: { "content-type": "application/json", origin: "https://example.com" },
    body: JSON.stringify({ ids: ["r-000"] }),
  });
  assert.equal(other.headers.get("access-control-allow-origin"), null);

  // 预检仍放行 POST + DELETE
  const preflight = await fetch(service.url + "api/history/delete", {
    method: "OPTIONS",
    headers: {
      origin: "null",
      "access-control-request-method": "POST",
      "access-control-request-headers": "content-type",
    },
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get("access-control-allow-origin"), "null");
  assert.match(preflight.headers.get("access-control-allow-methods") || "", /POST/);
});

test("回归：DELETE /api/history 清空与 DELETE /api/history/:id 语义不变", async (t) => {
  const cfg = seedHistoryFile(t, 2);
  const service = await startServiceFor(t, cfg);

  const missing = await fetch(service.url + "api/history/no-such-id", { method: "DELETE" });
  assert.equal(missing.status, 404);
  assert.equal((await missing.json()).error, "not_found");

  const one = await fetch(service.url + "api/history/r-000", { method: "DELETE" });
  assert.equal(one.status, 200);
  assert.deepEqual(await one.json(), { deleted: true });

  const cleared = await fetch(service.url + "api/history", { method: "DELETE" });
  assert.equal(cleared.status, 200);
  assert.deepEqual(await cleared.json(), { cleared: true, removed: 1 });

  assert.deepEqual(await getHistory(service.url), { items: [] });
  const onDisk = JSON.parse(readFileSync(join(cfg, HISTORY_FILE), "utf8"));
  assert.deepEqual(onDisk.records, []);
});

// ============================================================
// 7. 前端静态检查
// ============================================================
test("前端静态检查：语法通过、无弹窗、零 innerHTML、id 与 index.html 一致、关键文案与无障碍属性齐备", () => {
  const appPath = join(APP_DIR, "app.js");
  const appJs = readFileSync(appPath, "utf8");
  const html = readFileSync(join(APP_DIR, "index.html"), "utf8");

  // 语法检查
  execFileSync(process.execPath, ["--check", appPath], { stdio: "pipe" });

  // 沙箱 iframe 里弹窗会被拦截
  assert.equal(/\balert\s*\(/.test(appJs), false, "app.js 不应调用 alert()");
  assert.equal(/\bconfirm\s*\(/.test(appJs), false, "app.js 不应调用 confirm()");
  assert.equal(/\bprompt\s*\(/.test(appJs), false, "app.js 不应调用 prompt()");

  // 全部走 textContent / createElement，一次 innerHTML 都不许有
  assert.equal((appJs.match(/innerHTML/g) || []).length, 0, "app.js 不应出现 innerHTML");

  // app.js 里 $("id") 引用的元素必须都在 index.html 里
  const usedIds = new Set([...appJs.matchAll(/\$\("([^"]+)"\)/g)].map((m) => m[1]));
  assert.ok(usedIds.size >= 45, "应能提取到足够多的元素 id，实际 " + usedIds.size);
  for (const id of usedIds) {
    assert.ok(html.includes(`id="${id}"`), `index.html 缺少 id="${id}"`);
  }

  const ui = html + "\n" + appJs;
  // 标签页与批量删除
  for (const kw of ["本次结果", "检测记录", "删除所选", "清空历史", "已选", "history-check-all", "detail-delete", "filter-all"]) {
    assert.ok(ui.includes(kw), `前端缺少「${kw}」`);
  }
  // 详情筛选与逐次尝试面板
  for (const kw of ["仅异常", "仅可用", "逐次尝试", "删除这条记录", "返回检测记录"]) {
    assert.ok(ui.includes(kw), `前端缺少文案「${kw}」`);
  }
  // 二次点击确认（不用 confirm 弹窗）
  assert.ok(appJs.includes("dataset.armedLabel"), "app.js 应通过 dataset.armedLabel 记住原始按钮文案");
  assert.ok(appJs.includes("再点一次确认"), "前端应有「再点一次确认」文案");
  // 无障碍：展开状态、半选态
  assert.ok(appJs.includes("aria-expanded"), "app.js 应维护 aria-expanded");
  assert.ok(appJs.includes("indeterminate"), "app.js 应维护全选复选框的 indeterminate");
  // 协议徽标五种协议名都在
  for (const name of ["Chat", "Responses", "Messages", "Gemini", "Embeddings"]) {
    assert.ok(appJs.includes(`"${name}"`), `app.js 缺少协议名 ${name}`);
  }
  // 三个新状态的文案
  for (const label of ["地区受限", "账号受限", "仅非文本模型"]) {
    assert.ok(ui.includes(label), `前端缺少状态文案「${label}」`);
  }

  // 页面与脚本必须通过本地服务可达
  assert.match(html, /<script src="app\.js" defer><\/script>/);
});

// 把 style.css 里的注释与 :root / html[data-theme] 主题块去掉，剩下的代码里不许有硬编码色值。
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

test("前端样式：:root / 主题块之外没有硬编码色值，且具备响应式与减少动效", () => {
  const css = readFileSync(join(APP_DIR, "style.css"), "utf8");
  const code = stripCommentsAndThemeBlocks(css);

  const hex = code.match(/#[0-9a-fA-F]{3,8}\b/g) || [];
  assert.deepEqual(hex, [], "主题块之外不应出现硬编码 #hex 色值：" + hex.join(", "));
  const rgb = code.match(/rgba?\(/g) || [];
  assert.deepEqual(rgb, [], "主题块之外不应出现硬编码 rgb()/rgba()：" + rgb.join(", "));

  // 主题块里确实定义了色板变量
  assert.match(css, /:root\s*\{[\s\S]*--bg:/);
  assert.match(css, /html\[data-theme="light"\]\s*\{[\s\S]*--bg:/);
  // 新组件类有对应样式
  for (const cls of [".proto", ".attempts", ".attempt", ".sub-row", ".exp-btn", ".history-tbl", ".sumbadge", ".segmented", ".detail-meta", ".filterbar"]) {
    assert.ok(css.includes(cls), `style.css 缺少 ${cls} 样式`);
  }
  // 响应式与减少动效
  assert.match(css, /@media\s*\(max-width:\s*720px\)/);
  assert.match(css, /@media\s*\(prefers-reduced-motion:\s*reduce\)/);
});

// ============================================================
// 8. 前端交互静态检查：汇总卡片即状态筛选
// ============================================================
// 从 index.html 里按 id 截出该元素的整段标签（到最近的同名闭合标签为止）。
// 只用于静态断言，嵌套同名标签的场景（如 #chips 里没有 section）不会出现。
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

// summary 新增 partial（部分可用）一类
const FILTER_KINDS = ["all", "ok", "partial", "bad", "idle"];

test("前端交互静态检查：#chips / #d-chips 五张汇总卡片都是筛选按钮（button + data-filter + aria-pressed + role=group）", () => {
  const html = readFileSync(join(APP_DIR, "index.html"), "utf8");

  for (const [id, where] of [
    ["chips", "本次结果"],
    ["d-chips", "记录详情"],
  ]) {
    const block = htmlElement(html, id);

    // 容器：role="group" + 有意义的 aria-label
    assert.match(block, /role="group"/, `${where} 的 #${id} 容器应带 role="group"`);
    assert.match(block, /aria-label="[^"]+"/, `${where} 的 #${id} 容器应带 aria-label`);

    // 恰好五张卡片（含「部分可用」），且都是 <button type="button">（不再是 <div>/<span>）
    const buttons = block.match(/<button\b[\s\S]*?<\/button>/g) || [];
    assert.equal(buttons.length, 5, `${where} 的 #${id} 应恰好有 5 个筛选按钮，实际 ${buttons.length}`);

    for (const kind of FILTER_KINDS) {
      const btn = buttons.find((b) => b.includes(`data-filter="${kind}"`));
      assert.ok(btn, `${where} 的 #${id} 缺少 data-filter="${kind}" 的按钮`);
      assert.match(btn, /type="button"/, `#${id} 的 ${kind} 卡片应为 type="button"`);
      assert.match(btn, /class="chip\b/, `#${id} 的 ${kind} 卡片应使用 .chip 类`);
      assert.match(btn, /aria-pressed="(true|false)"/, `#${id} 的 ${kind} 卡片应带 aria-pressed`);

      // 初始态：只有「供应商」(all) 激活，其余四张未激活
      const expected = kind === "all" ? "true" : "false";
      assert.ok(
        btn.includes(`aria-pressed="${expected}"`),
        `#${id} 的 ${kind} 卡片初始 aria-pressed 应为 ${expected}`,
      );
    }
    // 「部分可用」卡片使用 .chip.partial 类（warn 色系）
    const partialBtn = buttons.find((b) => b.includes('data-filter="partial"'));
    assert.match(partialBtn, /class="chip partial"/, `#${id} 的 partial 卡片应使用 .chip.partial 类`);
  }

  // 筛选按钮引用的计数元素仍在（计数口径依赖它们，含新增的 partial）
  for (const id of [
    "c-total",
    "c-ok",
    "c-partial",
    "c-bad",
    "c-idle",
    "d-total",
    "d-ok",
    "d-partial",
    "d-bad",
    "d-idle",
  ]) {
    assert.ok(html.includes(`id="${id}"`), `index.html 缺少计数元素 id="${id}"`);
  }
  // 卡片上的五类标签文案
  for (const text of ["供应商", "可用", "部分可用", "异常", "停用 / 无模型"]) {
    assert.ok(html.includes(text), `index.html 缺少卡片文案「${text}」`);
  }
});

test("前端交互静态检查：详情分段筛选新增「仅停用」，#filter-empty 三件套齐备，原 #empty / #d-noresult 未被改动", () => {
  const html = readFileSync(join(APP_DIR, "index.html"), "utf8");

  // 分段筛选：老的四项里 filter-all / filter-bad / filter-ok 仍在，新增 filter-idle
  for (const [id, text] of [
    ["filter-all", "全部"],
    ["filter-bad", "仅异常"],
    ["filter-ok", "仅可用"],
    ["filter-idle", "仅停用"],
  ]) {
    const btn = htmlElement(html, id);
    assert.match(btn, /^<button\b/, `#${id} 应仍是 <button>`);
    assert.ok(btn.includes(text), `#${id} 的文案应为「${text}」`);
    assert.match(btn, /aria-pressed="(true|false)"/, `#${id} 应带 aria-pressed`);
  }
  assert.ok(html.includes('id="detail-filters"'), "index.html 缺少 #detail-filters");

  // 筛选为空时的提示块：容器 + 文案 + 「查看全部」按钮
  const emptyBox = htmlElement(html, "filter-empty");
  assert.ok(emptyBox.includes('id="filter-empty-text"'), "#filter-empty 内应含 #filter-empty-text");
  assert.ok(emptyBox.includes('id="filter-empty-reset"'), "#filter-empty 内应含 #filter-empty-reset");
  const resetBtn = htmlElement(html, "filter-empty-reset");
  assert.match(resetBtn, /^<button\b/, "#filter-empty-reset 应是 <button>");
  assert.ok(resetBtn.includes("查看全部"), "#filter-empty-reset 的文案应为「查看全部」");
  assert.match(htmlElement(html, "filter-empty-text"), /没有符合筛选条件的供应商/, "空筛选文案缺失");

  // 原有空状态与详情空状态逻辑保持不动
  assert.ok(htmlElement(html, "empty").includes("还没有检测结果"), "原 #empty 文案不应被改掉");
  assert.ok(htmlElement(html, "d-empty").includes("这条记录里没有结果"), "原 #d-empty 文案不应被改掉");
  assert.ok(htmlElement(html, "d-noresult").includes("该筛选下没有记录"), "原 #d-noresult 文案不应被改掉");
});

test("前端交互静态检查：app.js 筛选逻辑标记齐备（归一化 / idle / 卡片同步 / 初始筛选参数 / 徽标按钮）", () => {
  const appPath = join(APP_DIR, "app.js");
  const appJs = readFileSync(appPath, "utf8");
  const html = readFileSync(join(APP_DIR, "index.html"), "utf8");

  // ---- 回归：语法、无弹窗、零 innerHTML ----
  execFileSync(process.execPath, ["--check", appPath], { stdio: "pipe" });
  assert.equal(/\balert\s*\(/.test(appJs), false, "app.js 不应调用 alert()");
  assert.equal(/\bconfirm\s*\(/.test(appJs), false, "app.js 不应调用 confirm()");
  assert.equal(/\bprompt\s*\(/.test(appJs), false, "app.js 不应调用 prompt()");
  assert.equal((appJs.match(/innerHTML/g) || []).length, 0, "app.js 不应出现 innerHTML");

  // ---- $("id") 引用的元素必须都在 index.html 里（新增的 filter-empty 等一并校验）----
  const usedIds = new Set([...appJs.matchAll(/\$\("([^"]+)"\)/g)].map((m) => m[1]));
  assert.ok(usedIds.size >= 45, "应能提取到足够多的元素 id，实际 " + usedIds.size);
  for (const id of usedIds) {
    assert.ok(html.includes(`id="${id}"`), `index.html 缺少 id="${id}"`);
  }
  // 新交互用到的 id 确实被脚本取用
  for (const id of ["filter-empty", "filter-empty-text", "filter-empty-reset", "filter-idle", "c-idle", "d-idle"]) {
    assert.ok(usedIds.has(id), `app.js 应通过 $("${id}") 取用该元素`);
  }

  // ---- 筛选分类：归一化 + idle 口径 ----
  assert.ok(
    appJs.includes('kind === "ok" || kind === "bad" || kind === "idle"'),
    "normalizeFilter 应接受 ok / bad / idle，其余回落 all",
  );
  assert.ok(appJs.includes('new Set(["skipped", "nomodel", "nontext"])'), "IDLE 集合应为 skipped / nomodel / nontext");
  assert.ok(appJs.includes('if (kind === "idle") return IDLE.has(status);'), "matchFilter 应支持 idle 分类");
  assert.ok(appJs.includes('idle: "停用 / 无模型"'), "FILTER_LABEL 应有 idle 文案");

  // ---- filterResults 支持 idle，并被「本次结果」与详情共用 ----
  assert.ok(appJs.includes("function filterResults(results, kind)"), "应有 filterResults(results, kind)");
  assert.ok(appJs.includes("filterResults(list, runFilter)"), "本次结果的行应按 runFilter 过滤");
  assert.ok(appJs.includes("filterResults(results, detailFilter)"), "详情表格的行应按 detailFilter 过滤");

  // ---- 卡片 ↔ 状态同步：aria-pressed + dataset.filter ----
  assert.ok(appJs.includes('setAttribute("aria-pressed"'), "app.js 应维护 aria-pressed");
  assert.ok(appJs.includes("btn.dataset.filter"), "app.js 应读取 dataset.filter 判断激活态");
  assert.ok(appJs.includes('chips.querySelectorAll(".chip")'), "app.js 应遍历 #chips 的卡片绑定 / 同步");
  assert.ok(appJs.includes('dChips.querySelectorAll(".chip")'), "app.js 应遍历 #d-chips 的卡片绑定 / 同步");

  // ---- 本次结果的交互规则：再点回到 all、启动新检测重置为 all、空筛选提示、页脚提示 ----
  assert.ok(appJs.includes('setRunFilter("all")'), "启动新检测 / 重置时应调用 setRunFilter(\"all\")");
  assert.ok(
    appJs.includes('if (key !== "all" && runFilter === key) setRunFilter("all");'),
    "再点一次已激活的非 all 卡片应回到 all",
  );
  assert.ok(appJs.includes("已筛选："), "页脚应有「已筛选：…」提示");
  assert.ok(appJs.includes("没有符合「"), "空筛选提示应说明当前筛选分类");
  assert.ok(appJs.includes("filterEmptyReset.addEventListener"), "#filter-empty-reset 应绑定点击回 all");

  // ---- 详情：卡片与分段筛选双向同步，openDetail 接受初始筛选 ----
  assert.ok(appJs.includes("function setDetailFilter(kind)"), "应有 setDetailFilter(kind)");
  assert.match(appJs, /function renderDetail\(record, initialFilter\)/, "renderDetail 应接受初始筛选参数");
  assert.match(appJs, /async function openDetail\(id, initialFilter\)/, "openDetail 应接受初始筛选参数");
  assert.ok(appJs.includes("setDetailFilter(initialFilter)"), "打开记录时应应用传入的初始筛选");
  assert.ok(appJs.includes("renderDetail(record, initialFilter)"), "openDetail 应把初始筛选透传给 renderDetail");
  assert.ok(appJs.includes("detailFilter = normalizeFilter(kind)"), "detailFilter 应经 normalizeFilter 归一化");

  // ---- 记录列表的汇总徽标是按钮，点击直达对应筛选 ----
  assert.ok(appJs.includes('badge.type = "button"'), "汇总徽标应为 <button>");
  assert.ok(appJs.includes('badge.className = "sumbadge " + cls'), "汇总徽标应使用 .sumbadge 类");
  assert.ok(appJs.includes("openDetail(item.id, cls)"), "点徽标应带筛选分类打开详情");
  assert.ok(appJs.includes("e.stopPropagation()"), "徽标点击应阻止冒泡（避免触发行点击）");
});

test("前端样式（卡片交互）：.chip 按钮化 hover / focus-visible / aria-pressed 激活态、.sumbadge 按钮化、.filter-empty 布局", () => {
  const css = readFileSync(join(APP_DIR, "style.css"), "utf8");
  const code = stripCommentsAndThemeBlocks(css);

  // 新增规则同样不许出现硬编码色值
  const hex = code.match(/#[0-9a-fA-F]{3,8}\b/g) || [];
  assert.deepEqual(hex, [], "主题块之外不应出现硬编码 #hex 色值：" + hex.join(", "));
  const rgb = code.match(/rgba?\(/g) || [];
  assert.deepEqual(rgb, [], "主题块之外不应出现硬编码 rgb()/rgba()：" + rgb.join(", "));

  // 卡片按钮化：重置 + 交互态
  assert.match(css, /\.chip\s*\{[\s\S]*?appearance:\s*none/, ".chip 应做按钮化重置（appearance: none）");
  assert.match(css, /\.chip\s*\{[\s\S]*?cursor:\s*pointer/, ".chip 应显示可点（cursor: pointer）");
  for (const sel of [
    ".chip:hover",
    ".chip:focus-visible",
    '.chip[aria-pressed="true"]',
    ".chip.zero",
    ".chip.ok b",
    ".chip.bad b",
    ".chip.idle b",
  ]) {
    assert.ok(css.includes(sel), `style.css 缺少 ${sel} 规则`);
  }
  // 激活态用强调色描边 / 底纹，且不是硬编码颜色
  assert.match(css, /\.chip\[aria-pressed="true"\]\s*\{[\s\S]*?border-color:\s*color-mix\(/, "激活态应使用 color-mix 变量");

  // 汇总徽标按钮化
  assert.match(css, /\.sumbadge\s*\{[\s\S]*?appearance:\s*none/, ".sumbadge 应做按钮化重置");
  assert.match(css, /\.sumbadge\s*\{[\s\S]*?cursor:\s*pointer/, ".sumbadge 应显示可点");
  for (const sel of [".sumbadge:hover", ".sumbadge:focus-visible", ".sumbadge.ok", ".sumbadge.bad", ".sumbadge.idle"]) {
    assert.ok(css.includes(sel), `style.css 缺少 ${sel} 规则`);
  }

  // 空筛选提示与可换行的分段筛选
  for (const sel of [".filter-empty", ".filter-empty-text"]) {
    assert.ok(css.includes(sel), `style.css 缺少 ${sel} 规则`);
  }
  assert.match(css, /\.segmented\s*\{[\s\S]*?flex-wrap:\s*wrap/, ".segmented 应允许换行（四项筛选在窄屏不挤爆）");
  // hidden 兜底规则仍在（.filter-empty 自带 display: flex，必须被 [hidden] 压住）
  assert.match(css, /\[hidden\]\s*\{[^}]*display:\s*none\s*!important/);
});

// ============================================================
// 9. 前端静态检查：结果模糊搜索 + 整体打磨
// ============================================================
const SEARCH_IDS = [
  "run-searchbar",
  "run-search",
  "run-search-clear",
  "detail-searchbar",
  "detail-search",
  "detail-search-clear",
];

// 取出 id="..." 所在的**开始标签**（适用于 <input> 这类没有闭合标签的元素）。
function htmlTagForId(html, id) {
  const marker = html.indexOf(`id="${id}"`);
  assert.notEqual(marker, -1, `index.html 缺少 id="${id}"`);
  const open = html.lastIndexOf("<", marker);
  assert.notEqual(open, -1, `index.html 里 id="${id}" 前面找不到开标签`);
  const close = html.indexOf(">", marker);
  assert.notEqual(close, -1, `index.html 里 id="${id}" 的标签没有闭合`);
  return html.slice(open, close + 1);
}

test("前端静态检查：搜索框 / 清除按钮 / 空态提示的 DOM 与无障碍属性齐备", () => {
  const html = readFileSync(join(APP_DIR, "index.html"), "utf8");

  // ---- 六个搜索相关元素都在 ----
  for (const id of SEARCH_IDS) {
    assert.ok(html.includes(`id="${id}"`), `index.html 缺少 id="${id}"`);
  }

  // ---- 搜索框：input[type=search] + aria-label / placeholder 同时提到「供应商」「模型」----
  for (const id of ["run-search", "detail-search"]) {
    const tag = htmlTagForId(html, id);
    assert.match(tag, /^<input\b/, `#${id} 应是 <input>`);
    assert.match(tag, /type="search"/, `#${id} 应为 type="search"`);

    const label = /aria-label="([^"]*)"/.exec(tag);
    assert.ok(label, `#${id} 缺少 aria-label`);
    assert.ok(
      label[1].includes("供应商") && label[1].includes("模型"),
      `#${id} 的 aria-label 应同时提到供应商与模型，实际「${label[1]}」`,
    );

    const placeholder = /placeholder="([^"]*)"/.exec(tag);
    assert.ok(placeholder, `#${id} 缺少 placeholder`);
    assert.ok(
      placeholder[1].includes("供应商") && placeholder[1].includes("模型"),
      `#${id} 的 placeholder 应同时提到供应商与模型，实际「${placeholder[1]}」`,
    );
  }

  // ---- 清除按钮：button[type=button] + aria-label + 初始隐藏 ----
  for (const id of ["run-search-clear", "detail-search-clear"]) {
    const tag = htmlTagForId(html, id);
    assert.match(tag, /^<button\b/, `#${id} 应是 <button>`);
    assert.match(tag, /type="button"/, `#${id} 应为 type="button"（不提交表单）`);
    assert.match(tag, /aria-label="[^"]+"/, `#${id} 缺少 aria-label`);
    assert.match(tag, /\bhidden\b/, `#${id} 初始应隐藏（有内容才显示）`);
  }

  // ---- 搜索工具栏容器：初始隐藏 + 使用 .searchbar 类 ----
  for (const id of ["run-searchbar", "detail-searchbar"]) {
    const tag = htmlTagForId(html, id);
    assert.match(tag, /\bhidden\b/, `#${id} 初始应隐藏（有结果才出现）`);
    assert.match(tag, /class="searchbar\b/, `#${id} 应使用 .searchbar 类`);
  }

  // ---- 空态文案容器：role="status"，且静态默认文案兼容旧断言 ----
  const emptyTextTag = htmlTagForId(html, "filter-empty-text");
  assert.match(emptyTextTag, /role="status"/, "#filter-empty-text 应有 role=\"status\"");
  assert.ok(
    htmlElement(html, "filter-empty-text").includes("没有符合筛选条件的供应商"),
    "静态默认空态文案应保持「没有符合筛选条件的供应商」",
  );
  assert.ok(
    htmlElement(html, "filter-empty-reset").includes("查看全部"),
    "静态默认重置按钮文案应保持「查看全部」",
  );
  assert.match(htmlElement(html, "filter-empty-reset"), /^<button\b/, "#filter-empty-reset 应仍是 <button>");

  // ---- 搜索框位于 #chips 与结果表格之间（DOM 顺序：chips → searchbar → tbl）----
  const iChips = html.indexOf('id="chips"');
  const iSearch = html.indexOf('id="run-searchbar"');
  const iTbl = html.indexOf('id="tbl"');
  assert.ok(iChips !== -1 && iSearch !== -1 && iTbl !== -1);
  assert.ok(iChips < iSearch && iSearch < iTbl, "#run-searchbar 应位于 #chips 与结果表格之间");

  // ---- 详情搜索框位于 #detail-filters 之后、结果表格之前 ----
  const iFilters = html.indexOf('id="detail-filters"');
  const iDetailSearch = html.indexOf('id="detail-searchbar"');
  const iDetailTbl = html.indexOf('id="d-tbl"');
  assert.ok(iFilters !== -1 && iDetailSearch !== -1 && iDetailTbl !== -1);
  assert.ok(iFilters < iDetailSearch && iDetailSearch < iDetailTbl, "#detail-searchbar 应位于详情筛选与详情表格之间");
});

test("前端静态检查：搜索纯函数与交互标记齐备（tokenize / 子序列 / 高亮 / IME / Esc / 状态重置）", () => {
  const appPath = join(APP_DIR, "app.js");
  const appJs = readFileSync(appPath, "utf8");
  const html = readFileSync(join(APP_DIR, "index.html"), "utf8");

  // ---- 回归：语法、无弹窗、零 innerHTML ----
  execFileSync(process.execPath, ["--check", appPath], { stdio: "pipe" });
  assert.equal(/\balert\s*\(/.test(appJs), false, "app.js 不应调用 alert()");
  assert.equal(/\bconfirm\s*\(/.test(appJs), false, "app.js 不应调用 confirm()");
  assert.equal(/\bprompt\s*\(/.test(appJs), false, "app.js 不应调用 prompt()");
  assert.equal((appJs.match(/innerHTML/g) || []).length, 0, "app.js 不应出现 innerHTML");

  // ---- $("id") 引用的元素必须都在 index.html 里，新增的搜索 id 确实被取用 ----
  const usedIds = new Set([...appJs.matchAll(/\$\("([^"]+)"\)/g)].map((m) => m[1]));
  assert.ok(usedIds.size >= 45, "应能提取到足够多的元素 id，实际 " + usedIds.size);
  for (const id of usedIds) {
    assert.ok(html.includes(`id="${id}"`), `index.html 缺少 id="${id}"`);
  }
  for (const id of SEARCH_IDS) {
    assert.ok(usedIds.has(id), `app.js 应通过 $("${id}") 取用该元素`);
  }

  // ---- 搜索纯函数：拆分 / 安全小写 / 单字段命中 / 整行命中 / 过滤 / 高亮 ----
  for (const fn of [
    "function tokenizeQuery(query)",
    "function lowerAligned(value)",
    "function matchField(value, token)",
    "function matchResult(result, tokens)",
    "function applySearch(results, query)",
    "function renderHighlighted(el, value, hits)",
  ]) {
    assert.ok(appJs.includes(fn), `app.js 缺少纯函数 ${fn}`);
  }
  assert.ok(appJs.includes('const SEARCH_FIELDS = ["name", "id", "model"]'), "参与匹配的字段应为 name / id / model");
  assert.ok(appJs.includes(".split(/\\s+/)"), "tokenizeQuery 应按空白把查询拆成关键词");
  assert.ok(appJs.includes(".toLowerCase()"), "tokenizeQuery / lowerAligned 应做小写化");
  // 子串优先：先 indexOf 连续命中
  assert.ok(appJs.includes("text.indexOf(token)"), "matchField 应先用 indexOf 做子串命中");
  // 子序列（fuzzy）兜底：逐字符向后推进
  assert.ok(appJs.includes("text.indexOf(token[i], from)"), "matchField 应实现子序列（fuzzy）匹配");
  assert.ok(appJs.includes("return null;"), "未命中应返回 null");
  // token 级 AND：每个 token 都要在某个字段命中
  assert.ok(appJs.includes("if (!matched) return null;"), "matchResult 应做 token 级 AND");
  assert.ok(appJs.includes("const hits = { name: new Set(), id: new Set(), model: new Set() };"), "命中结果应是三列的下标集合");

  // ---- 高亮渲染：<mark class="hit"> + textContent / createTextNode，零 innerHTML ----
  assert.ok(appJs.includes('document.createElement("mark")'), "高亮应创建 <mark> 元素");
  assert.ok(appJs.includes('mark.className = "hit"'), "高亮类名应为 hit");
  assert.ok(appJs.includes('mark.textContent = seg'), "高亮文本应走 textContent");
  assert.ok(appJs.includes("document.createTextNode(plain)"), "未命中的文本应走 createTextNode");
  assert.ok(appJs.includes("document.createDocumentFragment()"), "高亮应使用 DocumentFragment 批量插入");
  assert.ok(appJs.includes("while (i < text.length && hits.has(i))"), "连续命中应合并进同一个 mark");

  // ---- IME：组合期间不过滤，组合结束再过滤 ----
  assert.ok(appJs.includes('addEventListener("compositionstart"'), "应监听 compositionstart");
  assert.ok(appJs.includes('addEventListener("compositionend"'), "应监听 compositionend");
  assert.ok(appJs.includes("if (composing) return;"), "IME 组合期间的 input 事件不应触发过滤");

  // ---- 键盘与清除按钮 ----
  assert.ok(appJs.includes('e.key !== "Escape"'), "Esc 应清空搜索");
  assert.ok(appJs.includes("e.preventDefault()"), "Esc 应阻止默认行为");
  assert.ok(appJs.includes("input.focus()"), "点清除按钮后应把焦点放回输入框");
  assert.ok(appJs.includes("clearBtn.hidden = !input.value"), "清除按钮应有内容才显示");
  assert.ok(appJs.includes("function bindSearchBox(input, clearBtn, onChange, onClear)"), "应抽出通用的搜索框绑定函数");
  assert.ok(appJs.includes("function syncSearchClear(input, clearBtn)"), "应抽出清除按钮显隐同步函数");

  // ---- 状态与重置 ----
  for (const marker of [
    'let detailSearch = ""',
    'let runSearch = ""',
    "function setRunSearch(value)",
    "function setDetailSearch(value)",
    "function refreshRunView()",
  ]) {
    assert.ok(appJs.includes(marker), `app.js 缺少 ${marker}`);
  }
  // 两个搜索框都通过 bindSearchBox 绑定（本次结果 + 详情）
  assert.equal((appJs.match(/bindSearchBox\(/g) || []).length, 3, "bindSearchBox 应定义 1 次 + 调用 2 次");

  // ---- 与状态筛选叠加（先 filter 再 search）----
  assert.ok(appJs.includes("applySearch(byFilter, runSearch)"), "本次结果应先按 runFilter 过滤再按搜索过滤");
  assert.ok(appJs.includes("applySearch(filtered, detailSearch)"), "详情应先按 detailFilter 过滤再按搜索过滤");
  assert.ok(appJs.includes("const tokens = tokenizeQuery(runSearch)"), "本次结果应把搜索串拆成 token");
  assert.ok(appJs.includes("const tokens = tokenizeQuery(detailSearch)"), "详情应把搜索串拆成 token");
  // 卡片计数永远基于全部结果（fillChips 用的是未过滤的 results）
  assert.ok(appJs.includes("fillChips(mainChips, results)"), "本次结果卡片计数应基于全部结果");
  assert.ok(appJs.includes("fillChips(detailChips, results)"), "详情卡片计数应基于全部结果");

  // ---- 空态三态文案与三态重置按钮 ----
  assert.ok(appJs.includes("function emptyRunText(filtered, searching, query)"), "应有本次结果的空态文案函数");
  assert.ok(appJs.includes("function resetRunLabel(filtered, searching)"), "应有本次结果的重置按钮文案函数");
  assert.ok(appJs.includes("function emptyDetailText(filtered, searching, query)"), "应有详情的空态文案函数");
  for (const text of [
    "没有符合当前筛选与搜索「",
    "没有找到匹配「",
    "」筛选的供应商。",
    "清除筛选与搜索",
    "清空搜索",
    "查看全部",
    "没有符合当前筛选与搜索的记录。",
    "」的记录。",
    "该筛选下没有记录。",
  ]) {
    assert.ok(appJs.includes(text), `app.js 缺少空态文案片段「${text}」`);
  }
  // 一键重置：同时清空搜索并回 all
  assert.match(
    appJs,
    /filterEmptyReset\.addEventListener\("click",\s*\(\)\s*=>\s*\{\s*setRunSearch\(""\);\s*setRunFilter\("all"\);/,
    "#filter-empty-reset 点击应同时清空搜索并回到 all",
  );

  // ---- 页脚：筛选与搜索提示用「 · 」共存 ----
  assert.ok(appJs.includes('notes.join(" · ")'), "页脚提示应用「 · 」连接");
  assert.ok(appJs.includes('"已筛选："'), "页脚应有「已筛选：」提示");
  assert.ok(appJs.includes('"搜索「"'), "页脚应有「搜索「…」」提示");

  // ---- 新检测点击主按钮：筛选回 all + 清空搜索 ----
  assert.match(
    appJs,
    /setRunFilter\("all"\);\s*setRunSearch\(""\);/,
    "点击主按钮启动新检测时应重置筛选并清空搜索",
  );
  // 轮询重绘不碰输入框（render 里只切换 searchbar 显隐，不写 input.value）
  assert.ok(appJs.includes("runSearchbar.hidden = true;"), "没有结果时搜索栏应随 #chips 一起隐藏");
  assert.ok(appJs.includes("runSearchbar.hidden = false;"), "有结果时搜索栏应显示");
  assert.equal(/runSearchInput\.value\s*=/.test(appJs), true, "只有 setRunSearch 会写 runSearchInput.value");
  assert.equal(
    (appJs.match(/runSearchInput\.value\s*=/g) || []).length,
    1,
    "runSearchInput.value 只应在 setRunSearch 里写一次（轮询不得覆盖用户输入）",
  );
  assert.equal(
    (appJs.match(/detailSearchInput\.value\s*=/g) || []).length,
    3,
    "detailSearchInput.value 只应在 setDetailSearch / renderDetail / closeDetail 里写（共 3 处）",
  );

  // ---- 详情：打开另一条记录 / 返回列表时清空搜索 ----
  assert.match(appJs, /function renderDetail\(record, initialFilter\)[\s\S]*?detailSearch = "";/, "打开记录时应清空详情搜索");
  assert.match(appJs, /function closeDetail\(\)[\s\S]*?detailSearch = "";/, "返回列表时应清空详情搜索");

  // ---- 打磨项：0 行隐藏表头、详情卡片再点回 all、sumbadge 仍是按钮 ----
  assert.ok(appJs.includes('tbl.classList.toggle("no-rows", !shown.length)'), "0 行时应给 #tbl 加 .no-rows");
  assert.ok(
    appJs.includes('if (key !== "all" && detailFilter === key) setDetailFilter("all");'),
    "详情卡片再点已激活的非 all 卡片应回到 all",
  );
  assert.ok(appJs.includes('badge.type = "button"'), "汇总徽标应仍是 <button>");
  assert.ok(appJs.includes('badge.className = "sumbadge " + cls'), "汇总徽标应仍使用 .sumbadge 类");
  assert.ok(appJs.includes("openDetail(item.id, cls)"), "点徽标应带筛选分类打开详情");
});

test("前端样式（搜索与打磨）：.searchbar / mark.hit / .no-rows / sumbadge 点状下划线 / 窄屏规则", () => {
  const css = readFileSync(join(APP_DIR, "style.css"), "utf8");
  const code = stripCommentsAndThemeBlocks(css);

  // 新增样式同样不许出现硬编码色值
  const hex = code.match(/#[0-9a-fA-F]{3,8}\b/g) || [];
  assert.deepEqual(hex, [], "主题块之外不应出现硬编码 #hex 色值：" + hex.join(", "));
  const rgb = code.match(/rgba?\(/g) || [];
  assert.deepEqual(rgb, [], "主题块之外不应出现硬编码 rgb()/rgba()：" + rgb.join(", "));

  // 搜索工具栏：容器 / 图标 / 输入框 / 清除按钮
  for (const sel of [".searchbar", ".search-icon", ".search-input", ".search-clear"]) {
    assert.ok(css.includes(sel), `style.css 缺少 ${sel} 规则`);
  }
  assert.match(css, /\.searchbar\s*\{[\s\S]*?position:\s*relative/, ".searchbar 应作为定位容器");
  assert.match(css, /\.search-input\s*\{[\s\S]*?background:\s*var\(--panel-2\)/, "输入框底色应用 --panel-2");
  assert.match(css, /\.search-input\s*\{[\s\S]*?border:\s*1px solid var\(--line\)/, "输入框描边应用 --line");
  assert.match(css, /\.search-input:focus\s*\{[\s\S]*?color-mix\(/, "输入框聚焦态应用 color-mix 变量");
  assert.match(css, /\.search-clear:focus-visible\s*\{/, "清除按钮应有 focus-visible 样式");
  // 隐藏浏览器自带的 search 清除按钮（避免出现两个 ×）
  assert.match(css, /::-webkit-search-cancel-button/, "应隐藏浏览器自带的搜索清除按钮");

  // 命中高亮：accent 的 color-mix，且用 color: inherit 保证可读
  assert.match(css, /mark\.hit\s*\{[\s\S]*?color-mix\(in srgb, var\(--accent\)/, "mark.hit 应用 accent 的 color-mix");
  assert.match(css, /mark\.hit\s*\{[\s\S]*?color:\s*inherit/, "mark.hit 应继承前景色（亮 / 暗主题都可读）");

  // 0 行隐藏表头
  assert.match(css, /\.result-tbl\.no-rows\s+thead\s*\{[^}]*display:\s*none/, ".result-tbl.no-rows thead 应 display:none");

  // 汇总徽标常驻点状下划线，hover 变实线
  assert.match(css, /\.sumbadge\s*\{[\s\S]*?text-decoration:\s*underline\s+dotted/, ".sumbadge 应有常驻点状下划线");
  assert.match(css, /\.sumbadge:hover\s*\{[^}]*text-decoration-style:\s*solid/, ".sumbadge:hover 应变实线");

  // 窄屏：搜索栏换行、输入框占满一行
  const narrowStart = css.indexOf("@media (max-width: 720px)");
  assert.notEqual(narrowStart, -1, "缺少 720px 窄屏媒体查询");
  const narrow = css.slice(narrowStart, css.indexOf("@media (prefers-reduced-motion", narrowStart));
  assert.match(narrow, /\.searchbar\s*\{[^}]*flex-wrap:\s*wrap/, "窄屏下 .searchbar 应换行");
  assert.match(narrow, /\.searchbar\s*\{[^}]*max-width:\s*100%/, "窄屏下 .searchbar 应占满一行");
  assert.match(narrow, /\.search-input\s*\{[^}]*width:\s*100%/, "窄屏下 .search-input 应 100% 宽");
});
