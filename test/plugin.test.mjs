import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startService, _internal } from "../lib/server.mjs";

const { classify, pickModel } = _internal;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("classify: HTTP 状态码与报错文案映射到状态分类", () => {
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
});

test("pickModel: 优先文本聊天模型、排除非聊天模型、同档选便宜的", () => {
  const chosen = pickModel([
    { model: "gpt-image-2.6-flare", reasoning: false, prompt: NaN, text: true },
    { model: "deepseek-asr", reasoning: false, prompt: NaN, text: null },
    { model: "deepseek-flash", reasoning: true, prompt: 0.00000015, text: true },
    { model: "claude-opus-5-5", reasoning: true, prompt: 0.000008, text: true },
  ]);
  assert.equal(chosen.model, "deepseek-flash");

  // 全是非聊天模型时退回全量列表
  const onlyImage = pickModel([{ model: "gpt-image-2.6-flare", reasoning: false, prompt: NaN, text: true }]);
  assert.equal(onlyImage.model, "gpt-image-2.6-flare");

  // 模态未知的排在模态明确为文本的后面
  const unknown = pickModel([
    { model: "mystery-model", reasoning: false, prompt: 0, text: null },
    { model: "known-chat", reasoning: true, prompt: 0.001, text: true },
  ]);
  assert.equal(unknown.model, "known-chat");
});

function createMockGateway() {
  const answers = {
    "mock-auth": [401, "application/json", { error: { message: "Invalid API key" } }],
    "mock-quota": [429, "application/json", { error: { message: "You exceeded your current quota" } }],
    "mock-429": [429, "application/json", { error: { message: "Rate limit reached for requests" } }],
    "mock-500": [500, "application/json", { error: { message: "upstream exploded" } }],
    "mock-html": [200, "text/html", "<html><body>New API</body></html>"],
    "mock-400": [400, "application/json", { error: { message: "The model `m1` does not exist" } }],
    "mock-ok": [
      200,
      "application/json",
      { id: "x", choices: [{ index: 0, message: { role: "assistant", content: "pong" }, finish_reason: "stop" }] },
    ],
  };
  const server = http.createServer((req, res) => {
    if (req.method === "GET" && req.url === "/v1/models") {
      const data = [
        { id: "mock-ok/gpt-image-2.6-flare", modalities: { input: ["text"] }, pricing: { prompt: "0.000001" } },
        { id: "mock-ok/chat-pro", modalities: { input: ["text"] }, pricing: { prompt: "0.000003" }, reasoning: false },
        { id: "mock-ok/chat-mini", modalities: { input: ["text"] }, pricing: { prompt: "0.000002" }, reasoning: false },
        ...Object.keys(answers)
          .filter((id) => id !== "mock-ok")
          .map((id) => ({ id: id + "/m1", modalities: { input: ["text"] }, pricing: { prompt: "0.000001" } })),
      ];
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ object: "list", data }));
    }
    if (req.method === "POST" && req.url === "/v1/chat/completions") {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        let model = "";
        try {
          model = JSON.parse(raw).model || "";
        } catch {
          // 忽略解析失败，按未知模型处理。
        }
        const pid = String(model).split("/")[0];
        const answer = answers[pid];
        if (!answer) {
          res.writeHead(404, { "content-type": "application/json" });
          return res.end(JSON.stringify({ error: { message: "no mock for " + pid } }));
        }
        res.writeHead(answer[0], { "content-type": answer[1] });
        res.end(typeof answer[2] === "string" ? answer[2] : JSON.stringify(answer[2]));
      });
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: "not found" } }));
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port }));
  });
}

test("端到端：经模拟网关完成一次全量检测并正确分类", async (t) => {
  const gateway = await createMockGateway();
  const cfg = mkdtempSync(join(tmpdir(), "ph-cfg-"));
  const previous = process.env.MAGPIE_ADDR;
  process.env.MAGPIE_ADDR = `127.0.0.1:${gateway.port}`;
  writeFileSync(
    join(cfg, "providers.json"),
    JSON.stringify({
      providers: [
        { id: "mock-ok", name: "Mock OK", off: false },
        { id: "mock-auth", name: "Mock Auth", off: false },
        { id: "mock-quota", name: "Mock Quota", off: false },
        { id: "mock-429", name: "Mock Rate", off: false },
        { id: "mock-500", name: "Mock Upstream", off: false },
        { id: "mock-html", name: "Mock HTML", off: false },
        { id: "mock-400", name: "Mock Bad Model", off: false },
        { id: "mock-off", name: "Mock Off", off: true },
        { id: "mock-empty", name: "", off: false },
      ],
    }),
  );
  writeFileSync(join(cfg, "plugin-providers.json"), JSON.stringify([{ id: "mock-empty", name: "Mock Empty Plugin" }]));

  const service = await startService({ port: 0, configDir: cfg, log: () => {} });
  t.after(async () => {
    await service.close();
    gateway.server.close();
    if (previous === undefined) delete process.env.MAGPIE_ADDR;
    else process.env.MAGPIE_ADDR = previous;
    rmSync(cfg, { recursive: true, force: true });
  });

  // 页面与静态资源可访问
  const page = await fetch(service.url);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /供应商体检/);

  // 启动检测
  const started = await fetch(service.url + "api/check", { method: "POST", body: "{}" });
  assert.equal(started.status, 202);

  let state = null;
  for (let i = 0; i < 100; i++) {
    await sleep(50);
    state = await (await fetch(service.url + "api/state")).json();
    if (!state.running && state.finishedAt) break;
  }
  assert.equal(state.running, false);
  assert.equal(state.error, "");
  assert.equal(state.total, 9);

  const byId = Object.fromEntries(state.results.map((r) => [r.id, r]));
  assert.equal(byId["mock-ok"].status, "ok");
  assert.equal(byId["mock-ok"].model, "chat-mini");
  assert.equal(byId["mock-ok"].detail, "pong");
  assert.equal(byId["mock-auth"].status, "auth");
  assert.equal(byId["mock-quota"].status, "quota");
  assert.equal(byId["mock-429"].status, "rate");
  assert.equal(byId["mock-500"].status, "upstream");
  assert.equal(byId["mock-html"].status, "empty");
  assert.equal(byId["mock-400"].status, "model");
  assert.equal(byId["mock-off"].status, "skipped");
  assert.equal(byId["mock-empty"].status, "nomodel");
  assert.equal(byId["mock-empty"].name, "Mock Empty Plugin");

  // 结果保持 providers.json 的顺序
  assert.deepEqual(
    state.results.map((r) => r.id),
    ["mock-ok", "mock-auth", "mock-quota", "mock-429", "mock-500", "mock-html", "mock-400", "mock-off", "mock-empty"],
  );
});

test("CORS：放行沙箱页面的不透明来源（Origin: null）并应答预检", async (t) => {
  const cfg = mkdtempSync(join(tmpdir(), "ph-cors-"));
  writeFileSync(join(cfg, "providers.json"), JSON.stringify({ providers: [] }));
  const service = await startService({ port: 0, configDir: cfg, log: () => {} });
  t.after(async () => {
    await service.close();
    rmSync(cfg, { recursive: true, force: true });
  });

  // 沙箱 iframe（sandbox="allow-scripts"）里的页面来源是不透明的 "null"，必须显式放行
  const state = await fetch(service.url + "api/state", { headers: { origin: "null" } });
  assert.equal(state.status, 200);
  assert.equal(state.headers.get("access-control-allow-origin"), "null");
  assert.equal(state.headers.get("vary"), "Origin");

  // POST JSON 会先发 OPTIONS 预检
  const preflight = await fetch(service.url + "api/check", {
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
  assert.match(preflight.headers.get("access-control-allow-headers") || "", /content-type/);

  // 其他网站的来源不会被放行
  const other = await fetch(service.url + "api/state", { headers: { origin: "https://example.com" } });
  assert.equal(other.headers.get("access-control-allow-origin"), null);
});

test("只接受指向本机回环地址的 Host（防 DNS rebinding）", async (t) => {
  const cfg = mkdtempSync(join(tmpdir(), "ph-host-"));
  writeFileSync(join(cfg, "providers.json"), JSON.stringify({ providers: [] }));
  const service = await startService({ port: 0, configDir: cfg, log: () => {} });
  t.after(async () => {
    await service.close();
    rmSync(cfg, { recursive: true, force: true });
  });

  const status = await new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port: service.port, path: "/api/state", method: "GET", headers: { host: "evil.example" } },
      (res) => {
        res.resume();
        resolve(res.statusCode);
      },
    );
    req.on("error", reject);
    req.end();
  });
  assert.equal(status, 403);
});

test("端口被占用时不报错并待命，释放后自动接管", async () => {
  const probe = http.createServer();
  await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const port = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));

  const cfg = mkdtempSync(join(tmpdir(), "ph-standby-"));
  writeFileSync(join(cfg, "providers.json"), JSON.stringify({ providers: [] }));

  const first = await startService({ port, configDir: cfg, log: () => {} });
  assert.equal(first.port, port);
  // 第二个实例不抛错，进入待命
  const second = await startService({ port, configDir: cfg, log: () => {} });
  await first.close();

  let reachable = false;
  for (let i = 0; i < 60; i++) {
    await sleep(150);
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/state`);
      if (res.ok) {
        reachable = true;
        break;
      }
    } catch {
      // 端口还没被接管，继续等。
    }
  }
  assert.equal(reachable, true);
  assert.equal(second.port, port);
  await second.close();
  rmSync(cfg, { recursive: true, force: true });
});
