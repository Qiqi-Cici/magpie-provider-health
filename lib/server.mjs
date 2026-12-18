// 供应商体检：宿主内的本地服务。
// 读 magpie 的 providers.json + 网关 /v1/models，经网关对每个启用的供应商发最小请求，给出可用性结论。
// 默认逐个检测供应商里「所选的模型」（即网关 /v1/models 里对 agent 可见的模型），也保留每供应商只测 1 个代表模型的快速模式。
// 单模型超时可调（插件选项 timeoutMs / 页面下拉 / POST /api/check 的 timeoutMs）、可按供应商指定模型检测（models，
// 可配 providerScope = all / enabled 决定模型来源范围），并加固对 magpie 多版本配置形态
// （providers.json 多种结构、baseAPI 别名、/v1/models 格式异常）的兼容。
// 检测进行中会把状态写成 provider-health-current.json 快照，宿主重启后由下一次启动收尾成一条「已中断」历史记录。
// 页面上的检测设置（供应商勾选、已选模型、模型来源范围、检测粒度、单模型超时）由 GET / PUT /api/settings 读写，
// 持久化到同目录的 provider-health-settings.json，页面自动保存、刷新后自动恢复，也可一键恢复默认。
import http from "node:http";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import os from "node:os";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const APP_DIR = join(ROOT, "app");
const DEFAULT_PORT = 3498;
// 探测并发：逐个检测所选模型时待测模型会成倍增加，所以按「(供应商, 模型)」任务池并发 8。
const CONCURRENCY = 8;
// 单个模型单次协议尝试的超时（毫秒）：可由插件选项 timeoutMs、页面下拉或 POST /api/check 的 timeoutMs 覆盖。
const DEFAULT_TIMEOUT_MS = 30000;
const MIN_TIMEOUT_MS = 1000;
const MAX_TIMEOUT_MS = 300000;
const MODELS_TIMEOUT_MS = 8000;
const MAX_BODY_BYTES = 64 * 1024;
const HISTORY_FILE = "provider-health-history.json";
const HISTORY_LIMIT = 50;
const HISTORY_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
// 进行中检测的快照文件：检测开始后原子写入，正常结束时删除，宿主重启后据此收尾成「已中断」记录。
const CURRENT_FILE = "provider-health-current.json";
// 进行中快照的节流间隔（毫秒）：模型完成时只打标记，最多这么久原子写一次。
const SNAPSHOT_INTERVAL_MS = 800;
// 检测设置的持久化文件：页面上的供应商勾选、已选模型、模型来源范围、检测粒度与单模型超时。
const SETTINGS_FILE = "provider-health-settings.json";
// 检测设置的默认值（规范形）：providers: null = 全部供应商默认选中；timeoutMs: null = 跟随服务默认超时。
const DEFAULT_SETTINGS = {
  providers: null,
  models: [],
  modelScope: "all",
  mode: "selected",
  timeoutMs: null,
};
// 设置字段上限：与 parseSettingsBody 的校验口径保持一致。
const SETTINGS_MAX_PROVIDERS = 1000;
const SETTINGS_MAX_PROVIDER_LEN = 200;
const SETTINGS_MAX_MODELS = 2000;
const SETTINGS_MAX_MODEL_LEN = 400;
// 被中断的检测：error 与未完成模型 / 供应商的 detail 文案。
const INTERRUPTED_ERROR = "检测在完成前被中断（插件宿主重启或服务停止），以下为中断前已得到的结果";
const INTERRUPTED_DETAIL = "检测在完成前被中断，未完成";

const LABELS = {
  ok: "可用",
  // 一个供应商里有部分模型可用、部分不可用时的汇总状态。
  partial: "部分可用",
  auth: "密钥 / 登录失效",
  quota: "余额 / 额度不足",
  rate: "限流",
  region: "地区受限",
  risk: "账号受限",
  model: "模型不可用",
  upstream: "上游故障",
  bad: "请求被拒",
  timeout: "超时",
  network: "无法连接",
  empty: "空响应",
  nomodel: "无可用模型",
  nontext: "仅非文本模型",
  skipped: "已停用",
  pending: "检测中",
  // 检测进行到一半时插件宿主重启 / 服务被停止，没来得及测完的模型与供应商落到这个状态。
  interrupted: "已中断",
};

const STATIC = {
  "/": { file: "index.html", type: "text/html; charset=utf-8" },
  "/index.html": { file: "index.html", type: "text/html; charset=utf-8" },
  "/app.js": { file: "app.js", type: "text/javascript; charset=utf-8" },
  "/style.css": { file: "style.css", type: "text/css; charset=utf-8" },
};

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

// 超时值解析：只接受 [1000, 300000] 之间的整数（毫秒），其余一律返回 null。
function parseTimeout(value) {
  if (!Number.isInteger(value)) return null;
  if (value < MIN_TIMEOUT_MS || value > MAX_TIMEOUT_MS) return null;
  return value;
}

function clip(text, max = 180) {
  const value = String(text ?? "").replace(/\s+/g, " ").trim();
  return value.length > max ? value.slice(0, max - 1) + "…" : value;
}

function errMessage(err) {
  if (err == null) return "";
  if (typeof err === "string") return err;
  if (typeof err === "object") {
    if (typeof err.message === "string" && err.message) return err.message;
    if (typeof err.code === "string" && err.code) return err.code;
    try {
      return JSON.stringify(err);
    } catch {
      return String(err);
    }
  }
  return String(err);
}

function gatewayBase(configDir) {
  let addr = String(process.env.MAGPIE_ADDR || "").trim();
  if (!addr) {
    const g = readJson(join(configDir, "gateway.json"));
    if (g && typeof g.addr === "string") addr = g.addr.trim();
  }
  if (!addr) addr = "127.0.0.1:3425";
  if (!/^https?:\/\//.test(addr)) addr = "http://" + addr;
  return addr.replace(/\/+$/, "");
}

// magpie 版本号：读配置目录下 gateway.json 的 version 字段（老版本没有该字段时返回空串）。
function gatewayVersion(configDir) {
  const g = readJson(join(configDir, "gateway.json"));
  const value = g && typeof g.version === "string" ? g.version.trim() : "";
  return value;
}

// providers.json 的顺序就是 magpie 界面里的顺序；名字优先取 providers.json，插件供应商用 plugin-providers.json 的名字。
// baseAPI 只在服务端内部用于决定协议优先级，不会出现在 /api/providers 的响应里。
// 兼容多种配置形态：
// - providers.json：数组 / { providers: [...] } / 对象映射 { "<id>": { name, off, baseAPI, ... } }
// - plugin-providers.json：数组 / 对象映射
// 非法项（不是对象、没有可用 id）直接跳过，不让整份配置失效。
function providerEntries(raw) {
  if (Array.isArray(raw)) return raw.map((item) => ({ item, key: "" }));
  if (raw && typeof raw === "object") {
    if (Array.isArray(raw.providers)) return raw.providers.map((item) => ({ item, key: "" }));
    return Object.entries(raw).map(([key, item]) => ({ item, key }));
  }
  return [];
}

function loadProviders(configDir) {
  const pj = readJson(join(configDir, "providers.json"));
  const raw = providerEntries(pj);
  const pp = readJson(join(configDir, "plugin-providers.json"));
  const pluginNames = new Map();
  for (const { item: e, key } of providerEntries(pp)) {
    if (!e || typeof e !== "object") continue;
    const id = typeof e.id === "string" && e.id ? e.id : key;
    if (id && typeof e.name === "string" && e.name.trim()) pluginNames.set(id, e.name.trim());
  }
  const out = [];
  for (const { item: p, key } of raw) {
    if (!p || typeof p !== "object") continue;
    const id = typeof p.id === "string" && p.id ? p.id : key;
    if (!id) continue;
    const name = (typeof p.name === "string" && p.name.trim()) || pluginNames.get(id) || id;
    out.push({
      id,
      name,
      off: !!p.off,
      baseAPI: normalizeBaseAPI(p.baseAPI ?? p.baseApi ?? p.base_api),
    });
  }
  return out;
}

// baseAPI 的别名归一：不同 magpie 版本 / 不同插件写出来的取值不一样，这里统一成 4 个内部取值；
// 空值与未知取值返回空串（= 无协议偏好，仍从 chat 开始）。
const BASEAPI_ALIASES = new Map([
  ["chat", "chat"],
  ["openai", "chat"],
  ["openai-compatible", "chat"],
  ["openai_compatible", "chat"],
  ["responses", "responses"],
  ["openai-responses", "responses"],
  ["response", "responses"],
  ["anthropic", "messages"],
  ["claude", "messages"],
  ["messages", "messages"],
  ["gemini", "gemini"],
  ["google", "gemini"],
]);

function normalizeBaseAPI(value) {
  const key = String(value ?? "").trim().toLowerCase();
  if (!key) return "";
  return BASEAPI_ALIASES.get(key) || "";
}


// ---- 检测历史 ----
// 每条历史是一份只含状态、模型、协议、延迟与报错摘要的快照，不包含任何密钥。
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
  // 被中断的检测：没测完就算异常，汇总里计入 bad（「仅异常」筛选与异常徽标都能看到它）。
  "interrupted",
]);
const IDLE_STATUS = new Set(["skipped", "nomodel", "nontext"]);

// 统计口径与前端保持一致：可用 / 部分可用 / 异常 / 停用、无模型或仅非文本模型。
function summarizeResults(results) {
  const summary = { ok: 0, partial: 0, bad: 0, idle: 0 };
  for (const r of Array.isArray(results) ? results : []) {
    const status = String(r?.status || "");
    if (status === "ok") summary.ok++;
    else if (status === "partial") summary.partial++;
    else if (BAD_STATUS.has(status)) summary.bad++;
    else if (IDLE_STATUS.has(status)) summary.idle++;
  }
  return summary;
}

// 单次协议尝试的轨迹：只留协议、状态、HTTP 码、延迟与报错摘要，便于回看回退过程。
function normalizeAttempt(raw) {
  const a = raw && typeof raw === "object" ? raw : {};
  return {
    protocol: String(a.protocol ?? ""),
    status: String(a.status ?? ""),
    httpStatus: Number.isFinite(a.httpStatus) ? a.httpStatus : null,
    latencyMs: Number.isFinite(a.latencyMs) ? a.latencyMs : null,
    detail: String(a.detail ?? ""),
  };
}

// 单个模型的结果（供应商结果里的 models[] 元素）：字段与原单条结果一致，只是不含嵌套的 models。
function normalizeModel(raw) {
  const m = raw && typeof raw === "object" ? raw : {};
  return {
    model: String(m.model ?? ""),
    protocol: String(m.protocol ?? ""),
    status: String(m.status ?? ""),
    label: String(m.label ?? ""),
    latencyMs: Number.isFinite(m.latencyMs) ? m.latencyMs : null,
    httpStatus: Number.isFinite(m.httpStatus) ? m.httpStatus : null,
    detail: String(m.detail ?? ""),
    attempts: Array.isArray(m.attempts) ? m.attempts.map(normalizeAttempt) : [],
    at: String(m.at ?? ""),
  };
}

function normalizeResult(raw) {
  const r = raw && typeof raw === "object" ? raw : {};
  const status = String(r.status ?? "");
  const models = Array.isArray(r.models) ? r.models.map(normalizeModel) : [];
  // 早期记录没有 models[]：models 记为空数组，okModels 退回按供应商状态判断。
  const okModels = Number.isFinite(r.okModels)
    ? r.okModels
    : models.length
      ? models.filter((m) => m.status === "ok").length
      : status === "ok"
        ? 1
        : 0;
  const totalModels = Number.isFinite(r.totalModels) ? r.totalModels : models.length;
  return {
    id: String(r.id ?? ""),
    name: String(r.name ?? ""),
    status,
    label: String(r.label ?? ""),
    model: String(r.model ?? ""),
    protocol: String(r.protocol ?? ""),
    latencyMs: Number.isFinite(r.latencyMs) ? r.latencyMs : null,
    httpStatus: Number.isFinite(r.httpStatus) ? r.httpStatus : null,
    detail: String(r.detail ?? ""),
    attempts: Array.isArray(r.attempts) ? r.attempts.map(normalizeAttempt) : [],
    at: String(r.at ?? ""),
    okModels,
    totalModels,
    models,
  };
}

// 模型来源范围：all = 不限供应商；enabled = 只检测启用的供应商。
// 只有按模型过滤（modelFilter 非空）的检测才有意义，其余一律记为 null。
function normalizeProviderScope(value, hasModelFilter) {
  if (!hasModelFilter) return null;
  return value === "all" || value === "enabled" ? value : null;
}

// 把一条历史规整成固定形状；id 不合法的记录直接丢弃。
function normalizeRecord(raw) {
  if (!raw || typeof raw !== "object") return null;
  const id = typeof raw.id === "string" && HISTORY_ID_RE.test(raw.id) ? raw.id : "";
  if (!id) return null;
  const results = (Array.isArray(raw.results) ? raw.results : []).map(normalizeResult);
  const scope = raw.scope === "selected" ? "selected" : "all";
  const selected =
    scope === "selected" ? (Array.isArray(raw.selected) ? raw.selected : []).filter((v) => typeof v === "string") : null;
  // 指定模型检测记录的是实际探测的模型键（"provider/model"）；旧记录没有该字段 → null。
  const modelFilter = Array.isArray(raw.modelFilter)
    ? raw.modelFilter.filter((v) => typeof v === "string")
    : null;
  const hasModelFilter = Array.isArray(modelFilter) && modelFilter.length > 0;
  return {
    id,
    startedAt: typeof raw.startedAt === "string" ? raw.startedAt : "",
    finishedAt: typeof raw.finishedAt === "string" ? raw.finishedAt : "",
    gateway: typeof raw.gateway === "string" ? raw.gateway : "",
    error: typeof raw.error === "string" ? raw.error : "",
    scope,
    selected,
    // 旧记录没有 mode：旧版的行为就是每供应商 1 个代表模型。
    mode: raw.mode === "selected" ? "selected" : "representative",
    // 本次运行实际使用的单模型超时（毫秒）；旧记录没有该字段 → null。
    timeoutMs: parseTimeout(raw.timeoutMs),
    modelFilter,
    // 自定义模型检测的模型来源范围（all / enabled）；旧记录与不按模型过滤的记录 → null。
    providerScope: normalizeProviderScope(raw.providerScope, hasModelFilter),
    total: results.length,
    summary: summarizeResults(results),
    results,
  };
}

function newHistoryId() {
  return Date.now().toString(36) + "-" + randomBytes(4).toString("hex");
}

// 把当前 state 固化成一条历史记录。id 可由调用方传入（检测进行中的快照与最终写进历史的记录共用同一个 id，
// 这样宿主重启恢复出来的「已中断」记录不会与正常结束的记录重复）。
function buildRecord(state, selected, id) {
  const results = (Array.isArray(state.results) ? state.results : []).map(normalizeResult);
  const picked = Array.isArray(selected) && selected.length ? [...selected] : null;
  const modelFilter =
    Array.isArray(state.modelFilter) && state.modelFilter.length ? state.modelFilter.filter((v) => typeof v === "string") : null;
  const hasModelFilter = Array.isArray(modelFilter) && modelFilter.length > 0;
  return {
    id: typeof id === "string" && HISTORY_ID_RE.test(id) ? id : newHistoryId(),
    startedAt: state.startedAt || "",
    finishedAt: state.finishedAt || "",
    gateway: state.gateway || "",
    error: state.error || "",
    scope: picked ? "selected" : "all",
    selected: picked,
    mode: state.mode === "selected" ? "selected" : "representative",
    timeoutMs: parseTimeout(state.timeoutMs),
    modelFilter,
    providerScope: normalizeProviderScope(state.providerScope, hasModelFilter),
    total: results.length,
    summary: summarizeResults(results),
    results,
  };
}

// 列表接口只给摘要，不带 results（避免几十条历史把响应撑大）。
function toHistorySummary(record) {
  const modelFilter = Array.isArray(record.modelFilter) ? record.modelFilter : null;
  return {
    id: record.id,
    startedAt: record.startedAt,
    finishedAt: record.finishedAt,
    gateway: record.gateway,
    error: record.error,
    scope: record.scope,
    selected: record.selected,
    mode: record.mode === "selected" ? "selected" : "representative",
    timeoutMs: parseTimeout(record.timeoutMs),
    modelFilter,
    providerScope: normalizeProviderScope(record.providerScope, Array.isArray(modelFilter) && modelFilter.length > 0),
    total: record.total,
    summary: record.summary,
  };
}

function readHistoryFile(file) {
  let raw;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    // 文件不存在或不是合法 JSON：按空历史处理，不抛错。
    return [];
  }
  // 格式不对（不是 { version, records }）时同样按空历史处理。
  if (!raw || typeof raw !== "object" || !Array.isArray(raw.records)) return [];
  const records = [];
  for (const item of raw.records) {
    const record = normalizeRecord(item);
    if (record) records.push(record);
    if (records.length >= HISTORY_LIMIT) break;
  }
  return records;
}

// 每个服务实例各持有一份历史（不要用模块级全局），这样多实例 / 多 configDir 互不干扰。
function createHistoryStore(configDir, log) {
  const file = join(configDir, HISTORY_FILE);
  let records = readHistoryFile(file);

  // 原子写：先写 *.tmp 再 rename，避免中途出错留下半截 JSON。写盘失败只记日志，不影响内存里的历史。
  const persist = () => {
    try {
      const tmp = file + ".tmp";
      writeFileSync(tmp, JSON.stringify({ version: 1, records }, null, 2), "utf8");
      renameSync(tmp, file);
    } catch (e) {
      log("error", `history write failed: ${errMessage(e)}`);
    }
  };

  return {
    items: () => records,
    get: (id) => records.find((r) => r.id === id) || null,
    add(record) {
      // 新的在前，最多保留 HISTORY_LIMIT 条，超出丢弃最旧的。
      records = [record, ...records.filter((r) => r.id !== record.id)].slice(0, HISTORY_LIMIT);
      persist();
    },
    remove(id) {
      const before = records.length;
      records = records.filter((r) => r.id !== id);
      if (records.length === before) return false;
      persist();
      return true;
    },
    // 批量删除：一次落盘，返回真正被删掉的 id（按历史原顺序），没命中时不写盘。
    removeMany(ids) {
      const wanted = new Set(Array.isArray(ids) ? ids : []);
      if (!wanted.size) return [];
      const removed = records.filter((r) => wanted.has(r.id)).map((r) => r.id);
      if (!removed.length) return [];
      records = records.filter((r) => !wanted.has(r.id));
      persist();
      return removed;
    },
    clear() {
      const removed = records.length;
      records = [];
      persist();
      return removed;
    },
  };
}

// ---- 进行中检测的快照 ----
// 检测可能持续几分钟（几十个供应商 × 几十个模型）。期间插件宿主被 magpie 重启、服务被停止，
// 内存里的这次检测就会连同「还没来得及写进历史的结果」一起消失：检测记录里看不到这次检测，页面上也没有任何提示。
// 所以检测进行中把当前 state 序列化成一条「进行中的记录」原子写到 configDir/provider-health-current.json，
// 下一次启动绑定端口成功后把它收尾成一条「已中断」（interrupted）的历史记录；正常结束时这个文件会被删除。
function snapshotFile(configDir) {
  return join(configDir, CURRENT_FILE);
}

function removeSnapshot(file, log) {
  try {
    unlinkSync(file);
  } catch (e) {
    if (e?.code !== "ENOENT") log("error", `snapshot remove failed: ${errMessage(e)}`);
  }
}

// 把快照里还没测完的模型 / 供应商改成 interrupted（"已中断"），多模型供应商重新汇总。
// rollupProvider 把 interrupted 当成非 ok：有 ok 有非 ok → partial；全非 ok → 取第一个模型的状态（可能是 interrupted）。
function markInterrupted(record) {
  const results = Array.isArray(record.results) ? record.results : [];
  for (const r of results) {
    const models = Array.isArray(r.models) ? r.models : [];
    for (const m of models) {
      if (m.status !== "pending") continue;
      m.status = "interrupted";
      m.label = LABELS.interrupted;
      m.detail = INTERRUPTED_DETAIL;
    }
    if (models.length) {
      rollupProvider(r);
    } else if (r.status === "pending") {
      r.status = "interrupted";
      r.label = LABELS.interrupted;
      r.detail = INTERRUPTED_DETAIL;
    }
  }
  return record;
}

// 启动恢复：把上一任宿主留下的进行中快照收尾成一条「已中断」历史记录（新的在前，仍受 50 条上限约束），
// 无论快照是否可用都会删除它，避免每次启动重复记录。
// 返回恢复出来的记录（没有快照 / 快照不可用 / 没有任何结果时为 null）。
function recoverInterrupted(configDir, history, log) {
  const logger = typeof log === "function" ? log : () => {};
  const file = snapshotFile(configDir);
  let raw;
  try {
    raw = readFileSync(file, "utf8");
  } catch {
    return null; // 没有快照：正常启动
  }
  const drop = () => removeSnapshot(file, logger);
  let parsed = null;
  try {
    parsed = JSON.parse(raw);
  } catch {
    parsed = null;
  }
  const body = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  // 兼容两种写法：{ version: 1, record: {...} } 或直接存 record 对象。
  const rawRecord = body ? (body.record && typeof body.record === "object" ? body.record : body) : null;
  if (!rawRecord) {
    drop();
    return null;
  }
  const record = normalizeRecord(rawRecord);
  if (!record) {
    drop();
    return null;
  }
  // 还没有任何结果（模型列表都没读到）：不值得记一条历史，直接清掉快照。
  if (!record.results.length) {
    drop();
    return null;
  }
  markInterrupted(record);
  // finishedAt 取恢复时刻：这是这条记录被收尾的时间，startedAt 仍是原来的开始时间。
  record.finishedAt = new Date().toISOString();
  record.error = record.error ? record.error + "；" + INTERRUPTED_ERROR : INTERRUPTED_ERROR;
  record.summary = summarizeResults(record.results);
  record.total = record.results.length;
  try {
    if (history && typeof history.add === "function") history.add(record);
    drop();
  } catch (e) {
    // 写历史失败：保留快照，下次启动再试。
    logger("error", `snapshot recovery failed: ${errMessage(e)}`);
  }
  return record;
}

// 读取请求体，超过上限时以 code=TOO_LARGE 拒绝。
function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let overflow = false;
    req.on("data", (chunk) => {
      if (overflow) return;
      size += chunk.length;
      if (size > limit) {
        overflow = true;
        chunks.length = 0;
        const err = new Error("payload too large");
        err.code = "TOO_LARGE";
        reject(err);
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (!overflow) resolve(Buffer.concat(chunks).toString("utf8"));
    });
    req.on("error", (e) => {
      if (!overflow) reject(e);
    });
  });
}

// 检测粒度：selected = 逐个检测所选模型；representative = 每供应商只测 1 个代表模型。
const MODES = new Set(["selected", "representative"]);

// 解析 POST /api/check 的请求体：
// 返回 { ok, providers, mode, timeoutMs, providerScope, models } 或 { ok:false, error, message }。
// providers 为 null 表示全量检测；mode 缺省 / null 时用 "representative"（与旧版行为一致）；
// timeoutMs 缺省 / null 表示用服务默认超时；providerScope 缺省 / null 表示不按模型来源范围过滤（用 providers 子集或全部）；
// models 缺省 / null 表示不按模型过滤（旧版行为）。
// 校验顺序固定：mode → timeoutMs → providerScope → providers → models。
function parseCheckBody(raw) {
  const text = String(raw || "").trim();
  if (!text) {
    return { ok: true, providers: null, mode: "representative", timeoutMs: null, providerScope: null, models: null };
  }
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    return { ok: false, error: "bad_request", message: "请求体不是合法的 JSON" };
  }
  if (body === null) {
    return { ok: true, providers: null, mode: "representative", timeoutMs: null, providerScope: null, models: null };
  }
  if (typeof body !== "object" || Array.isArray(body)) {
    return { ok: false, error: "bad_request", message: "请求体必须是一个 JSON 对象" };
  }
  const rawMode = body.mode;
  if (rawMode !== undefined && rawMode !== null && !MODES.has(rawMode)) {
    return { ok: false, error: "bad_request", message: "mode 只能是 selected 或 representative" };
  }
  const mode = rawMode === "selected" ? "selected" : "representative";

  // 超时：必须是 1000–300000 之间的整数（毫秒）；缺省 / null 时用服务默认。
  const rawTimeout = body.timeoutMs;
  let timeoutMs = null;
  if (rawTimeout !== undefined && rawTimeout !== null) {
    const value = parseTimeout(rawTimeout);
    if (value === null) {
      return { ok: false, error: "bad_request", message: "timeoutMs 需为 1000–300000 之间的整数（毫秒）" };
    }
    timeoutMs = value;
  }

  // 模型来源范围：只能 "all"（不限供应商）或 "enabled"（启用的供应商）；缺省 / null 表示不启用该语义。
  const rawScope = body.providerScope;
  let providerScope = null;
  if (rawScope !== undefined && rawScope !== null) {
    if (rawScope !== "all" && rawScope !== "enabled") {
      return { ok: false, error: "bad_request", message: "providerScope 只能是 all 或 enabled" };
    }
    providerScope = rawScope;
  }

  const providerValue = body.providers;
  if (providerValue !== undefined && providerValue !== null) {
    if (!Array.isArray(providerValue)) {
      return { ok: false, error: "bad_request", message: "providers 必须是字符串数组" };
    }
    if (!providerValue.length) {
      return { ok: false, error: "empty_selection", message: "请至少选择一个供应商" };
    }
    if (providerValue.some((id) => typeof id !== "string")) {
      return { ok: false, error: "bad_request", message: "providers 里的每一项都必须是字符串" };
    }
  }

  // 指定模型：完整键 "provider/model" 的字符串数组；空数组单独给 empty_selection。
  const modelValue = body.models;
  let models = null;
  if (modelValue !== undefined && modelValue !== null) {
    if (!Array.isArray(modelValue)) {
      return { ok: false, error: "bad_request", message: "models 必须是字符串数组" };
    }
    if (!modelValue.length) {
      return { ok: false, error: "empty_selection", message: "请至少选择一个模型" };
    }
    if (modelValue.some((key) => typeof key !== "string")) {
      return { ok: false, error: "bad_request", message: "models 里的每一项都必须是字符串" };
    }
    models = modelValue;
  }

  return {
    ok: true,
    providers: providerValue === undefined || providerValue === null ? null : providerValue,
    mode,
    timeoutMs,
    providerScope,
    models,
  };
}

// 解析 POST /api/history/delete 的请求体：{ ids: string[] }。
function parseDeleteBody(raw) {
  const text = String(raw || "").trim();
  if (!text) return { ok: false, error: "bad_request", message: "请求体不能为空，需要 { ids: [...] }" };
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    return { ok: false, error: "bad_request", message: "请求体不是合法的 JSON" };
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { ok: false, error: "bad_request", message: "请求体必须是一个 JSON 对象" };
  }
  const ids = body.ids;
  if (!Array.isArray(ids)) {
    return { ok: false, error: "bad_request", message: "ids 必须是字符串数组" };
  }
  if (!ids.length) {
    return { ok: false, error: "bad_request", message: "ids 不能是空数组" };
  }
  if (ids.some((id) => typeof id !== "string")) {
    return { ok: false, error: "bad_request", message: "ids 里的每一项都必须是字符串" };
  }
  return { ok: true, ids };
}

function safeHistoryId(raw) {
  let id = String(raw || "");
  try {
    id = decodeURIComponent(id);
  } catch {
    return "";
  }
  return HISTORY_ID_RE.test(id) ? id : "";
}

// ---- 检测设置的持久化 ----
// 规范形：{ providers: null | string[], models: string[], modelScope: "all" | "enabled",
//           mode: "selected" | "representative", timeoutMs: null | number }
// 容错规整：文件缺失 / 损坏 / 字段非法时逐字段回落到默认值（绝不抛错）。
function normalizeSettings(raw) {
  const src = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};

  let providers = null;
  if (Array.isArray(src.providers)) {
    const seen = new Set();
    const list = [];
    for (const item of src.providers) {
      if (typeof item !== "string") continue;
      const value = item.trim().slice(0, SETTINGS_MAX_PROVIDER_LEN);
      if (!value || seen.has(value)) continue;
      seen.add(value);
      list.push(value);
      if (list.length >= SETTINGS_MAX_PROVIDERS) break;
    }
    providers = list;
  }

  const seenModels = new Set();
  const models = [];
  if (Array.isArray(src.models)) {
    for (const item of src.models) {
      if (typeof item !== "string") continue;
      const value = item.trim().slice(0, SETTINGS_MAX_MODEL_LEN);
      if (!value || seenModels.has(value)) continue;
      seenModels.add(value);
      models.push(value);
      if (models.length >= SETTINGS_MAX_MODELS) break;
    }
  }

  return {
    providers,
    models,
    modelScope: src.modelScope === "enabled" ? "enabled" : "all",
    mode: src.mode === "representative" ? "representative" : "selected",
    timeoutMs: parseTimeout(src.timeoutMs) ?? null,
  };
}

// 解析 PUT /api/settings 的请求体：整体替换，缺省字段取默认值；非法字段一律 400（不静默纠正）。
// 返回 { ok: true, settings } 或 { ok: false, error, message }，风格与 parseCheckBody 一致。
function parseSettingsBody(raw) {
  const text = String(raw || "").trim();
  if (!text) {
    return { ok: false, error: "bad_request", message: "请求体不能为空，需要检测设置 JSON 对象" };
  }
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    return { ok: false, error: "bad_request", message: "请求体不是合法的 JSON" };
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { ok: false, error: "bad_request", message: "请求体必须是一个 JSON 对象" };
  }

  // providers：缺省 / null = 全部供应商默认选中；否则必须是字符串数组（非空、单条 ≤200、最多 1000 条）。
  let providers = null;
  if (body.providers !== undefined && body.providers !== null) {
    if (!Array.isArray(body.providers)) {
      return { ok: false, error: "bad_request", message: "providers 必须是字符串数组或 null" };
    }
    if (body.providers.length > SETTINGS_MAX_PROVIDERS) {
      return { ok: false, error: "bad_request", message: "providers 最多 " + SETTINGS_MAX_PROVIDERS + " 条" };
    }
    const seen = new Set();
    const list = [];
    for (const item of body.providers) {
      if (typeof item !== "string") {
        return { ok: false, error: "bad_request", message: "providers 里的每一项都必须是字符串" };
      }
      const value = item.trim();
      if (!value) {
        return { ok: false, error: "bad_request", message: "providers 里不能有空字符串" };
      }
      if (value.length > SETTINGS_MAX_PROVIDER_LEN) {
        return { ok: false, error: "bad_request", message: "providers 的每一项不能超过 200 个字符" };
      }
      if (seen.has(value)) continue;
      seen.add(value);
      list.push(value);
    }
    providers = list;
  }

  // models：缺省 = 空数组；否则必须是字符串数组（非空、单条 ≤400、最多 2000 条）。
  let models = [];
  if (body.models !== undefined) {
    if (!Array.isArray(body.models)) {
      return { ok: false, error: "bad_request", message: "models 必须是字符串数组" };
    }
    if (body.models.length > SETTINGS_MAX_MODELS) {
      return { ok: false, error: "bad_request", message: "models 最多 " + SETTINGS_MAX_MODELS + " 条" };
    }
    const seen = new Set();
    const list = [];
    for (const item of body.models) {
      if (typeof item !== "string") {
        return { ok: false, error: "bad_request", message: "models 里的每一项都必须是字符串" };
      }
      const value = item.trim();
      if (!value) {
        return { ok: false, error: "bad_request", message: "models 里不能有空字符串" };
      }
      if (value.length > SETTINGS_MAX_MODEL_LEN) {
        return { ok: false, error: "bad_request", message: "models 的每一项不能超过 400 个字符" };
      }
      if (seen.has(value)) continue;
      seen.add(value);
      list.push(value);
    }
    models = list;
  }

  // modelScope：缺省 = all；只接受 all / enabled。
  let modelScope = "all";
  if (body.modelScope !== undefined) {
    if (body.modelScope !== "all" && body.modelScope !== "enabled") {
      return { ok: false, error: "bad_request", message: "modelScope 只能是 all 或 enabled" };
    }
    modelScope = body.modelScope;
  }

  // mode：缺省 = selected；只接受 selected / representative。
  let mode = "selected";
  if (body.mode !== undefined) {
    if (body.mode !== "selected" && body.mode !== "representative") {
      return { ok: false, error: "bad_request", message: "mode 只能是 selected 或 representative" };
    }
    mode = body.mode;
  }

  // timeoutMs：缺省 / null = 跟随服务默认超时；否则必须是 1000–300000 之间的整数。
  let timeoutMs = null;
  if (body.timeoutMs !== undefined && body.timeoutMs !== null) {
    const value = parseTimeout(body.timeoutMs);
    if (value === null) {
      return { ok: false, error: "bad_request", message: "timeoutMs 需为 1000–300000 之间的整数（毫秒）" };
    }
    timeoutMs = value;
  }

  return { ok: true, settings: { providers, models, modelScope, mode, timeoutMs } };
}

// 每个 startService 实例各持有一份检测设置（不要用模块级全局），多实例 / 多 configDir 互不干扰。
// 启动时读文件（缺失 / 损坏按默认值），get() 返回 { ...settings, updatedAt }；
// save(settings) 原子写（*.tmp + rename，文件格式 { version: 1, settings, updatedAt }），
// 写盘失败抛错并保持内存不变。
function createSettingsStore(configDir, log) {
  const logger = typeof log === "function" ? log : () => {};
  const file = join(configDir, SETTINGS_FILE);
  let settings = normalizeSettings(DEFAULT_SETTINGS);
  let updatedAt = null;

  try {
    const raw = JSON.parse(readFileSync(file, "utf8"));
    const body = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : null;
    if (body) {
      // 兼容 { version: 1, settings, updatedAt } 与直接存设置对象两种写法。
      const source =
        body.settings && typeof body.settings === "object" && !Array.isArray(body.settings) ? body.settings : body;
      settings = normalizeSettings(source);
      if (typeof body.updatedAt === "string" && body.updatedAt && !Number.isNaN(Date.parse(body.updatedAt))) {
        updatedAt = body.updatedAt;
      }
    }
  } catch (e) {
    // 文件不存在或不是合法 JSON：按默认设置处理，不抛错（文件不存在是正常情况，不记日志）。
    if (e?.code !== "ENOENT") logger("info", `settings load skipped: ${errMessage(e)}`);
  }

  const snapshot = () => ({
    ...settings,
    providers: settings.providers ? [...settings.providers] : null,
    models: [...settings.models],
    updatedAt,
  });

  return {
    get: () => snapshot(),
    save(next) {
      const normalized = normalizeSettings(next);
      const stamp = new Date().toISOString();
      const tmp = file + ".tmp";
      try {
        writeFileSync(tmp, JSON.stringify({ version: 1, settings: normalized, updatedAt: stamp }, null, 2), "utf8");
        renameSync(tmp, file);
      } catch (e) {
        try {
          unlinkSync(tmp);
        } catch {
          // 临时文件可能根本没写出来，忽略清理失败。
        }
        throw e;
      }
      settings = normalized;
      updatedAt = stamp;
      return snapshot();
    },
  };
}

// 网关 /v1/models 给出当前真正对 agent 可见的模型（已停用的供应商不在这里）。
// 响应不是 JSON 对象、或 data 不是数组时抛错：让调用方（runCheck → state.error、/api/providers → 降级）给出明确提示。
const MODELS_BAD_SHAPE = "GET /v1/models 返回格式无法识别（可能 magpie 版本不兼容）";

async function fetchModels(base) {
  const res = await fetch(base + "/v1/models", { signal: AbortSignal.timeout(MODELS_TIMEOUT_MS) });
  if (!res.ok) throw new Error("GET /v1/models 返回 HTTP " + res.status);
  let body;
  try {
    body = await res.json();
  } catch {
    throw new Error(MODELS_BAD_SHAPE);
  }
  if (!body || typeof body !== "object" || Array.isArray(body) || !Array.isArray(body.data)) {
    throw new Error(MODELS_BAD_SHAPE);
  }
  const by = new Map();
  for (const m of body.data) {
    const id = String(m?.id || "");
    const slash = id.indexOf("/");
    if (slash <= 0) continue;
    const pid = id.slice(0, slash);
    if (pid === "group" || pid === "auto") continue;
    const model = id.slice(slash + 1);
    if (!model) continue;
    if (!by.has(pid)) by.set(pid, []);
    const inputs = Array.isArray(m?.modalities?.input) ? m.modalities.input : null;
    by.get(pid).push({
      model,
      reasoning: !!m.reasoning,
      prompt: Number(m?.pricing?.prompt),
      // 模态信息里明确带 text 的才是已知的文本模型；没有模态信息的记为未知。
      text: inputs ? inputs.includes("text") : null,
    });
  }
  return by;
}

// 单个模型的能力分类（给页面选型用）：向量 → "embedding"；非文本 → "nontext"；其余 → "chat"。
// 判定顺序与 targetKindOf 完全一致（先判向量，再判非文本）。
function modelKindOf(model) {
  const kind = targetKindOf(model);
  if (kind === "embedding") return "embedding";
  if (kind === "chat") return "chat";
  return "nontext";
}

// GET /api/providers 的响应体：{ providers: [{ id, name, off, modelCount, models: [{ id, kind }] }], defaultTimeoutMs, magpieVersion }。
// 只暴露 id / name / off / modelCount / models，不泄露任何密钥字段与 baseAPI。
// modelCount 是该供应商在网关里对 agent 可见（即用户在 magpie 里勾选）的模型数量，读不到时为 null。
async function providerListPayload(configDir, defaultTimeoutMs = DEFAULT_TIMEOUT_MS) {
  const providers = loadProviders(configDir);
  let modelsBy = null;
  try {
    modelsBy = await fetchModels(gatewayBase(configDir));
  } catch {
    // 网关暂时读不到模型列表：不影响供应商列表本身，modelCount 给 null、models 给空数组。
    modelsBy = null;
  }
  const list = providers.map((p) => {
    // 读到了模型列表：不在列表里的供应商就是「网关看不到它的模型」，记 0。
    const models = modelsBy ? modelsBy.get(p.id) || [] : null;
    return {
      id: p.id,
      name: p.name,
      off: p.off,
      modelCount: models ? models.length : null,
      models: models ? models.map((m) => ({ id: p.id + "/" + m.model, kind: modelKindOf(m) })) : [],
    };
  });
  return { providers: list, defaultTimeoutMs, magpieVersion: gatewayVersion(configDir) };
}

// 名字一看就不是聊天模型的（生图、视频、语音识别、向量、搜索等），选型时先排除。
const NON_CHAT = /(^|[-_/.])(image|images|imagen|img|dall-?e|flux|seedream|veo|sora|video|tts|asr|whisper|transcribe|speech|audio|embed|embedding|rerank|moderation|ocr|search|fetch|realtime|canvas)([-_/.]|$)/i;

// 向量（embedding）模型的名字特征：bge / m3e / gte / voyage / jina-embed / text-embedding …
// 按词边界匹配，避免误伤普通聊天模型（例如 deepseek 不含任何向量词根）。
const EMBED_RE =
  /(^|[-_/.])(embed|embeddings?|bge|m3e|gte|voyage|jina[-_]?embed|text[-_]embedding)([-_/.0-9]|$)/i;

// 选一个最像聊天、最便宜的模型：优先模态明确为文本的，其次未知模态的，排除已知非文本的；
// 同档里优先非推理模型，再比价格。名字明显不是聊天模型的先排除，全被排除时退回全量。
function pickModel(list) {
  const price = (m) => (Number.isFinite(m.prompt) ? m.prompt : Infinity);
  const chat = list.filter((m) => !NON_CHAT.test(m.model));
  const pool = chat.length ? chat : list;
  const textRank = (m) => (m.text === true ? 0 : m.text === false ? 2 : 1);
  return [...pool].sort(
    (a, b) =>
      textRank(a) - textRank(b) ||
      (a.reasoning ? 1 : 0) - (b.reasoning ? 1 : 0) ||
      price(a) - price(b) ||
      a.model.length - b.model.length ||
      a.model.localeCompare(b.model),
  )[0];
}

// 能力感知选型：先找聊天模型，没有就退到向量模型（只走 embeddings 协议），都没有就认定只有非文本模型。
// 返回 { kind: "chat" | "embedding" | "none", model }。
function pickTarget(list) {
  const all = (Array.isArray(list) ? list : []).filter((m) => m && typeof m.model === "string" && m.model);
  // 向量模型（bge / m3e / gte / voyage …）不是聊天模型，即使名字没被 NON_CHAT 覆盖也不能当聊天模型测。
  const chat = all.filter((m) => !NON_CHAT.test(m.model) && !EMBED_RE.test(m.model));
  if (chat.length) {
    const chosen = pickModel(chat);
    return { kind: "chat", model: chosen ? chosen.model : "" };
  }
  const embed = all.filter((m) => EMBED_RE.test(m.model));
  if (embed.length) {
    const chosen = pickModel(embed);
    return { kind: "embedding", model: chosen ? chosen.model : "" };
  }
  return { kind: "none", model: "" };
}

// ---- 协议优先级（供应商配置的 baseAPI）----
// providers.json 里每个供应商可以配 baseAPI；它决定了这家供应商最可能认哪种协议，探测时把它排到回退链最前面。
// 取值先经 normalizeBaseAPI 归一（见上），没有配置、或配置了我们不认识的取值时不加偏好，仍从 chat 开始。
const BASEAPI_PROTOCOL = {
  chat: "chat",
  responses: "responses",
  messages: "messages",
  gemini: "gemini",
};

// 把 baseAPI 映射成协议 id；未知 / 空值返回空串（= 无偏好）。
function preferredProtocol(baseAPI) {
  return BASEAPI_PROTOCOL[normalizeBaseAPI(baseAPI)] || "";
}

// 按能力与 baseAPI 生成协议回退链：聊天类把 baseAPI 对应的协议排第一，其余按 CHAT_CHAIN 原顺序补齐（去重）；
// 向量模型只走 embeddings。
function chainFor(kind, baseAPI) {
  if (kind === "embedding") return EMBED_CHAIN.slice();
  const preferred = preferredProtocol(baseAPI);
  if (!preferred || !CHAT_CHAIN.includes(preferred)) return CHAT_CHAIN.slice();
  return [preferred, ...CHAT_CHAIN.filter((p) => p !== preferred)];
}

// 单个模型的能力分类：向量模型 → embedding；非文本模型（生图 / 语音 / 视频等）→ null（跳过不探测）；其余 → chat。
// 向量名先判定：`text-embedding-3-small` 同时命中 NON_CHAT 的 embed 词根，但它应该走 embeddings 协议。
function targetKindOf(model) {
  const name = String(model && model.model ? model.model : "");
  if (!name) return null;
  if (EMBED_RE.test(name)) return "embedding";
  if (NON_CHAT.test(name)) return null;
  return "chat";
}

// 快速模式：沿用 pickTarget 只挑 1 个代表模型（聊天优先，其次向量，都没有 → 空数组）。
function representativeTargets(models, baseAPI) {
  const target = pickTarget(models);
  if (target.kind === "none" || !target.model) return [];
  return [{ model: target.model, kind: target.kind, chain: chainFor(target.kind, baseAPI) }];
}

// 逐个检测模式：遍历网关给出的全部所选模型，逐个按能力分类并配上各自的协议链。
// 非文本模型（生图 / 语音等）跳过，避免产生生成费用；返回顺序保持网关返回顺序。
function selectedTargets(models, baseAPI) {
  const out = [];
  for (const m of Array.isArray(models) ? models : []) {
    const kind = targetKindOf(m);
    if (!kind) continue;
    out.push({ model: m.model, kind, chain: chainFor(kind, baseAPI) });
  }
  return out;
}

// ---- 状态分类 ----
const QUOTA_RE =
  /quota|balance|insufficient|credit|billing|payment|余额|额度|欠费|exceeded.*(limit|quota)|usage limit|spending limit|plan.*(expired|limit)|free tier|额度不足|可用额度|账户余额/;
const RATE_RE = /rate.?limit|too many requests|rate_limit|throttl|并发|频率|请求过快|限流|tpm|rpm/;
// 地区限制：中转站 / 官方按 IP 归属地拒绝服务。
const REGION_RE =
  /region|country|territory|location.*(not|unsupported)|unsupported.*(country|region|location)|not available in your|geo.?block|地区|区域|国家\/地区|不支持.*地区/;
// 账号级风控：封禁、冻结、停用、违规。
const RISK_RE = /suspended|banned|deactivated|account.*(disabled|blocked|frozen)|risk control|风控|封禁|冻结|违规|abuse|violation/;
// 鉴权类文案：有些中转站把密钥无效放在 400 甚至 2xx 的响应体里，这里统一认出来。
const AUTH_RE =
  /invalid\s*(api[_\s-]?key|x-api-key)|incorrect api key|unauthorized|authentication|invalid token|token (expired|invalid)|密钥无效|密钥错误|令牌无效|鉴权失败|认证失败/;
// 模型 / 渠道类文案：中文中转站常说「无可用渠道」，必须一起认出来，否则不会触发协议回退。
const MODEL_RE = /model|channel|渠道|无可用|not support|unsupported|does not exist|不存在/;

function classify(httpStatus, message) {
  const m = String(message || "").toLowerCase();
  if (httpStatus === 401) return RISK_RE.test(m) ? "risk" : "auth";
  if (httpStatus === 402) return "quota";
  if (httpStatus === 403) {
    if (RISK_RE.test(m)) return "risk";
    if (REGION_RE.test(m)) return "region";
    if (QUOTA_RE.test(m)) return "quota";
    return "auth";
  }
  if (httpStatus === 451) return REGION_RE.test(m) ? "region" : "bad";
  if (httpStatus === 429) return QUOTA_RE.test(m) ? "quota" : "rate";
  if (httpStatus === 404) return "model";
  if (httpStatus === 408 || httpStatus === 504) return "timeout";
  if (httpStatus >= 500) return "upstream";
  if (httpStatus === 400) {
    if (RISK_RE.test(m)) return "risk";
    if (REGION_RE.test(m)) return "region";
    if (QUOTA_RE.test(m)) return "quota";
    if (RATE_RE.test(m)) return "rate";
    if (AUTH_RE.test(m)) return "auth";
    return MODEL_RE.test(m) ? "model" : "bad";
  }
  return "bad";
}

// ---- 协议定义 ----
// 探测一律经本机 magpie 网关发出：网关会按供应商配置做协议转换、插件登录态和密钥注入，
// 测到的就是 agent 实际会走的路，密钥不经过本插件。
const PROTOCOLS = [
  { id: "chat", name: "Chat" },
  { id: "responses", name: "Responses" },
  { id: "messages", name: "Messages" },
  { id: "gemini", name: "Gemini" },
  { id: "embeddings", name: "Embeddings" },
];
const PROTOCOL_NAMES = new Map(PROTOCOLS.map((p) => [p.id, p.name]));
// 聊天类按此顺序回退；向量模型只走 embeddings。
const CHAT_CHAIN = ["chat", "responses", "messages", "gemini"];
const EMBED_CHAIN = ["embeddings"];
// 只有这些 HTTP 码（加上 status=model）才值得换下一种协议重试。
const FALLBACK_HTTP = new Set([404, 405, 501]);

function protocolName(id) {
  return PROTOCOL_NAMES.get(String(id || "")) || String(id || "");
}

// 每种协议的探测请求：都只要一丁点输出，尽量不产生费用。
function buildProbeRequest(protocol, modelId) {
  switch (protocol) {
    case "chat":
      return {
        path: "/v1/chat/completions",
        headers: {},
        body: { model: modelId, messages: [{ role: "user", content: "ping" }], max_tokens: 16, stream: false },
      };
    case "responses":
      return {
        path: "/v1/responses",
        headers: {},
        body: { model: modelId, input: "ping", max_output_tokens: 16 },
      };
    case "messages":
      return {
        path: "/v1/messages",
        headers: { "anthropic-version": "2023-06-01" },
        body: { model: modelId, max_tokens: 16, messages: [{ role: "user", content: "ping" }] },
      };
    case "gemini":
      return {
        path: `/v1beta/models/${encodeURIComponent(modelId)}:generateContent`,
        headers: {},
        body: { contents: [{ role: "user", parts: [{ text: "ping" }] }], generationConfig: { maxOutputTokens: 16 } },
      };
    case "embeddings":
      return { path: "/v1/embeddings", headers: {}, body: { model: modelId, input: "ping" } };
    default:
      return null;
  }
}

// 200 但没有可用回复时的说明：HTML 说明中转站地址 / 模型配置有误，否则是空回复。
function emptyDetail(raw) {
  return /^\s*</.test(String(raw || ""))
    ? "200 但返回的是网页而不是 API 回复（中转站地址或模型配置可能有误）"
    : "200 但响应中没有回复内容";
}

// 2xx 但响应体里带 error（部分中转站会这样，Anthropic 用 type:"error"）时的归类：
// 把 error.type 一并拼进用于分类的文案，这样 authentication_error / rate_limit_error /
// insufficient_quota 这类类型名也能被认出来；detail 仍然只回原始文案。
function errorBodyStatus(body, msg) {
  const kind = body && body.error && typeof body.error.type === "string" ? body.error.type : "";
  return classify(400, kind ? msg + " " + kind : msg);
}

// 解析 2xx 响应体：按协议判定是 ok / empty / 各种错误分类。
function interpretOk(protocol, body, raw) {
  // 有的中转站 200 也带 error 体（Anthropic 用 type:"error"），按 400 的规则归类更准确。
  if (body && (body.error || body.type === "error")) {
    const msg = errMessage(body.error) || errMessage(body);
    return { status: errorBodyStatus(body, msg), detail: msg };
  }
  if (protocol === "chat") {
    const choice = body?.choices?.[0];
    if (choice) {
      const text = choice.message?.content ?? choice.text ?? "";
      const reasoning = choice.message?.reasoning_content ?? choice.message?.reasoning ?? "";
      return { status: "ok", detail: text || reasoning || "200 OK" };
    }
    if (body && (body.content || body.output || body.candidates)) {
      return { status: "ok", detail: "200 OK" };
    }
    return { status: "empty", detail: emptyDetail(raw) };
  }
  if (protocol === "responses") {
    if (body && body.status === "failed") {
      const msg = errMessage(body.error) || errMessage(body.incomplete_details?.reason) || "responses 状态为 failed";
      return { status: errorBodyStatus(body, msg), detail: msg };
    }
    const direct = typeof body?.output_text === "string" ? body.output_text.trim() : "";
    if (direct) return { status: "ok", detail: direct };
    const texts = [];
    for (const item of Array.isArray(body?.output) ? body.output : []) {
      for (const part of Array.isArray(item?.content) ? item.content : []) {
        if (typeof part?.text === "string" && part.text.trim()) texts.push(part.text.trim());
      }
    }
    if (texts.length) return { status: "ok", detail: texts.join(" ") };
    return { status: "empty", detail: emptyDetail(raw) };
  }
  if (protocol === "messages") {
    const content = Array.isArray(body?.content) ? body.content : [];
    const texts = [];
    for (const part of content) {
      if (typeof part?.text === "string" && part.text.trim()) texts.push(part.text.trim());
      else if (typeof part?.thinking === "string" && part.thinking.trim()) texts.push(part.thinking.trim());
    }
    if (texts.length) return { status: "ok", detail: texts.join(" ") };
    if (content.length && (body?.type === "message" || typeof body?.role === "string")) {
      return { status: "ok", detail: "200 OK" };
    }
    return { status: "empty", detail: emptyDetail(raw) };
  }
  if (protocol === "gemini") {
    const feedback = body?.promptFeedback;
    if (feedback && feedback.blockReason) {
      return { status: "bad", detail: "内容被拦截（" + String(feedback.blockReason) + "）" };
    }
    const candidate = Array.isArray(body?.candidates) ? body.candidates[0] : null;
    const texts = [];
    for (const part of Array.isArray(candidate?.content?.parts) ? candidate.content.parts : []) {
      if (typeof part?.text === "string" && part.text.trim()) texts.push(part.text.trim());
    }
    if (texts.length) return { status: "ok", detail: texts.join(" ") };
    return { status: "empty", detail: candidate ? emptyDetail(raw) : "200 但响应中没有 candidates" };
  }
  if (protocol === "embeddings") {
    const data = Array.isArray(body?.data) ? body.data : [];
    const first = data[0];
    const vector = Array.isArray(first?.embedding) ? first.embedding : null;
    if (vector && vector.length) return { status: "ok", detail: data.length + " 条 embedding" };
    if (first && typeof first.index === "number") return { status: "ok", detail: data.length + " 条 embedding" };
    return { status: "empty", detail: "200 但响应中没有 embedding" };
  }
  return { status: "empty", detail: emptyDetail(raw) };
}

// 429 的 Retry-After 可能是秒数也可能是 HTTP 日期；解析失败就当作没有。
function retryAfterSeconds(headers) {
  if (!headers || typeof headers.get !== "function") return null;
  const raw = headers.get("retry-after");
  if (raw == null) return null;
  const text = String(raw).trim();
  if (!text) return null;
  if (/^\d+$/.test(text)) {
    const n = Number(text);
    return Number.isFinite(n) && n >= 0 && n <= 86400 ? Math.round(n) : null;
  }
  const when = Date.parse(text);
  if (Number.isNaN(when)) return null;
  const diff = Math.round((when - Date.now()) / 1000);
  if (!Number.isFinite(diff) || diff < 0 || diff > 86400) return null;
  return diff;
}

// 单次协议探测。返回 { protocol, status, httpStatus, latencyMs, detail }。
async function probeOnce(base, protocol, modelId, timeoutMs) {
  const spec = buildProbeRequest(protocol, modelId);
  if (!spec) {
    return { protocol, status: "bad", httpStatus: 0, latencyMs: 0, detail: "未知协议：" + String(protocol) };
  }
  const t0 = Date.now();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(base + spec.path, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer magpie", ...spec.headers },
      body: JSON.stringify(spec.body),
      signal: ctrl.signal,
    });
    const raw = await res.text();
    const ms = Date.now() - t0;
    let body = null;
    try {
      body = JSON.parse(raw);
    } catch {
      // 非 JSON 响应，按原文处理。
    }
    if (res.ok) {
      const out = interpretOk(protocol, body, raw);
      return { protocol, status: out.status, httpStatus: res.status, latencyMs: ms, detail: clip(out.detail) };
    }
    const msg = body && body.error ? errMessage(body.error) : raw;
    const status = classify(res.status, msg);
    let detail = clip(msg || "HTTP " + res.status);
    // 429 带 Retry-After 时把建议等待时间补在详情末尾，便于判断要不要立刻重试。
    if (res.status === 429 && (status === "rate" || status === "quota")) {
      const wait = retryAfterSeconds(res.headers);
      if (wait != null) detail = detail + `（建议等待 ${wait}s）`;
    }
    return { protocol, status, httpStatus: res.status, latencyMs: ms, detail };
  } catch (e) {
    const ms = Date.now() - t0;
    if (ctrl.signal.aborted || e?.name === "TimeoutError" || e?.name === "AbortError") {
      return {
        protocol,
        status: "timeout",
        httpStatus: 0,
        latencyMs: ms,
        detail: `超过 ${Math.round(timeoutMs / 1000)} 秒未响应`,
      };
    }
    return {
      protocol,
      status: "network",
      httpStatus: 0,
      latencyMs: ms,
      detail: clip(e?.cause?.code || e?.message || String(e)),
    };
  } finally {
    clearTimeout(timer);
  }
}

// 按协议链探测：只有「协议 / 模型不匹配」才换下一种协议重试（供应商级问题换协议只会多花钱或触发风控）。
// 全部失败时最终结果取第一次尝试（主协议信号最相关），每次尝试都记进 attempts。
async function probe(base, modelId, timeoutMs, options = {}) {
  const chain = Array.isArray(options.chain) && options.chain.length ? options.chain : CHAT_CHAIN;
  const attempts = [];
  for (const protocol of chain) {
    const out = await probeOnce(base, protocol, modelId, timeoutMs);
    attempts.push(out);
    if (out.status === "ok") break;
    if (!(out.status === "model" || FALLBACK_HTTP.has(out.httpStatus))) break;
  }
  const hit = attempts.find((a) => a.status === "ok");
  const first = attempts[0];
  const chosen = hit || first || { protocol: "", status: "bad", httpStatus: 0, latencyMs: 0, detail: "" };
  return {
    status: chosen.status,
    httpStatus: chosen.httpStatus,
    latencyMs: chosen.latencyMs,
    detail: clip(chosen.detail),
    protocol: chosen.protocol,
    attempts: attempts.map((a) => ({
      protocol: a.protocol,
      status: a.status,
      httpStatus: a.httpStatus,
      latencyMs: a.latencyMs,
      detail: clip(a.detail),
    })),
  };
}

function newState() {
  return {
    running: false,
    startedAt: null,
    finishedAt: null,
    total: 0,
    done: 0,
    gateway: "",
    error: "",
    // selected：全量检测时为 null，指定供应商检测时为选中的 id 数组（按 providers.json 顺序）。
    selected: null,
    // mode：本次检测的粒度（"selected" = 逐个检测所选模型；"representative" = 每供应商 1 个代表模型）；尚无检测时为 null。
    mode: null,
    // modelFilter：本次检测指定要测的模型键（"provider/model" 数组）；未指定时为 null。
    modelFilter: null,
    // providerScope：自定义模型检测的模型来源范围（"all" = 不限供应商；"enabled" = 启用的供应商）；其余情况为 null。
    providerScope: null,
    // timeoutMs：本次（或上一次）运行实际使用的单模型超时（毫秒）；尚无检测时为 null。
    timeoutMs: null,
    // magpieVersion：从 gateway.json 读到的 magpie 版本号；旧版本没有该字段时为空串。
    magpieVersion: "",
    // 模型级进度：待探测的 (供应商, 模型) 任务总数与已完成数。
    modelTotal: 0,
    modelDone: 0,
    results: [],
  };
}

// 只有非文本模型时的说明文案（不发请求的原因）。
const NON_TEXT_DETAIL = "网关只有生图 / 语音等非文本模型，未发起请求（避免产生生成费用）";

// 供应商结果的初始形状：字段顺序固定，方便走读与快照对比。
function blankResult(provider, at) {
  return {
    id: provider.id,
    name: provider.name,
    status: "pending",
    label: LABELS.pending,
    model: "",
    protocol: "",
    latencyMs: null,
    httpStatus: null,
    detail: "",
    attempts: [],
    at,
    okModels: 0,
    totalModels: 0,
    models: [],
  };
}

// 还没探测的模型占位（status=pending），探测完成后就地填上结果。
function pendingModel(model, at) {
  return {
    model,
    protocol: "",
    status: "pending",
    label: LABELS.pending,
    latencyMs: null,
    httpStatus: null,
    detail: "",
    attempts: [],
    at,
  };
}

// 可用模型的平均延迟（四舍五入）。
function averageLatency(list) {
  const values = list.map((m) => (Number.isFinite(m.latencyMs) ? m.latencyMs : 0));
  if (!values.length) return null;
  return Math.round(values.reduce((sum, v) => sum + v, 0) / values.length);
}

// 供应商汇总：把 models[] 的结果汇总回供应商行。
// - 单模型（快速模式，或该供应商只选了 1 个可测模型）：供应商行镜像该模型的全部字段，与单模型探测完全一致。
// - 多模型：全部可用 → ok；部分可用 → partial；全部不可用 → 取第一个模型的状态；
//   延迟取可用模型的平均延迟（没有可用模型时取第一个模型的延迟）。
// - 还有模型没测完时供应商保持 pending。
function rollupProvider(r) {
  const models = Array.isArray(r.models) ? r.models : [];
  const total = models.length;
  if (!total) return;
  const pending = models.filter((m) => m.status === "pending");
  const okList = models.filter((m) => m.status === "ok");
  const doneList = models.filter((m) => m.status !== "pending");
  const badList = doneList.filter((m) => m.status !== "ok");
  r.okModels = okList.length;
  r.totalModels = total;
  r.at = models.reduce((latest, m) => (m.at && m.at > latest ? m.at : latest), r.at || "");

  if (total === 1) {
    const m = models[0];
    r.status = m.status;
    r.label = m.label || LABELS[m.status] || m.status;
    r.model = m.model;
    r.protocol = m.protocol;
    r.latencyMs = m.latencyMs;
    r.httpStatus = m.httpStatus;
    r.detail = m.detail;
    r.attempts = Array.isArray(m.attempts) ? m.attempts : [];
    return;
  }

  // 多模型：供应商行不再绑定单个模型 / 协议 / 逐次尝试（明细都在 models[] 里）。
  r.model = "";
  r.protocol = "";
  r.httpStatus = null;
  r.attempts = [];
  r.latencyMs = okList.length ? averageLatency(okList) : (Number.isFinite(models[0].latencyMs) ? models[0].latencyMs : null);

  if (pending.length) {
    r.status = "pending";
    r.label = LABELS.pending;
    r.detail = `已完成 ${doneList.length} / ${total} 个模型`;
    return;
  }
  if (!badList.length) {
    r.status = "ok";
    r.label = LABELS.ok;
    r.detail = clip(`${total} / ${total} 个模型可用`);
    return;
  }
  const firstBad = badList[0];
  const reason = clip(firstBad.detail || firstBad.label || firstBad.status, 120);
  r.detail = clip(`${okList.length} / ${total} 个模型可用；首个异常：${firstBad.model}（${reason}）`);
  if (okList.length) {
    r.status = "partial";
    r.label = LABELS.partial;
    return;
  }
  // 全部不可用：状态与文案取第一个模型的（如 auth / model / upstream …）
  r.status = firstBad.status;
  r.label = firstBad.label || LABELS[firstBad.status] || firstBad.status;
}

async function runCheck(state, configDir, log, options = {}) {
  const base = gatewayBase(configDir);
  const selected = Array.isArray(options.selected) && options.selected.length ? [...options.selected] : null;
  const mode = options.mode === "selected" ? "selected" : "representative";
  const history = options.history || null;
  // 指定模型（"provider/model" 键数组）：非空时只测这些模型，且强制逐个检测。
  const modelFilter =
    Array.isArray(options.modelFilter) && options.modelFilter.length
      ? options.modelFilter.filter((v) => typeof v === "string")
      : null;
  const wantedModels = modelFilter ? new Set(modelFilter) : null;
  // 模型来源范围：只有按模型过滤的检测才有意义，其余一律 null。
  const providerScope = normalizeProviderScope(options.providerScope, !!modelFilter);
  // 本次运行的记录 id 只生成一次：进行中快照与最终写进历史的记录共用它，重启恢复后不会出现两条重复记录。
  const runId = newHistoryId();
  // 服务正在停止（宿主重启 / close()）：停止领新任务、丢弃在途结果、保留快照交给下一个实例收尾。
  const shouldStop = typeof options.shouldStop === "function" ? options.shouldStop : () => false;
  const snapFile = snapshotFile(configDir);
  let snapTimer = null;
  let snapClosed = false;
  // 本次运行的单模型单次协议尝试超时：非法 / 缺省一律回落到服务默认。
  const timeoutMs = parseTimeout(options.timeoutMs) ?? parseTimeout(options.defaultTimeoutMs) ?? DEFAULT_TIMEOUT_MS;
  state.running = true;
  state.error = "";
  state.startedAt = new Date().toISOString();
  state.finishedAt = null;
  state.gateway = base;
  state.selected = selected;
  state.mode = mode;
  state.modelFilter = modelFilter ? [...modelFilter] : null;
  state.providerScope = providerScope;
  state.timeoutMs = timeoutMs;
  state.magpieVersion = gatewayVersion(configDir);
  state.results = [];
  state.done = 0;
  state.total = 0;
  state.modelTotal = 0;
  state.modelDone = 0;

  // 把当前 state 原子写成进行中快照（*.tmp + rename，复用历史 store 的原子写模式）；写失败只记日志，不中断检测。
  const writeSnapshot = () => {
    if (snapClosed) return;
    try {
      const record = buildRecord(state, selected, runId);
      const tmp = snapFile + ".tmp";
      writeFileSync(tmp, JSON.stringify({ version: 1, record }, null, 2), "utf8");
      renameSync(tmp, snapFile);
    } catch (e) {
      log("error", `snapshot write failed: ${errMessage(e)}`);
    }
  };
  // 节流：每个模型完成后只打标记，最多每 SNAPSHOT_INTERVAL_MS 真正写一次盘。
  const scheduleSnapshot = () => {
    if (snapClosed || snapTimer) return;
    snapTimer = setTimeout(() => {
      snapTimer = null;
      writeSnapshot();
    }, SNAPSHOT_INTERVAL_MS);
    snapTimer.unref?.();
  };

  try {
    const all = loadProviders(configDir);
    let modelsBy;
    try {
      modelsBy = await fetchModels(base);
    } catch (e) {
      state.error = `无法读取网关模型列表（${base}）：${clip(errMessage(e), 160)}`;
      return;
    }

    // 子集检测：只保留选中的供应商，顺序仍按 providers.json；全量时就是全部。
    let providers = selected ? all.filter((p) => selected.includes(p.id)) : all;
    // 指定模型时只保留「至少命中 1 个指定模型」的供应商（顺序仍按 providers.json）。
    if (wantedModels) {
      providers = providers.filter((p) =>
        (modelsBy.get(p.id) || []).some((m) => wantedModels.has(p.id + "/" + m.model)),
      );
    }

    const now = new Date().toISOString();
    const results = providers.map((p) => blankResult(p, now));
    state.results = results;
    state.total = results.length;

    // 把 (供应商, 模型) 拍平成一条待探测队列，工作池并发消费。
    const queue = [];
    results.forEach((r, i) => {
      const p = providers[i];
      if (p.off) {
        r.status = "skipped";
        r.label = LABELS.skipped;
        r.detail = "在 Magpie 中已停用";
        return;
      }
      let models = modelsBy.get(p.id) || [];
      if (wantedModels) models = models.filter((m) => wantedModels.has(p.id + "/" + m.model));
      if (!models.length) {
        r.status = "nomodel";
        r.label = LABELS.nomodel;
        r.detail = "网关没有该供应商的可用模型";
        return;
      }
      // 逐个检测所选模型 vs. 每供应商只测 1 个代表模型；指定模型时一律逐个检测（且只测命中的那些）。
      const targets =
        wantedModels || mode === "selected"
          ? selectedTargets(models, p.baseAPI)
          : representativeTargets(models, p.baseAPI);
      if (!targets.length) {
        // 只有生图 / 语音等非文本模型：不发请求，避免产生生成费用。
        r.status = "nontext";
        r.label = LABELS.nontext;
        r.detail = NON_TEXT_DETAIL;
        return;
      }
      r.models = targets.map((t) => pendingModel(t.model, now));
      r.totalModels = r.models.length;
      targets.forEach((t, mi) => {
        queue.push({ index: i, modelIndex: mi, modelId: p.id + "/" + t.model, chain: t.chain });
      });
    });
    // 没有待探测任务的供应商（skipped / nomodel / nontext）立即算完成。
    state.done = results.length - results.filter((r) => r.status === "pending").length;
    state.modelTotal = queue.length;
    state.modelDone = 0;
    // 开始探测前先落一份快照：此刻宿主重启也能恢复出一条「已中断」的记录（含还没测的 pending 模型）。
    writeSnapshot();

    const worker = async () => {
      while (queue.length) {
        if (shouldStop()) return;
        const item = queue.shift();
        const out = await probe(base, item.modelId, timeoutMs, { chain: item.chain });
        // 探测期间服务开始停止：这个结果不再写进 state，留给快照恢复成 interrupted。
        if (shouldStop()) return;
        const r = results[item.index];
        const m = r.models[item.modelIndex];
        m.status = out.status;
        m.label = LABELS[out.status] || out.status;
        m.protocol = out.protocol;
        m.latencyMs = out.latencyMs;
        m.httpStatus = out.httpStatus;
        m.detail = out.detail;
        m.attempts = out.attempts;
        m.at = new Date().toISOString();
        state.modelDone++;
        // 重算所属供应商的汇总；该供应商的全部模型都测完时才算完成。
        const wasPending = r.status === "pending";
        rollupProvider(r);
        if (wasPending && r.status !== "pending") state.done++;
        scheduleSnapshot();
      }
    };
    const size = Math.min(CONCURRENCY, Math.max(queue.length, 1));
    await Promise.all(Array.from({ length: size }, worker));
  } catch (e) {
    state.error = clip(errMessage(e), 200);
    log("error", `check failed: ${errMessage(e)}`);
  } finally {
    state.running = false;
    state.finishedAt = new Date().toISOString();
    snapClosed = true;
    if (snapTimer) {
      clearTimeout(snapTimer);
      snapTimer = null;
    }
    if (shouldStop()) {
      // 服务正在停止：保留快照，交给下一个成功绑定端口的实例收尾成「已中断」记录。
      if (!state.results.length) removeSnapshot(snapFile, log);
    } else if (history && state.results.length > 0) {
      // 正常结束：先写历史，成功后再删除快照（写历史失败时保留快照，下次启动能收尾成已中断记录）。
      try {
        history.add(buildRecord(state, selected, runId));
        removeSnapshot(snapFile, log);
      } catch (e) {
        log("error", `history record failed: ${errMessage(e)}`);
      }
    } else {
      // 只有报错（例如读不到模型列表）没有结果的运行不进历史，也不留快照。
      removeSnapshot(snapFile, log);
    }
  }
}

export async function startService({ port, configDir, standalone, log, timeoutMs } = {}) {
  const logger = typeof log === "function" ? log : () => {};
  const cfgDir = configDir || process.env.MAGPIE_CONFIG_DIR || join(os.homedir(), ".config", "magpie");
  const listenPort = Number.isInteger(port) && port >= 0 && port < 65536 ? port : DEFAULT_PORT;
  // 插件选项里的 timeoutMs 是本服务的默认单模型超时；非法 / 缺省一律回落到 DEFAULT_TIMEOUT_MS。
  const defaultTimeoutMs = parseTimeout(timeoutMs) ?? DEFAULT_TIMEOUT_MS;
  const state = newState();
  state.magpieVersion = gatewayVersion(cfgDir);
  const history = createHistoryStore(cfgDir, logger);
  // 检测设置（供应商勾选 / 已选模型 / 模型来源范围 / 检测粒度 / 单模型超时）：每个实例各自一份。
  const settingsStore = createSettingsStore(cfgDir, logger);
  let boundUrl = "";
  let boundPort = listenPort;
  // 服务开始停止（close()）：进行中的检测不再把结果写进历史，改为保留快照交给下一个实例收尾成「已中断」记录。
  let stopping = false;

  // magpie 的插件页面跑在沙箱 iframe 里（sandbox="allow-scripts"，没有 allow-same-origin），
  // 浏览器把它的来源记为不透明的 "null"：同源 fetch 会被当成跨域请求拦截，必须由本服务显式放行
  // Origin: null，并应答 OPTIONS 预检，页面里的 fetch 才能连上。
  const ownOrigins = () => new Set([`http://127.0.0.1:${boundPort}`, `http://localhost:${boundPort}`]);
  const hostAllowed = (req) => {
    const host = String(req.headers.host || "").toLowerCase();
    return host === `127.0.0.1:${boundPort}` || host === `localhost:${boundPort}`;
  };
  const corsHeaders = (req) => {
    const origin = req.headers.origin;
    const headers = { vary: "Origin" };
    if (origin === "null") headers["access-control-allow-origin"] = "null";
    else if (origin && ownOrigins().has(origin)) headers["access-control-allow-origin"] = origin;
    return headers;
  };
  const sendJson = (req, res, code, payload) => {
    res.writeHead(code, {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      ...corsHeaders(req),
    });
    res.end(JSON.stringify(payload));
  };

  const server = http.createServer(async (req, res) => {
    try {
      // 防 DNS rebinding：只接受指向本机回环地址的 Host。
      if (!hostAllowed(req)) {
        res.writeHead(403, { "content-type": "text/plain; charset=utf-8", "x-content-type-options": "nosniff" });
        return res.end("forbidden host");
      }
      const url = new URL(req.url || "/", "http://127.0.0.1");
      if (req.method === "OPTIONS") {
        res.writeHead(204, {
          ...corsHeaders(req),
          "access-control-allow-methods": "GET,POST,PUT,DELETE,OPTIONS",
          "access-control-allow-headers": "content-type",
          "access-control-max-age": "86400",
        });
        return res.end();
      }
      if (req.method === "GET" && url.pathname === "/api/state") {
        // magpie 可能被升级过，这里顺手把版本号刷新一次（读的是本地小文件）。
        state.magpieVersion = gatewayVersion(cfgDir);
        return sendJson(req, res, 200, state);
      }
      // 可选检测范围：只暴露 id / name / off / modelCount / models，不泄露任何密钥字段与 baseAPI。
      if (req.method === "GET" && url.pathname === "/api/providers") {
        return sendJson(req, res, 200, await providerListPayload(cfgDir, defaultTimeoutMs));
      }
      // 检测设置：GET 读回上次保存的设置；PUT 整体替换并原子落盘（provider-health-settings.json）。
      if (url.pathname === "/api/settings") {
        if (req.method === "GET") {
          return sendJson(req, res, 200, { settings: settingsStore.get() });
        }
        if (req.method === "PUT") {
          let raw = "";
          try {
            raw = await readBody(req, MAX_BODY_BYTES);
          } catch (e) {
            if (e && e.code === "TOO_LARGE") {
              return sendJson(req, res, 413, { error: "payload_too_large", message: "请求体过大（上限 64KB）" });
            }
            throw e;
          }
          const parsed = parseSettingsBody(raw);
          if (!parsed.ok) return sendJson(req, res, 400, { error: parsed.error, message: parsed.message });
          try {
            const saved = settingsStore.save(parsed.settings);
            return sendJson(req, res, 200, { saved: true, settings: saved });
          } catch (e) {
            logger("error", `settings write failed: ${errMessage(e)}`);
            return sendJson(req, res, 500, {
              error: "save_failed",
              message: "保存检测设置失败：" + clip(errMessage(e), 160),
            });
          }
        }
      }
      if (req.method === "POST" && url.pathname === "/api/check") {
        if (state.running) {
          req.resume();
          return sendJson(req, res, 409, { error: "running", message: "检测正在进行中" });
        }
        let raw = "";
        try {
          raw = await readBody(req, MAX_BODY_BYTES);
        } catch (e) {
          if (e && e.code === "TOO_LARGE") {
            return sendJson(req, res, 413, { error: "payload_too_large", message: "请求体过大（上限 64KB）" });
          }
          throw e;
        }
        const parsed = parseCheckBody(raw);
        if (!parsed.ok) return sendJson(req, res, 400, { error: parsed.error, message: parsed.message });

        // 选了子集时校验 id：去重、按 providers.json 原顺序、未知 id 忽略。
        const providers = loadProviders(cfgDir);
        let selected = null;
        if (parsed.providers) {
          const known = new Set(providers.map((p) => p.id));
          const wanted = new Set(parsed.providers.filter((id) => known.has(id)));
          if (!wanted.size) {
            return sendJson(req, res, 400, { error: "invalid_selection", message: "所选的供应商都不存在" });
          }
          selected = providers.filter((p) => wanted.has(p.id)).map((p) => p.id);
        }

        // 指定模型：把请求里的键对齐到网关 /v1/models 的最新结果。
        // 只有「存在于网关模型列表、且所属供应商在允许集合内」的键才有效，顺序按 providers.json 的供应商顺序 + 网关模型顺序。
        // 允许集合：providerScope 存在时忽略请求里的 providers 子集——"all" → 全部供应商；"enabled" → 未停用的供应商；
        // providerScope 缺省时沿用原语义（providers 子集或全部供应商）。
        // 读不到网关模型列表时不拦下请求：照常 202 启动，由 runCheck 按既有逻辑把错误写进 state.error。
        let modelFilter = null;
        if (parsed.models) {
          const allowed = new Set(
            parsed.providerScope === "all"
              ? providers.map((p) => p.id)
              : parsed.providerScope === "enabled"
                ? providers.filter((p) => !p.off).map((p) => p.id)
                : selected || providers.map((p) => p.id),
          );
          let modelsBy = null;
          try {
            modelsBy = await fetchModels(gatewayBase(cfgDir));
          } catch {
            modelsBy = null;
          }
          if (modelsBy) {
            const wanted = new Set(parsed.models);
            const hits = [];
            const hitProviders = [];
            for (const p of providers) {
              if (!allowed.has(p.id)) continue;
              let count = 0;
              for (const m of modelsBy.get(p.id) || []) {
                const key = p.id + "/" + m.model;
                if (!wanted.has(key)) continue;
                if (hits.includes(key)) continue;
                hits.push(key);
                count++;
              }
              if (count) hitProviders.push(p.id);
            }
            if (!hits.length) {
              return sendJson(req, res, 400, {
                error: "invalid_selection",
                message: "所选的模型都不存在或不属于所选供应商",
              });
            }
            modelFilter = hits;
            selected = hitProviders;
          }
        }

        // 读请求体期间可能已有另一次检测启动，这里再确认一次。
        if (state.running) return sendJson(req, res, 409, { error: "running", message: "检测正在进行中" });
        // 指定模型时强制逐个检测（每供应商 1 个代表模型没有意义）。
        const mode = modelFilter ? "selected" : parsed.mode === "selected" ? "selected" : "representative";
        // 模型来源范围只在按模型过滤的检测里生效；其余情况记为 null。
        const providerScope = normalizeProviderScope(parsed.providerScope, !!modelFilter);
        // 本次运行的单模型超时：请求里带了合法值就用它，否则用服务默认（插件选项 / 30000）。
        const timeoutMs = parsed.timeoutMs != null ? parsed.timeoutMs : defaultTimeoutMs;
        // 先占住 running，避免两次点击并发启动。
        state.running = true;
        state.startedAt = new Date().toISOString();
        state.finishedAt = null;
        state.error = "";
        state.selected = selected;
        state.mode = mode;
        state.modelFilter = modelFilter;
        state.providerScope = providerScope;
        state.timeoutMs = timeoutMs;
        state.magpieVersion = gatewayVersion(cfgDir);
        state.results = [];
        state.total = 0;
        state.done = 0;
        state.modelTotal = 0;
        state.modelDone = 0;
        runCheck(state, cfgDir, logger, {
          selected,
          mode,
          modelFilter,
          providerScope,
          timeoutMs,
          defaultTimeoutMs,
          history,
          shouldStop: () => stopping,
        }).catch((e) => logger("error", String(e)));
        return sendJson(req, res, 202, {
          started: true,
          selected,
          mode,
          models: modelFilter,
          providerScope,
          timeoutMs,
        });
      }
      if (url.pathname === "/api/history" || url.pathname.startsWith("/api/history/")) {
        if (req.method === "GET" && url.pathname === "/api/history") {
          return sendJson(req, res, 200, { items: history.items().map(toHistorySummary) });
        }
        if (req.method === "DELETE" && url.pathname === "/api/history") {
          const removed = history.clear();
          return sendJson(req, res, 200, { cleared: true, removed });
        }
        // 批量删除：一次请求删多条，只落一次盘；没命中任何记录也返回 200（幂等）。
        if (req.method === "POST" && url.pathname === "/api/history/delete") {
          let raw = "";
          try {
            raw = await readBody(req, MAX_BODY_BYTES);
          } catch (e) {
            if (e && e.code === "TOO_LARGE") {
              return sendJson(req, res, 413, { error: "payload_too_large", message: "请求体过大（上限 64KB）" });
            }
            throw e;
          }
          const parsed = parseDeleteBody(raw);
          if (!parsed.ok) return sendJson(req, res, 400, { error: parsed.error, message: parsed.message });
          // 非法 id 字符直接忽略，不当作错误。
          const ids = parsed.ids.filter((id) => HISTORY_ID_RE.test(id));
          const removed = ids.length ? history.removeMany(ids) : [];
          return sendJson(req, res, 200, { deleted: removed.length, ids: removed });
        }
        const match = /^\/api\/history\/(.+)$/.exec(url.pathname);
        if (match) {
          const id = safeHistoryId(match[1]);
          if (req.method === "GET") {
            const record = id ? history.get(id) : null;
            if (!record) return sendJson(req, res, 404, { error: "not_found", message: "历史记录不存在" });
            return sendJson(req, res, 200, { record });
          }
          if (req.method === "DELETE") {
            const deleted = id ? history.remove(id) : false;
            if (!deleted) return sendJson(req, res, 404, { error: "not_found", message: "历史记录不存在" });
            return sendJson(req, res, 200, { deleted: true });
          }
        }
        return sendJson(req, res, 404, { error: "not_found", message: "历史记录不存在" });
      }
      if (req.method === "GET" || req.method === "HEAD") {
        const entry = STATIC[url.pathname];
        if (entry) {
          const data = await readFile(join(APP_DIR, entry.file));
          res.writeHead(200, {
            "content-type": entry.type,
            "cache-control": "no-store",
            "x-content-type-options": "nosniff",
            ...corsHeaders(req),
          });
          return res.end(req.method === "HEAD" ? undefined : data);
        }
      }
      res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
      res.end("not found");
    } catch (e) {
      logger("error", `request failed: ${errMessage(e)}`);
      try {
        sendJson(req, res, 500, { error: clip(errMessage(e), 200) });
      } catch {
        // 响应已开始写出时忽略。
      }
    }
  });

  // magpie 重启插件宿主时，旧宿主可能还没来得及退出并占着端口：不抛错，退到待命并每 2 秒重试，
  // 同时 unref 监听句柄，这样旧宿主在 stdin 关闭后能自然退出、让出端口。
  let retryTimer = null;
  // 快照恢复只做一次，而且必须在「第一次真正绑定端口成功」之后：
  // 端口被占用时本实例只是待命，旧宿主还在写快照，不能抢先把它收尾掉。
  let recovered = false;
  const tryBind = async () => {
    try {
      await new Promise((resolve, reject) => {
        const onError = (e) => {
          server.removeListener("listening", onListening);
          reject(e);
        };
        const onListening = () => {
          server.removeListener("error", onError);
          resolve();
        };
        server.once("error", onError);
        server.once("listening", onListening);
        server.listen(listenPort, "127.0.0.1");
      });
      if (!standalone) server.unref?.();
      const addr = server.address();
      boundPort = addr && typeof addr === "object" ? addr.port : listenPort;
      boundUrl = `http://127.0.0.1:${boundPort}/`;
      if (!recovered) {
        recovered = true;
        try {
          // 上一任宿主留下的进行中快照 → 一条「已中断」历史记录（收尾成功后快照被删除）。
          const record = recoverInterrupted(cfgDir, history, logger);
          if (record) logger("info", `recovered interrupted check ${record.id}`);
        } catch (e) {
          logger("error", `snapshot recovery failed: ${errMessage(e)}`);
        }
      }
      logger("info", `provider-health listening on ${boundUrl}`);
      if (standalone) console.log(`[provider-health] open ${boundUrl}`);
      return true;
    } catch (e) {
      if (e?.code === "EADDRINUSE") {
        logger("info", `port ${listenPort} is in use, standing by`);
        if (standalone) console.log(`[provider-health] port ${listenPort} is in use, standing by`);
        return false;
      }
      throw e;
    }
  };

  if (!(await tryBind())) {
    retryTimer = setInterval(() => {
      tryBind()
        .then((ok) => {
          if (ok && retryTimer) {
            clearInterval(retryTimer);
            retryTimer = null;
          }
        })
        .catch((e) => logger("error", `rebind failed: ${errMessage(e)}`));
    }, 2000);
    retryTimer.unref?.();
  }

  return {
    get url() {
      return boundUrl || `http://127.0.0.1:${listenPort}/`;
    },
    get port() {
      return boundPort;
    },
    close: () => {
      // 服务停止：进行中的检测保留快照（由下一个实例恢复成「已中断」记录），不把半截结果写进历史。
      stopping = true;
      if (retryTimer) clearInterval(retryTimer);
      return new Promise((resolve) => server.close(resolve));
    },
  };
}

// 仅供单元测试使用：入口 index.mjs 不导出这些内部函数，不会干扰 magpie 对插件入口的加载。
export const _internal = {
  classify,
  pickModel,
  pickTarget,
  clip,
  errMessage,
  PROTOCOLS,
  protocolName,
  CHAT_CHAIN,
  EMBED_CHAIN,
  EMBED_RE,
  // 协议优先（baseAPI）与逐个检测所选模型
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
  // 超时设置、指定模型、magpie 多版本兼容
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
  // 进行中快照与「已中断」恢复
  CURRENT_FILE,
  SNAPSHOT_INTERVAL_MS,
  INTERRUPTED_ERROR,
  INTERRUPTED_DETAIL,
  snapshotFile,
  markInterrupted,
  recoverInterrupted,
  normalizeProviderScope,
  buildRecord,
  toHistorySummary,
  // 检测设置的持久化（GET / PUT /api/settings）
  SETTINGS_FILE,
  DEFAULT_SETTINGS,
  normalizeSettings,
  parseSettingsBody,
  createSettingsStore,
};
