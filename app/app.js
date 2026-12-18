(function () {
  // ---- 主题 ----
  const params = new URLSearchParams(location.search);
  const themeParam = params.get("theme");
  if (themeParam === "light" || themeParam === "dark") {
    document.documentElement.dataset.theme = themeParam;
  } else if (window.matchMedia && window.matchMedia("(prefers-color-scheme: light)").matches) {
    document.documentElement.dataset.theme = "light";
  }

  const $ = (id) => document.getElementById(id);

  // 顶部与「本次结果」
  const runBtn = $("run");
  const chips = $("chips");
  const progress = $("progress");
  const barFill = $("bar-fill");
  const progressText = $("progress-text");
  const banner = $("banner");
  const tbl = $("tbl");
  const tbody = $("tbody");
  const empty = $("empty");
  const filterEmpty = $("filter-empty");
  const filterEmptyText = $("filter-empty-text");
  const filterEmptyReset = $("filter-empty-reset");
  const foot = $("foot");
  const cTotal = $("c-total");
  const cOk = $("c-ok");
  const cPartial = $("c-partial");
  const cBad = $("c-bad");
  const cIdle = $("c-idle");

  // 检测范围面板
  const pickerList = $("picker-list");
  const pickerHint = $("picker-hint");
  const pickCount = $("pick-count");
  const pickAll = $("pick-all");
  const pickOn = $("pick-on");
  const pickNone = $("pick-none");
  const pickerToggle = $("picker-toggle");
  const pickNote = $("pick-note");
  // 检测粒度（逐个检测所选模型 / 每供应商 1 个代表模型）
  const modeSelected = $("mode-selected");
  const modeRep = $("mode-rep");
  const modeHint = $("mode-hint");
  // 超时设置 / 刷新模型 / 自定义模型检测面板
  const timeoutSelect = $("timeout-select");
  const refreshModels = $("refresh-models");
  const modelToggle = $("model-toggle");
  const modelPanel = $("model-panel");
  const modelScopeAll = $("model-scope-all");
  const modelScopeOn = $("model-scope-on");
  const modelSearchInput = $("model-search");
  const modelAll = $("model-all");
  const modelNone = $("model-none");
  const modelCount = $("model-count");
  const modelList = $("model-list");
  // 已选模型常驻列表（不受自定义模型面板展开/收起影响）
  const modelSelected = $("model-selected");
  const mselCount = $("msel-count");
  const mselMeta = $("msel-meta");
  const mselToggle = $("msel-toggle");
  const mselClear = $("msel-clear");
  const mselList = $("msel-list");
  // 检测设置（自动保存 / 恢复 / 恢复默认）
  const settingsStatus = $("settings-status");
  const settingsReset = $("settings-reset");

  // 标签页
  const tabRun = $("tab-run");
  const tabHistory = $("tab-history");
  const panelRun = $("panel-run");
  const panelHistory = $("panel-history");

  // 检测记录（历史）
  const histListView = $("history-list-view");
  const histDetailView = $("history-detail-view");
  const histTbl = $("history-tbl");
  const histTbody = $("history-tbody");
  const histEmpty = $("history-empty");
  const histClear = $("history-clear");
  const histNote = $("history-note");
  const histSelected = $("history-selected");
  const histBulk = $("history-bulk");
  const histCheckAll = $("history-check-all");
  const histErrorBox = $("history-error");
  const histBack = $("history-back");
  const detailMeta = $("detail-meta");
  const detailDelete = $("detail-delete");
  const detailFilters = $("detail-filters");
  const filterAll = $("filter-all");
  const filterBad = $("filter-bad");
  const filterOk = $("filter-ok");
  const filterPartial = $("filter-partial");
  const filterIdle = $("filter-idle");
  const dChips = $("d-chips");
  const dTotal = $("d-total");
  const dOk = $("d-ok");
  const dPartial = $("d-partial");
  const dBad = $("d-bad");
  const dIdle = $("d-idle");
  const dBanner = $("d-banner");
  const dTbl = $("d-tbl");
  const dTbody = $("d-tbody");
  const dEmpty = $("d-empty");
  const dNoResult = $("d-noresult");

  // 搜索工具栏（本次结果 / 检测记录详情）
  const runSearchbar = $("run-searchbar");
  const runSearchInput = $("run-search");
  const runSearchClear = $("run-search-clear");
  const detailSearchbar = $("detail-searchbar");
  const detailSearchInput = $("detail-search");
  const detailSearchClear = $("detail-search-clear");

  // 状态 → 视觉分类；口径与后端 summarizeResults 一致。
  const CLASS = {
    ok: "ok",
    partial: "partial",
    auth: "bad",
    quota: "bad",
    rate: "warn",
    region: "bad",
    risk: "bad",
    model: "bad",
    upstream: "bad",
    bad: "warn",
    timeout: "bad",
    network: "bad",
    empty: "warn",
    nontext: "idle",
    nomodel: "idle",
    skipped: "idle",
    pending: "pending",
    // 检测被中断（宿主重启 / 服务停止）：视觉上归到异常（红），筛选与汇总都计入 bad。
    interrupted: "bad",
  };
  const STATUS_LABEL = {
    ok: "可用",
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
    nontext: "仅非文本模型",
    nomodel: "无可用模型",
    skipped: "已停用",
    pending: "检测中",
    interrupted: "已中断",
  };
  const PROTOCOL_NAMES = {
    chat: "Chat",
    responses: "Responses",
    messages: "Messages",
    gemini: "Gemini",
    embeddings: "Embeddings",
  };
  const BAD = new Set([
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
    // 被中断的检测：没测完就算异常（「仅异常」筛选、异常计数与异常徽标都包含它）。
    "interrupted",
  ]);
  const IDLE = new Set(["skipped", "nomodel", "nontext"]);

  // 筛选分类：all = 全部；ok = 可用；partial = 部分可用；bad = 各类异常；idle = 停用 / 无模型 / 仅非文本模型。
  const FILTER_LABEL = {
    all: "全部",
    ok: "可用",
    partial: "部分可用",
    bad: "异常",
    idle: "停用 / 无模型",
  };

  // 检测粒度：selected = 逐个检测所选模型（默认）；representative = 每供应商 1 个代表模型。
  const MODE_LABEL = {
    selected: "逐个检测所选模型",
    representative: "快速（代表模型）",
  };

  // 把任意输入收敛成合法筛选分类，非法值回落到 all。
  function normalizeFilter(kind) {
    if (kind === "ok" || kind === "bad" || kind === "idle") return kind;
    if (kind === "partial") return "partial";
    return "all";
  }

  function filterLabel(kind) {
    return FILTER_LABEL[normalizeFilter(kind)];
  }

  // 单条结果是否命中某个筛选分类（口径与 countSummary 一致）。
  function matchFilter(status, kind) {
    if (kind === "ok") return status === "ok";
    if (kind === "partial") return status === "partial";
    if (kind === "bad") return BAD.has(status);
    if (kind === "idle") return IDLE.has(status);
    return true;
  }

  // ---- 模糊搜索（纯函数，便于走读）----
  // 参与匹配的字段：供应商名称、provider id、测试模型。
  const SEARCH_FIELDS = ["name", "id", "model"];

  // 把查询串拆成关键词：trim 后按空白切分并转小写；空查询返回空数组（= 匹配全部）。
  function tokenizeQuery(query) {
    const text = typeof query === "string" ? query : "";
    return text
      .trim()
      .toLowerCase()
      .split(/\s+/)
      .filter((token) => token.length > 0);
  }

  // 安全小写：个别字符转小写后会变长（如土耳其语 İ），此时退回原文，保证下标与原文对齐。
  function lowerAligned(value) {
    const text = typeof value === "string" ? value : "";
    const lower = text.toLowerCase();
    return lower.length === text.length ? lower : text;
  }

  // 在单个字段里找关键词的命中下标：子串优先（连续区间），否则子序列（字符按顺序出现）。
  // 未命中返回 null；命中返回升序下标数组（1 个 token 内不会重复）。
  function matchField(value, token) {
    if (!token) return null;
    const text = lowerAligned(value);
    if (!text) return null;
    const start = text.indexOf(token);
    if (start !== -1) {
      const span = [];
      for (let i = 0; i < token.length; i++) span.push(start + i);
      return span;
    }
    // 子序列：逐字符向后推进，全部字符都找到才算命中
    const positions = [];
    let from = 0;
    for (let i = 0; i < token.length; i++) {
      const at = text.indexOf(token[i], from);
      if (at === -1) return null;
      positions.push(at);
      from = at + 1;
    }
    return positions;
  }

  // 单条结果是否命中全部关键词（AND）：每个 token 在 name / id / model 任一字段命中即可。
  // 命中返回 { name: Set, id: Set, model: Set }（下标集合，供高亮用），否则返回 null。
  function matchResult(result, tokens) {
    const list = Array.isArray(tokens) ? tokens : [];
    if (!list.length) return null;
    const hits = { name: new Set(), id: new Set(), model: new Set() };
    for (const token of list) {
      let matched = false;
      for (const field of SEARCH_FIELDS) {
        const positions = matchField(result ? result[field] : "", token);
        if (!positions) continue;
        matched = true;
        for (const pos of positions) hits[field].add(pos);
      }
      if (!matched) return null;
    }
    return hits;
  }

  // 供应商分组是否命中全部关键词（AND）：每个 token 在供应商 name / id 或它的任一模型名里命中即可。
  // 旧记录（没有 models[]）退回 matchResult 按 name / id / model 三列匹配。
  // 命中返回 { name: Set, id: Set, model: Set, models: Map<模型下标, Set> }，否则返回 null。
  function matchProvider(provider, tokens) {
    const list = Array.isArray(tokens) ? tokens : [];
    if (!list.length) return null;
    const p = provider && typeof provider === "object" ? provider : {};
    const models = Array.isArray(p.models) ? p.models : [];
    if (!models.length) {
      const legacy = matchResult(p, list);
      return legacy ? { name: legacy.name, id: legacy.id, model: legacy.model, models: new Map() } : null;
    }
    const hits = { name: new Set(), id: new Set(), model: new Set(), models: new Map() };
    for (const token of list) {
      let matched = false;
      for (const field of ["name", "id"]) {
        const positions = matchField(p[field], token);
        if (!positions) continue;
        matched = true;
        for (const pos of positions) hits[field].add(pos);
      }
      for (let i = 0; i < models.length; i++) {
        const positions = matchField(models[i] ? models[i].model : "", token);
        if (!positions) continue;
        matched = true;
        let set = hits.models.get(i);
        if (!set) {
          set = new Set();
          hits.models.set(i, set);
        }
        for (const pos of positions) set.add(pos);
      }
      if (!matched) return null;
    }
    return hits;
  }

  // 按搜索串过滤结果：空查询原样返回（浅拷贝），否则只留命中全部关键词的供应商行。
  function applySearch(results, query) {
    const list = Array.isArray(results) ? results : [];
    const tokens = tokenizeQuery(query);
    if (!tokens.length) return list.slice();
    return list.filter((r) => !!matchProvider(r, tokens));
  }

  // 把文本渲染进元素，命中下标包成 <mark class="hit">（纯 DOM 节点 + textContent）。
  function renderHighlighted(el, value, hits) {
    const text = typeof value === "string" ? value : "";
    el.textContent = "";
    if (!hits || !hits.size) {
      el.textContent = text;
      return;
    }
    const frag = document.createDocumentFragment();
    let plain = "";
    const flushPlain = () => {
      if (!plain) return;
      frag.appendChild(document.createTextNode(plain));
      plain = "";
    };
    for (let i = 0; i < text.length; i++) {
      if (!hits.has(i)) {
        plain += text[i];
        continue;
      }
      flushPlain();
      // 连续的命中位置合并进同一个 mark，避免碎片化节点
      let seg = "";
      while (i < text.length && hits.has(i)) {
        seg += text[i];
        i++;
      }
      i--; // 抵消 for 的自增，下一轮从 mark 之后的字符开始
      const mark = document.createElement("mark");
      mark.className = "hit";
      mark.textContent = seg;
      frag.appendChild(mark);
    }
    flushPlain();
    el.appendChild(frag);
  }

  // ---- 运行时状态 ----
  let pollTimer = null;
  let lastJob = null;
  let sawRunning = false; // 是否观察到 running=true（用来判断一次检测何时结束）
  let awaitingFinish = false; // 本次点击启动过检测，等它结束

  let providers = []; // [{ id, name, off, modelCount, models: [{ id, kind }] }]
  let knownIds = new Set(); // 上一次已知的供应商 id（用于刷新时保留选中项）
  let selectedIds = new Set();
  let providerError = "";
  // 检测粒度：页面默认「逐个检测所选模型」；快速模式只测 1 个代表模型。
  let checkMode = "selected";
  // 服务端默认超时（/api/providers 的 defaultTimeoutMs）与是否已被用户手动改过
  let defaultTimeoutMs = 30000;
  let timeoutTouched = false;
  // magpie 版本号（/api/providers 的 magpieVersion；未知时为空串）
  let magpieVersion = "";
  // 指定模型：已勾选的模型键（"provider/model"）、面板展开态、搜索串与刷新提示
  let selectedModels = new Set();
  // 自定义模型检测的模型来源范围：all = 不限供应商（全部供应商的网关模型）；enabled = 只列启用的供应商。
  let modelScope = "all";
  let modelPanelOpen = false;
  let modelSearch = "";
  let modelNote = "";
  let refreshingModels = false;
  // 供应商 chips 是否展开（供应商多时默认只显示约 2 行）
  let pickerExpanded = false;
  // 已选模型常驻列表是否展开（超过阈值时默认折叠成约 2 行）
  let mselExpanded = false;
  // 检测设置：是否已完成初始化恢复、防抖定时器、保存中 / 有未保存更改、上次保存时间与待恢复设置
  let settingsReady = false;
  let settingsTimer = null;
  let settingsSaving = false;
  let settingsDirty = false;
  let settingsUpdatedAt = "";
  let pendingSettings = null;
  let pendingSaveOkText = "";

  let activeTab = "run";
  let historyItems = [];
  let historyError = "";
  let historySelected = new Set(); // 勾选待删的历史记录 id
  let detailId = null;
  let detailRecord = null;
  let detailFilter = "all"; // all | ok | partial | bad | idle
  let runFilter = "all"; // 「本次结果」的筛选：all | ok | partial | bad | idle
  let detailSearch = ""; // 详情视图的搜索串（与 detailFilter 叠加）
  let runSearch = ""; // 「本次结果」的搜索串（与 runFilter 叠加）
  let runExpanded = new Set(); // 本次结果里展开过的行（供应商行 p:id，模型行 p:id::m:model）
  let detailExpanded = new Set(); // 详情视图里展开过的行

  // 二次点击确认（删除 / 清空），避免使用被沙箱拦截的 confirm
  const armed = { key: "", btn: null, timer: null, restore: null };

  function errText(e) {
    return e && e.message ? e.message : String(e);
  }

  function isRunning() {
    return !!(lastJob && lastJob.running);
  }

  function fmtTime(iso) {
    if (!iso) return "";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "";
    const pad = (n) => String(n).padStart(2, "0");
    return pad(d.getHours()) + ":" + pad(d.getMinutes()) + ":" + pad(d.getSeconds());
  }

  function fmtDateTime(iso) {
    if (!iso) return "—";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "—";
    const pad = (n) => String(n).padStart(2, "0");
    return (
      d.getFullYear() +
      "-" +
      pad(d.getMonth() + 1) +
      "-" +
      pad(d.getDate()) +
      " " +
      pad(d.getHours()) +
      ":" +
      pad(d.getMinutes()) +
      ":" +
      pad(d.getSeconds())
    );
  }

  // 短日期时间（MM-DD HH:MM，本地时间），用于「已恢复上次保存的设置」提示。
  function fmtShortDateTime(iso) {
    if (!iso) return "";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "";
    const pad = (n) => String(n).padStart(2, "0");
    return pad(d.getMonth() + 1) + "-" + pad(d.getDate()) + " " + pad(d.getHours()) + ":" + pad(d.getMinutes());
  }

  // ---- 检测设置的自动保存 / 恢复 ----
  // 状态文案：始终显示在 #settings-status，.saving / .saved / .error 控制小圆点颜色。
  function setSettingsStatus(text, cls) {
    settingsStatus.textContent = text;
    settingsStatus.classList.remove("saving", "saved", "error");
    if (cls) settingsStatus.classList.add(cls);
  }

  // 保存到服务端的设置载荷：全部供应商都选中时 providers 记 null（= 全部，未来新增供应商也会默认选中）。
  function currentSettingsPayload() {
    const allSelected = providers.length > 0 && providers.every((p) => selectedIds.has(p.id));
    const pickedProviders = allSelected ? null : providers.filter((p) => selectedIds.has(p.id)).map((p) => p.id);
    return {
      providers: pickedProviders,
      models: effectiveModelKeys(),
      modelScope,
      mode: checkMode,
      timeoutMs: timeoutTouched ? Number(timeoutSelect.value) || defaultTimeoutMs : null,
    };
  }

  // 防抖 400ms 自动保存：只在设置已就绪、有供应商列表且不在检测中时触发。
  function scheduleSaveSettings() {
    if (!settingsReady || !providers.length || isRunning()) return;
    settingsDirty = true;
    setSettingsStatus("正在保存设置…", "saving");
    if (settingsTimer) clearTimeout(settingsTimer);
    settingsTimer = setTimeout(() => {
      settingsTimer = null;
      saveSettings();
    }, 400);
  }

  // 真正发 PUT /api/settings；保存期间又有变更则置 dirty，完成后再补存一次。
  async function saveSettings(options) {
    const opts = options && typeof options === "object" ? options : {};
    if (!settingsReady || !providers.length || isRunning()) return;
    if (settingsSaving) {
      settingsDirty = true;
      if (typeof opts.okText === "string" && opts.okText) pendingSaveOkText = opts.okText;
      return;
    }
    if (settingsTimer) {
      clearTimeout(settingsTimer);
      settingsTimer = null;
    }
    settingsSaving = true;
    settingsDirty = false;
    setSettingsStatus("正在保存设置…", "saving");
    try {
      const res = await fetch("api/settings", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(currentSettingsPayload()),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error((body && (body.message || body.error)) || "HTTP " + res.status);
      }
      const body = await res.json().catch(() => ({}));
      const saved = body && body.settings && typeof body.settings === "object" ? body.settings : null;
      if (saved && typeof saved.updatedAt === "string" && saved.updatedAt) settingsUpdatedAt = saved.updatedAt;
      const okText = typeof opts.okText === "string" && opts.okText ? opts.okText : pendingSaveOkText;
      pendingSaveOkText = "";
      if (okText) {
        setSettingsStatus(okText, "saved");
      } else {
        const stamp = fmtTime(settingsUpdatedAt) || fmtTime(new Date().toISOString());
        setSettingsStatus("设置已保存（" + stamp + "）", "saved");
      }
    } catch (e) {
      pendingSaveOkText = "";
      setSettingsStatus("保存设置失败：" + errText(e), "error");
    } finally {
      settingsSaving = false;
      if (settingsDirty) {
        settingsDirty = false;
        saveSettings();
      }
    }
  }

  // 恢复设置时解析保存的超时：只接受 1000–300000 的整数，其余视为未设置（跟随服务默认）。
  function parseSavedTimeout(value) {
    const n = Number(value);
    if (!Number.isInteger(n) || n < 1000 || n > 300000) return null;
    return n;
  }

  // 在 applyProviders 之前准备状态：先设 modelScope（后面的 prune 依赖它），再设粒度、超时、已选模型与供应商勾选。
  // 已知 id 直接设为当前全部供应商，applyProviders 的「新供应商默认选中」逻辑就不会把未保存的供应商加进来。
  function restoreSettingsBeforeProviders(saved, list) {
    modelScope = saved.modelScope === "enabled" ? "enabled" : "all";
    checkMode = saved.mode === "representative" ? "representative" : "selected";
    const savedTimeout = parseSavedTimeout(saved.timeoutMs);
    if (savedTimeout != null) {
      timeoutTouched = true;
      syncTimeoutOptions(savedTimeout);
    } else {
      timeoutTouched = false;
      syncTimeoutOptions();
    }
    selectedModels = new Set(
      Array.isArray(saved.models) ? saved.models.filter((v) => typeof v === "string" && v) : [],
    );
    const ids = list.map((p) => p.id);
    const known = new Set(ids);
    knownIds = new Set(ids);
    if (saved.providers === null || saved.providers === undefined || !Array.isArray(saved.providers)) {
      // 未保存供应商勾选（null）：保持默认全选。
      selectedIds = new Set(ids);
    } else if (!saved.providers.length) {
      // 显式保存了空数组：保持空选。
      selectedIds = new Set();
    } else {
      // 非空数组：取与当前供应商的交集；交集为空（设置已过期）时回落全选。
      const inter = saved.providers.filter((id) => typeof id === "string" && known.has(id));
      selectedIds = new Set(inter.length ? inter : ids);
    }
  }

  // 恢复成功后的状态文案：有 updatedAt 时显示「已恢复上次保存的设置（MM-DD HH:MM）」。
  function showRestoredSettingsStatus(saved) {
    const updatedAt = saved && typeof saved.updatedAt === "string" ? saved.updatedAt : "";
    if (!updatedAt) return;
    settingsUpdatedAt = updatedAt;
    const when = fmtShortDateTime(updatedAt);
    if (when) setSettingsStatus("已恢复上次保存的设置（" + when + "）", "");
  }

  async function fetchSettings() {
    const res = await fetch("api/settings", { cache: "no-store" });
    if (!res.ok) throw new Error("HTTP " + res.status);
    const body = await res.json();
    return body && body.settings && typeof body.settings === "object" ? body.settings : null;
  }

  function latencyClass(ms) {
    if (ms == null) return "";
    if (ms < 1500) return "ok";
    if (ms < 5000) return "warn";
    return "bad";
  }

  function protocolLabel(id) {
    const key = String(id || "");
    return PROTOCOL_NAMES[key] || key;
  }

  function statusLabel(status) {
    const key = String(status || "");
    return STATUS_LABEL[key] || key;
  }

  // 汇总口径：ok = 可用；partial = 部分可用；bad = 各类异常；idle = 停用 / 无模型 / 仅非文本模型。
  function countSummary(results) {
    let ok = 0;
    let partial = 0;
    let bad = 0;
    let idle = 0;
    for (const r of Array.isArray(results) ? results : []) {
      const status = r && r.status;
      if (status === "ok") ok++;
      else if (status === "partial") partial++;
      else if (BAD.has(status)) bad++;
      else if (IDLE.has(status)) idle++;
    }
    return { ok, partial, bad, idle };
  }

  // ---- 逐次尝试面板（协议回退轨迹）----
  function attemptsPanel(attempts) {
    const wrap = document.createElement("div");
    wrap.className = "attempts";

    const head = document.createElement("div");
    head.className = "attempts-head";
    head.textContent = "逐次尝试（" + attempts.length + "）";
    wrap.appendChild(head);

    const list = document.createElement("ol");
    list.className = "attempt-list";
    attempts.forEach((a, idx) => {
      const item = document.createElement("li");
      item.className = "attempt";

      const no = document.createElement("span");
      no.className = "a-no";
      no.textContent = String(idx + 1);

      const proto = document.createElement("span");
      proto.className = "a-proto";
      proto.textContent = protocolLabel(a.protocol) || "—";

      const code = document.createElement("span");
      code.className = "a-code";
      code.textContent = a.httpStatus == null || a.httpStatus === 0 ? "无响应" : "HTTP " + a.httpStatus;

      const pill = document.createElement("span");
      pill.className = "pill small " + (CLASS[a.status] || "idle");
      pill.textContent = statusLabel(a.status);

      const lat = document.createElement("span");
      lat.className = "a-lat";
      lat.textContent = a.latencyMs == null ? "—" : a.latencyMs + " ms";

      const detail = document.createElement("span");
      detail.className = "a-detail";
      detail.textContent = a.detail || "—";
      detail.title = a.detail || "";

      item.append(no, proto, code, pill, lat, detail);
      list.appendChild(item);
    });
    wrap.appendChild(list);
    return wrap;
  }

  // ---- 结果表格渲染（本次结果与检测记录详情共用）----
  // 供应商分组：每个供应商一行主行；展开后是模型明细子行（模型行自身还能再展开看逐次尝试）。
  // 旧记录（没有 models[]）展开后仍是供应商级的逐次尝试面板。

  function protocolBadge(protocol) {
    const badge = document.createElement("span");
    badge.className = "proto";
    badge.textContent = protocolLabel(protocol);
    badge.title = "命中的协议：" + protocolLabel(protocol);
    return badge;
  }

  function statusPill(status, label) {
    const pill = document.createElement("span");
    pill.className = "pill " + (CLASS[status] || "idle");
    pill.textContent = label || statusLabel(status) || status || "";
    return pill;
  }

  // 展开按钮：原生 button + aria-expanded + 会旋转的 caret。
  function expandButton(ariaLabel, title) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "exp-btn";
    btn.setAttribute("aria-expanded", "false");
    btn.setAttribute("aria-label", ariaLabel);
    btn.title = title;
    const caret = document.createElement("span");
    caret.className = "caret";
    caret.setAttribute("aria-hidden", "true");
    caret.textContent = "▸";
    btn.appendChild(caret);
    return btn;
  }

  // 模型明细子行：模型名 + 协议徽标 | 状态胶囊 | 延迟 | 详情（第 2 列留空，形成分组缩进）。
  // 模型行自身也能展开看逐次尝试（独立的 aria-expanded 状态）。
  function buildModelRow(providerKey, model, hitPositions, expanded) {
    const m = model && typeof model === "object" ? model : {};
    const attempts = Array.isArray(m.attempts) ? m.attempts : [];
    const key = providerKey + "::m:" + String(m.model || "");

    const row = document.createElement("tr");
    row.className = "model-row";

    const tdExp = document.createElement("td");
    tdExp.className = "c-exp";
    let btn = null;
    let attemptsRow = null;

    if (attempts.length) {
      btn = expandButton("展开模型 " + (m.model || "") + " 的逐次尝试", "逐次尝试");
      tdExp.appendChild(btn);
      attemptsRow = document.createElement("tr");
      attemptsRow.className = "sub-row model-attempts";
      attemptsRow.hidden = true;
      const td = document.createElement("td");
      td.className = "sub-cell";
      td.colSpan = 6;
      const box = document.createElement("div");
      box.className = "nested";
      box.appendChild(attemptsPanel(attempts));
      td.appendChild(box);
      attemptsRow.appendChild(td);
    }

    // 分组缩进：供应商列留空，模型名从「模型」列开始。
    const tdSpacer = document.createElement("td");
    tdSpacer.className = "c-name spacer";

    const tdModel = document.createElement("td");
    tdModel.className = "c-model model model-name";
    const text = document.createElement("span");
    text.className = "model-text";
    text.title = m.model || "";
    if (hitPositions && hitPositions.size) renderHighlighted(text, m.model || "—", hitPositions);
    else text.textContent = m.model || "—";
    tdModel.appendChild(text);
    if (m.protocol) tdModel.appendChild(protocolBadge(m.protocol));

    const tdStatus = document.createElement("td");
    tdStatus.className = "c-status";
    tdStatus.appendChild(statusPill(m.status, m.label));

    const tdLatency = document.createElement("td");
    tdLatency.className = "c-lat latency " + latencyClass(m.latencyMs);
    tdLatency.textContent = m.latencyMs == null ? "—" : m.latencyMs + " ms";

    const tdDetail = document.createElement("td");
    tdDetail.className = "c-detail detail";
    const detail = m.detail || "";
    tdDetail.textContent = detail || "—";
    tdDetail.title = detail;

    row.append(tdExp, tdSpacer, tdModel, tdStatus, tdLatency, tdDetail);
    return { row, attemptsRow, btn, key, expanded };
  }

  function renderRows(target, results, options) {
    const opts = options && typeof options === "object" ? options : {};
    const expanded = opts.expanded instanceof Set ? opts.expanded : new Set();
    const tokens = Array.isArray(opts.tokens) ? opts.tokens : [];
    const searching = tokens.length > 0;
    const frag = document.createDocumentFragment();

    for (const r of Array.isArray(results) ? results : []) {
      const key = "p:" + String(r.id || "");
      const models = Array.isArray(r.models) ? r.models : [];
      const attempts = Array.isArray(r.attempts) ? r.attempts : [];
      // 搜索命中位置：没有搜索词时为 null，走纯文本渲染路径。
      const hits = searching ? matchProvider(r, tokens) : null;
      const nameHit = !!hits && (hits.name.size > 0 || hits.id.size > 0);
      const modelHits = hits ? hits.models : null;
      // 供应商名 / id 命中时显示全部模型；只有模型名命中时只显示命中的模型行。
      const modelIndexes = [];
      for (let i = 0; i < models.length; i++) {
        if (searching && !nameHit && !(modelHits && modelHits.has(i))) continue;
        modelIndexes.push(i);
      }
      const multi = models.length > 1;

      const tr = document.createElement("tr");
      tr.className = "row";

      const tdExp = document.createElement("td");
      tdExp.className = "c-exp";

      // 展开后要一起显示 / 隐藏的行：模型子行、模型级 attempts 子行，或旧记录的供应商级 attempts 子行。
      const panel = [];
      let btn = null;

      if (models.length) {
        for (const i of modelIndexes) {
          const built = buildModelRow(key, models[i], modelHits ? modelHits.get(i) : null, expanded);
          panel.push({ el: built.row, nested: false });
          if (built.attemptsRow) {
            panel.push({ el: built.attemptsRow, nested: true, key: built.key });
            const mBtn = built.btn;
            const mRow = built.row;
            const mSub = built.attemptsRow;
            const mKey = built.key;
            const applyModel = (open, persist) => {
              mBtn.setAttribute("aria-expanded", String(open));
              mSub.hidden = !open;
              mRow.classList.toggle("open", open);
              if (persist) {
                if (open) expanded.add(mKey);
                else expanded.delete(mKey);
              }
            };
            applyModel(expanded.has(mKey), false);
            let modelOpen = expanded.has(mKey);
            mBtn.addEventListener("click", () => {
              modelOpen = !modelOpen;
              applyModel(modelOpen, true);
            });
          }
        }
      } else if (attempts.length) {
        // 旧记录 / 兼容：没有模型明细，展开就是供应商级的逐次尝试面板。
        const subRow = document.createElement("tr");
        subRow.className = "sub-row";
        subRow.hidden = true;
        const tdSub = document.createElement("td");
        tdSub.className = "sub-cell";
        tdSub.colSpan = 6;
        tdSub.appendChild(attemptsPanel(attempts));
        subRow.appendChild(tdSub);
        panel.push({ el: subRow, nested: false });
      }

      if (panel.length) {
        btn = expandButton(
          "展开 " + (r.name || r.id || "该供应商") + (models.length ? " 的模型明细" : " 的逐次尝试"),
          models.length ? "模型明细" : "逐次尝试",
        );
        tdExp.appendChild(btn);
      }

      // 列类（c-name / c-model / c-status / c-lat / c-detail）必须与 thead 的 <th> 一致，
      // 否则窄屏隐藏某一列时表头与行会错位（行多一格，最后一列被挤成 0 宽）。
      const tdName = document.createElement("td");
      tdName.className = "name c-name";
      const nameText = r.name || r.id || "";
      const idText = r.id || "";
      const n = document.createElement("span");
      n.className = "n";
      n.title = nameText;
      const i = document.createElement("span");
      i.className = "i";
      i.title = idText;
      if (hits) {
        renderHighlighted(n, nameText, hits.name);
        renderHighlighted(i, idText, hits.id);
      } else {
        n.textContent = nameText;
        i.textContent = idText;
      }
      tdName.append(n, i);

      const tdModel = document.createElement("td");
      tdModel.className = "model c-model";
      if (multi) {
        // 多模型：主行只给汇总（N 个模型 · M 可用），明细在展开的模型子行里。
        const okCount = Number.isFinite(r.okModels) ? r.okModels : models.filter((m) => m.status === "ok").length;
        const countText = document.createElement("span");
        countText.className = "model-count";
        countText.textContent = models.length + " 个模型 · " + okCount + " 可用";
        countText.title = models.map((m) => m.model).join("\n");
        tdModel.appendChild(countText);
      } else {
        const modelText = document.createElement("span");
        modelText.className = "model-text";
        modelText.title = r.model || "";
        const modelHit = hits ? (models.length === 1 ? modelHits.get(0) : hits.model) : null;
        if (modelHit && modelHit.size) renderHighlighted(modelText, r.model || "—", modelHit);
        else modelText.textContent = r.model || "—";
        tdModel.appendChild(modelText);
        if (r.protocol) tdModel.appendChild(protocolBadge(r.protocol));
      }

      const tdStatus = document.createElement("td");
      tdStatus.className = "c-status";
      tdStatus.appendChild(statusPill(r.status, r.label));

      const tdLatency = document.createElement("td");
      tdLatency.className = "latency c-lat " + latencyClass(r.latencyMs);
      tdLatency.textContent = r.latencyMs == null ? "—" : r.latencyMs + " ms";
      if (multi) tdLatency.title = "可用模型平均延迟";

      const tdDetail = document.createElement("td");
      tdDetail.className = "detail c-detail";
      const detail = r.detail || "";
      tdDetail.textContent = detail || "—";
      tdDetail.title = detail;

      tr.append(tdExp, tdName, tdModel, tdStatus, tdLatency, tdDetail);
      frag.appendChild(tr);

      // 搜索激活时，命中的供应商自动展开，让模型子行直接可见。
      const openDefault = searching && models.length > 0;
      const applyPanel = (open, persist) => {
        for (const item of panel) item.el.hidden = !open || (item.nested && !expanded.has(item.key));
        if (btn) btn.setAttribute("aria-expanded", String(open));
        tr.classList.toggle("open", open);
        if (persist) {
          if (open) expanded.add(key);
          else expanded.delete(key);
        }
      };
      if (btn) {
        let panelOpen = openDefault || expanded.has(key);
        applyPanel(panelOpen, false);
        btn.addEventListener("click", () => {
          panelOpen = !panelOpen;
          applyPanel(panelOpen, true);
        });
      } else {
        applyPanel(false, false);
      }

      for (const item of panel) frag.appendChild(item.el);
    }
    target.replaceChildren(frag);
  }

  function fillChips(els, results) {
    const sum = countSummary(results);
    const total = Array.isArray(results) ? results.length : 0;
    els.total.textContent = String(total);
    els.ok.textContent = String(sum.ok);
    els.partial.textContent = String(sum.partial);
    els.bad.textContent = String(sum.bad);
    els.idle.textContent = String(sum.idle);
    // 计数为 0 的卡片弱化显示（仍然可点）。
    setChipZero(els.total, total === 0);
    setChipZero(els.ok, sum.ok === 0);
    setChipZero(els.partial, sum.partial === 0);
    setChipZero(els.bad, sum.bad === 0);
    setChipZero(els.idle, sum.idle === 0);
  }

  // 计数元素 -> 它所属的卡片按钮（.chip），用于切换弱化态。
  function setChipZero(el, zero) {
    const btn = el && typeof el.closest === "function" ? el.closest(".chip") : null;
    if (btn) btn.classList.toggle("zero", !!zero);
  }

  const mainChips = { total: cTotal, ok: cOk, partial: cPartial, bad: cBad, idle: cIdle };
  const detailChips = { total: dTotal, ok: dOk, partial: dPartial, bad: dBad, idle: dIdle };

  // ---- 检测范围面板 ----
  // 供应商超过这个数量时 chips 默认折叠成约 2 行，用「展开全部 N 个 / 收起」切换。
  const PICKER_COLLAPSE_THRESHOLD = 8;
  // 已选模型超过这个数量时，常驻的已选模型列表默认折叠成约 2 行。
  const MSEL_COLLAPSE_THRESHOLD = 10;

  function renderPicker() {
    const frag = document.createDocumentFragment();
    const running = isRunning();
    // 已指定模型时本次检测只测这些模型：供应商勾选被忽略，chips 整体弱化并禁用。
    const forced = modelsOverrideProviders();
    for (const p of providers) {
      const label = document.createElement("label");
      label.className = "pchip" + (selectedIds.has(p.id) ? " on" : "") + (p.off ? " off" : "");
      label.title = p.id;

      const box = document.createElement("input");
      box.type = "checkbox";
      box.className = "pchip-box";
      box.checked = selectedIds.has(p.id);
      box.disabled = running || forced;
      box.addEventListener("change", () => {
        if (box.checked) selectedIds.add(p.id);
        else selectedIds.delete(p.id);
        label.classList.toggle("on", box.checked);
        onProvidersChanged();
      });

      const name = document.createElement("span");
      name.className = "pchip-name";
      name.textContent = p.name || p.id;

      label.append(box, name);
      if (p.off) {
        const off = document.createElement("span");
        off.className = "pchip-off";
        off.textContent = "已停用";
        label.appendChild(off);
      }
      frag.appendChild(label);
    }
    pickerList.replaceChildren(frag);

    // 供应商很多时默认只显示约 2 行（.picker-list.collapsed），用「展开全部 N 个 / 收起」切换。
    const collapsible = providers.length > PICKER_COLLAPSE_THRESHOLD;
    pickerList.classList.toggle("collapsed", collapsible && !pickerExpanded);
    pickerToggle.hidden = !collapsible;
    pickerToggle.setAttribute("aria-expanded", String(collapsible && pickerExpanded));
    pickerToggle.textContent = collapsible && pickerExpanded ? "收起" : "展开全部 " + providers.length + " 个";

    if (!providers.length) {
      pickerHint.hidden = false;
      pickerHint.textContent =
        providerError || "没有读到供应商列表（providers.json 里没有供应商，或暂时读不到）；仍可直接点击「一键检测」检测全部供应商。";
    }
    updatePickerMeta();
    updateQuickButtons();
    syncModeButtons();
    syncProviderPickerState(running);
    renderModelList();
  }

  function updatePickerMeta() {
    const total = providers.length;
    const picked = selectedIds.size;
    pickCount.textContent = "已选 " + picked + " / 共 " + total;
    updateModeHint();
    if (!total) return; // 空列表的提示由 renderPicker 负责
    if (picked === 0 && !modelsOverrideProviders()) {
      pickerHint.hidden = false;
      pickerHint.textContent = "请至少选择一个供应商。";
    } else if (modelNote) {
      pickerHint.hidden = false;
      pickerHint.textContent = modelNote;
    } else {
      pickerHint.hidden = true;
      pickerHint.textContent = "";
    }
  }

  // ---- 超时设置（单模型单次协议尝试的超时）----
  const TIMEOUT_CHOICES = [10000, 30000, 60000, 90000];

  function secondsLabel(ms) {
    return Math.round(ms / 1000) + " 秒";
  }

  // 下拉里是否已有对应毫秒值的 option。
  function timeoutOptionExists(value) {
    const wanted = String(value);
    return [...timeoutSelect.options].some((opt) => opt.value === wanted);
  }

  // 补一个动态 option（data-dynamic="1"）：值不在 10 / 30 / 60 / 90 档位里时使用。
  function ensureTimeoutOption(value, label) {
    if (timeoutOptionExists(value)) return;
    const opt = document.createElement("option");
    opt.value = String(value);
    opt.dataset.dynamic = "1";
    opt.textContent = label;
    timeoutSelect.appendChild(opt);
  }

  // 超时下拉：固定 10 / 30 / 60 / 90 秒；服务默认值不在档位里时补「默认（N 秒）」，
  // 当前要选中的值（如从设置里恢复出来的自定义超时）不在任何选项里时补一项「N 秒」。
  // target 可选：恢复设置时显式传入要选中的毫秒值。
  function syncTimeoutOptions(target) {
    let wanted = target != null && Number.isFinite(Number(target)) ? Number(target) : null;
    if (wanted == null) {
      const current = Number(timeoutSelect.value);
      wanted = timeoutTouched && Number.isFinite(current) && current > 0 ? current : defaultTimeoutMs;
    }
    if (!Number.isFinite(wanted) || wanted <= 0) wanted = defaultTimeoutMs;

    if (!TIMEOUT_CHOICES.includes(defaultTimeoutMs)) {
      ensureTimeoutOption(defaultTimeoutMs, "默认（" + secondsLabel(defaultTimeoutMs) + "）");
    }
    if (!timeoutOptionExists(wanted)) {
      ensureTimeoutOption(wanted, secondsLabel(wanted));
    }
    // 清掉已经用不到的动态项：既不是服务默认值，也不是当前要选中的值。
    for (const opt of [...timeoutSelect.querySelectorAll('option[data-dynamic="1"]')]) {
      const value = Number(opt.value);
      if (value !== defaultTimeoutMs && value !== wanted) opt.remove();
    }
    timeoutSelect.value = String(wanted);
    // 值不在选项里时（极端情况）退回到 30 秒档，避免提交 NaN。
    if (!timeoutSelect.value) timeoutSelect.value = String(TIMEOUT_CHOICES[1]);
  }

  // ---- 自定义模型检测 ----
  // 模型来源范围（modelScope）：
  // - "all"（不限供应商）：全部供应商在网关里的模型（含已停用供应商，也含没在供应商 chips 里勾选的）
  // - "enabled"（启用的供应商）：只列 providers.json 里 off !== true 的供应商
  // 供应商勾选只决定「不指定模型」时的检测范围；一旦指定了模型，本次只测这些模型，忽略供应商勾选。
  function providerInModelScope(p) {
    if (!p) return false;
    if (modelScope === "enabled") return !p.off;
    return true;
  }

  // 当前范围内的模型（按 providers.json 顺序 + 网关模型顺序）。
  function scopedModelEntries() {
    const out = [];
    for (const p of providers) {
      if (!providerInModelScope(p)) continue;
      const models = Array.isArray(p.models) ? p.models : [];
      if (models.length) out.push({ provider: p, models });
    }
    return out;
  }

  // 有效的已选模型键：仍在「当前范围」的模型列表里，顺序 = providers.json + 网关顺序。
  function effectiveModelKeys() {
    const out = [];
    for (const { models } of scopedModelEntries()) {
      for (const m of models) {
        // 非文本模型不可勾选，不算有效已选。
        if (m.kind === "nontext") continue;
        if (selectedModels.has(m.id)) out.push(m.id);
      }
    }
    return out;
  }

  // 剔除失效的模型勾选：切换范围（如从「不限」切到「启用的供应商」）、模型从网关消失、供应商消失都会清掉对应项。
  function pruneSelectedModels() {
    const alive = new Set();
    for (const { models } of scopedModelEntries()) {
      for (const m of models) {
        // 非文本模型不可勾选，不算有效已选。
        if (m.kind === "nontext") continue;
        alive.add(m.id);
      }
    }
    for (const key of [...selectedModels]) {
      if (!alive.has(key)) selectedModels.delete(key);
    }
  }

  // 已指定模型：本次检测只测这些模型，供应商勾选被忽略。
  function modelsOverrideProviders() {
    return effectiveModelKeys().length > 0;
  }

  function modelKindLabel(kind) {
    if (kind === "embedding") return "向量";
    if (kind === "nontext") return "非文本 · 跳过";
    return "";
  }

  // 当前面板里「可见」的模型：按当前范围列全部供应商（或只列启用的供应商），
  // 再按搜索串（模型名 / 供应商名，大小写不敏感子串）过滤。
  function visibleModelEntries() {
    const query = modelSearch.trim().toLowerCase();
    const out = [];
    for (const { provider: p, models } of scopedModelEntries()) {
      const pname = (p.name || p.id).toLowerCase();
      const matched = models.filter((m) => {
        if (!query) return true;
        return m.id.toLowerCase().includes(query) || pname.includes(query);
      });
      if (matched.length) out.push({ provider: p, models: matched });
    }
    return out;
  }

  // 模型来源范围分段按钮的激活态（#model-scope-all / #model-scope-on）。
  function syncModelScopeButtons(runningArg) {
    const running = typeof runningArg === "boolean" ? runningArg : isRunning();
    const entries = [
      [modelScopeAll, "all"],
      [modelScopeOn, "enabled"],
    ];
    for (const [btn, key] of entries) {
      const on = modelScope === key;
      btn.classList.toggle("active", on);
      btn.setAttribute("aria-pressed", String(on));
      btn.disabled = running;
    }
  }

  // 切换模型来源范围：剔除不再属于新范围的已选模型，并同步所有计数与提示。
  function setModelScope(scope) {
    if (isRunning()) return;
    const next = scope === "enabled" ? "enabled" : "all";
    if (next === modelScope) return;
    modelScope = next;
    onModelsChanged();
  }

  // 已选模型常驻列表：无论自定义模型面板是否展开都直接列出已选定的模型（可单独移除 / 清空 / 折叠）。
  function renderSelectedModels(keys, running) {
    const has = keys.length > 0;
    modelSelected.hidden = !has;
    if (!has) {
      mselCount.textContent = "0";
      mselMeta.textContent = "";
      mselToggle.hidden = true;
      mselToggle.textContent = "展开全部";
      mselToggle.setAttribute("aria-expanded", "false");
      mselList.classList.remove("collapsed");
      mselClear.disabled = true;
      mselList.replaceChildren();
      return;
    }
    mselCount.textContent = String(keys.length);
    const providerIds = new Set(keys.map((key) => (key.indexOf("/") > 0 ? key.slice(0, key.indexOf("/")) : key)));
    mselMeta.textContent = "来自 " + providerIds.size + " 个供应商";
    const collapsible = keys.length > MSEL_COLLAPSE_THRESHOLD;
    const collapsed = collapsible && !mselExpanded;
    mselList.classList.toggle("collapsed", collapsed);
    mselToggle.hidden = !collapsible;
    mselToggle.textContent = collapsed ? "展开全部 " + keys.length + " 个" : "收起";
    mselToggle.setAttribute("aria-expanded", String(collapsible && mselExpanded));
    mselToggle.disabled = running;
    mselClear.disabled = running;

    const frag = document.createDocumentFragment();
    for (const key of keys) {
      const slash = key.indexOf("/");
      const providerId = slash > 0 ? key.slice(0, slash) : key;
      const modelName = slash > 0 ? key.slice(slash + 1) : key;
      const owner = providers.find((item) => item.id === providerId);

      const chip = document.createElement("span");
      chip.className = "msel-chip";
      chip.title = key;
      chip.dataset.key = key;

      const prov = document.createElement("span");
      prov.className = "msel-prov";
      prov.textContent = (owner && owner.name) || providerId;
      prov.title = providerId;

      const name = document.createElement("span");
      name.className = "msel-name";
      name.textContent = modelName;
      name.title = modelName;

      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "msel-x";
      remove.setAttribute("aria-label", "移除 " + key);
      remove.title = "移除";
      remove.textContent = "×";
      remove.disabled = running;
      remove.addEventListener("click", () => {
        if (isRunning()) return;
        selectedModels.delete(key);
        onModelsChanged();
      });

      chip.append(prov, name, remove);
      frag.appendChild(chip);
    }
    mselList.replaceChildren(frag);
  }

  // 渲染「自定义模型检测」面板：按当前范围列模型，按供应商分组，支持搜索过滤。
  function renderModelList() {
    const running = isRunning();
    const keys = effectiveModelKeys();
    modelToggle.textContent = keys.length ? "已指定 " + keys.length + " 个模型" : "自定义模型检测（可选）";
    modelToggle.classList.toggle("has-models", keys.length > 0);
    modelToggle.setAttribute("aria-expanded", String(modelPanelOpen));
    modelToggle.disabled = running;
    modelPanel.hidden = !modelPanelOpen;
    syncModelScopeButtons(running);
    modelCount.textContent = keys.length
      ? "已选 " + keys.length + " 个模型 · " + (modelScope === "enabled" ? "仅启用的供应商" : "不限供应商")
      : "未指定：将检测所选供应商的全部已勾选模型";
    modelSearchInput.disabled = running;
    modelAll.disabled = running;
    modelNone.disabled = running || keys.length === 0;
    // 已选模型常驻列表始终同步（不受面板展开 / 收起影响）。
    renderSelectedModels(keys, running);
    // 面板收起时不必重建列表（轮询每 450ms 会调到这里），展开时再渲染。
    if (!modelPanelOpen) return;

    const query = modelSearch.trim();
    const entries = visibleModelEntries();
    // 当前范围在网关里的模型总数（不受搜索影响）：用来区分「没有模型」与「搜索没命中」。
    let totalModels = 0;
    for (const { models } of scopedModelEntries()) totalModels += models.length;
    const frag = document.createDocumentFragment();
    let shown = 0;
    for (const { provider: p, models: matched } of entries) {
      const all = Array.isArray(p.models) ? p.models : [];

      const head = document.createElement("div");
      head.className = "mgroup";
      const title = document.createElement("span");
      title.className = "mgroup-name";
      title.textContent = p.name || p.id;
      title.title = p.id;
      head.appendChild(title);
      if (p.off) {
        // 已停用的供应商在「不限供应商」范围里仍会列出它的网关模型，这里标注一下，避免误以为能测通。
        const offTag = document.createElement("span");
        offTag.className = "mgroup-off";
        offTag.textContent = "已停用";
        head.appendChild(offTag);
      }
      const stat = document.createElement("span");
      stat.className = "mgroup-count";
      const selCount = all.filter((m) => selectedModels.has(m.id)).length;
      stat.textContent = selCount + " / " + all.length;
      head.appendChild(stat);
      frag.appendChild(head);

      const grid = document.createElement("div");
      grid.className = "mgrid";
      for (const m of matched) {
        shown++;
        const nonText = m.kind === "nontext";
        const chip = document.createElement("label");
        chip.className = "mchip" + (selectedModels.has(m.id) ? " on" : "") + (nonText ? " off" : "");
        chip.title = m.id;
        chip.dataset.model = m.id;

        const box = document.createElement("input");
        box.type = "checkbox";
        box.className = "mchip-box";
        box.dataset.model = m.id;
        box.checked = !nonText && selectedModels.has(m.id);
        box.disabled = nonText || running;
        box.addEventListener("change", () => {
          if (box.checked) selectedModels.add(m.id);
          else selectedModels.delete(m.id);
          chip.classList.toggle("on", box.checked);
          onModelsChanged();
        });

        const name = document.createElement("span");
        name.className = "mchip-name";
        // 只显示模型名（供应商已经在分组标题里了）。
        name.textContent = m.id.startsWith(p.id + "/") ? m.id.slice(p.id.length + 1) : m.id;

        chip.append(box, name);
        const tagText = modelKindLabel(m.kind);
        if (tagText) {
          const tag = document.createElement("span");
          tag.className = "mchip-tag" + (nonText ? " skip" : "");
          tag.textContent = tagText;
          chip.appendChild(tag);
        }
        grid.appendChild(chip);
      }
      frag.appendChild(grid);
    }

    if (!shown) {
      const emptyEl = document.createElement("p");
      emptyEl.className = "model-empty";
      if (totalModels > 0 && query) emptyEl.textContent = "没有匹配「" + query + "」的模型。";
      else if (totalModels > 0) emptyEl.textContent = "当前范围在网关里没有可用模型，可点击「刷新模型」重试。";
      else emptyEl.textContent = "当前范围没有读到模型，可点击「刷新模型」重试。";
      frag.appendChild(emptyEl);
    }
    modelList.replaceChildren(frag);
  }

  // 模型勾选变化：同步供应商区块的弱化 / 提示、模式联动、预估文案与主按钮，并自动保存检测设置。
  function onModelsChanged() {
    pruneSelectedModels();
    renderModelList();
    syncProviderPickerState();
    syncModeButtons();
    updateModeHint();
    syncRunButton();
    updatePickerMeta();
    scheduleSaveSettings();
  }

  // 供应商勾选变化：只影响「不指定模型」时的检测范围（不剔除模型勾选），并自动保存检测设置。
  function onProvidersChanged() {
    updatePickerMeta();
    syncModeButtons();
    syncRunButton();
    updateQuickButtons();
    scheduleSaveSettings();
  }

  // 已指定模型时：供应商 chips 置灰禁用（本次只测指定的模型，忽略供应商勾选），并在供应商区块给出提示。
  function syncProviderPickerState(runningArg) {
    const running = typeof runningArg === "boolean" ? runningArg : isRunning();
    const forced = modelsOverrideProviders();
    pickerList.classList.toggle("muted", forced);
    for (const box of pickerList.querySelectorAll("input[type=checkbox]")) {
      box.disabled = running || forced;
    }
    if (forced) {
      pickNote.hidden = false;
      pickNote.textContent =
        "已指定 " + effectiveModelKeys().length + " 个模型，本次只检测这些模型，忽略上方供应商勾选";
    } else {
      pickNote.hidden = true;
      pickNote.textContent = "";
    }
  }

  // ---- 检测粒度（逐个检测所选模型 / 每供应商 1 个代表模型）----
  // 指定了模型就强制逐个模型检测：此时「快速：每供应商 1 个」不可用。
  function modelsForced() {
    return effectiveModelKeys().length > 0;
  }

  function effectiveMode() {
    return modelsForced() ? "selected" : checkMode;
  }

  function syncModeButtons() {
    const running = isRunning();
    const forced = modelsForced();
    const mode = forced ? "selected" : checkMode;
    const entries = [
      [modeSelected, "selected"],
      [modeRep, "representative"],
    ];
    for (const [btn, key] of entries) {
      const on = mode === key;
      btn.classList.toggle("active", on);
      btn.setAttribute("aria-pressed", String(on));
      btn.disabled = running || (forced && key === "representative");
    }
    modeRep.title = forced ? "指定模型时按逐个模型检测" : "每个供应商只测 1 个最便宜的代表模型，快且省";
  }

  // 切换粒度只改前端状态与提示，不影响已勾选的供应商集合。
  function setCheckMode(mode) {
    if (isRunning()) return;
    if (mode === "representative" && modelsForced()) return;
    checkMode = mode === "representative" ? "representative" : "selected";
    syncModeButtons();
    updateModeHint();
    scheduleSaveSettings();
  }

  // 预估请求量：按 /api/providers 给出的 modelCount 累加；拿不到时给通用文案。
  function updateModeHint() {
    const pickedModels = effectiveModelKeys();
    if (pickedModels.length) {
      const providersHit = new Set(pickedModels.map((key) => key.split("/")[0]));
      const scopeText = modelScope === "enabled" ? "仅启用的供应商" : "不限供应商";
      modeHint.textContent =
        "将检测指定的 " + pickedModels.length + " 个模型（来自 " + providersHit.size + " 个供应商 · " + scopeText + "）";
      return;
    }
    const picked = providers.filter((p) => selectedIds.has(p.id));
    const count = picked.length;
    if (checkMode === "representative") {
      modeHint.textContent = count
        ? "每个供应商只测 1 个代表模型（约 " + count + " 次请求）"
        : "每个供应商只测 1 个代表模型（1 次请求起）";
      return;
    }
    const known = picked.filter((p) => !p.off && Number.isFinite(p.modelCount));
    const unknown = picked.filter((p) => !p.off && !Number.isFinite(p.modelCount));
    const sum = known.reduce((n, p) => n + p.modelCount, 0);
    if (!count) {
      modeHint.textContent = "将逐个检测每个供应商已勾选的模型（非文本模型会自动跳过）";
    } else if (!unknown.length) {
      // modelCount 是网关可见模型数，含生图 / 语音等非文本模型（探测时会跳过），所以这是上界。
      modeHint.textContent =
        "将逐个检测 " + count + " 个供应商已勾选的 " + sum + " 个模型（生图 / 语音等非文本模型会自动跳过）";
    } else {
      modeHint.textContent =
        "将逐个检测 " + count + " 个供应商已勾选的模型（已读到 " + sum + " 个，其余供应商的模型数暂不可知；非文本模型会跳过）";
    }
  }

  function updateQuickButtons() {
    const running = isRunning();
    pickAll.disabled = running || !providers.length;
    pickNone.disabled = running || !providers.length;
    pickOn.disabled = running || !providers.some((p) => !p.off);
    refreshModels.disabled = running || refreshingModels;
    refreshModels.textContent = refreshingModels ? "刷新中…" : "刷新模型";
  }

  function syncPickerDisabled(running) {
    timeoutSelect.disabled = running;
    settingsReset.disabled = running;
    updateQuickButtons();
    syncModeButtons();
    syncProviderPickerState(running);
    renderModelList();
  }

  // 主按钮文案：指定模型时「检测 N 个模型」；否则全选「一键检测」、子集「检测所选 (N)」、未选禁用；运行中「检测中…」。
  // 运行中按钮仍可点击（点击只切回「本次结果」页，不会重复启动检测）。
  function syncRunButton() {
    if (isRunning()) {
      runBtn.disabled = false;
      runBtn.classList.add("busy");
      runBtn.textContent = "检测中…";
      return;
    }
    runBtn.classList.remove("busy");
    // 指定了模型：只测这些模型（忽略供应商勾选），按钮直接给出模型数量。
    const chosenModels = effectiveModelKeys();
    if (chosenModels.length) {
      runBtn.disabled = false;
      runBtn.textContent = "检测 " + chosenModels.length + " 个模型";
      return;
    }
    if (!providers.length) {
      runBtn.disabled = false;
      runBtn.textContent = "一键检测";
      return;
    }
    const picked = selectedIds.size;
    if (picked === 0) {
      runBtn.disabled = true;
      runBtn.textContent = "请先选择供应商";
      return;
    }
    if (picked >= providers.length) {
      runBtn.disabled = false;
      runBtn.textContent = "一键检测";
      return;
    }
    runBtn.disabled = false;
    runBtn.textContent = "检测所选 (" + picked + ")";
  }

  // 新供应商默认选中；仍然存在的供应商保留原来的勾选状态。
  // 首次拿到供应商列表且有待恢复的检测设置时，先把设置写进状态（knownIds / selectedIds / 已选模型 / 超时等），
  // 再走常规流程，这样「新供应商默认选中」不会把未保存的供应商加回来。
  function applyProviders(list, meta) {
    const saved = !settingsReady && pendingSettings && list.length ? pendingSettings : null;
    if (saved) restoreSettingsBeforeProviders(saved, list);
    const next = new Set();
    for (const p of list) {
      if (!knownIds.has(p.id) || selectedIds.has(p.id)) next.add(p.id);
    }
    knownIds = new Set(list.map((p) => p.id));
    providers = list;
    selectedIds = next;
    providerError = "";
    if (meta && typeof meta === "object") {
      if (Number.isInteger(meta.defaultTimeoutMs)) defaultTimeoutMs = meta.defaultTimeoutMs;
      if (typeof meta.magpieVersion === "string") magpieVersion = meta.magpieVersion;
    }
    pruneSelectedModels();
    syncTimeoutOptions();
    renderPicker();
    syncRunButton();
    if (saved) {
      pendingSettings = null;
      settingsReady = true;
      showRestoredSettingsStatus(saved);
    } else if (!settingsReady && !pendingSettings) {
      // 没有待恢复的设置（读取失败 / 服务端返回空）：静默使用默认值，状态保持默认文案。
      settingsReady = true;
    }
    // 版本号 / 超时默认值可能变了：重画一次页脚（有结果时）。
    if (lastJob && Array.isArray(lastJob.results) && lastJob.results.length) refreshRunView();
  }

  async function fetchProviders() {
    const res = await fetch("api/providers", { cache: "no-store" });
    if (!res.ok) throw new Error("HTTP " + res.status);
    const body = await res.json();
    const list = Array.isArray(body && body.providers) ? body.providers : [];
    const mapped = list
      .filter((p) => p && typeof p.id === "string" && p.id)
      .map((p) => ({
        id: p.id,
        name: typeof p.name === "string" && p.name.trim() ? p.name : p.id,
        off: !!p.off,
        // 网关可见（即用户勾选）的模型数量；拿不到时为 null。
        modelCount: Number.isFinite(p.modelCount) ? p.modelCount : null,
        // 该供应商在网关里的模型（网关顺序），kind: chat | embedding | nontext。
        models: Array.isArray(p.models)
          ? p.models
              .filter((m) => m && typeof m.id === "string" && m.id)
              .map((m) => ({
                id: m.id,
                kind: m.kind === "embedding" ? "embedding" : m.kind === "nontext" ? "nontext" : "chat",
              }))
          : [],
      }));
    const timeout = Number(body && body.defaultTimeoutMs);
    return {
      providers: mapped,
      defaultTimeoutMs: Number.isInteger(timeout) && timeout >= 1000 && timeout <= 300000 ? timeout : 30000,
      magpieVersion: body && typeof body.magpieVersion === "string" ? body.magpieVersion : "",
    };
  }

  // 检测结束后刷新一次供应商列表（保留仍然存在的选中项）。
  async function refreshProviders() {
    try {
      const fresh = await fetchProviders();
      applyProviders(fresh.providers, fresh);
    } catch {
      // 刷新失败就沿用现有列表，不打扰用户。
    }
  }

  // 「刷新模型」按钮：重新拉 /api/providers（服务端每次实时读网关 /v1/models），
  // 更新供应商、modelCount、models 与默认超时，保留仍然存在的勾选。
  async function onRefreshModelsClick() {
    if (isRunning() || refreshingModels) return;
    refreshingModels = true;
    modelNote = "";
    updateQuickButtons();
    try {
      const fresh = await fetchProviders();
      applyProviders(fresh.providers, fresh);
      modelNote = "";
    } catch (e) {
      // 刷新失败不阻塞使用：给一句温和提示，继续用当前列表。
      modelNote = "刷新模型失败：" + errText(e) + "（仍可用当前列表检测）";
    } finally {
      refreshingModels = false;
      updateQuickButtons();
      updatePickerMeta();
      renderModelList();
    }
  }

  // ---- 本次结果 ----
  function modeLabel(mode) {
    return mode === "representative" ? MODE_LABEL.representative : MODE_LABEL.selected;
  }

  function scopeText(item) {
    const mode = item && (item.mode === "selected" || item.mode === "representative") ? item.mode : "";
    const suffix = mode ? " · " + (mode === "selected" ? "逐个模型" : "快速") : "";
    // 指定模型检测：范围文案优先说明指定了多少个模型。
    const models = item && Array.isArray(item.modelFilter) ? item.modelFilter : [];
    if (models.length) return "指定 " + models.length + " 个模型" + suffix;
    if (item && item.scope === "selected") {
      const n = Array.isArray(item.selected) ? item.selected.length : 0;
      return "指定 " + n + " 个供应商" + suffix;
    }
    return "全量检测" + suffix;
  }

  // 自定义模型检测的「模型范围」文案：all = 不限供应商；enabled = 启用的供应商；其余（旧记录）→ "—"。
  function scopeRangeLabel(scope) {
    if (scope === "all") return "不限供应商";
    if (scope === "enabled") return "启用的供应商";
    return "—";
  }

  // 页脚里的 magpie 版本：未知（旧版没有 gateway.json 的 version）时不显示。
  function versionNote() {
    return magpieVersion ? "magpie " + magpieVersion : "";
  }

  function render(job) {
    lastJob = job;
    const results = Array.isArray(job.results) ? job.results : [];
    const running = !!job.running;

    // 检测由「运行中」变为「已结束」：刷新供应商列表与历史列表。
    if (!running && (sawRunning || awaitingFinish)) {
      sawRunning = false;
      awaitingFinish = false;
      onRunFinished();
    } else if (running) {
      sawRunning = true;
    }

    syncPickerDisabled(running);
    syncRunButton();

    if (job.error) {
      banner.hidden = false;
      banner.textContent = job.error;
    } else {
      banner.hidden = true;
      banner.textContent = "";
    }

    if (!results.length) {
      chips.hidden = true;
      runSearchbar.hidden = true;
      progress.hidden = true;
      tbl.hidden = true;
      filterEmpty.hidden = true;
      filterEmptyText.textContent = "";
      empty.hidden = false;
      empty.textContent = running ? "正在读取供应商与模型列表…" : "还没有检测结果。点击右上角「一键检测」开始。";
      // 没有结果时页脚只留 magpie 版本，方便排查兼容问题（未知时不显示）。
      foot.textContent = running ? "" : versionNote();
      return;
    }

    chips.hidden = false;
    runSearchbar.hidden = false;
    fillChips(mainChips, results);
    syncRunFilterChips();

    if (running) {
      progress.hidden = false;
      const total = job.total || results.length;
      const done = Math.min(job.done || 0, total);
      // 模型级进度只在有待测模型时显示，避免代表模型模式多一层噪音。
      const modelTotal = Number.isFinite(job.modelTotal) ? job.modelTotal : 0;
      const modelDone = Math.min(job.modelDone || 0, modelTotal);
      const ratio = modelTotal > 0 ? modelDone / modelTotal : total ? done / total : 0;
      barFill.style.width = (ratio ? Math.round(ratio * 100) : 0) + "%";
      progressText.textContent =
        "检测中 " + done + " / " + total + " 供应商" + (modelTotal > 0 ? " · 模型 " + modelDone + " / " + modelTotal : "");
    } else {
      progress.hidden = true;
    }

    empty.hidden = true;
    tbl.hidden = false;
    renderRunRows(results, job, running);
  }

  // 空结果提示文案：区分「仅筛选」「仅搜索」「两者叠加」三种上下文。
  function emptyRunText(filtered, searching, query) {
    if (filtered && searching) return "没有符合当前筛选与搜索「" + query + "」的供应商。";
    if (searching) return "没有找到匹配「" + query + "」的供应商。";
    return "没有符合「" + filterLabel(runFilter) + "」筛选的供应商。";
  }

  // 空结果一键重置按钮的文案（点一下同时清掉筛选与搜索）。
  function resetRunLabel(filtered, searching) {
    if (filtered && searching) return "清除筛选与搜索";
    if (searching) return "清空搜索";
    return "查看全部";
  }

  // 按 runFilter + 搜索词渲染「本次结果」的行、空提示与页脚；卡片计数永远基于全部结果。
  function renderRunRows(results, job, running) {
    const list = Array.isArray(results) ? results : [];
    const byFilter = filterResults(list, runFilter);
    const tokens = tokenizeQuery(runSearch);
    const shown = tokens.length ? applySearch(byFilter, runSearch) : byFilter;
    renderRows(tbody, shown, { expanded: runExpanded, tokens: tokens });

    const filtered = runFilter !== "all";
    const searching = tokens.length > 0;
    const query = runSearch.trim();
    if (!shown.length && (filtered || searching)) {
      filterEmpty.hidden = false;
      filterEmptyText.textContent = emptyRunText(filtered, searching, query);
      filterEmptyReset.textContent = resetRunLabel(filtered, searching);
    } else {
      filterEmpty.hidden = true;
      filterEmptyText.textContent = "";
    }
    tbl.hidden = false;
    // 0 行时连表头一起隐藏，只留空态提示
    tbl.classList.toggle("no-rows", !shown.length);

    const notes = [];
    if (filtered) {
      notes.push("已筛选：" + filterLabel(runFilter) + "（" + byFilter.length + " / " + list.length + "）");
    }
    if (searching) notes.push("搜索「" + query + "」（" + shown.length + " / " + list.length + "）");
    const note = notes.join(" · ");
    if (running) {
      foot.textContent = note;
      return;
    }

    const parts = [];
    if (job && job.finishedAt) parts.push("上次检测 " + fmtTime(job.finishedAt));
    parts.push(
      "范围：" +
        (job && Array.isArray(job.selected) && job.selected.length
          ? "指定 " + job.selected.length + " 个供应商"
          : "全量检测"),
    );
    if (job && job.mode) parts.push("模式：" + modeLabel(job.mode));
    if (job && Array.isArray(job.modelFilter) && job.modelFilter.length) {
      parts.push("指定模型 " + job.modelFilter.length + " 个");
      if (job.providerScope === "all" || job.providerScope === "enabled") {
        parts.push("模型范围：" + scopeRangeLabel(job.providerScope));
      }
    }
    if (job && job.gateway) parts.push("网关 " + job.gateway);
    const version = versionNote();
    if (version) parts.push(version);
    if (note) parts.push(note);
    parts.push("点每行左侧箭头可看模型明细与逐次协议尝试");
    foot.textContent = parts.join(" · ");
  }

  // 同步「本次结果」四张卡片的激活态。
  function syncRunFilterChips() {
    for (const btn of chips.querySelectorAll(".chip")) {
      btn.setAttribute("aria-pressed", String(btn.dataset.filter === runFilter));
    }
  }

  function setRunFilter(kind) {
    runFilter = normalizeFilter(kind);
    syncRunFilterChips();
    refreshRunView();
  }

  // 只重绘「本次结果」的行与页脚，不动进度 / 按钮 / 搜索框等其它状态。
  function refreshRunView() {
    const job = lastJob;
    if (!job) return;
    const results = Array.isArray(job.results) ? job.results : [];
    if (!results.length) return;
    renderRunRows(results, job, !!job.running);
  }

  // 清除按钮只在输入框有内容时显示。
  function syncSearchClear(input, clearBtn) {
    if (!input || !clearBtn) return;
    clearBtn.hidden = !input.value;
  }

  // 搜索框通用绑定：实时过滤、IME 组合期间不过滤、Esc 清空、清除按钮清空并回焦。
  function bindSearchBox(input, clearBtn, onChange, onClear) {
    let composing = false;
    input.addEventListener("compositionstart", () => {
      composing = true;
    });
    input.addEventListener("compositionend", () => {
      composing = false;
      onChange(input.value);
    });
    input.addEventListener("input", () => {
      // 拼音 / 输入法组合中间态不过滤，等组合结束再过滤
      if (composing) return;
      onChange(input.value);
    });
    input.addEventListener("keydown", (e) => {
      if (e.key !== "Escape" || !input.value) return;
      e.preventDefault();
      onClear();
    });
    clearBtn.addEventListener("click", () => {
      onClear();
      input.focus();
    });
  }

  // 设置「本次结果」的搜索串（同步输入框、清除按钮并重绘行）。
  function setRunSearch(value) {
    runSearch = typeof value === "string" ? value : "";
    if (runSearchInput.value !== runSearch) runSearchInput.value = runSearch;
    syncSearchClear(runSearchInput, runSearchClear);
    refreshRunView();
  }

  // 设置详情视图的搜索串（同步输入框、清除按钮并重绘详情表格）。
  function setDetailSearch(value) {
    detailSearch = typeof value === "string" ? value : "";
    if (detailSearchInput.value !== detailSearch) detailSearchInput.value = detailSearch;
    syncSearchClear(detailSearchInput, detailSearchClear);
    renderDetailTable();
  }

  async function fetchState() {
    const res = await fetch("api/state", { cache: "no-store" });
    if (!res.ok) throw new Error("HTTP " + res.status);
    return res.json();
  }

  function stopPolling() {
    if (pollTimer) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
  }

  function schedulePoll() {
    stopPolling();
    pollTimer = setTimeout(async () => {
      try {
        const job = await fetchState();
        render(job);
        if (job.running) schedulePoll();
      } catch (e) {
        foot.textContent = "无法连接本地体检服务：" + errText(e);
        schedulePoll();
      }
    }, 450);
  }

  // 一次检测结束后：刷新供应商列表；历史列表与标签页计数也刷新一次。
  // 如果之前打开过某条记录的详情，这里先退出详情回到列表：loadHistory() 在详情态不会重绘列表，
  // 否则新完成的这次检测（或重启后恢复出来的「已中断」记录）在「检测记录」里看不到。
  function onRunFinished() {
    if (detailId) closeDetail();
    refreshProviders();
    loadHistory();
  }

  // ---- 标签页 ----
  function switchTab(tab) {
    activeTab = tab === "history" ? "history" : "run";
    const isHist = activeTab === "history";
    tabRun.classList.toggle("active", !isHist);
    tabHistory.classList.toggle("active", isHist);
    tabRun.setAttribute("aria-selected", String(!isHist));
    tabHistory.setAttribute("aria-selected", String(isHist));
    panelRun.hidden = isHist;
    panelHistory.hidden = !isHist;
    if (isHist) loadHistory();
  }

  // ---- 检测记录 ----
  function updateHistoryTab() {
    tabHistory.textContent = "检测记录 (" + historyItems.length + ")";
  }

  // 已选集合里不存在的 id 自动剔除（列表刷新 / 删除之后）。
  function pruneSelection() {
    const alive = new Set(historyItems.map((item) => item.id));
    for (const id of [...historySelected]) {
      if (!alive.has(id)) historySelected.delete(id);
    }
  }

  function syncCheckAll() {
    const total = historyItems.length;
    let picked = 0;
    for (const item of historyItems) {
      if (historySelected.has(item.id)) picked++;
    }
    histCheckAll.disabled = total === 0;
    histCheckAll.checked = total > 0 && picked === total;
    histCheckAll.indeterminate = picked > 0 && picked < total;
  }

  function bulkLabel(armedNow) {
    const n = historySelected.size;
    return armedNow ? "再点一次确认删除 (" + n + ")" : "删除所选 (" + n + ")";
  }

  function updateBulkBar() {
    const n = historySelected.size;
    histSelected.textContent = "已选 " + n + " 条";
    histBulk.disabled = n === 0;
    if (!isArmed("bulk")) histBulk.textContent = bulkLabel(false);
  }

  async function loadHistory() {
    try {
      const res = await fetch("api/history", { cache: "no-store" });
      if (!res.ok) throw new Error("HTTP " + res.status);
      const body = await res.json();
      historyItems = Array.isArray(body && body.items) ? body.items : [];
      historyError = "";
    } catch (e) {
      historyError = "无法读取检测记录：" + errText(e);
    }
    pruneSelection();
    updateHistoryTab();
    if (!detailId) renderHistory();
  }

  function renderHistory() {
    disarmConfirm();
    pruneSelection();
    updateHistoryTab();

    histNote.textContent = historyItems.length ? "共 " + historyItems.length + " 条，最多保留最近 50 条。" : "";
    histClear.disabled = !historyItems.length;
    histClear.textContent = histClear.dataset.label || "清空历史";

    if (historyError) {
      histErrorBox.hidden = false;
      histErrorBox.textContent = historyError;
    } else {
      histErrorBox.hidden = true;
      histErrorBox.textContent = "";
    }

    syncCheckAll();
    updateBulkBar();

    if (!historyItems.length) {
      histTbl.hidden = true;
      histEmpty.hidden = false;
      histEmpty.textContent = "还没有检测记录。";
      histTbody.replaceChildren();
      return;
    }

    histEmpty.hidden = true;
    histTbl.hidden = false;

    const frag = document.createDocumentFragment();
    for (const item of historyItems) {
      const tr = document.createElement("tr");
      tr.className = "hrow";
      if (historySelected.has(item.id)) tr.classList.add("picked");

      // 复选框列
      const tdCheck = document.createElement("td");
      tdCheck.className = "col-check";
      const box = document.createElement("input");
      box.type = "checkbox";
      box.className = "row-check";
      box.checked = historySelected.has(item.id);
      box.setAttribute("aria-label", "选择 " + fmtDateTime(item.finishedAt || item.startedAt) + " 的记录");
      box.addEventListener("click", (e) => e.stopPropagation());
      box.addEventListener("change", () => {
        if (box.checked) historySelected.add(item.id);
        else historySelected.delete(item.id);
        tr.classList.toggle("picked", box.checked);
        syncCheckAll();
        updateBulkBar();
      });
      tdCheck.appendChild(box);

      // 列类与 thead 保持一致（col-check / col-time / col-scope / col-sum / col-actions），
      // 窄屏隐藏「范围」列时表头与行才不会错位。
      const tdTime = document.createElement("td");
      tdTime.className = "time col-time";
      tdTime.textContent = fmtDateTime(item.finishedAt || item.startedAt);
      tdTime.title = tdTime.textContent;

      const tdScope = document.createElement("td");
      tdScope.className = "scope col-scope";
      tdScope.textContent = scopeText(item);
      if (Array.isArray(item.modelFilter) && item.modelFilter.length) tdScope.title = item.modelFilter.join(", ");
      else if (Array.isArray(item.selected) && item.selected.length) tdScope.title = item.selected.join(", ");

      const tdSum = document.createElement("td");
      tdSum.className = "sum col-sum";
      const sum = item.summary && typeof item.summary === "object" ? item.summary : { ok: 0, partial: 0, bad: 0, idle: 0 };
      const parts = [
        ["ok", "可用", sum.ok],
        ["partial", "部分", sum.partial],
        ["bad", "异常", sum.bad],
        ["idle", "停用", sum.idle],
      ];
      for (const [cls, text, value] of parts) {
        // 汇总徽标也是按钮：点击直接打开这条记录，并预选对应筛选（ok / partial / bad / idle）。
        const badge = document.createElement("button");
        badge.type = "button";
        badge.className = "sumbadge " + cls;
        badge.textContent = text + " " + (Number.isFinite(value) ? value : 0);
        badge.title = "点击查看这条记录里「" + text + "」的供应商";
        badge.addEventListener("click", (e) => {
          e.stopPropagation();
          openDetail(item.id, cls);
        });
        tdSum.appendChild(badge);
      }

      const tdActions = document.createElement("td");
      tdActions.className = "actions col-actions";

      const viewBtn = document.createElement("button");
      viewBtn.type = "button";
      viewBtn.className = "mini";
      viewBtn.textContent = "查看";
      viewBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        openDetail(item.id);
      });

      const delBtn = document.createElement("button");
      delBtn.type = "button";
      delBtn.className = "mini danger";
      delBtn.dataset.label = "删除";
      delBtn.dataset.armedLabel = "再点一次确认删除";
      delBtn.textContent = "删除";
      delBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        onDeleteClick(item.id, delBtn);
      });

      tdActions.append(viewBtn, delBtn);

      // 点击整行（除复选框 / 按钮外）也能查看这条记录
      tr.addEventListener("click", (e) => {
        const target = e.target;
        if (target && typeof target.closest === "function" && target.closest("input, button, a")) return;
        openDetail(item.id);
      });

      tr.append(tdCheck, tdTime, tdScope, tdSum, tdActions);
      frag.appendChild(tr);
    }
    histTbody.replaceChildren(frag);
    syncCheckAll();
  }

  function addMeta(label, value, wrap) {
    const box = document.createElement("span");
    box.className = "m" + (wrap ? " wide" : "");
    const k = document.createElement("span");
    k.className = "mk";
    k.textContent = label;
    const v = document.createElement("b");
    v.textContent = value;
    v.title = value;
    if (wrap) v.classList.add("wrap");
    box.append(k, v);
    detailMeta.appendChild(box);
  }

  function filterResults(results, kind) {
    const list = Array.isArray(results) ? results : [];
    const key = normalizeFilter(kind);
    if (key === "all") return list;
    return list.filter((r) => r && matchFilter(r.status, key));
  }

  function renderDetailTable() {
    const record = detailRecord;
    if (!record) return;
    const results = Array.isArray(record.results) ? record.results : [];
    fillChips(detailChips, results);
    dChips.hidden = !results.length;
    detailFilters.hidden = !results.length;
    detailSearchbar.hidden = !results.length;

    if (!results.length) {
      dTbl.hidden = true;
      dNoResult.hidden = true;
      dEmpty.hidden = false;
      dTbody.replaceChildren();
      return;
    }
    dEmpty.hidden = true;

    const filtered = filterResults(results, detailFilter);
    const tokens = tokenizeQuery(detailSearch);
    const shown = tokens.length ? applySearch(filtered, detailSearch) : filtered;
    if (!shown.length) {
      dTbl.hidden = true;
      dNoResult.hidden = false;
      dNoResult.textContent = emptyDetailText(detailFilter !== "all", tokens.length > 0, detailSearch.trim());
      dTbody.replaceChildren();
      return;
    }
    dNoResult.hidden = true;
    dTbl.hidden = false;
    renderRows(dTbody, shown, { expanded: detailExpanded, tokens: tokens });
  }

  // 详情空结果文案：区分「仅筛选」「仅搜索」「两者叠加」。
  function emptyDetailText(filtered, searching, query) {
    if (filtered && searching) return "没有符合当前筛选与搜索的记录。";
    if (searching) return "没有找到匹配「" + query + "」的记录。";
    return "该筛选下没有记录。";
  }

  // 详情视图的筛选：分段按钮与 #d-chips 五张卡片双向同步。
  function setDetailFilter(kind) {
    detailFilter = normalizeFilter(kind);
    const buttons = [
      [filterAll, "all"],
      [filterOk, "ok"],
      [filterPartial, "partial"],
      [filterBad, "bad"],
      [filterIdle, "idle"],
    ];
    for (const [btn, key] of buttons) {
      const on = detailFilter === key;
      btn.classList.toggle("active", on);
      btn.setAttribute("aria-pressed", String(on));
    }
    for (const btn of dChips.querySelectorAll(".chip")) {
      btn.setAttribute("aria-pressed", String(btn.dataset.filter === detailFilter));
    }
    renderDetailTable();
  }

  function renderDetail(record, initialFilter) {
    detailRecord = record;
    detailExpanded = new Set();
    // 打开一条记录时清空上一次的详情搜索
    detailSearch = "";
    detailSearchInput.value = "";
    syncSearchClear(detailSearchInput, detailSearchClear);
    detailMeta.replaceChildren();
    addMeta("完成时间", fmtDateTime(record.finishedAt || record.startedAt));
    addMeta("范围", scopeText(record));
    addMeta("模式", modeLabel(record.mode));
    addMeta("超时", Number.isFinite(record.timeoutMs) ? secondsLabel(record.timeoutMs) : "—");
    addMeta("网关", record.gateway || "—");
    if (Array.isArray(record.modelFilter) && record.modelFilter.length) {
      addMeta("指定模型", record.modelFilter.join(", "), true);
      // 模型来源范围：旧记录没有 providerScope（null）时显示「—」。
      addMeta("模型范围", scopeRangeLabel(record.providerScope));
    }
    if (Array.isArray(record.selected) && record.selected.length) {
      addMeta("已选供应商", record.selected.join(", "), true);
    }

    if (record.error) {
      dBanner.hidden = false;
      dBanner.textContent = record.error;
    } else {
      dBanner.hidden = true;
      dBanner.textContent = "";
    }

    // 打开一条新记录时默认看全部，除非调用方指定了筛选（如点汇总徽标进入）。
    setDetailFilter(initialFilter);
  }

  async function openDetail(id, initialFilter) {
    disarmConfirm();
    try {
      const res = await fetch("api/history/" + encodeURIComponent(id), { cache: "no-store" });
      if (res.status === 404) {
        // 记录可能已被清掉，刷新一次列表即可。
        detailId = null;
        detailRecord = null;
        histDetailView.hidden = true;
        histListView.hidden = false;
        await loadHistory();
        return;
      }
      if (!res.ok) throw new Error("HTTP " + res.status);
      const body = await res.json();
      const record = body && body.record;
      if (!record) throw new Error("返回数据格式不对");
      detailId = record.id || id;
      renderDetail(record, initialFilter);
      histListView.hidden = true;
      histDetailView.hidden = false;
    } catch (e) {
      historyError = "无法读取这条记录：" + errText(e);
      renderHistory();
    }
  }

  function closeDetail() {
    detailId = null;
    detailRecord = null;
    detailSearch = "";
    detailSearchInput.value = "";
    syncSearchClear(detailSearchInput, detailSearchClear);
    histDetailView.hidden = true;
    histListView.hidden = false;
    renderHistory();
  }

  // ---- 二次点击确认 ----
  function disarmConfirm() {
    if (armed.timer) {
      clearTimeout(armed.timer);
      armed.timer = null;
    }
    if (armed.btn) {
      armed.btn.classList.remove("armed");
      if (typeof armed.restore === "function") armed.restore();
      else armed.btn.textContent = armed.btn.dataset.label || armed.btn.textContent;
    }
    armed.key = "";
    armed.btn = null;
    armed.restore = null;
  }

  function armConfirm(key, btn, options) {
    disarmConfirm();
    const opts = options && typeof options === "object" ? options : {};
    armed.key = key;
    armed.btn = btn;
    armed.restore = typeof opts.restore === "function" ? opts.restore : null;
    btn.textContent = typeof opts.armedLabel === "string" ? opts.armedLabel : btn.dataset.armedLabel || btn.textContent;
    btn.classList.add("armed");
    armed.timer = setTimeout(() => {
      disarmConfirm();
    }, 5000);
  }

  function isArmed(key) {
    return armed.key === key;
  }

  async function onDeleteClick(id, btn) {
    const key = "del:" + id;
    if (!isArmed(key)) {
      armConfirm(key, btn);
      return;
    }
    disarmConfirm();
    try {
      const res = await fetch("api/history/" + encodeURIComponent(id), { method: "DELETE" });
      if (!res.ok && res.status !== 404) throw new Error("HTTP " + res.status);
      historySelected.delete(id);
    } catch (e) {
      historyError = "删除失败：" + errText(e);
    }
    if (detailId === id) {
      detailId = null;
      detailRecord = null;
      histDetailView.hidden = true;
      histListView.hidden = false;
    }
    await loadHistory();
  }

  async function onBulkDeleteClick(btn) {
    const ids = [...historySelected];
    if (!ids.length) return;
    const key = "bulk";
    if (!isArmed(key)) {
      armConfirm(key, btn, {
        armedLabel: "再点一次确认删除 (" + ids.length + ")",
        restore: () => {
          btn.textContent = bulkLabel(false);
        },
      });
      return;
    }
    disarmConfirm();
    try {
      const res = await fetch("api/history/delete", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ids }),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.message || "HTTP " + res.status);
      }
      const body = await res.json();
      const removed = Array.isArray(body && body.ids) ? body.ids : ids;
      for (const id of removed) historySelected.delete(id);
      historyError = "";
    } catch (e) {
      historyError = "批量删除失败：" + errText(e);
    }
    await loadHistory();
  }

  async function onClearClick(btn) {
    const key = "clear";
    if (!isArmed(key)) {
      armConfirm(key, btn);
      return;
    }
    disarmConfirm();
    try {
      const res = await fetch("api/history", { method: "DELETE" });
      if (!res.ok) throw new Error("HTTP " + res.status);
      historySelected.clear();
    } catch (e) {
      historyError = "清空失败：" + errText(e);
    }
    detailId = null;
    detailRecord = null;
    histDetailView.hidden = true;
    histListView.hidden = false;
    await loadHistory();
  }

  async function onDetailDeleteClick(btn) {
    const id = detailId;
    if (!id) return;
    const key = "detail-del";
    if (!isArmed(key)) {
      armConfirm(key, btn);
      return;
    }
    disarmConfirm();
    try {
      const res = await fetch("api/history/" + encodeURIComponent(id), { method: "DELETE" });
      if (!res.ok && res.status !== 404) throw new Error("HTTP " + res.status);
      historySelected.delete(id);
    } catch (e) {
      historyError = "删除失败：" + errText(e);
    }
    await loadHistory();
    if (detailId === id) closeDetail();
  }

  // ---- 事件绑定 ----
  runBtn.addEventListener("click", async () => {
    // 检测进行中点击按钮：只是从记录页切回「本次结果」，不会重复启动检测。
    if (isRunning()) {
      switchTab("run");
      return;
    }
    if (runBtn.disabled) return;

    // 点击检测前先静默刷新一次 /api/providers：后端每次检测本来就会重新读 /v1/models，
    // 这里只是把页面上的供应商 / 模型勾选与最新列表对齐（已消失的自动剔除）。
    runBtn.disabled = true;
    runBtn.classList.add("busy");
    runBtn.textContent = "检测中…";
    try {
      const fresh = await fetchProviders();
      applyProviders(fresh.providers, fresh);
    } catch {
      // 刷新失败就沿用当前页面上的列表，不阻塞检测。
    }

    // 全选也显式带上 mode；指定了模型时带上 models + providerScope（不带 providers，忽略供应商勾选）；
    // 未指定模型时按供应商子集检测，子集时再加 providers。
    const payload = { mode: checkMode };
    const chosenModels = effectiveModelKeys();
    if (chosenModels.length) {
      payload.models = chosenModels;
      payload.providerScope = modelScope;
      payload.mode = "selected";
    }
    // 单模型单次协议尝试的超时（毫秒）：一律带上，后端会校验 1000–300000。
    payload.timeoutMs = Number(timeoutSelect.value) || defaultTimeoutMs;
    if (!chosenModels.length && providers.length) {
      const picked = selectedIds.size;
      if (picked === 0) {
        // 刷新后一个供应商都没勾上：不启动检测，恢复按钮。
        syncRunButton();
        return;
      }
      if (picked < providers.length) {
        payload.providers = providers.filter((p) => selectedIds.has(p.id)).map((p) => p.id);
      }
    }

    switchTab("run");
    // 新启动一次检测时把筛选重置为「全部」并清空搜索，避免 pending 行被筛选隐藏造成困惑。
    setRunFilter("all");
    setRunSearch("");
    runBtn.disabled = true;
    runBtn.classList.add("busy");
    runBtn.textContent = "检测中…";
    try {
      const res = await fetch("api/check", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (res.status === 409) {
        // 已经在跑，直接接上进度。
      } else if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        banner.hidden = false;
        banner.textContent = "启动检测失败：" + (body.message || body.error || "HTTP " + res.status);
        syncRunButton();
        return;
      }
      awaitingFinish = true;
      schedulePoll();
    } catch (e) {
      banner.hidden = false;
      banner.textContent = "启动检测失败：" + errText(e);
      syncRunButton();
    }
  });

  pickAll.addEventListener("click", () => {
    if (isRunning()) return;
    selectedIds = new Set(providers.map((p) => p.id));
    // 模型勾选独立于供应商勾选：全选供应商不影响已指定的模型。
    renderPicker();
    syncRunButton();
    scheduleSaveSettings();
  });

  pickOn.addEventListener("click", () => {
    if (isRunning()) return;
    selectedIds = new Set(providers.filter((p) => !p.off).map((p) => p.id));
    renderPicker();
    syncRunButton();
    scheduleSaveSettings();
  });

  pickNone.addEventListener("click", () => {
    if (isRunning()) return;
    selectedIds = new Set();
    // 清空供应商勾选不再清空模型勾选：自定义模型检测与供应商勾选互相独立。
    renderPicker();
    syncRunButton();
    scheduleSaveSettings();
  });

  // ---- 超时 / 刷新模型 / 自定义模型检测 ----
  timeoutSelect.addEventListener("change", () => {
    timeoutTouched = true;
    scheduleSaveSettings();
  });

  refreshModels.addEventListener("click", () => {
    onRefreshModelsClick();
  });

  pickerToggle.addEventListener("click", () => {
    if (isRunning()) return;
    pickerExpanded = !pickerExpanded;
    renderPicker();
  });

  modelToggle.addEventListener("click", () => {
    if (isRunning()) return;
    modelPanelOpen = !modelPanelOpen;
    renderModelList();
    if (modelPanelOpen) modelSearchInput.focus();
  });

  // 模型来源范围：不限供应商 / 启用的供应商（切换时剔除不再属于新范围的已选模型）。
  modelScopeAll.addEventListener("click", () => setModelScope("all"));
  modelScopeOn.addEventListener("click", () => setModelScope("enabled"));

  modelSearchInput.addEventListener("input", () => {
    modelSearch = modelSearchInput.value;
    renderModelList();
  });

  modelSearchInput.addEventListener("keydown", (e) => {
    if (e.key !== "Escape" || !modelSearchInput.value) return;
    e.preventDefault();
    modelSearchInput.value = "";
    modelSearch = "";
    renderModelList();
  });

  modelAll.addEventListener("click", () => {
    if (isRunning()) return;
    // 只勾当前列表里「可见」且能测（非 nontext）的模型。
    for (const { models } of visibleModelEntries()) {
      for (const m of models) {
        if (m.kind === "nontext") continue;
        selectedModels.add(m.id);
      }
    }
    onModelsChanged();
  });

  modelNone.addEventListener("click", () => {
    if (isRunning()) return;
    selectedModels = new Set();
    mselExpanded = false;
    onModelsChanged();
  });

  // 已选模型常驻列表：展开 / 收起、清空、单个移除。
  mselToggle.addEventListener("click", () => {
    if (isRunning()) return;
    mselExpanded = !mselExpanded;
    renderModelList();
  });

  mselClear.addEventListener("click", () => {
    if (isRunning()) return;
    selectedModels = new Set();
    mselExpanded = false;
    onModelsChanged();
  });

  // 恢复默认检测设置：全部供应商、逐个检测、默认超时、清空已选模型，并立即保存。
  settingsReset.addEventListener("click", () => {
    if (isRunning()) return;
    if (settingsTimer) {
      clearTimeout(settingsTimer);
      settingsTimer = null;
    }
    pendingSettings = null;
    selectedIds = new Set(providers.map((p) => p.id));
    knownIds = new Set(providers.map((p) => p.id));
    selectedModels = new Set();
    modelScope = "all";
    checkMode = "selected";
    timeoutTouched = false;
    mselExpanded = false;
    syncTimeoutOptions();
    renderPicker();
    syncRunButton();
    if (settingsReady && providers.length) saveSettings({ okText: "已恢复默认设置" });
  });

  tabRun.addEventListener("click", () => switchTab("run"));
  tabHistory.addEventListener("click", () => switchTab("history"));
  histBack.addEventListener("click", closeDetail);

  histCheckAll.addEventListener("change", () => {
    if (histCheckAll.checked) historySelected = new Set(historyItems.map((item) => item.id));
    else historySelected = new Set();
    renderHistory();
  });

  histBulk.dataset.label = "删除所选 (0)";
  histBulk.addEventListener("click", () => {
    if (histBulk.disabled) return;
    onBulkDeleteClick(histBulk);
  });

  histClear.dataset.label = "清空历史";
  histClear.dataset.armedLabel = "再点一次确认清空";
  histClear.addEventListener("click", () => {
    if (histClear.disabled) return;
    onClearClick(histClear);
  });

  detailDelete.dataset.label = "删除这条记录";
  detailDelete.dataset.armedLabel = "再点一次确认删除";
  detailDelete.addEventListener("click", () => onDetailDeleteClick(detailDelete));

  filterAll.addEventListener("click", () => setDetailFilter("all"));
  filterBad.addEventListener("click", () => setDetailFilter("bad"));
  filterOk.addEventListener("click", () => setDetailFilter("ok"));
  filterPartial.addEventListener("click", () => setDetailFilter("partial"));
  filterIdle.addEventListener("click", () => setDetailFilter("idle"));

  // 检测粒度：两个分段按钮（运行中禁用，切换不影响已勾选的供应商）。
  modeSelected.addEventListener("click", () => setCheckMode("selected"));
  modeRep.addEventListener("click", () => setCheckMode("representative"));

  // 汇总卡片（#chips / #d-chips）都是按钮：点击按状态筛选。
  // 两处都支持「再点一次已激活的非 all 分类 → 回到全部」，「供应商」卡片总是回到全部；
  // 详情视图的卡片与分段筛选共用同一个 detailFilter，互相同步。
  for (const btn of chips.querySelectorAll(".chip")) {
    btn.addEventListener("click", () => {
      const key = normalizeFilter(btn.dataset.filter);
      if (key !== "all" && runFilter === key) setRunFilter("all");
      else setRunFilter(key);
    });
  }
  for (const btn of dChips.querySelectorAll(".chip")) {
    btn.addEventListener("click", () => {
      const key = normalizeFilter(btn.dataset.filter);
      if (key !== "all" && detailFilter === key) setDetailFilter("all");
      else setDetailFilter(key);
    });
  }
  filterEmptyReset.addEventListener("click", () => {
    setRunSearch("");
    setRunFilter("all");
  });

  // 搜索框：本次结果 + 检测记录详情
  bindSearchBox(
    runSearchInput,
    runSearchClear,
    (value) => setRunSearch(value),
    () => setRunSearch(""),
  );
  bindSearchBox(
    detailSearchInput,
    detailSearchClear,
    (value) => setDetailSearch(value),
    () => setDetailSearch(""),
  );

  // 点别处复原「再点一次确认」
  document.addEventListener("click", (e) => {
    if (!armed.key) return;
    if (armed.btn && armed.btn.contains(e.target)) return;
    disarmConfirm();
  });

  // ---- 初始化 ----
  (async () => {
    // 供应商列表与检测设置并行拉取：设置要等供应商列表就绪后再应用（只应用一次，且不触发保存）。
    const [providersResult, settingsResult] = await Promise.all([
      fetchProviders()
        .then((fresh) => ({ ok: true, fresh }))
        .catch((e) => ({ ok: false, error: e })),
      fetchSettings()
        .then((saved) => ({ ok: true, saved }))
        .catch(() => ({ ok: false, saved: null })),
    ]);
    pendingSettings = settingsResult.ok && settingsResult.saved ? settingsResult.saved : null;
    if (providersResult.ok) {
      applyProviders(providersResult.fresh.providers, providersResult.fresh);
    } else {
      providerError = "无法读取供应商列表：" + errText(providersResult.error);
      renderPicker();
      syncRunButton();
    }
    try {
      const job = await fetchState();
      render(job);
      if (job.running) schedulePoll();
    } catch (e) {
      empty.textContent = "无法连接本地体检服务：" + errText(e);
    }
    // 先把记录条数显示在标签页上；切到记录页时还会再拉一次。
    loadHistory();
  })();
})();
