// 检测设置持久化 + 已选模型常驻列表 + 界面美化测试：
// normalizeSettings / parseSettingsBody / createSettingsStore 的单元测试，GET / PUT /api/settings 的端到端测试
// （含跨重启持久化、413 / 400 / 500、CORS 与多实例隔离），以及本轮新 DOM / app.js 逻辑 / CSS / 文档一致性检查。
// 与 test/recovery-scope.test.mjs（快照恢复 / 模型范围 / 布局静态）、test/selected-models.test.mjs（逐个检测 / partial）
// 和 test/options-compat.test.mjs（超时 / 指定模型校验）互补。
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { startService, _internal } from "../lib/server.mjs";

const {
  SETTINGS_FILE,
  DEFAULT_SETTINGS,
  normalizeSettings,
  parseSettingsBody,
  createSettingsStore,
} = _internal;

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const APP_DIR = join(ROOT, "app");
const TEST_DIR = join(ROOT, "test");
const HISTORY_FILE = "provider-health-history.json";

// ============================================================
// 夹具与请求辅助
// ============================================================
const FIXTURE_PROVIDERS = [
  { id: "p-a", name: "Provider A", off: false },
  { id: "p-b", name: "Provider B", off: false },
  { id: "p-off", name: "Provider Off", off: true },
];

function makeConfigDir(t, providers = FIXTURE_PROVIDERS) {
  const dir = mkdtempSync(join(tmpdir(), "ph-settings-"));
  writeFileSync(join(dir, "providers.json"), JSON.stringify({ providers }));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeEmptyConfigDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "ph-settings-store-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function startServiceFor(t, cfg) {
  const service = await startService({ port: 0, configDir: cfg, log: () => {} });
  t.after(() => service.close());
  return service;
}

async function getSettings(base) {
  const res = await fetch(base + "api/settings", { cache: "no-store" });
  assert.equal(res.status, 200, "GET /api/settings 应返回 200");
  return (await res.json()).settings;
}

async function putSettings(base, body, headers = {}) {
  const res = await fetch(base + "api/settings", {
    method: "PUT",
    headers: { "content-type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  let payload = null;
  try {
    payload = await res.json();
  } catch {
    // 非 JSON 响应
  }
  return { status: res.status, body: payload, headers: res.headers };
}

// 设置对象的 5 个字段（已按字典序排列，方便与 Object.keys(...).sort() 比较）
const SETTINGS_KEYS = ["mode", "modelScope", "models", "providers", "timeoutMs"];

// ============================================================
// 1. 单元：normalizeSettings（容错规整）
// ============================================================
test("单元：normalizeSettings 默认值、合法值、缺字段与脏字段逐字段回落", () => {
  // DEFAULT_SETTINGS 本身的规范形
  assert.deepEqual(DEFAULT_SETTINGS, {
    providers: null,
    models: [],
    modelScope: "all",
    mode: "selected",
    timeoutMs: null,
  });
  // 非对象（null / undefined / 数组 / 字符串 / 数字）一律回落到默认值
  for (const raw of [undefined, null, [], "x", 42, true]) {
    assert.deepEqual(normalizeSettings(raw), {
      providers: null,
      models: [],
      modelScope: "all",
      mode: "selected",
      timeoutMs: null,
    }, `normalizeSettings(${JSON.stringify(raw)}) 应回落到默认值`);
  }
  // 缺字段：逐字段回落
  assert.deepEqual(normalizeSettings({}), {
    providers: null,
    models: [],
    modelScope: "all",
    mode: "selected",
    timeoutMs: null,
  });
  assert.deepEqual(normalizeSettings({ models: ["p-a/m1"] }), {
    providers: null,
    models: ["p-a/m1"],
    modelScope: "all",
    mode: "selected",
    timeoutMs: null,
  });
  // 合法值原样保留（含显式空选 providers: []）
  assert.deepEqual(
    normalizeSettings({
      providers: ["p-a", "p-b"],
      models: ["p-a/m1", "p-b/m2"],
      modelScope: "enabled",
      mode: "representative",
      timeoutMs: 45000,
    }),
    {
      providers: ["p-a", "p-b"],
      models: ["p-a/m1", "p-b/m2"],
      modelScope: "enabled",
      mode: "representative",
      timeoutMs: 45000,
    },
  );
  assert.deepEqual(normalizeSettings({ providers: [] }).providers, [], "显式空数组应保留为空选，不能变成 null");
  // 脏字段逐字段回落，不互相影响
  assert.deepEqual(
    normalizeSettings({
      providers: "p-a",
      models: "p-a/m1",
      modelScope: "ENABLED",
      mode: "fast",
      timeoutMs: 999,
    }),
    { providers: null, models: [], modelScope: "all", mode: "selected", timeoutMs: null },
  );
  // 只有合法字段生效，非法字段各自回落
  assert.deepEqual(
    normalizeSettings({ providers: ["p-a"], models: 7, modelScope: "enabled", mode: 1, timeoutMs: 30000 }),
    { providers: ["p-a"], models: [], modelScope: "enabled", mode: "selected", timeoutMs: 30000 },
  );
});

test("单元：normalizeSettings 去重 / trim / 截断 / 条数上限 / providers 非数组", () => {
  // 去重 + trim + 过滤非字符串与空串
  assert.deepEqual(
    normalizeSettings({ providers: [" p-a ", "p-a", "p-b", "p-b ", "", "  ", 5, null, "p-c"] }).providers,
    ["p-a", "p-b", "p-c"],
  );
  assert.deepEqual(normalizeSettings({ models: [" p-a/m1 ", "p-a/m1", "p-b/m2", "", 3, null] }).models, [
    "p-a/m1",
    "p-b/m2",
  ]);
  // 单条截断：providers 200 字符、models 400 字符
  assert.equal(normalizeSettings({ providers: ["p".repeat(250)] }).providers[0].length, 200);
  assert.equal(normalizeSettings({ models: ["m".repeat(450)] }).models[0].length, 400);
  // 截断后再去重
  assert.deepEqual(
    normalizeSettings({ providers: ["p".repeat(250), "p".repeat(210)] }).providers,
    ["p".repeat(200)],
  );
  // 条数上限：providers 1000、models 2000
  const manyProviders = Array.from({ length: 1005 }, (_, i) => "p-" + i);
  assert.equal(normalizeSettings({ providers: manyProviders }).providers.length, 1000);
  const manyModels = Array.from({ length: 2005 }, (_, i) => "p/m-" + i);
  assert.equal(normalizeSettings({ models: manyModels }).models.length, 2000);
  // providers 非数组（字符串 / 对象 / 数字）→ null；数组里的非字符串被跳过
  for (const bad of ["p-a", { 0: "p-a" }, 3, true]) {
    assert.equal(normalizeSettings({ providers: bad }).providers, null, `providers=${JSON.stringify(bad)} 应为 null`);
  }
  assert.deepEqual(normalizeSettings({ providers: [1, "p-a", null, "p-a"] }).providers, ["p-a"]);
  // models 非数组 → 空数组
  for (const bad of ["p-a/m1", { 0: "p-a/m1" }, 3, null]) {
    assert.deepEqual(normalizeSettings({ models: bad }).models, [], `models=${JSON.stringify(bad)} 应为空数组`);
  }
  // modelScope / mode 只接受白名单值，大小写与其它值一律回落
  assert.equal(normalizeSettings({ modelScope: "all" }).modelScope, "all");
  for (const bad of ["ENABLED", "enabled ", "on", "", 1, null, true]) {
    assert.equal(normalizeSettings({ modelScope: bad }).modelScope, "all", `modelScope=${JSON.stringify(bad)} 应回落为 all`);
  }
  assert.equal(normalizeSettings({ mode: "representative" }).mode, "representative");
  for (const bad of ["selected", "REPRESENTATIVE", "representative ", "fast", "", 0, null]) {
    assert.equal(normalizeSettings({ mode: bad }).mode, "selected", `mode=${JSON.stringify(bad)} 应回落为 selected`);
  }
});

test("单元：normalizeSettings 的 timeoutMs 边界（999 / 1000 / 300000 / 300001 / 小数 / 字符串 / null）", () => {
  const at = (timeoutMs) => normalizeSettings({ timeoutMs }).timeoutMs;
  assert.equal(at(999), null);
  assert.equal(at(1000), 1000);
  assert.equal(at(300000), 300000);
  assert.equal(at(300001), null);
  assert.equal(at(45000.5), null);
  assert.equal(at(0), null);
  assert.equal(at(-1000), null);
  assert.equal(at("45000"), null, "字符串超时不是整数，应回落为 null");
  assert.equal(at(""), null);
  assert.equal(at(null), null);
  assert.equal(at(undefined), null);
  assert.equal(at(true), null);
  assert.equal(at(NaN), null);
  assert.equal(at(Infinity), null);
  assert.equal(at(45000), 45000);
});

// ============================================================
// 2. 单元：parseSettingsBody（严格校验）
// ============================================================
test("单元：parseSettingsBody 空体 / 坏 JSON / 数组 / null / 原始值 → bad_request", () => {
  for (const raw of ["", "   ", "\n\t", "not json", "{", "[]", "[1,2]", "null", '"text"', "42", "true"]) {
    const out = parseSettingsBody(raw);
    assert.equal(out.ok, false, `parseSettingsBody(${JSON.stringify(raw)}) 应失败`);
    assert.equal(out.error, "bad_request");
    assert.equal(typeof out.message, "string");
    assert.ok(out.message.length > 0, "失败时应带非空 message");
  }
  for (const raw of [undefined, null]) {
    const out = parseSettingsBody(raw);
    assert.equal(out.ok, false);
    assert.equal(out.error, "bad_request");
  }
});

test("单元：parseSettingsBody 合法全字段、缺省字段取默认、未知字段被忽略", () => {
  // 全字段（含 trim / 去重）→ 成功
  const full = parseSettingsBody(
    JSON.stringify({
      providers: [" p-a ", "p-b", "p-a"],
      models: ["p-a/m1", "p-b/m2", "p-a/m1"],
      modelScope: "enabled",
      mode: "representative",
      timeoutMs: 45000,
    }),
  );
  assert.deepEqual(full, {
    ok: true,
    settings: {
      providers: ["p-a", "p-b"],
      models: ["p-a/m1", "p-b/m2"],
      modelScope: "enabled",
      mode: "representative",
      timeoutMs: 45000,
    },
  });

  // 空对象：缺省字段一律取默认值
  assert.deepEqual(parseSettingsBody("{}"), {
    ok: true,
    settings: { providers: null, models: [], modelScope: "all", mode: "selected", timeoutMs: null },
  });

  // providers: null 与缺省等价；providers: [] 保留空选
  assert.equal(parseSettingsBody('{"providers":null}').settings.providers, null);
  assert.deepEqual(parseSettingsBody('{"providers":[]}').settings.providers, []);
  // models 缺省 = 空数组
  assert.deepEqual(parseSettingsBody('{"providers":["p-a"]}').settings.models, []);
  // timeoutMs: null 与缺省等价
  assert.equal(parseSettingsBody('{"timeoutMs":null}').settings.timeoutMs, null);

  // 未知字段被忽略：结果里只有 5 个字段，且不携带未知字段
  const withExtra = parseSettingsBody(
    JSON.stringify({
      providers: ["p-a"],
      secret: "sk-should-not-persist",
      nested: { a: 1 },
      updatedAt: "2000-01-01T00:00:00.000Z",
      version: 99,
    }),
  );
  assert.equal(withExtra.ok, true);
  assert.deepEqual(Object.keys(withExtra.settings).sort(), SETTINGS_KEYS);
  assert.deepEqual(withExtra.settings, {
    providers: ["p-a"],
    models: [],
    modelScope: "all",
    mode: "selected",
    timeoutMs: null,
  });
  assert.equal(JSON.stringify(withExtra).includes("sk-should-not-persist"), false);
});

test("单元：parseSettingsBody 的 providers 校验（非数组 / 元素非字符串 / 空串 / 超长 / 超 1000 / 重复去重）", () => {
  const bad = [
    ["非数组（字符串）", { providers: "p-a" }],
    ["非数组（对象）", { providers: { 0: "p-a" } }],
    ["非数组（数字）", { providers: 1 }],
    ["元素非字符串", { providers: ["p-a", 7] }],
    ["元素为 null", { providers: [null] }],
    ["空串", { providers: ["p-a", ""] }],
    ["全空白", { providers: ["   "] }],
    ["单条超过 200 字符", { providers: ["p".repeat(201)] }],
    ["超过 1000 条", { providers: Array.from({ length: 1001 }, (_, i) => "p-" + i) }],
  ];
  for (const [label, body] of bad) {
    const out = parseSettingsBody(JSON.stringify(body));
    assert.equal(out.ok, false, `providers ${label} 应 400`);
    assert.equal(out.error, "bad_request", `providers ${label} 的 error 应为 bad_request`);
    assert.ok(out.message.includes("providers"), `providers ${label} 的 message 应指明字段：${out.message}`);
  }
  // 恰好 200 字符 / 恰好 1000 条合法
  assert.equal(parseSettingsBody(JSON.stringify({ providers: ["p".repeat(200)] })).ok, true);
  assert.equal(
    parseSettingsBody(JSON.stringify({ providers: Array.from({ length: 1000 }, (_, i) => "p-" + i) })).ok,
    true,
  );
  // 重复项去重（保持首次出现顺序）
  const dup = parseSettingsBody(JSON.stringify({ providers: ["p-b", "p-a", "p-b", " p-a "] }));
  assert.equal(dup.ok, true);
  assert.deepEqual(dup.settings.providers, ["p-b", "p-a"]);
});

test("单元：parseSettingsBody 的 models 校验（非数组 / 元素非字符串 / 空串 / 超长 / 超 2000 / 重复去重）", () => {
  const bad = [
    ["非数组（字符串）", { models: "p-a/m1" }],
    ["非数组（对象）", { models: { 0: "p-a/m1" } }],
    ["非数组（数字）", { models: 2 }],
    ["null", { models: null }],
    ["元素非字符串", { models: ["p-a/m1", 7] }],
    ["元素为 null", { models: [null] }],
    ["空串", { models: ["p-a/m1", ""] }],
    ["全空白", { models: ["  "] }],
    ["单条超过 400 字符", { models: ["m".repeat(401)] }],
    ["超过 2000 条", { models: Array.from({ length: 2001 }, (_, i) => "p/m-" + i) }],
  ];
  for (const [label, body] of bad) {
    const out = parseSettingsBody(JSON.stringify(body));
    assert.equal(out.ok, false, `models ${label} 应 400`);
    assert.equal(out.error, "bad_request", `models ${label} 的 error 应为 bad_request`);
    assert.ok(out.message.includes("models"), `models ${label} 的 message 应指明字段：${out.message}`);
  }
  // 恰好 400 字符 / 恰好 2000 条合法
  assert.equal(parseSettingsBody(JSON.stringify({ models: ["m".repeat(400)] })).ok, true);
  assert.equal(
    parseSettingsBody(JSON.stringify({ models: Array.from({ length: 2000 }, (_, i) => "p/m-" + i) })).ok,
    true,
  );
  // 重复项去重（保持首次出现顺序）
  const dup = parseSettingsBody(JSON.stringify({ models: ["p-b/m1", "p-a/m1", "p-b/m1", " p-a/m1 "] }));
  assert.equal(dup.ok, true);
  assert.deepEqual(dup.settings.models, ["p-b/m1", "p-a/m1"]);
});

test("单元：parseSettingsBody 的 modelScope / mode / timeoutMs 校验（非法 400、边界合法）", () => {
  // modelScope 只接受 all / enabled
  for (const value of ["all", "enabled"]) {
    const out = parseSettingsBody(JSON.stringify({ modelScope: value }));
    assert.equal(out.ok, true, `modelScope=${value} 应合法`);
    assert.equal(out.settings.modelScope, value);
  }
  for (const value of ["ALL", "Enabled", "enabled ", "on", "", 1, null, true]) {
    const out = parseSettingsBody(JSON.stringify({ modelScope: value }));
    assert.equal(out.ok, false, `modelScope=${JSON.stringify(value)} 应 400`);
    assert.equal(out.error, "bad_request");
    assert.ok(out.message.includes("modelScope"), `message 应指明 modelScope：${out.message}`);
  }

  // mode 只接受 selected / representative
  for (const value of ["selected", "representative"]) {
    const out = parseSettingsBody(JSON.stringify({ mode: value }));
    assert.equal(out.ok, true, `mode=${value} 应合法`);
    assert.equal(out.settings.mode, value);
  }
  for (const value of ["fast", "Selected", "representative ", "", 0, null, true]) {
    const out = parseSettingsBody(JSON.stringify({ mode: value }));
    assert.equal(out.ok, false, `mode=${JSON.stringify(value)} 应 400`);
    assert.equal(out.error, "bad_request");
    assert.ok(out.message.includes("mode"), `message 应指明 mode：${out.message}`);
  }

  // timeoutMs：null 或 1000–300000 的整数
  for (const value of [null, 1000, 30000, 45000, 60000, 300000]) {
    const out = parseSettingsBody(JSON.stringify({ timeoutMs: value }));
    assert.equal(out.ok, true, `timeoutMs=${value} 应合法`);
    assert.equal(out.settings.timeoutMs, value);
  }
  for (const value of [999, 300001, 0, -1, 45000.5, 1000.1, "45000", "", true, [], {}]) {
    const out = parseSettingsBody(JSON.stringify({ timeoutMs: value }));
    assert.equal(out.ok, false, `timeoutMs=${JSON.stringify(value)} 应 400`);
    assert.equal(out.error, "bad_request");
    assert.ok(out.message.includes("timeoutMs"), `message 应指明 timeoutMs：${out.message}`);
  }
});

// ============================================================
// 3. store：createSettingsStore
// ============================================================
test("store：无文件时返回默认值；save 原子写 {version,settings,updatedAt}，updatedAt 可解析，新实例能读回", (t) => {
  const dir = makeEmptyConfigDir(t);
  const file = join(dir, SETTINGS_FILE);
  assert.equal(existsSync(file), false);

  const store = createSettingsStore(dir, () => {});
  const initial = store.get();
  assert.deepEqual(initial, {
    providers: null,
    models: [],
    modelScope: "all",
    mode: "selected",
    timeoutMs: null,
    updatedAt: null,
  });

  const saved = store.save({
    providers: ["p-a", "p-b"],
    models: ["p-a/m1", "p-b/m2"],
    modelScope: "enabled",
    mode: "representative",
    timeoutMs: 45000,
  });
  assert.equal(typeof saved.updatedAt, "string");
  assert.ok(!Number.isNaN(Date.parse(saved.updatedAt)), "updatedAt 应为可解析的时间字符串");
  assert.match(saved.updatedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/, "updatedAt 应为 ISO 时间");
  assert.deepEqual(
    { ...saved, updatedAt: null },
    {
      providers: ["p-a", "p-b"],
      models: ["p-a/m1", "p-b/m2"],
      modelScope: "enabled",
      mode: "representative",
      timeoutMs: 45000,
      updatedAt: null,
    },
  );

  // 磁盘文件格式：{ version: 1, settings, updatedAt }，且没有残留 .tmp
  assert.equal(existsSync(file), true, "save 后应写出设置文件");
  assert.equal(existsSync(file + ".tmp"), false, "原子写完成后不应残留 .tmp");
  const disk = JSON.parse(readFileSync(file, "utf8"));
  assert.deepEqual(Object.keys(disk).sort(), ["settings", "updatedAt", "version"]);
  assert.equal(disk.version, 1);
  assert.equal(disk.updatedAt, saved.updatedAt);
  assert.deepEqual(disk.settings, {
    providers: ["p-a", "p-b"],
    models: ["p-a/m1", "p-b/m2"],
    modelScope: "enabled",
    mode: "representative",
    timeoutMs: 45000,
  });

  // get() 反映最新值
  assert.deepEqual(store.get(), saved);

  // 重新实例化（模拟重启）能读回同样的设置与 updatedAt
  const again = createSettingsStore(dir, () => {});
  assert.deepEqual(again.get(), saved);

  // save 会对传入值做 normalizeSettings 规整
  const normalized = again.save({
    providers: [" a ", "a", 5],
    models: ["m".repeat(450)],
    modelScope: "weird",
    mode: "weird",
    timeoutMs: 999,
  });
  assert.deepEqual(normalized.providers, ["a"]);
  assert.equal(normalized.models.length, 1);
  assert.equal(normalized.models[0].length, 400);
  assert.equal(normalized.modelScope, "all");
  assert.equal(normalized.mode, "selected");
  assert.equal(normalized.timeoutMs, null);
});

test("store：兼容 {version,settings,updatedAt} 与直接设置对象；损坏 JSON / 数组 / 非法字段逐字段回落", (t) => {
  // 直接存设置对象（没有外壳）
  const direct = makeEmptyConfigDir(t);
  writeFileSync(
    join(direct, SETTINGS_FILE),
    JSON.stringify({ providers: ["p-a"], models: ["p-a/m1"], modelScope: "enabled", mode: "representative", timeoutMs: 45000 }),
  );
  const s1 = createSettingsStore(direct, () => {});
  assert.deepEqual(
    { ...s1.get(), updatedAt: null },
    { providers: ["p-a"], models: ["p-a/m1"], modelScope: "enabled", mode: "representative", timeoutMs: 45000, updatedAt: null },
  );
  assert.equal(s1.get().updatedAt, null, "直接设置对象没有 updatedAt，应为 null");

  // {version, settings, updatedAt} 外壳
  const wrapped = makeEmptyConfigDir(t);
  const stamp = "2026-01-02T03:04:05.000Z";
  writeFileSync(
    join(wrapped, SETTINGS_FILE),
    JSON.stringify({ version: 1, settings: { providers: [], models: ["p-b/m9"] }, updatedAt: stamp }),
  );
  const s2 = createSettingsStore(wrapped, () => {});
  assert.deepEqual(s2.get(), {
    providers: [],
    models: ["p-b/m9"],
    modelScope: "all",
    mode: "selected",
    timeoutMs: null,
    updatedAt: stamp,
  });

  // updatedAt 不是合法时间字符串 → null（其余字段照常读取）
  const badStamp = makeEmptyConfigDir(t);
  writeFileSync(
    join(badStamp, SETTINGS_FILE),
    JSON.stringify({ version: 1, settings: { providers: ["p-a"] }, updatedAt: "not-a-date" }),
  );
  const s3 = createSettingsStore(badStamp, () => {});
  assert.equal(s3.get().updatedAt, null);
  assert.deepEqual(s3.get().providers, ["p-a"]);

  // 损坏 JSON → 默认值，不抛错
  const corrupt = makeEmptyConfigDir(t);
  writeFileSync(join(corrupt, SETTINGS_FILE), "{ this is not json");
  assert.deepEqual(createSettingsStore(corrupt, () => {}).get(), {
    providers: null,
    models: [],
    modelScope: "all",
    mode: "selected",
    timeoutMs: null,
    updatedAt: null,
  });

  // 顶层是数组 / null / 字符串 → 默认值
  for (const raw of ["[]", "null", '"text"', "42"]) {
    const dir = makeEmptyConfigDir(t);
    writeFileSync(join(dir, SETTINGS_FILE), raw);
    assert.deepEqual(createSettingsStore(dir, () => {}).get(), {
      providers: null,
      models: [],
      modelScope: "all",
      mode: "selected",
      timeoutMs: null,
      updatedAt: null,
    }, `文件内容 ${raw} 应回落到默认值`);
  }

  // 字段非法时逐字段回落（providers 非数组 / models 含脏值 / timeoutMs 越界）
  const dirty = makeEmptyConfigDir(t);
  writeFileSync(
    join(dirty, SETTINGS_FILE),
    JSON.stringify({
      version: 1,
      settings: {
        providers: "p-a",
        models: ["ok/m1", 3, "", "ok/m1"],
        modelScope: "ENABLED",
        mode: "fast",
        timeoutMs: 999,
      },
      updatedAt: stamp,
    }),
  );
  assert.deepEqual(createSettingsStore(dirty, () => {}).get(), {
    providers: null,
    models: ["ok/m1"],
    modelScope: "all",
    mode: "selected",
    timeoutMs: null,
    updatedAt: stamp,
  });
});

test("store：get() / save() 返回快照深拷贝，外部修改不影响内部状态", (t) => {
  const dir = makeEmptyConfigDir(t);
  const store = createSettingsStore(dir, () => {});
  const saved = store.save({ providers: ["p-a"], models: ["p-a/m1"] });

  saved.providers.push("hacked");
  saved.models.push("hacked/m");
  saved.modelScope = "enabled";
  saved.updatedAt = "1999-01-01T00:00:00.000Z";
  assert.deepEqual(store.get().providers, ["p-a"], "修改 save() 返回的快照不应影响 store");
  assert.deepEqual(store.get().models, ["p-a/m1"]);
  assert.equal(store.get().modelScope, "all");
  assert.notEqual(store.get().updatedAt, "1999-01-01T00:00:00.000Z");

  const snap = store.get();
  snap.providers.push("hacked-again");
  snap.models.push("hacked-again/m");
  assert.deepEqual(store.get().providers, ["p-a"], "修改 get() 返回的快照不应影响 store");
  assert.deepEqual(store.get().models, ["p-a/m1"]);
});

test("store：写盘失败时抛错、内存不变且清理 .tmp（目标路径被目录占位）", (t) => {
  const dir = makeEmptyConfigDir(t);
  const file = join(dir, SETTINGS_FILE);
  // 把设置文件路径占位成目录：writeFileSync(tmp) 能成功，renameSync(tmp, file) 必然失败
  mkdirSync(file);
  const logs = [];
  const store = createSettingsStore(dir, (...args) => logs.push(args));
  assert.deepEqual(store.get(), {
    providers: null,
    models: [],
    modelScope: "all",
    mode: "selected",
    timeoutMs: null,
    updatedAt: null,
  });

  assert.throws(() => store.save({ providers: ["p-a"], models: ["p-a/m1"] }), "写盘失败应抛错");
  // 内存状态保持不变
  assert.deepEqual(store.get(), {
    providers: null,
    models: [],
    modelScope: "all",
    mode: "selected",
    timeoutMs: null,
    updatedAt: null,
  });
  // 临时文件被清理
  assert.equal(existsSync(file + ".tmp"), false, "写盘失败后应清理 .tmp");
  // 目标仍是被占位的目录（没有被替换成文件）
  assert.equal(existsSync(file), true);
});

test("store：每实例一份内存（同 configDir 互不覆盖），不同 configDir 互不干扰", (t) => {
  const dirA = makeEmptyConfigDir(t);
  const dirB = makeEmptyConfigDir(t);

  const a1 = createSettingsStore(dirA, () => {});
  const a2 = createSettingsStore(dirA, () => {});
  const b = createSettingsStore(dirB, () => {});

  a1.save({ providers: ["p-a"], models: ["p-a/m1"] });
  // 同 configDir 的另一个实例仍持有自己启动时的内存快照
  assert.equal(a2.get().providers, null, "同 configDir 的旧实例不应被其它实例的 save 影响");
  assert.equal(a2.get().updatedAt, null);
  // 新实例从磁盘读回
  assert.deepEqual(createSettingsStore(dirA, () => {}).get().providers, ["p-a"]);

  // 不同 configDir 完全隔离
  b.save({ providers: ["p-b"], models: ["p-b/m2"], mode: "representative" });
  assert.deepEqual(a1.get().providers, ["p-a"]);
  assert.deepEqual(b.get().providers, ["p-b"]);
  assert.equal(a1.get().mode, "selected");
  assert.equal(b.get().mode, "representative");
  assert.equal(existsSync(join(dirA, SETTINGS_FILE)), true);
  assert.equal(existsSync(join(dirB, SETTINGS_FILE)), true);
  assert.notDeepEqual(
    JSON.parse(readFileSync(join(dirA, SETTINGS_FILE), "utf8")).settings,
    JSON.parse(readFileSync(join(dirB, SETTINGS_FILE), "utf8")).settings,
  );
});

// ============================================================
// 4. 端到端：GET / PUT /api/settings
// ============================================================
test("端到端：初始 GET 返回默认值 + updatedAt:null；PUT 合法设置 → 200，GET 反映、磁盘文件正确、updatedAt 为 ISO", async (t) => {
  const cfg = makeConfigDir(t);
  const service = await startServiceFor(t, cfg);
  const file = join(cfg, SETTINGS_FILE);

  // 初始：默认设置、updatedAt 为 null，且不落盘
  const initial = await getSettings(service.url);
  assert.deepEqual(initial, {
    providers: null,
    models: [],
    modelScope: "all",
    mode: "selected",
    timeoutMs: null,
    updatedAt: null,
  });
  assert.equal(existsSync(file), false, "未保存过时不应写出设置文件");

  // PUT 合法设置
  const payload = {
    providers: ["p-a", "p-b"],
    models: ["p-a/m1", "p-b/m2"],
    modelScope: "enabled",
    mode: "representative",
    timeoutMs: 45000,
  };
  const put = await putSettings(service.url, payload);
  assert.equal(put.status, 200);
  assert.equal(put.body.saved, true);
  assert.equal(typeof put.body.settings.updatedAt, "string");
  assert.ok(!Number.isNaN(Date.parse(put.body.settings.updatedAt)), "updatedAt 应为可解析时间");
  assert.match(put.body.settings.updatedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  assert.deepEqual(
    { ...put.body.settings, updatedAt: null },
    { ...payload, updatedAt: null },
  );
  const stamp = put.body.settings.updatedAt;

  // GET 反映最新值（含 updatedAt）
  const after = await getSettings(service.url);
  assert.deepEqual(after, { ...payload, updatedAt: stamp });
  assert.deepEqual(Object.keys(after).sort(), [...SETTINGS_KEYS, "updatedAt"].sort());

  // 磁盘文件存在且内容正确
  assert.equal(existsSync(file), true, "PUT 成功后应写出 provider-health-settings.json");
  const disk = JSON.parse(readFileSync(file, "utf8"));
  assert.deepEqual(Object.keys(disk).sort(), ["settings", "updatedAt", "version"]);
  assert.equal(disk.version, 1);
  assert.equal(disk.updatedAt, stamp);
  assert.deepEqual(disk.settings, payload);

  // 再次 PUT 覆盖：整体替换（缺省字段取默认值）
  const put2 = await putSettings(service.url, { providers: ["p-a"] });
  assert.equal(put2.status, 200);
  assert.deepEqual(
    { ...put2.body.settings, updatedAt: null },
    { providers: ["p-a"], models: [], modelScope: "all", mode: "selected", timeoutMs: null, updatedAt: null },
  );
  const disk2 = JSON.parse(readFileSync(file, "utf8"));
  assert.deepEqual(disk2.settings, {
    providers: ["p-a"],
    models: [],
    modelScope: "all",
    mode: "selected",
    timeoutMs: null,
  });
  assert.notEqual(disk2.updatedAt, stamp, "第二次保存的 updatedAt 应更新");
});

test("端到端：关闭服务后用同 configDir 重启，GET /api/settings 仍返回上次保存值（跨重启持久化）", async (t) => {
  const cfg = makeConfigDir(t);
  const first = await startService({ port: 0, configDir: cfg, log: () => {} });

  const payload = {
    providers: ["p-b"],
    models: ["p-b/m2", "p-a/m1"],
    modelScope: "enabled",
    mode: "representative",
    timeoutMs: 60000,
  };
  const put = await putSettings(first.url, payload);
  assert.equal(put.status, 200);
  const stamp = put.body.settings.updatedAt;
  await first.close();

  const second = await startService({ port: 0, configDir: cfg, log: () => {} });
  t.after(() => second.close());

  const restored = await getSettings(second.url);
  assert.deepEqual(restored, { ...payload, updatedAt: stamp }, "重启后应读回上次保存的设置与 updatedAt");

  // 重启后再改一次，再重启仍生效
  const put2 = await putSettings(second.url, { providers: [], models: ["p-a/m1"], mode: "selected", timeoutMs: 10000 });
  assert.equal(put2.status, 200);
  const stamp2 = put2.body.settings.updatedAt;
  await second.close();

  const third = await startService({ port: 0, configDir: cfg, log: () => {} });
  t.after(() => third.close());
  const restored2 = await getSettings(third.url);
  assert.deepEqual(restored2, {
    providers: [],
    models: ["p-a/m1"],
    modelScope: "all",
    mode: "selected",
    timeoutMs: 10000,
    updatedAt: stamp2,
  });
  assert.equal(restored2.updatedAt, stamp2);
});

test("端到端：PUT 各类非法体 → 400 bad_request；空体 400；超过 64KB → 413 payload_too_large，且都不落盘", async (t) => {
  const cfg = makeConfigDir(t);
  const service = await startServiceFor(t, cfg);
  const file = join(cfg, SETTINGS_FILE);

  const badBodies = [
    ["空体", ""],
    ["空白体", "   \n\t "],
    ["非 JSON", "{not json"],
    ["JSON 数组", "[]"],
    ["JSON null", "null"],
    ["JSON 字符串", '"hello"'],
    ["JSON 数字", "42"],
    ["providers 非数组", { providers: "p-a" }],
    ["providers 元素非字符串", { providers: ["p-a", 7] }],
    ["providers 含空串", { providers: ["p-a", "  "] }],
    ["providers 单条超长", { providers: ["x".repeat(201)] }],
    ["providers 超过 1000 条", { providers: Array.from({ length: 1001 }, (_, i) => "p-" + i) }],
    ["models 非数组", { models: "p-a/m1" }],
    ["models 为 null", { models: null }],
    ["models 元素非字符串", { models: [1] }],
    ["models 含空串", { models: [""] }],
    ["models 单条超长", { models: ["m".repeat(401)] }],
    ["models 超过 2000 条", { models: Array.from({ length: 2001 }, (_, i) => "p/m-" + i) }],
    ["modelScope 非法", { modelScope: "ALL" }],
    ["modelScope 为 null", { modelScope: null }],
    ["mode 非法", { mode: "fast" }],
    ["mode 为 null", { mode: null }],
    ["timeoutMs 过小", { timeoutMs: 999 }],
    ["timeoutMs 过大", { timeoutMs: 300001 }],
    ["timeoutMs 小数", { timeoutMs: 45000.5 }],
    ["timeoutMs 字符串", { timeoutMs: "45000" }],
    ["timeoutMs 布尔", { timeoutMs: true }],
  ];
  for (const [label, body] of badBodies) {
    const res = await putSettings(service.url, body);
    assert.equal(res.status, 400, `PUT ${label} 应返回 400，实际 ${res.status}`);
    assert.equal(res.body.error, "bad_request", `PUT ${label} 的 error 应为 bad_request`);
    assert.equal(typeof res.body.message, "string", `PUT ${label} 应带 message`);
    assert.ok(res.body.message.length > 0, `PUT ${label} 的 message 不应为空`);
  }

  // 超过 64KB → 413 payload_too_large
  const huge = JSON.stringify({ models: ["m".repeat(70000)] });
  assert.ok(Buffer.byteLength(huge, "utf8") > 64 * 1024);
  const tooLarge = await putSettings(service.url, huge);
  assert.equal(tooLarge.status, 413);
  assert.equal(tooLarge.body.error, "payload_too_large");
  assert.equal(typeof tooLarge.body.message, "string");

  // 所有非法请求都不落盘，内存设置也不变
  assert.equal(existsSync(file), false, "非法 PUT 不应写出设置文件");
  assert.deepEqual(await getSettings(service.url), {
    providers: null,
    models: [],
    modelScope: "all",
    mode: "selected",
    timeoutMs: null,
    updatedAt: null,
  });

  // 边界值合法：恰好 1000 条 providers / 恰好 2000 条 models / timeoutMs 1000 与 300000
  const ok1 = await putSettings(service.url, {
    providers: Array.from({ length: 1000 }, (_, i) => "p-" + i),
    models: Array.from({ length: 2000 }, (_, i) => "p/m-" + i),
    timeoutMs: 300000,
  });
  assert.equal(ok1.status, 200);
  assert.equal(ok1.body.settings.providers.length, 1000);
  assert.equal(ok1.body.settings.models.length, 2000);
  assert.equal(ok1.body.settings.timeoutMs, 300000);

  const ok2 = await putSettings(service.url, { timeoutMs: 1000, providers: null, models: [] });
  assert.equal(ok2.status, 200);
  assert.equal(ok2.body.settings.timeoutMs, 1000);
  assert.equal(ok2.body.settings.providers, null);
});

test("端到端：未知字段被忽略且不落盘", async (t) => {
  const cfg = makeConfigDir(t);
  const service = await startServiceFor(t, cfg);
  const file = join(cfg, SETTINGS_FILE);

  const res = await putSettings(service.url, {
    providers: ["p-a"],
    secret: "sk-should-not-persist",
    nested: { a: 1 },
    updatedAt: "2000-01-01T00:00:00.000Z",
    version: 99,
  });
  assert.equal(res.status, 200);
  assert.equal(res.body.saved, true);
  assert.deepEqual(Object.keys(res.body.settings).sort(), [...SETTINGS_KEYS, "updatedAt"].sort());
  assert.equal(typeof res.body.settings.updatedAt, "string");
  assert.notEqual(res.body.settings.updatedAt, "2000-01-01T00:00:00.000Z", "客户端传入的 updatedAt 不应被采纳");

  const raw = readFileSync(file, "utf8");
  assert.equal(raw.includes("sk-should-not-persist"), false, "未知字段不应落盘");
  assert.equal(raw.includes("nested"), false, "未知字段不应落盘");
  const disk = JSON.parse(raw);
  assert.deepEqual(Object.keys(disk).sort(), ["settings", "updatedAt", "version"]);
  assert.deepEqual(Object.keys(disk.settings).sort(), SETTINGS_KEYS);
  assert.equal(disk.version, 1);
  assert.equal(disk.settings.providers[0], "p-a");
  // GET 也不会带出未知字段
  const got = await getSettings(service.url);
  assert.deepEqual(Object.keys(got).sort(), [...SETTINGS_KEYS, "updatedAt"].sort());
});

test("端到端：OPTIONS 预检放行 PUT；Origin: null 的 GET / PUT 返回 allow-origin: null；其它来源不放行", async (t) => {
  const cfg = makeConfigDir(t);
  const service = await startServiceFor(t, cfg);

  const preflight = await fetch(service.url + "api/settings", {
    method: "OPTIONS",
    headers: {
      origin: "null",
      "access-control-request-method": "PUT",
      "access-control-request-headers": "content-type",
    },
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get("access-control-allow-origin"), "null");
  assert.equal(preflight.headers.get("access-control-allow-methods"), "GET,POST,PUT,DELETE,OPTIONS");
  assert.match(preflight.headers.get("access-control-allow-methods") || "", /PUT/);
  assert.match(preflight.headers.get("access-control-allow-headers") || "", /content-type/);

  // GET 带 Origin: null
  const getRes = await fetch(service.url + "api/settings", { headers: { origin: "null" } });
  assert.equal(getRes.status, 200);
  assert.equal(getRes.headers.get("access-control-allow-origin"), "null");
  assert.equal(getRes.headers.get("vary"), "Origin");

  // PUT 带 Origin: null
  const putRes = await fetch(service.url + "api/settings", {
    method: "PUT",
    headers: { origin: "null", "content-type": "application/json" },
    body: JSON.stringify({ providers: ["p-a"] }),
  });
  assert.equal(putRes.status, 200);
  assert.equal(putRes.headers.get("access-control-allow-origin"), "null");
  const putBody = await putRes.json();
  assert.equal(putBody.saved, true);
  assert.deepEqual(putBody.settings.providers, ["p-a"]);

  // 其它来源不放行
  const other = await fetch(service.url + "api/settings", { headers: { origin: "https://example.com" } });
  assert.equal(other.status, 200);
  assert.equal(other.headers.get("access-control-allow-origin"), null);
});

test("端到端：保存设置不影响历史 / 状态接口，设置文件不混进历史", async (t) => {
  const cfg = makeConfigDir(t);
  const service = await startServiceFor(t, cfg);
  const file = join(cfg, SETTINGS_FILE);

  const put = await putSettings(service.url, {
    providers: ["p-a"],
    models: ["p-a/m1"],
    modelScope: "enabled",
    mode: "representative",
    timeoutMs: 45000,
  });
  assert.equal(put.status, 200);
  assert.equal(existsSync(file), true);

  // /api/history 仍 200，且不含任何设置字段 / 设置文件
  const historyRes = await fetch(service.url + "api/history");
  assert.equal(historyRes.status, 200);
  const history = await historyRes.json();
  assert.deepEqual(history, { items: [] }, "保存设置不应写入任何检测记录");
  const historyText = JSON.stringify(history);
  for (const needle of ["modelScope", "p-a/m1", "provider-health-settings", "timeoutMs"]) {
    assert.equal(historyText.includes(needle), false, `/api/history 不应包含 ${needle}`);
  }
  assert.equal(existsSync(join(cfg, HISTORY_FILE)), false, "仅保存设置不应创建历史文件");

  // /api/state 仍 200，running 为 false
  const stateRes = await fetch(service.url + "api/state");
  assert.equal(stateRes.status, 200);
  const state = await stateRes.json();
  assert.equal(state.running, false);
  assert.equal(state.results.length, 0);
});

test("端到端：多实例不同 configDir 的设置互不干扰", async (t) => {
  const cfgA = makeConfigDir(t);
  const cfgB = makeConfigDir(t);
  const serviceA = await startServiceFor(t, cfgA);
  const serviceB = await startServiceFor(t, cfgB);

  const putA = await putSettings(serviceA.url, {
    providers: ["p-a"],
    models: ["p-a/m1"],
    modelScope: "enabled",
    mode: "representative",
    timeoutMs: 45000,
  });
  assert.equal(putA.status, 200);

  // B 仍是默认值
  assert.deepEqual(await getSettings(serviceB.url), {
    providers: null,
    models: [],
    modelScope: "all",
    mode: "selected",
    timeoutMs: null,
    updatedAt: null,
  });

  const putB = await putSettings(serviceB.url, { providers: ["p-b"], timeoutMs: 60000 });
  assert.equal(putB.status, 200);

  // A 不受 B 影响
  const gotA = await getSettings(serviceA.url);
  assert.deepEqual(gotA.providers, ["p-a"]);
  assert.deepEqual(gotA.models, ["p-a/m1"]);
  assert.equal(gotA.mode, "representative");
  assert.equal(gotA.timeoutMs, 45000);
  assert.equal(gotA.updatedAt, putA.body.settings.updatedAt);

  const gotB = await getSettings(serviceB.url);
  assert.deepEqual(gotB.providers, ["p-b"]);
  assert.deepEqual(gotB.models, []);
  assert.equal(gotB.timeoutMs, 60000);
  assert.equal(gotB.updatedAt, putB.body.settings.updatedAt);

  // 各自写各自的文件
  assert.deepEqual(JSON.parse(readFileSync(join(cfgA, SETTINGS_FILE), "utf8")).settings.providers, ["p-a"]);
  assert.deepEqual(JSON.parse(readFileSync(join(cfgB, SETTINGS_FILE), "utf8")).settings.providers, ["p-b"]);
});

test("端到端：写盘失败 → 500 save_failed，内存设置保持不变，GET 仍返回旧值", async (t) => {
  const cfg = makeConfigDir(t);
  // 把设置文件路径占位成目录：原子写的 rename 必然失败
  mkdirSync(join(cfg, SETTINGS_FILE));
  const service = await startServiceFor(t, cfg);

  const res = await putSettings(service.url, { providers: ["p-a"], models: ["p-a/m1"] });
  assert.equal(res.status, 500);
  assert.equal(res.body.error, "save_failed");
  assert.equal(typeof res.body.message, "string");
  assert.ok(res.body.message.includes("保存检测设置失败"), `message 应说明保存失败：${res.body.message}`);

  // 内存设置保持不变
  assert.deepEqual(await getSettings(service.url), {
    providers: null,
    models: [],
    modelScope: "all",
    mode: "selected",
    timeoutMs: null,
    updatedAt: null,
  });
  // 临时文件被清理
  assert.equal(existsSync(join(cfg, SETTINGS_FILE) + ".tmp"), false);
});

// ============================================================
// 5. 前端静态检查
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

test("前端静态回归：node --check、零 innerHTML、无弹窗、$(\"id\") 全在 index.html、dataset.model 仍为 2 处", () => {
  const appPath = join(APP_DIR, "app.js");
  const appJs = readFileSync(appPath, "utf8");
  const html = readFileSync(join(APP_DIR, "index.html"), "utf8");

  execFileSync(process.execPath, ["--check", appPath], { stdio: "pipe" });
  assert.equal((appJs.match(/innerHTML/g) || []).length, 0, "app.js 应保持零 innerHTML");
  assert.equal(/\balert\s*\(/.test(appJs), false, "app.js 不应调用 alert()");
  assert.equal(/\bconfirm\s*\(/.test(appJs), false, "app.js 不应调用 confirm()");
  assert.equal(/\bprompt\s*\(/.test(appJs), false, "app.js 不应调用 prompt()");

  // $("id") 引用的元素必须都在 index.html 里
  const usedIds = new Set([...appJs.matchAll(/\$\("([^"]+)"\)/g)].map((m) => m[1]));
  assert.ok(usedIds.size >= 60, "应能提取到足够多的元素 id，实际 " + usedIds.size);
  for (const id of usedIds) {
    assert.ok(html.includes(`id="${id}"`), `index.html 缺少 id="${id}"`);
  }
  for (const id of [
    "model-selected",
    "msel-count",
    "msel-meta",
    "msel-toggle",
    "msel-clear",
    "msel-list",
    "settings-status",
    "settings-reset",
  ]) {
    assert.ok(usedIds.has(id), `app.js 应通过 $("${id}") 取用该元素`);
  }

  // 已选模型列表用 dataset.key（不是 dataset.model）：模型面板里的两处 dataset.model 赋值保持不变
  assert.equal(
    (appJs.match(/dataset\.model\s*=\s*m\.id/g) || []).length,
    2,
    "dataset.model = m.id 应仍为 2 处（模型面板的 chip / checkbox）",
  );
  assert.match(appJs, /chip\.dataset\.key = key;/, "已选模型 chip 应把完整 key 存进 dataset.key");
  assert.match(appJs, /chip\.title = key;/, "已选模型 chip 的 title 应为完整 key");
});

test("前端静态（index.html 新 DOM）：#model-selected 位置 / 初始态、#msel-* 结构、#settings-bar 与恢复默认", () => {
  const html = readFileSync(join(APP_DIR, "index.html"), "utf8");

  // #picker 仍恰好 2 个 section.picker-block
  const pickerStart = html.indexOf('<section class="card picker" id="picker"');
  assert.notEqual(pickerStart, -1, "index.html 应有 #picker");
  const pickerEnd = html.indexOf('<div class="tabs"', pickerStart);
  assert.notEqual(pickerEnd, -1, "#picker 之后应有 .tabs 区块");
  const picker = html.slice(pickerStart, pickerEnd);
  assert.equal(
    (picker.match(/<section class="picker-block"/g) || []).length,
    2,
    "#picker 里应仍为 2 个 section.picker-block",
  );

  // 第二个 picker-block（自定义模型检测）里：#model-toggle → #model-selected → #model-panel
  const blockStart = html.indexOf('<section class="picker-block" aria-label="自定义模型检测">');
  assert.notEqual(blockStart, -1, "应有「自定义模型检测」picker-block");
  const blockEnd = html.indexOf("</section>", blockStart);
  assert.notEqual(blockEnd, -1);
  const block = html.slice(blockStart, blockEnd);
  const iToggle = block.indexOf('id="model-toggle"');
  const iSelected = block.indexOf('id="model-selected"');
  const iPanel = block.indexOf('id="model-panel"');
  assert.ok(iToggle !== -1 && iSelected !== -1 && iPanel !== -1, "第二个 picker-block 应含 #model-toggle / #model-selected / #model-panel");
  assert.ok(iToggle < iSelected && iSelected < iPanel, "#model-selected 应位于 #model-toggle 之后、#model-panel 之前");

  // #model-selected 初始 hidden，且是 .msel
  const selectedBlock = htmlElement(html, "model-selected");
  assert.match(selectedBlock, /^<div class="msel" id="model-selected" hidden>/, "#model-selected 应为 hidden 的 .msel 容器");
  assert.ok(selectedBlock.includes('class="msel-head"'), "#model-selected 内应有 .msel-head");
  assert.ok(selectedBlock.includes('class="msel-title"'), "#model-selected 内应有 .msel-title");
  assert.ok(selectedBlock.includes('class="msel-actions"'), "#model-selected 内应有 .msel-actions");
  // #msel-count / #msel-meta 在 .msel-title 里
  const titleBlock = selectedBlock.slice(selectedBlock.indexOf('class="msel-title"'));
  assert.ok(titleBlock.includes('id="msel-count"'), "#msel-count 应位于 .msel-title 内");
  assert.ok(titleBlock.includes('id="msel-meta"'), "#msel-meta 应位于 .msel-title 内");
  assert.ok(titleBlock.includes("已选模型"), "标题应含「已选模型」");
  // #msel-toggle（初始 hidden，aria-controls / aria-expanded）与 #msel-clear
  const mselToggle = htmlElement(html, "msel-toggle");
  assert.match(mselToggle, /^<button[^>]*type="button"/, "#msel-toggle 应是 type=button 的按钮");
  assert.match(mselToggle, /class="link-btn"/, "#msel-toggle 应使用 .link-btn");
  assert.ok(mselToggle.includes('aria-controls="msel-list"'), "#msel-toggle 应指向 #msel-list");
  assert.ok(mselToggle.includes('aria-expanded="false"'), "#msel-toggle 初始 aria-expanded 应为 false");
  assert.ok(/\shidden(\s|>)/.test(mselToggle), "#msel-toggle 初始应隐藏（超过阈值才显示）");
  const mselClear = htmlElement(html, "msel-clear");
  assert.match(mselClear, /^<button[^>]*type="button"/, "#msel-clear 应是 type=button 的按钮");
  assert.match(mselClear, /class="link-btn danger"/, "#msel-clear 应使用 .link-btn.danger");
  assert.ok(mselClear.includes("清空"), "#msel-clear 的文案应为「清空」");
  // #msel-list 初始折叠
  const mselList = htmlElement(html, "msel-list");
  assert.match(mselList, /^<div class="msel-list collapsed" id="msel-list"/, "#msel-list 初始应为 msel-list collapsed");

  // 设置栏：#settings-bar 位于 #picker 内、标签页之前
  const iSettings = picker.indexOf('id="settings-bar"');
  assert.notEqual(iSettings, -1, "#picker 内应有 #settings-bar");
  assert.ok(picker.indexOf('class="modebar"') < iSettings, "#settings-bar 应位于检测选项区之后");
  const settingsBar = htmlElement(html, "settings-bar");
  assert.ok(settingsBar.includes('class="settings-bar"'), "#settings-bar 应带 .settings-bar 类");
  assert.ok(settingsBar.includes('id="settings-status"'), "#settings-bar 内应有 #settings-status");
  assert.ok(settingsBar.includes('id="settings-reset"'), "#settings-bar 内应有 #settings-reset");

  const status = htmlElement(html, "settings-status");
  assert.ok(status.includes('role="status"'), "#settings-status 应带 role=status");
  assert.ok(status.includes('aria-live="polite"'), "#settings-status 应带 aria-live=polite");
  assert.ok(status.includes("检测设置会自动保存"), "#settings-status 初始文案应为「检测设置会自动保存」");

  const reset = htmlElement(html, "settings-reset");
  assert.match(reset, /^<button[^>]*type="button"/, "#settings-reset 应是 type=button 的按钮");
  assert.ok(reset.includes('class="settings-reset"'), "#settings-reset 应带 .settings-reset 类");
  assert.ok(reset.includes("恢复默认"), "#settings-reset 的文案应为「恢复默认」");
});

test("前端静态（app.js 标记）：已选模型列表与设置保存 / 恢复的关键函数、常量与文案齐备", () => {
  const appJs = readFileSync(join(APP_DIR, "app.js"), "utf8");

  for (const needle of [
    "renderSelectedModels",
    "MSEL_COLLAPSE_THRESHOLD = 10",
    "mselExpanded",
    "dataset.key",
    "msel-x",
    "移除 ",
    "来自 ",
    " 个供应商",
    "展开全部 ",
    "收起",
    "currentSettingsPayload",
    "scheduleSaveSettings",
    "saveSettings",
    "restoreSettingsBeforeProviders",
    "showRestoredSettingsStatus",
    "fmtShortDateTime",
    "parseSavedTimeout",
    "syncTimeoutOptions",
    "fetchSettings",
    "api/settings",
    'method: "PUT"',
    "已恢复上次保存的设置（",
    "设置已保存（",
    "保存设置失败：",
    "正在保存设置…",
    "已恢复默认设置",
    "settingsReady",
    "settingsTimer",
    "settingsSaving",
    "settingsDirty",
    "settingsUpdatedAt",
    "pendingSettings",
    "pendingSaveOkText",
    "timeoutTouched",
    "settingsReset",
    "settingsStatus",
    "mselToggle",
    "mselClear",
    "mselList",
    "mselCount",
    "mselMeta",
    "modelSelected",
    "has-models",
    "Promise.all",
  ]) {
    assert.ok(appJs.includes(needle), `app.js 缺少标记「${needle}」`);
  }

  // 已选模型列表的渲染细节
  assert.match(appJs, /mselCount\.textContent = String\(keys\.length\);/);
  assert.match(appJs, /mselMeta\.textContent = "来自 " \+ providerIds\.size \+ " 个供应商";/);
  assert.match(appJs, /const collapsible = keys\.length > MSEL_COLLAPSE_THRESHOLD;/);
  assert.match(appJs, /mselList\.classList\.toggle\("collapsed", collapsed\);/);
  assert.match(appJs, /mselToggle\.textContent = collapsed \? "展开全部 " \+ keys\.length \+ " 个" : "收起";/);
  assert.match(appJs, /mselToggle\.setAttribute\("aria-expanded", String\(collapsible && mselExpanded\)\);/);
  assert.match(appJs, /remove\.setAttribute\("aria-label", "移除 " \+ key\);/);
  assert.match(appJs, /modelSelected\.hidden = !has;/);
  assert.match(appJs, /mselToggle\.disabled = running;/);
  assert.match(appJs, /mselClear\.disabled = running;/);
  assert.match(appJs, /remove\.disabled = running;/);
  assert.match(
    appJs,
    /modelToggle\.textContent = keys\.length \? "已指定 " \+ keys\.length \+ " 个模型" : "自定义模型检测（可选）";/,
    "#model-toggle 文案应随已指定模型数量切换",
  );
  assert.match(appJs, /modelToggle\.classList\.toggle\("has-models", keys\.length > 0\);/);
});

test("前端静态（app.js 行为）：400ms 防抖保存、PUT 载荷、事件绑定、恢复顺序与 knownIds 预置、并行初始化", () => {
  const appJs = readFileSync(join(APP_DIR, "app.js"), "utf8");

  // 保存载荷：全选供应商 → providers: null；否则按 providers 顺序的已选 id
  assert.match(
    appJs,
    /const allSelected = providers\.length > 0 && providers\.every\(\(p\) => selectedIds\.has\(p\.id\)\);/,
  );
  assert.match(
    appJs,
    /const pickedProviders = allSelected \? null : providers\.filter\(\(p\) => selectedIds\.has\(p\.id\)\)\.map\(\(p\) => p\.id\);/,
  );
  assert.match(
    appJs,
    /providers: pickedProviders,\s*models: effectiveModelKeys\(\),\s*modelScope,\s*mode: checkMode,\s*timeoutMs: timeoutTouched \? Number\(timeoutSelect\.value\) \|\| defaultTimeoutMs : null,/,
  );

  // 防抖 400ms：scheduleSaveSettings 里 setTimeout(..., 400) 调 saveSettings
  assert.match(
    appJs,
    /function scheduleSaveSettings\(\) \{[\s\S]{0,400}?settingsTimer = setTimeout\(\(\) => \{[\s\S]{0,120}?saveSettings\(\);[\s\S]{0,40}?\}, 400\);/,
    "scheduleSaveSettings 应防抖 400ms 后调 saveSettings",
  );
  assert.match(appJs, /if \(!settingsReady \|\| !providers\.length \|\| isRunning\(\)\) return;/, "设置未就绪 / 无供应商 / 检测中不应保存");

  // saveSettings：PUT api/settings，成功 / 失败 / 进行中的状态文案
  assert.match(appJs, /async function saveSettings\(options\) \{/);
  assert.match(
    appJs,
    /const res = await fetch\("api\/settings", \{\s*method: "PUT",\s*headers: \{ "content-type": "application\/json" \},\s*body: JSON\.stringify\(currentSettingsPayload\(\)\),\s*\}\);/,
  );
  assert.match(appJs, /setSettingsStatus\("设置已保存（" \+ stamp \+ "）", "saved"\);/);
  assert.match(appJs, /setSettingsStatus\("保存设置失败：" \+ errText\(e\), "error"\);/);
  assert.match(appJs, /setSettingsStatus\("正在保存设置…", "saving"\);/);
  assert.match(appJs, /settingsStatus\.classList\.remove\("saving", "saved", "error"\);/);

  // fetchSettings 读 GET api/settings（no-store）
  assert.match(appJs, /async function fetchSettings\(\) \{\s*const res = await fetch\("api\/settings", \{ cache: "no-store" \}\);/);
  assert.match(appJs, /if \(when\) setSettingsStatus\("已恢复上次保存的设置（" \+ when \+ "）", ""\);/);

  // 事件绑定：已选模型列表（toggle / clear / 单个移除）、恢复默认、超时、模型范围
  assert.match(appJs, /mselToggle\.addEventListener\("click", \(\) => \{[\s\S]{0,120}?mselExpanded = !mselExpanded;[\s\S]{0,80}?renderModelList\(\);/);
  assert.match(
    appJs,
    /mselClear\.addEventListener\("click", \(\) => \{[\s\S]{0,120}?selectedModels = new Set\(\);[\s\S]{0,80}?mselExpanded = false;[\s\S]{0,80}?onModelsChanged\(\);/,
  );
  assert.match(
    appJs,
    /remove\.addEventListener\("click", \(\) => \{[\s\S]{0,120}?selectedModels\.delete\(key\);[\s\S]{0,60}?onModelsChanged\(\);/,
  );
  assert.match(appJs, /settingsReset\.addEventListener\("click", \(\) => \{/);
  assert.match(appJs, /timeoutSelect\.addEventListener\("change", \(\) => \{\s*timeoutTouched = true;\s*scheduleSaveSettings\(\);/);
  assert.match(appJs, /modelScopeAll\.addEventListener\("click", \(\) => setModelScope\("all"\)\);/);
  assert.match(appJs, /modelScopeOn\.addEventListener\("click", \(\) => setModelScope\("enabled"\)\);/);
  // 模型勾选变化统一走 onModelsChanged → scheduleSaveSettings
  assert.match(appJs, /function onModelsChanged\(\) \{[\s\S]{0,400}?scheduleSaveSettings\(\);/);
  assert.match(appJs, /function onProvidersChanged\(\) \{[\s\S]{0,300}?scheduleSaveSettings\(\);/);

  // 恢复默认：全部供应商、清空已选模型、粒度 selected、超时未触碰、范围 all，然后立即保存
  const resetStart = appJs.indexOf('settingsReset.addEventListener("click", () => {');
  assert.notEqual(resetStart, -1);
  const reset = appJs.slice(resetStart, resetStart + 1400);
  for (const needle of [
    "selectedIds = new Set(providers.map((p) => p.id));",
    "knownIds = new Set(providers.map((p) => p.id));",
    "selectedModels = new Set();",
    'modelScope = "all";',
    'checkMode = "selected";',
    "timeoutTouched = false;",
    "mselExpanded = false;",
    "syncTimeoutOptions();",
    "renderPicker();",
    "syncRunButton();",
    'saveSettings({ okText: "已恢复默认设置" });',
  ]) {
    assert.ok(reset.includes(needle), `恢复默认逻辑缺少「${needle}」`);
  }

  // 恢复设置：先 modelScope / mode / timeout，再已选模型，再预置 knownIds，最后 selectedIds
  const restoreStart = appJs.indexOf("function restoreSettingsBeforeProviders(saved, list) {");
  assert.notEqual(restoreStart, -1);
  const restore = appJs.slice(restoreStart, restoreStart + 2200);
  assert.match(restore, /modelScope = saved\.modelScope === "enabled" \? "enabled" : "all";/);
  assert.match(restore, /checkMode = saved\.mode === "representative" \? "representative" : "selected";/);
  assert.match(restore, /const savedTimeout = parseSavedTimeout\(saved\.timeoutMs\);/);
  assert.match(restore, /timeoutTouched = true;\s*syncTimeoutOptions\(savedTimeout\);/);
  assert.match(restore, /timeoutTouched = false;\s*syncTimeoutOptions\(\);/);
  assert.match(restore, /selectedModels = new Set\(/);
  assert.match(restore, /knownIds = new Set\(ids\);/);
  assert.match(
    restore,
    /if \(saved\.providers === null \|\| saved\.providers === undefined \|\| !Array\.isArray\(saved\.providers\)\) \{/,
  );
  assert.match(restore, /selectedIds = new Set\(ids\);/);
  assert.match(restore, /else if \(!saved\.providers\.length\) \{/);
  assert.match(restore, /selectedIds = new Set\(\);/);
  assert.match(restore, /const inter = saved\.providers\.filter\(\(id\) => typeof id === "string" && known\.has\(id\)\);/);
  assert.match(restore, /selectedIds = new Set\(inter\.length \? inter : ids\);/);
  const iScope = restore.indexOf("modelScope = saved.modelScope");
  const iMode = restore.indexOf("checkMode = saved.mode");
  const iTimeout = restore.indexOf("parseSavedTimeout(saved.timeoutMs)");
  const iModels = restore.indexOf("selectedModels = new Set(");
  const iKnown = restore.indexOf("knownIds = new Set(ids)");
  const iSel = restore.indexOf("selectedIds = new Set(ids)");
  assert.ok(
    iScope !== -1 && iMode !== -1 && iTimeout !== -1 && iModels !== -1 && iKnown !== -1 && iSel !== -1,
    "restoreSettingsBeforeProviders 的关键语句应都能定位到",
  );
  assert.ok(iScope < iModels && iMode < iModels && iTimeout < iModels, "应先恢复 modelScope / mode / timeout，再恢复已选模型");
  assert.ok(iModels < iKnown && iKnown < iSel, "knownIds 应在 selectedIds 之前预置（避免新供应商被自动选中）");

  // 自定义超时值补 option（如 45000 → 「45 秒」）
  assert.match(appJs, /if \(!timeoutOptionExists\(wanted\)\) \{\s*ensureTimeoutOption\(wanted, secondsLabel\(wanted\)\);/);
  assert.match(
    appJs,
    /function parseSavedTimeout\(value\) \{\s*const n = Number\(value\);\s*if \(!Number\.isInteger\(n\) \|\| n < 1000 \|\| n > 300000\) return null;/,
  );

  // 初始化：供应商列表与设置并行拉取，设置就绪后再应用
  assert.match(
    appJs,
    /const \[providersResult, settingsResult\] = await Promise\.all\(\[\s*fetchProviders\(\)[\s\S]{0,240}?fetchSettings\(\)/,
    "初始化应并行拉取供应商列表与检测设置",
  );
  assert.match(appJs, /pendingSettings = settingsResult\.ok && settingsResult\.saved \? settingsResult\.saved : null;/);
  assert.match(appJs, /const saved = !settingsReady && pendingSettings && list\.length \? pendingSettings : null;/);
  assert.match(appJs, /if \(saved\) restoreSettingsBeforeProviders\(saved, list\);/);
  assert.match(appJs, /if \(saved\) \{\s*pendingSettings = null;\s*settingsReady = true;\s*showRestoredSettingsStatus\(saved\);/);
});

test("前端样式（已选模型 / 设置栏 / 美化）：新选择器齐备、主题块外零硬编码色值、720 / 420 媒体查询覆盖新元素", () => {
  const css = readFileSync(join(APP_DIR, "style.css"), "utf8");
  const code = stripCommentsAndThemeBlocks(css);

  // 主题块之外不许出现硬编码色值
  const hex = code.match(/#[0-9a-fA-F]{3,8}\b/g) || [];
  assert.deepEqual(hex, [], "主题块之外不应出现硬编码 #hex 色值：" + hex.join(", "));
  const rgb = code.match(/rgba?\(/g) || [];
  assert.deepEqual(rgb, [], "主题块之外不应出现硬编码 rgb()/rgba()：" + rgb.join(", "));

  // 新选择器齐备
  for (const sel of [
    ".msel",
    ".msel-head",
    ".msel-title",
    ".msel-meta",
    ".msel-actions",
    ".msel-list",
    ".msel-list.collapsed",
    ".msel-chip",
    ".msel-prov",
    ".msel-name",
    ".msel-x",
    ".settings-bar",
    ".settings-status",
    ".settings-reset",
    ".link-btn",
    ".link-btn.danger",
    ".model-toggle.has-models",
  ]) {
    assert.ok(css.includes(sel), `style.css 缺少 ${sel} 规则`);
  }
  assert.match(css, /\.msel\s*\{[^}]*border-radius/, ".msel 应为带圆角的内嵌面板");
  assert.match(css, /\.msel-head\s*\{[^}]*flex-wrap:\s*wrap/, ".msel-head 应可换行，窄屏不溢出");
  assert.match(css, /\.msel-chip\s*\{[^}]*max-width:\s*100%/, ".msel-chip 应限制最大宽度，避免横向溢出");
  assert.match(css, /\.msel-prov\s*\{[^}]*text-overflow:\s*ellipsis/, ".msel-prov 应省略过长供应商名");
  assert.match(css, /\.msel-name\s*\{[^}]*text-overflow:\s*ellipsis/, ".msel-name 应省略过长模型名");
  assert.match(css, /\.msel-x:disabled\s*\{[^}]*opacity/, "运行中 .msel-x 应有禁用样式");
  assert.match(css, /\.model-toggle\.has-models\s*\{[^}]*border-color/, "已选模型时 #model-toggle 应高亮");
  assert.match(css, /\.link-btn:disabled\s*\{[^}]*opacity/, ".link-btn 应有禁用样式");
  assert.match(css, /\.link-btn\.danger\s*\{[^}]*color/, ".link-btn.danger 应使用危险色");

  // 折叠态：整 2 行 + overflow hidden，且单行高度用 --msel-chip-h（420px 下同步调整，不裁半截）
  assert.match(css, /\.msel-list\s*\{[^}]*--msel-chip-h:\s*calc\(/, ".msel-list 应定义 --msel-chip-h");
  assert.match(
    css,
    /\.msel-list\.collapsed\s*\{[^}]*max-height:\s*calc\(var\(--msel-chip-h\) \* 2[^}]*\}/,
    "折叠态应限制为约 2 行 chip 的高度",
  );
  assert.match(css, /\.msel-list\.collapsed\s*\{[^}]*overflow:\s*hidden/, "折叠态应裁掉溢出行");

  // 设置栏：状态圆点三态 + 恢复默认按钮
  assert.match(css, /\.settings-bar\s*\{[^}]*flex-wrap:\s*wrap/, ".settings-bar 应可换行");
  assert.match(css, /\.settings-status\s*\{[^}]*overflow-wrap:\s*anywhere/, ".settings-status 长文案应可断行");
  assert.match(css, /\.settings-status\.saving::before/, "保存中应有状态样式");
  assert.match(css, /\.settings-status\.saved::before/, "已保存应有状态样式");
  assert.match(css, /\.settings-status\.error/, "保存失败应有状态样式");
  assert.match(css, /\.settings-reset:disabled\s*\{[^}]*opacity/, "运行中「恢复默认」应有禁用样式");

  // 亮 / 暗双主题仍在（主题块已被 strip 掉，这里看原文）
  assert.ok(css.includes(":root"), "应有默认（暗色）主题变量块");
  assert.ok(css.includes('html[data-theme="light"]'), "应有亮色主题变量块");

  // 720 / 420 媒体查询覆盖新元素
  const i720 = css.indexOf("@media (max-width: 720px)");
  const i420 = css.indexOf("@media (max-width: 420px)");
  const iMotion = css.indexOf("@media (prefers-reduced-motion: reduce)", i420);
  assert.ok(i720 !== -1 && i420 !== -1 && iMotion !== -1 && i720 < i420 && i420 < iMotion);
  const block720 = css.slice(i720, i420);
  const block420 = css.slice(i420, iMotion);
  assert.ok(block720.includes(".msel-name"), "720px 应限制 .msel-name 宽度");
  assert.ok(block720.includes(".msel-prov"), "720px 应限制 .msel-prov 宽度");
  assert.match(block720, /\.msel-name\s*\{[^}]*max-width/, "720px 的 .msel-name 应设 max-width");
  assert.ok(block420.includes(".msel-chip"), "420px 应调整 .msel-chip 内边距");
  assert.match(block420, /\.msel-list\s*\{[^}]*--msel-chip-h:\s*calc\(/, "420px 应同步调整 --msel-chip-h，避免折叠态裁出半截 chip");
  assert.match(block420, /\.msel-name\s*\{[^}]*max-width/, "420px 的 .msel-name 应设更窄的 max-width");
  assert.match(block420, /\.msel-prov\s*\{[^}]*max-width/, "420px 的 .msel-prov 应设更窄的 max-width");
  assert.ok(block420.includes(".msel-head"), "420px 应调整 .msel-head 对齐");
  assert.ok(block420.includes(".settings-bar"), "420px 应调整 .settings-bar 间距");
});

// ============================================================
// 6. 文档一致性（检测设置 / 已选模型 / UI）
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

test("文档一致性（检测设置 / 已选模型 / UI）：两份 README、CHANGELOG、目录树、测试数量与文件数同步", () => {
  const zh = readFileSync(join(ROOT, "README.md"), "utf8");
  const en = readFileSync(join(ROOT, "README.en.md"), "utf8");
  const changelog = readFileSync(join(ROOT, "CHANGELOG.md"), "utf8");
  const { total, files } = countTests();

  // 本文件必须被算进测试文件里
  assert.ok(files.includes("settings-ui.test.mjs"), "应包含 test/settings-ui.test.mjs");

  // 中文 README
  for (const needle of [
    "/api/settings",
    "provider-health-settings.json",
    "#model-selected",
    "#msel-list",
    "#settings-bar",
    "#settings-reset",
    "已选模型",
    "自动保存",
    "恢复默认",
    "已恢复上次保存的设置",
    "test/settings-ui.test.mjs",
  ]) {
    assert.ok(zh.includes(needle), `README.md 缺少说明「${needle}」`);
  }
  // 英文 README（UI 标签保留中文，说明文字用英文）
  for (const needle of [
    "/api/settings",
    "provider-health-settings.json",
    "#model-selected",
    "#msel-list",
    "#settings-bar",
    "#settings-reset",
    "Selected-model list",
    "Auto-save",
    "Auto-restore",
    "Restore defaults",
    "test/settings-ui.test.mjs",
  ]) {
    assert.ok(en.includes(needle), `README.en.md 缺少说明「${needle}」`);
  }

  // CHANGELOG：0.1.0 初始发布段里要有这一批改动（其上依次是 0.1.1 介绍精简段与 0.1.2 截图刷新段）
  const start = changelog.indexOf("## [0.1.0]");
  assert.notEqual(start, -1, "CHANGELOG 缺少 0.1.0 段落");
  assert.match(changelog, /^## \[0\.1\.2\] - 2026-12-18$/m, "最上面的版本段应为 ## [0.1.2] - 2026-12-18");
  assert.match(changelog, /^## \[0\.1\.1\] - 2026-12-18$/m, "0.1.1 段应顶格为 ## [0.1.1] - 2026-12-18");
  assert.ok(changelog.indexOf("## [0.1.1]") < start, "0.1.1 段应在 0.1.0 段之上");
  assert.ok(changelog.indexOf("## [0.1.2]") < changelog.indexOf("## [0.1.1]"), "0.1.2 段应在 0.1.1 段之上");
  assert.equal(
    (changelog.match(/^## \[/gm) || []).length,
    3,
    "CHANGELOG 版本段应为 3 个（0.1.2 截图刷新 + 0.1.1 介绍精简 + 0.1.0 初始发布段）",
  );
  const next = changelog.indexOf("## [", start + 1);
  const section = next === -1 ? changelog.slice(start) : changelog.slice(start, next);
  for (const needle of [
    "SETTINGS_FILE",
    "provider-health-settings.json",
    "DEFAULT_SETTINGS",
    "normalizeSettings",
    "parseSettingsBody",
    "createSettingsStore",
    "GET /api/settings",
    "PUT /api/settings",
    "413 payload_too_large",
    "500 save_failed",
    "#model-selected",
    "#msel-list",
    "#msel-toggle",
    "#msel-clear",
    ".msel-chip",
    ".msel-list.collapsed",
    "MSEL_COLLAPSE_THRESHOLD",
    ".settings-bar",
    "#settings-status",
    "#settings-reset",
    "test/settings-ui.test.mjs",
  ]) {
    assert.ok(section.includes(needle), `CHANGELOG 0.1.0 条目缺少「${needle}」`);
  }

  // 测试数量 / 文件数与真实一致
  assert.equal(files.length, 7, `测试文件应为 7 个，实际：${files.join(", ")}`);
  assert.ok(zh.includes(`${total} 个用例`), `README.md 应写明「${total} 个用例」`);
  assert.ok(en.includes(`${total} cases`), `README.en.md 应写明「${total} cases」`);
  assert.ok(zh.includes("7 个测试文件"), "README.md 应写明「7 个测试文件」");
  assert.ok(en.includes("Seven test files"), "README.en.md 应写明「Seven test files」");
  assert.ok(changelog.includes(`**${total} tests**`), `CHANGELOG 应写明 **${total} tests**`);
  assert.ok(changelog.includes("seven files"), "CHANGELOG 应写明 seven files");

  // 每份文档都列出全部测试文件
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

// ============================================================
// 文档一致性：插件介绍精简（中文为主、短）——description / summary / 两份 README 简介
// ============================================================
test("文档一致性（介绍精简）：description 与 summary 中文且短、两份 README 简介缩短但事实保留、0.1.1 段记录本次精简、版本号为 0.1.2", () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  const zh = readFileSync(join(ROOT, "README.md"), "utf8");
  const en = readFileSync(join(ROOT, "README.en.md"), "utf8");
  const changelog = readFileSync(join(ROOT, "CHANGELOG.md"), "utf8");

  const cjkCount = (text) => (String(text).match(/[\u4e00-\u9fff]/g) || []).length;
  // 连续 4 个及以上英文单词 = 长英文句子的特征
  const hasLongEnglishRun = (text) => /[A-Za-z]{2,}(?:[\s,/]+[A-Za-z]{2,}){3,}/.test(String(text));

  // ---- package.json.description：中文为主、短、点出供应商 / 检测 / 可用 ----
  const description = String(pkg.description || "");
  assert.ok(
    cjkCount(description) >= 8,
    `description 应以中文为主（至少 8 个汉字），实际 ${cjkCount(description)}`,
  );
  assert.ok(description.length <= 90, `description 应精简（≤ 90 字符），实际 ${description.length}`);
  for (const needle of ["供应商", "检测", "可用"]) {
    assert.ok(description.includes(needle), `description 应提到「${needle}」`);
  }
  assert.ok(
    !description.includes("automatic fallback") && !description.includes("Responses / Messages"),
    "description 不应再是长英文段落（不应出现 automatic fallback / Responses / Messages）",
  );
  assert.ok(!hasLongEnglishRun(description), `description 不应含长英文句子：${description}`);

  // ---- magpie.summary：中文短、英文不过长 ----
  const summary = pkg.magpie && pkg.magpie.summary ? pkg.magpie.summary : {};
  const summaryZh = String(summary.zh || "");
  const summaryEn = String(summary.en || "");
  assert.ok(summaryZh.length <= 120, `magpie.summary.zh 应精简（≤ 120 字符），实际 ${summaryZh.length}`);
  assert.ok(cjkCount(summaryZh) >= 20, `magpie.summary.zh 应以中文为主，实际 ${cjkCount(summaryZh)} 个汉字`);
  assert.ok(summaryEn.length <= 260, `magpie.summary.en 不应过长（≤ 260 字符），实际 ${summaryEn.length}`);

  // 取「从标题到下一个 ## 之前」的整节文本
  const sectionOf = (text, heading) => {
    const start = text.indexOf(heading);
    assert.notEqual(start, -1, `缺少章节「${heading}」`);
    const next = text.indexOf("\n## ", start + 1);
    return next === -1 ? text.slice(start) : text.slice(start, next);
  };

  // ---- README.md 的「项目简介」整节：缩短但保留事实 ----
  const introZh = sectionOf(zh, "## 项目简介");
  assert.ok(introZh.length <= 420, `README.md「项目简介」应精简（≤ 420 字符），实际 ${introZh.length}`);
  for (const needle of ["max_tokens: 16", "Responses", "Embeddings", "baseAPI", "127.0.0.1", "部分可用"]) {
    assert.ok(introZh.includes(needle), `README.md「项目简介」缺少事实「${needle}」`);
  }

  // ---- README.en.md 的 Overview 整节：缩短但保留事实 ----
  const introEn = sectionOf(en, "## Overview");
  assert.ok(introEn.length <= 1000, `README.en.md「Overview」应精简（≤ 1000 字符），实际 ${introEn.length}`);
  for (const needle of ["max_tokens: 16", "baseAPI", "127.0.0.1", "partial"]) {
    assert.ok(introEn.includes(needle), `README.en.md「Overview」缺少事实「${needle}」`);
  }

  // ---- 版本与 CHANGELOG：首段是 0.1.2（截图刷新），0.1.1 段仍记录介绍精简，0.1.0 历史段仍在 ----
  assert.equal(pkg.version, "0.1.2", "package.json 版本号应为 0.1.2");
  assert.match(changelog, /^## \[0\.1\.2\] - 2026-12-18$/m, "CHANGELOG 首段应为 ## [0.1.2] - 2026-12-18");
  // 0.1.2 段记录本次截图刷新（docs/history.svg 随 npm 包发布）
  const topStart = changelog.indexOf("## [0.1.2]");
  const topNext = changelog.indexOf("## [", topStart + 1);
  const top = changelog.slice(topStart, topNext === -1 ? undefined : topNext);
  for (const needle of ["Refreshed check-records illustration", "docs/history.svg", "README", "npm"]) {
    assert.ok(top.includes(needle), `CHANGELOG 0.1.2 段应记录「${needle}」`);
  }
  // 0.1.1 段（不再是首段）仍记录介绍精简：description / summary / README 简介
  const latestStart = changelog.indexOf("## [0.1.1]");
  const latestNext = changelog.indexOf("## [", latestStart + 1);
  const latest = changelog.slice(latestStart, latestNext === -1 ? undefined : latestNext);
  for (const needle of ["Shorter plugin introduction", "description", "summary", "README"]) {
    assert.ok(latest.includes(needle), `CHANGELOG 0.1.1 段应记录「${needle}」`);
  }
  const oldStart = changelog.indexOf("## [0.1.0]");
  assert.notEqual(oldStart, -1, "CHANGELOG 应保留 0.1.0 历史段");
  assert.ok(changelog.indexOf("## [0.1.1]") < oldStart, "0.1.1 段应在 0.1.0 段之上");
  assert.ok(changelog.indexOf("## [0.1.2]") < changelog.indexOf("## [0.1.1]"), "0.1.2 段应在 0.1.1 段之上");
  assert.equal((changelog.match(/^## \[/gm) || []).length, 3, "CHANGELOG 应有 3 个版本段（0.1.2 / 0.1.1 / 0.1.0）");
});
