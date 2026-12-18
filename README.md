<div align="center">

# 供应商体检 · magpie-provider-health

**为 [magpie](https://github.com/yetone/magpie) 打造的供应商可用性体检插件**

逐个向已启用的供应商发最小请求——默认把你勾选的模型逐个测一遍，立刻知道**此刻哪些真的能用**。

[简体中文](README.md) · [English](README.en.md)

[![License](https://img.shields.io/github/license/Qiqi-Cici/magpie-provider-health?color=blue)](LICENSE)
![magpie](https://img.shields.io/badge/magpie-%E2%89%A5%200.1.1340-5b8cff)
![node](https://img.shields.io/badge/node-%E2%89%A5%2020-339933?logo=nodedotjs&logoColor=white)
[![test](https://github.com/Qiqi-Cici/magpie-provider-health/actions/workflows/test.yml/badge.svg)](https://github.com/Qiqi-Cici/magpie-provider-health/actions/workflows/test.yml)
![PRs Welcome](https://img.shields.io/badge/PRs-welcome-brightgreen.svg)
[![GitHub stars](https://img.shields.io/github/stars/Qiqi-Cici/magpie-provider-health?style=social)](https://github.com/Qiqi-Cici/magpie-provider-health/stargazers)

[功能特性](#功能特性) · [界面预览](#界面预览) · [安装](#环境要求与安装) · [使用方法](#使用方法) · [配置](#配置) · [兼容性](#magpie-版本兼容) · [常见问题](#常见问题) · [参与贡献](#参与贡献)

</div>

---

## 项目简介

**供应商体检（Provider Health）** 是一个独立的 magpie 页面插件。它在 magpie 侧栏里提供一个页面，把「哪些供应商现在真的能用」这件事变成一次点击。

用 magpie 的人，手里往往有十几个甚至几十个供应商：官方 API、各种中转站、订阅账号、社区插件。它们的状态随时在变——令牌过期、余额耗尽、模型下架、中转站限流或直接不可用。平时你只能在 Agent 报错之后才发现某个供应商挂了。

本插件的做法很直接：**经本机 magpie 网关，对你勾选的模型发一条最小请求**（`max_tokens: 16`），再按 HTTP 状态码与报错文案给出细分结论。因为请求走的就是 Agent 真实会走的那条链路——协议转换、插件登录态、密钥注入全部由网关完成——所以测到的结果就是真实可用性。

- **测什么**：只测你在 magpie 里勾选、对 Agent 可见的模型，不测未勾选的全量目录。
- **怎么测**：逐个模型探测，自动在 Chat / Responses / Messages / Gemini / Embeddings 之间回退，并优先使用供应商 `baseAPI` 对应的协议。
- **结果怎么读**：按供应商分组汇总，可逐层展开到每个模型、每次协议尝试，附延迟与上游报错原文摘要。
- **留在本机**：页面服务只监听 `127.0.0.1`，不读取密钥，不发起任何外部请求；检测记录写在本机配置目录，可随时删除。

## 界面预览

<p align="center">
  <img src="docs/preview.svg" alt="供应商体检主界面：检测范围面板、汇总卡片、模糊搜索与按供应商分组的结果表格" width="880">
</p>

<p align="center"><sub>主界面 —— 检测范围面板 · 检测粒度与超时 · 五张可点击的汇总卡片 · 模糊搜索 · 按供应商分组的结果（可展开模型明细与逐次尝试）</sub></p>

<p align="center">
  <img src="docs/history.svg" alt="检测记录页：记录列表与单条记录的只读详情" width="880">
</p>

<p align="center"><sub>检测记录 —— 勾选批量删除 · 汇总徽标直达筛选 · 只读详情（元信息、筛选、搜索、模型明细与逐次尝试）</sub></p>

## 功能特性

### 检测能力

| 能力 | 说明 |
|---|---|
| 逐个检测所选模型（默认） | 遍历每个供应商在网关 `/v1/models` 里对 Agent 可见的模型并逐个探测；**未勾选的模型不会出现在这份列表里，因此不会被检测** |
| 快速模式 | 每个供应商只测 1 个最便宜的代表模型（聊天优先，其次向量），几十秒扫完所有供应商 |
| 多协议回退 | `chat → responses → messages → gemini` 依次尝试，向量模型只走 `embeddings`；**只在「协议 / 模型不匹配」时才换下一种协议**，密钥、额度、限流等供应商级问题立刻停手 |
| `baseAPI` 协议优先 | 供应商配置的 `baseAPI`（`chat` / `responses` / `anthropic` / `gemini`）对应协议被排到回退链最前面，其余按原顺序补齐；别名（`openai` / `openai-compatible` / `claude` / `messages` / `google` / `openai-responses` …）会先归一 |
| 能力感知选型 | 聊天模型走聊天协议链；向量模型只走 `POST /v1/embeddings`；生图 / 视频 / 语音等非文本模型**跳过不发请求**，避免产生生成费用 |
| 17 种细分状态 | 可用、部分可用、密钥 / 登录失效、余额 / 额度不足、限流、地区受限、账号受限、模型不可用、上游故障、请求被拒、超时、无法连接、空响应、无可用模型、仅非文本模型、已停用、已中断（外加检测中的 `pending`） |
| 中文报错也认 | 除 OpenAI / Anthropic / Gemini 的错误结构外，还识别中文中转站的「无可用渠道」这类说法；429 带 `Retry-After` 时会在详情里追加「（建议等待 Ns）」 |
| 并发 8 | 所有 `(供应商, 模型)` 拍平成一条队列，工作池并发 8 逐个探测，单个慢供应商不会拖住整轮检测 |
| 中断可恢复 | 检测进行中会写一份快照，宿主被 magpie 重启 / 服务被停止后，下次启动自动把没测完的部分收尾成一条「已中断」记录，而不是整次检测凭空消失 |

### 范围与选项

- **自定义供应商**：结果区上方列出所有供应商，勾选任意子集后点「检测所选 (N)」只测这些；提供「全选 / 仅启用 / 清空」快捷操作，默认全选；供应商多时默认折叠成约 2 行，用「展开全部 N 个 / 收起」切换。
- **自定义模型检测（跨供应商多选）**：折叠面板按当前**模型来源范围**列出模型，带搜索、「全选可见」、「清空」与已选计数；勾上几个就只测这几个，忽略供应商勾选并强制按逐个模型检测。范围分「不限供应商」（全部供应商的网关模型，含未勾选与已停用的供应商）与「启用的供应商」（只列 `off !== true` 的供应商）；生图 / 语音等非文本模型标注「非文本 · 跳过」且不可勾选，向量模型标注「向量」。
- **已选模型列表**：勾选的模型不再只藏在展开面板里——「自定义模型检测」区块下方常驻一块「已选模型 N · 来自 M 个供应商」列表（`#model-selected` / `#msel-list`），每枚 chip 显示供应商显示名 + 模型名 + 移除按钮 `×`（`data-key` 存完整 `provider/model`），可以单独移除或一键「清空」；超过 10 个时默认折叠成约 2 行，用「展开全部 N 个 / 收起」切换（`#msel-toggle`），数量与来源始终与当前模型来源范围同步（切换范围 / 刷新模型 / 恢复设置后自动剔除失效项）。模型开关 `#model-toggle` 在已选模型时保持「已指定 N 个模型」文案并高亮。
- **保存检测设置**：页面上的检测范围（供应商勾选、已选模型、模型来源范围、检测粒度、单模型超时）会**自动保存**到本机配置目录的 `provider-health-settings.json`（防抖 400ms 后 `PUT /api/settings`），下次打开页面（或重启 magpie）自动恢复并提示「已恢复上次保存的设置（MM-DD HH:MM）」；底部设置栏（`#settings-bar` / `#settings-status`）显示「正在保存设置… / 设置已保存（HH:MM:SS）/ 保存设置失败：…」，「恢复默认」（`#settings-reset`）一键回到全部供应商 + 逐个检测 + 默认超时 + 清空已选模型。折叠状态、面板展开态、搜索词与标签页切换不属于检测设置，不会被保存。
- **刷新模型**：重新读取一次网关模型列表，把供应商、`modelCount`、可选模型与默认超时刷新到最新（点击「一键检测」前也会自动静默刷新一次）。
- **单模型超时可调**：粒度那一行的超时下拉可选 10 / 30 / 60 / 90 秒；插件选项 `timeoutMs` 改全局默认（1000–300000 毫秒，默认 30000）。注意这是**单个模型单次协议尝试**的超时，模型类失败触发协议回退时会叠加多次。
- **页脚显示 magpie 版本**：非运行状态下页脚带上 `magpie <version>`（读自 `gateway.json`，旧版没有该字段时不显示），排查兼容问题时一眼可见。

### 结果与记录

- **按供应商分组汇总**：单模型供应商直接显示模型名与协议徽标；多模型供应商显示 `N 个模型 · M 可用`，全部可用为「可用」，部分可用为「部分可用」，全部不可用取第一个模型的状态。
- **逐层展开**：供应商行 → 模型子行（模型名 + 协议徽标 | 状态 | 延迟 | 详情）→ 该模型的逐次尝试面板（序号、协议、HTTP 状态码、状态胶囊、延迟、详情）。
- **五张可点击的汇总卡片**：供应商 / 可用 / 部分可用 / 异常 / 停用 · 无模型——**汇总卡片即状态筛选器**，点「异常」只看异常的那几行，再点一次或点「供应商」回到全部；卡片上的数字始终是全量统计。
- **模糊搜索**：按供应商名称、provider id 与模型名查找，空格分隔多关键词（每个都要命中），大小写不敏感，子串命中优先、否则退化为子序列匹配（`dsv4` 能搜到 `deepseek-v4.1-flash`），命中字符直接高亮；搜索与状态筛选叠加生效。
- **检测记录**：每次产出结果的检测都会留一份本地快照（时间、范围、检测粒度、超时、模型来源范围、汇总与逐条结果，含模型明细与逐次尝试），最多保留最近 50 条，重启 magpie 后仍在；列表支持复选框、全选 / 半选、批量删除，详情里可筛选、可展开、可删除这条记录。
- **「已中断」记录**：检测进行中会持续写一份 `provider-health-current.json` 快照；如果插件宿主被 magpie 重启或服务被停止，下一次启动会把这份快照收尾成一条「已中断」记录（没测完的模型 / 供应商标为「已中断」，已测到的结果照常保留），不会再出现「点了检测、记录里却什么都没有」。
- **记录自动刷新**：检测结束时如果正停在「检测记录」标签页，列表与标签页计数会自动刷新出新记录；如果当时打开着某条旧记录的详情，会自动退回列表，避免新记录被详情挡住看不到。

### 体验与安全

- **界面升级**：整体改成克制的技术仪表盘风格——更从容的页面留白与字号刻度、精致 logo 与主按钮（渐变 + 闪电图标）、内嵌子面板式的「供应商范围 / 自定义模型检测 / 检测选项」、胶囊化的模型开关与常驻已选模型列表、五张等宽网格汇总卡片（数字更大、状态着色、激活描边 + 指示点）、更克制的表头与 52px 行高、带标签的详情 meta 卡片、细滚动条与统一 `focus-visible` 焦点环；亮 / 暗两套主题都重新校准了对比度，≤720px 与 ≤420px 下已选模型 / 供应商列表折叠态不会裁出半截 chip，也不会横向溢出。
- **排版讲究**：统一的设计变量（间距 / 圆角 / 字号 / 阴影 / 过渡），亮暗两套色板；检测范围卡片分成两个带小标题与细分隔线的分区（「供应商范围」与「自定义模型检测」），下面接一行「检测选项」（检测粒度 + 单模型超时），供应商 chips 默认折叠成整 2 行可展开，模型面板带范围分段、搜索与计数，提示行独立成条；分段式标签页、舒适的行高与展开面板；≤720px 与 ≤420px 窄屏不横向溢出、按钮可换行，表头与每一行共用同一套列类，隐藏列后仍然逐列对齐。
- **零第三方依赖**：只用 Node 内置模块与 `fetch`，不需要 `npm install`。
- **本地优先**：页面服务只绑定 `127.0.0.1`，校验 `Host` 防 DNS rebinding，跨域只放行沙箱页面的 `Origin: null` 与服务自身来源，不读取 API Key。
- **稳定可靠**：并发受限、单次尝试超时、端口占用自动待命接管，宿主重启不报错；页面不使用 `alert` / `confirm` / `prompt`，所有数据通过 `textContent` 渲染。

## 工作原理

```mermaid
flowchart LR
    subgraph win["magpie 窗口"]
        P["沙箱 iframe<br/>page/index.html + boot.js"]
    end
    subgraph host["插件宿主（Bun 进程）"]
        S["本地页面服务<br/>127.0.0.1:3498"]
        E["检测引擎<br/>lib/server.mjs"]
        S --- E
    end
    G["magpie 网关<br/>127.0.0.1:3425"]
    V["各供应商 API"]

    P -- "读取主题/端口后跳转" --> S
    E -- "GET /v1/models" --> G
    E -- "POST chat / responses / messages / gemini / embeddings<br/>并发 8 · 单次尝试超时 10–90s（默认 30s） · max_tokens 16" --> G
    G --> V
```

1. **带路页**：magpie 以沙箱 iframe 加载 `page/index.html`，`page/boot.js` 读取主题与端口后跳转到本地页面服务。
2. **本地页面服务**：运行在插件宿主内，只绑定 `127.0.0.1:3498`，提供页面与 JSON 接口（`/api/state`、`/api/providers`、`/api/settings`、`/api/check`、`/api/history`、`/api/history/delete`）。
3. **枚举选型**：读取 `providers.json` 的供应商顺序、启停状态与 `baseAPI`（选了子集时只取选中的那些），再从网关 `/v1/models` 取每个供应商当前对 Agent 可见的模型——也就是你在 magpie 里勾选的那些。**未勾选的模型不会出现在这份列表里，所以不会被检测。**
4. **确定要测哪些模型（两种粒度 + 指定模型）**：
   - `mode: "selected"`（**逐个检测所选模型**，页面默认）：遍历该供应商在 `/v1/models` 里的全部模型，逐个按能力分类——聊天模型走聊天协议链；向量模型（`embed` / `embedding` / `bge` / `m3e` / `gte` / `voyage` / `jina-embed` 等，按词边界匹配，不会误伤 `deepseek-*` 这类名字）只走 `embeddings`；生图 / 视频 / 语音等非文本模型跳过不发请求。一个可探测模型都没有 → 记为 `nontext`。
   - `mode: "representative"`（**快速模式**）：只挑 1 个最便宜的代表模型（聊天优先，其次向量，都没有 → `nontext`）。
   - **指定模型**（`models: ["provider/model", ...]`）：只探测这些键，范围与顺序以「`providers.json` 的供应商顺序 + 网关 `/v1/models` 的模型顺序」为准（不是请求数组的顺序）；带上 `providerScope`（`"all"` = 不限供应商 / `"enabled"` = 启用的供应商）时忽略请求里的 `providers` 子集，允许集合变成全部供应商或未停用的供应商；命中后 `selected` 收敛为命中模型所属的供应商，`mode` 强制为 `selected`。请求里的键一个都没命中 → `400 invalid_selection`。
5. **协议探测**：`baseAPI` 为 `chat` / `responses` / `anthropic` / `gemini` 时，对应协议（`anthropic` → `messages`）排到回退链第一位，其余按 `chat → responses → messages → gemini` 原顺序补齐（去重）。每个模型独立走自己的协议链，Messages 会额外带 `anthropic-version: 2023-06-01`，向量模型只发 `POST /v1/embeddings`。**单模型单次协议尝试**的超时取本次的 `timeoutMs`（请求体 → 插件选项 `timeoutMs` → 默认 30000 毫秒）。
6. **分类与回退**：按 HTTP 状态码与报错文案归类（兼容 OpenAI `{error:{message}}`、Anthropic `{type:"error",error:{message}}`、Gemini `{error:{code,message,status}}` 以及纯文本 / HTML 原文）。**只有**上一次尝试属于「协议 / 模型不匹配」（状态为 `model`，或 HTTP 404 / 405 / 501）才换下一种协议；一旦是 `ok` 立即停止，遇到 `auth / quota / rate / region / risk / timeout / network / upstream / bad / empty` 也立刻停止——这些是供应商级问题，换协议只会多花钱或触发风控。全部失败时，最终结果取**第一次**尝试的状态、详情、HTTP 码与延迟（主协议信号最相关），但每次尝试都会记进 `attempts`。
7. **分组汇总**：每测完一个模型就重算它所属供应商的汇总（全部可用 / 部分可用 / 全部不可用），全部模型测完才把该供应商算作完成（`state.done`），`state.modelTotal` / `state.modelDone` 给出模型级进度。
8. **落盘历史**：一次检测跑出结果后，把它写成一条快照追加到配置目录的 `provider-health-history.json`（原子写，最多 50 条），其中包含检测粒度、单模型超时、指定模型的键、模型来源范围、每个供应商的模型明细与逐次尝试轨迹。
9. **进行中快照与中断恢复**：检测一开始就把当前 state 原子写到同目录的 `provider-health-current.json`（先写 `*.tmp` 再 rename，之后随模型完成节流更新，最多每 800 毫秒一次）。正常结束时先写历史、再删掉快照；如果宿主被 magpie 重启或服务被停止，快照会留在磁盘上，下一次启动**绑定端口成功后**把它收尾成一条「已中断」记录（未完成的模型 / 供应商改为 `interrupted`，多模型供应商重新汇总，`finishedAt` 取恢复时刻，`error` 写明中断原因），然后删除快照。端口被占用时的待命实例不会抢先收尾，避免和仍在写快照的旧宿主打架。
9. **沙箱适配**：页面来源是不透明的 `Origin: null`，服务端显式放行并应答 `OPTIONS` 预检，页面里的 `fetch` 才能连上本地服务。

## 环境要求与安装

**环境要求**

| 组件 | 版本 | 说明 |
|---|---|---|
| magpie | `>= 0.1.1340`（已在 `0.1.4572` 验证） | 页面插件机制（`magpie.page`）与本地页面服务契约从该版本起可用 |
| Node.js | `>= 20` | **仅开发与测试需要**；magpie 运行插件用自带 Bun，插件本身零依赖、无需 `npm install` |

**安装**

```sh
# 从 GitHub 安装（推荐）
magpie plugin add github:Qiqi-Cici/magpie-provider-health

# 更新
magpie plugin update

# 卸载
magpie plugin rm github:Qiqi-Cici/magpie-provider-health
```

也可以克隆到本机后按目录安装（就地加载，适合改代码或二次开发）：

```sh
git clone https://github.com/Qiqi-Cici/magpie-provider-health.git
magpie plugin add ./magpie-provider-health
```

安装完成后打开 magpie 窗口，侧栏会出现「供应商体检」页。若没有出现，重启一次 magpie 即可。

## 使用方法

### 快速开始

1. 点击侧栏的 **供应商体检**。
2. （可选）在「检测范围」面板的**供应商范围**里勾选要检测的供应商；默认全选，不动它就是一键全量检测。供应商很多时默认只显示约 2 行，点「展开全部 N 个」可以看全。
3. 选择**检测粒度**：默认「逐个检测所选模型」（把每个供应商里你勾选的模型逐个测一遍）；想快一点就切到「快速：每供应商 1 个」。
4. （可选）在**自定义模型检测**里挑几个具体模型只测它们（可以跨供应商挑，并用「不限供应商 / 启用的供应商」筛选模型来源）；想按网关最新的模型列表挑，先点一下「刷新模型」。
5. （可选）在「检测选项」那一行的超时下拉里选单模型超时（10 / 30 / 60 / 90 秒，默认 30 秒）；慢供应商可以调到 60 / 90 秒。
6. 点击右上角 **一键检测**（选了供应商子集时按钮会变成 **检测所选 (N)**，指定了模型时是 **检测 N 个模型**）。
7. 等待进度条走完（逐个检测模式取决于勾选的模型数，快速模式通常 20–70 秒；进度条上显示 `检测中 x / N 供应商 · 模型 y / M`）。期间可以切到「检测记录」标签页，检测结束时列表会自动刷新出新记录。
8. 查看结果：顶部是五张汇总卡片，表格逐行列出每个供应商；点每行左侧的小箭头可以展开模型明细，模型行的小箭头还能再展开它自己的逐次尝试轨迹。
9. 想看以前测过什么，切到 **检测记录 (N)** 标签页：可以勾选多条后点「删除所选 (N)」，也可以点「查看」回看某一次的快照。

### 检测粒度与提示文案

分段控件（「检测粒度」）有两个选项：

| 选项 | 行为 | 适用场景 |
|---|---|---|
| **逐个检测所选模型**（默认） | 每个供应商里你勾选的每个可测模型各发一条探测请求 | 想知道「这个中转站是只有便宜的模型能用，还是全部都挂了」 |
| **快速：每供应商 1 个** | 每个供应商只测 1 个最便宜的代表模型 | 只想快速摸一遍全局 |

控件下方的提示行会按网关给出的模型数预估请求量，例如「将逐个检测 32 个供应商已勾选的 100 个模型（生图 / 语音等非文本模型会自动跳过）」。这里的 `modelCount` 统计的是网关暴露的**全部**模型，因此这个数字是请求量的**上界**——生图 / 语音等非文本模型实际不会被请求，会被自动跳过。切换粒度只改提示与本次检测的粒度，不影响已勾选的供应商；检测进行中控件会被禁用。

### 自定义模型检测与刷新模型

在检测范围面板里点开「自定义模型检测（可选）」折叠区：

- 面板顶部的**模型来源范围**分段有两个选项：「**不限供应商**」（默认）列出全部供应商在网关里的模型——包括没在供应商 chips 里勾选的供应商，以及已停用的供应商（分组标题上会带「已停用」小标记）；「**启用的供应商**」只列 `providers.json` 里 `off !== true` 的供应商。切换范围时会剔除不再属于新范围的已选模型；
- 模型按供应商分组（小标题右边是「已选 / 总数」）；每个模型一个可勾选的 chip，向量模型带「向量」标签，生图 / 语音等非文本模型带「非文本 · 跳过」标签并且不可勾选；
- 面板顶部有搜索框（按模型名或供应商名，大小写不敏感子串，例如 `gpt-6.1-sol`）、「全选可见」、「清空」和计数（「已选 N 个模型 · 不限供应商」/「未指定：将检测所选供应商的全部已勾选模型」）；
- 勾上任意一个模型就会**只测这些模型**：忽略上方供应商勾选（供应商 chips 会置灰禁用，并在供应商区块提示「已指定 N 个模型，本次只检测这些模型，忽略上方供应商勾选」）、强制按逐个模型检测（「快速：每供应商 1 个」按钮会禁用）、提示行变成「将检测指定的 N 个模型（来自 M 个供应商 · 不限供应商）」或「… · 仅启用的供应商」、主按钮变成「检测 N 个模型」；清空后恢复原样；
- 发送时 payload 只带 `models` 与 `providerScope`（`"all"` / `"enabled"`），**不带 `providers`**；模型键格式是 `"provider/model"`（与网关 `/v1/models` 的 id 一致）；
- 供应商的「全选 / 仅启用 / 清空」只改供应商勾选，不再清空或剔除模型勾选——两者互相独立。

**「刷新模型」按钮**：后端每次检测本来就会重新读一次 `/v1/models`，所以不点刷新也不会用旧数据检测——刷新按钮（以及点击「一键检测」前的那次静默刷新）只是把**页面上的**可选列表更新到最新：供应商、`modelCount`、每个供应商的模型列表与默认超时（`defaultTimeoutMs`），同时保留仍然存在的勾选、剔除已经消失的。当你在 magpie 里刚勾选 / 取消勾选了模型，或者刚登录了一个插件供应商，点一下就能在面板里看到最新的可选模型；刷新失败只在面板里给一句温和提示，不阻塞检测。

### 超时设置

| 位置 | 取值 | 生效方式 |
|---|---|---|
| 页面超时下拉 | 10 / 30 / 60 / 90 秒 | 立即生效，只对本次检测有效；默认选中 `defaultTimeoutMs` 对应的档位 |
| 插件选项 `timeoutMs` | 1000–300000 毫秒（默认 30000） | 作为服务默认值，重启插件宿主后生效 |
| `POST /api/check` 的 `timeoutMs` | 同上范围 | 本次运行临时覆盖 |

如果 `timeoutMs` 不落在四个固定档位里，下拉会多出一项「默认（N 秒）」并选中它。本次实际使用的超时会写进 `state.timeoutMs` 与历史记录的 `timeoutMs`，记录详情里能看到「超时」一项。

⚠️ 这是**单个模型单次协议尝试**的超时，不是「一个供应商总共只等这么久」。当某次尝试被判定为「协议 / 模型不匹配」时，探测会换下一种协议重试——最多 `chat → responses → messages → gemini` 四次，所以最坏情况会叠加成 4 × 超时。

### 保存检测设置与已选模型列表

- **自动保存**：改供应商勾选、模型勾选、模型来源范围、检测粒度或超时后，页面会在 400ms 防抖后自动 `PUT /api/settings`，底部设置栏实时显示「正在保存设置…」「设置已保存（HH:MM:SS）」或「保存设置失败：…」。检测进行中控件被禁用，不会触发保存。
- **自动恢复**：再次打开页面时，页面会先读 `GET /api/settings`，把上次保存的供应商勾选（与当前列表求交集；设置已过期时回落全选；显式保存的空选保持空选）、已选模型（按当前网关与模型来源范围剔除失效项）、模型来源范围、检测粒度与单模型超时恢复回来；若超时值不在 10 / 30 / 60 / 90 档位里，下拉会补一项「N 秒」并选中。恢复成功时设置栏提示「已恢复上次保存的设置（MM-DD HH:MM）」，读取失败则静默使用默认值。
- **恢复默认**：点设置栏右侧「恢复默认」，一键回到全部供应商、逐个检测、服务默认超时并清空已选模型，然后立即保存默认设置（状态显示「已恢复默认设置」）。
- **已选模型列表**：「自定义模型检测」区块下方常驻「已选模型 N · 来自 M 个供应商」列表（不受模型面板展开 / 收起影响），每枚 chip 显示供应商显示名、模型名与移除按钮，可单独移除或一键「清空」；超过 10 个默认折叠成约 2 行，用「展开全部 N 个 / 收起」切换。运行中所有移除 / 清空按钮禁用。

### 结果怎么读

| 列 | 含义 |
|---|---|
| 供应商 | 显示名称 + magpie 内部的 provider id |
| 模型 | 单模型：本次实际请求的 `provider/model`，下方小徽标是命中的协议（Chat / Responses / Messages / Gemini / Embeddings）；多模型：`N 个模型 · M 可用`，逐个模型的结论在展开后的模型明细里 |
| 状态 | 状态胶囊（见下表）；部分模型可用时是「部分可用」 |
| 延迟 | 从发出请求到收到响应的毫秒数（绿色 < 1.5s，橙色 < 5s，红色 ≥ 5s）；多模型供应商显示可用模型的平均延迟 |
| 详情 | 模型回复摘要，或上游返回的报错原文（截断到 180 字符）；多模型供应商显示 `2 / 3 个模型可用；首个异常：<模型>（<原因>）` |

表格每行左侧的箭头可以展开**模型明细**：每个模型一行（模型名 + 协议徽标 | 状态胶囊 | 延迟 | 详情），模型行左侧的箭头可以再展开它自己的「逐次尝试」面板：每次尝试都会列出序号、协议、HTTP 状态码、状态胶囊、延迟和详情。单次成功的探测也会显示 1 条，方便确认这次走的是哪种协议；回退过几次的模型则能一眼看出卡在哪一步。早期留下的记录没有模型明细，展开后直接显示供应商级的逐次尝试面板。

供应商级状态是模型结论的汇总：只探测到 1 个模型时（快速模式，或该供应商只有 1 个可测模型）供应商行直接沿用这个模型的状态 / 延迟 / 详情；探测到多个模型时，全部可用是「可用」，全部不可用取**第一个**模型的状态，有可用也有不可用就是「部分可用」。多模型供应商的延迟是可用模型的平均延迟。

### 状态说明

| 状态 | 含义 | 典型原因 | 是否发请求 |
|---|---|---|---|
| 🟢 可用 | 返回了有效回复 | 任一协议返回 2xx 且带回复内容（逐个检测模式下：该供应商勾选的模型全部可用） | 是 |
| 🟠 部分可用 | 该供应商勾选的模型里只有一部分可用 | 逐个检测模式下部分模型 ok、部分模型失败；详情会写明 `2 / 3 个模型可用；首个异常：<模型>（<原因>）` | 是 |
| 🔴 密钥 / 登录失效 | 鉴权被拒 | 401（非账号风控）；403 且不是风控 / 地区 / 额度问题（令牌无效、仅支持官方客户端、订阅失效等）；400 或 2xx 响应体里带鉴权文案（invalid api key / unauthorized / authentication / token expired / 密钥无效 / 令牌无效 / 鉴权失败 等，含 Anthropic 的 `authentication_error` 类型） | 是 |
| 🔴 余额 / 额度不足 | 余额不足或额度用尽 | 402；429 且报错含 quota / balance / 额度 / 余额 / usage limit 等 | 是 |
| 🟠 限流 | 触发速率限制 | 429 且不是额度问题；带 `Retry-After` 时详情会追加「（建议等待 Ns）」 | 是 |
| 🔴 地区受限 | 当前地区 / 国家不被支持 | 403 / 451 且报错含 region / country / territory / 地区 / 区域 等 | 是 |
| 🔴 账号受限 | 账号被封禁、冻结或判定违规 | 401 / 403 / 400 且报错含 suspended / banned / deactivated / risk control / 风控 / 封禁 / 违规 等 | 是 |
| 🔴 模型不可用 | 模型或接口不被支持 | 404；400 且报错指向模型不存在 / 无可用渠道（中英文文案都认，含「当前分组下对于模型 x 无可用渠道」这类说法）。聊天类协议会依次回退到 Responses / Messages / Gemini 再下结论 | 是 |
| 🔴 上游故障 | 供应商或中转站 5xx | 500 / 502 / 503 | 是 |
| 🟠 请求被拒 | 其他 4xx | 400 参数被拒等；Gemini 因内容拦截（`promptFeedback.blockReason`）也归此类 | 是 |
| 🔴 超时 | 超过所选超时时间（默认 30 秒）没有返回 | 中转站排队或已不可用；慢供应商可在页面上把超时调到 60 / 90 秒，或用 `timeoutMs` 改默认值 | 是 |
| 🔴 无法连接 | 网络层失败 | DNS 解析失败、连接被拒等 | 是 |
| 🟠 空响应 | 2xx 但没有有效回复 | 返回了网页而不是 API 回复（中转站地址或模型配置有误） | 是 |
| ⚪ 仅非文本模型 | 该供应商勾选的模型里没有聊天或向量模型 | 模型名全是 image / video / tts / asr 等，没有任何聊天或向量模型 | 否 |
| ⚪ 无可用模型 | 网关模型列表里没有该供应商的模型 | 插件未登录、模型未勾选等 | 否 |
| ⚪ 已停用 | 在 magpie 中已关闭 | `providers.json` 中 `off: true` | 否 |
| 🔴 已中断 | 这次检测在跑完之前被中断了 | 检测进行中插件宿主被 magpie 重启、服务被停止或进程被杀；没测完的模型 / 供应商标为「已中断」，中断前已经拿到的结果照常保留 | 已发出部分 |

汇总口径：**可用** = `ok`；**部分可用** = `partial`；**异常** = `auth / quota / rate / region / risk / model / upstream / bad / timeout / network / empty / interrupted`；**停用** = `skipped / nomodel / nontext`（这三类都不发请求）。

回退触发与上表分类是两件事：除了状态为 `model`（上表的「模型不可用」）之外，**HTTP 405（接口不支持该方法）与 501（未实现）同样会触发协议回退**——它们往往意味着这家中转站根本没实现该接口。但它们的归类仍按常规规则：405 记为「请求被拒」，501 记为「上游故障」。

### 筛选、搜索与汇总卡片

**汇总卡片即筛选器**：结果顶部的五张卡片（供应商 / 可用 / 部分可用 / 异常 / 停用 · 无模型）就是状态筛选器——点「异常」只看异常的那几行，再点一次或点「供应商」回到全部；卡片上的数字始终是全量统计，不随筛选变化。筛选生效时页脚会显示 `已筛选：异常（20 / 49）`。

**模糊搜索**：本次结果与检测记录详情顶部都有搜索框，输入即过滤（不需要回车）。空格分隔的多个关键词按「与」处理，匹配供应商名称、provider id 与模型名（含展开后的模型明细），大小写不敏感，子串命中优先、找不到时退化为子序列匹配（`dsv4` 能搜到 `deepseek-v4.1-flash`，`g4f` 能搜到 `gemini-4-flash`），命中字符会用强调色高亮。

搜索与状态筛选是叠加关系——先按卡片筛选，再按搜索词过滤，页脚会同时显示 `已筛选：异常（2 / 6）` 与 `搜索「claude」（2 / 6）`。如果某个供应商只是因为它的某个模型名命中才被保留，这一行会自动展开并只列出命中的模型；如果是供应商名称 / id 命中，则展开显示它的全部模型。没有匹配时提示会按上下文变化（仅搜索是「没有找到匹配「xxx」的供应商」，两者同时是「没有符合当前筛选与搜索「xxx」的供应商」），按钮也相应变成「清空搜索」/「清除筛选与搜索」，点一下就能同时回到全部；按 `Esc` 或点输入框右侧的 × 也可以清空搜索并继续聚焦输入框。搜索只作用于当前视图，不会触发新的检测；开始新的检测会重置筛选并清空搜索，轮询刷新期间当前的筛选与搜索都保持不变。

### 检测记录

页面分两个标签页：**本次结果** 显示最近一次检测（含正在进行的进度）；**检测记录 (N)** 按时间倒序列出历次快照。

- 每条记录显示完成时间、范围（「全量检测 · 逐个模型」或「指定 N 个供应商 · 快速」，指定模型检测时是「指定 N 个模型 · 逐个模型」）与汇总徽标（可用 / 部分 / 异常 / 停用）。
- 检测结束时如果正停在这个标签页，列表与标签页计数会自动刷新出新记录；如果当时打开着某条旧记录的详情，会自动退回列表。被中断的检测会在下一次启动时以「已中断」记录出现在最前面（`error` 文案说明中断原因，没测完的模型 / 供应商标为「已中断」，异常一栏包含它们）。
- 列表支持复选框：表头是全选（部分选中时显示半选态），行首是单条勾选；工具栏左侧显示「已选 N 条」与「删除所选 (N)」（未选中时为禁用态），右侧是「清空历史」；两个删除动作都需要**再点一次**确认。
- 记录列表每行的「可用 X / 部分 Y / 异常 Z / 停用 W」徽标可以点，点进去会直接带上对应的筛选。
- 点一行（或「查看」）进入只读详情：顶部是完成时间、范围、模式、超时（如 `30 秒`，旧记录为 `—`）、网关与已选供应商 id（指定模型检测时还会列出「指定模型」的完整键与「模型范围」：`不限供应商` / `启用的供应商`），下面是「全部 / 仅可用 / 仅部分可用 / 仅异常 / 仅停用」筛选和同一套结果表格，右上角可以「删除这条记录」。
- 详情里的五张汇总卡片与这排分段筛选是同一套筛选状态，点哪边另一处都会同步；筛选后没有行时会显示「没有符合筛选条件的供应商」和「查看全部」按钮。
- 记录保存在本机配置目录的 `provider-health-history.json`，默认保留最近 **50** 条（超出丢弃最旧的），重启 magpie 后仍在；早期写入的记录没有 `mode`、`timeoutMs`、`modelFilter`、`providerScope` 与模型明细，仍可正常读取。

## 配置

| 选项 | 默认值 | 说明 |
|---|---|---|
| `port` | `3498` | 本地页面服务监听端口（仅 `127.0.0.1`） |
| `timeoutMs` | `30000` | **单模型单次协议尝试**的超时（毫秒），范围 1000–300000。页面上的超时下拉（10 / 30 / 60 / 90 秒）默认选中它，每次检测也可以在页面上临时改成别的值；非法值会被忽略并回落到 30000 |

页面上的检测设置不需要手动改配置文件：它们自动保存在 magpie 配置目录的 `provider-health-settings.json`（`{ version: 1, settings, updatedAt }`），由页面自动读写；想回到默认值，点页面底部的「恢复默认」即可。

在 magpie 的插件设置里修改，或使用命令行：

```sh
# 修改页面服务端口
magpie plugin options github:Qiqi-Cici/magpie-provider-health '{"port":3499}'

# 把默认的单模型超时调成 60 秒
magpie plugin options github:Qiqi-Cici/magpie-provider-health '{"port":3498,"timeoutMs":60000}'
```

修改端口或 `timeoutMs` 后，重启插件宿主（或在 magpie 中关闭再打开该插件）生效；页面上每次检测选的超时不需要重启，立即生效。

## magpie 版本兼容

- **最低版本**：magpie `>= 0.1.1340`。`magpie.page` 页面插件契约与「插件自带本地页面服务」这套机制从该版本起可用，更老的 magpie 没有页面插件机制，本插件无法工作（`package.json` 的 `engines.magpie` 已声明）。
- **已验证版本**：`0.1.4572`。
- **依赖面**（只有这三处，都在本机）：
  1. **本地页面服务契约**：`magpie.page`（沙箱 iframe 加载 `page/index.html`，`boot.js` 读 `window.magpie.ready` / `options.get()` 后跳转到 `127.0.0.1:<port>`）、插件入口 `index.mjs` 导出的 `server(input, options)`、插件选项 `port` / `timeoutMs`。
  2. **网关 `/v1/*`**：`GET /v1/models`（列出 Agent 可见模型）与 `POST /v1/chat/completions`、`/v1/responses`、`/v1/messages`、`/v1beta/models/{model}:generateContent`、`/v1/embeddings`（探测请求）。密钥、登录态与协议转换全部由网关完成，本插件不读密钥。
  3. **配置目录文件**：`providers.json`、`plugin-providers.json`、`gateway.json`（`addr` 与 `version`）、以及本插件自己写的 `provider-health-history.json`；`MAGPIE_ADDR` 环境变量可覆盖网关地址。
- **降级行为**（版本差异下不会直接坏掉）：
  - 供应商没配 `baseAPI`（或取值不认识）→ 从 Chat 开始按 `chat → responses → messages → gemini` 回退；`baseAPI` 的别名（`openai` / `openai-compatible` / `claude` / `messages` / `google` / `openai-responses` …）会先归一。
  - 旧网关缺某种协议的端点（404 / 405 / 501）→ 自动回退到下一种协议，不会误判成供应商挂了。
  - `providers.json` 是数组、`{ providers: [...] }` 还是**对象映射**（`{ "<id>": { name, off, baseAPI } }`）都能读，`plugin-providers.json` 同理；非法项跳过。
  - `/v1/models` 的条目缺少 `modalities` / `pricing` / `reasoning` → 仍可正常选型与检测（模态未知的按未知处理，不误判成非文本）。
  - `/v1/models` 返回格式异常（不是对象、或 `data` 不是数组）→ 明确报错 `GET /v1/models 返回格式无法识别（可能 magpie 版本不兼容）`：`state.error` 里能看到，`/api/providers` 则降级成 `models: []` / `modelCount: null` 而不是静默显示「0 个模型」。
  - 没有 `gateway.json` → 用默认地址 `127.0.0.1:3425`（或 `MAGPIE_ADDR`）。
  - 页面页脚（非运行状态）显示 `magpie <version>`（读自 `gateway.json` 的 `version`，未知时不显示），方便一眼判断版本问题。
- **不支持**：没有页面插件机制的更老 magpie（`< 0.1.1340`）。

## 隐私与安全

- 页面服务只绑定 `127.0.0.1`，不监听局域网或公网；只接受 `Host` 为 `127.0.0.1` / `localhost` 的请求，防止 DNS rebinding。
- 跨域只放行 magpie 沙箱页面的不透明来源（`Origin: null`）与服务自身来源，其他网站来源一律不放行（允许的方法为 `GET` / `POST` / `PUT` / `DELETE` / `OPTIONS`）。
- 不读取 `providers.json` 中的密钥，只取 `id`、`name`、`off` 三个字段，外加服务端内部用来决定协议优先级的 `baseAPI`（不会出现在 `/api/providers` 的响应里）；所有真实请求由本机 magpie 网关完成，密钥不经过本插件。
- 检测记录写在 magpie 配置目录下的 `provider-health-history.json`（最多 50 条），只包含检测粒度、单模型超时、指定模型的键、模型来源范围、供应商 id / 名称、状态、测试模型与模型明细（模型名 / 状态 / 命中的协议 / 延迟 / 报错摘要）、逐次尝试轨迹（协议 / 状态 / HTTP 码 / 延迟 / 报错摘要），**不含 API Key，也不含请求 / 响应正文**；文件只留在本机，可在页面里删除单条、勾选批量删除或一键清空。
- 检测设置保存在同目录的 `provider-health-settings.json`，只包含供应商 id、已选模型键（`provider/model`）、模型来源范围、检测粒度与单模型超时，**不含任何密钥**；文件只留在本机。
- 检测进行中会额外写一份 `provider-health-current.json`（同目录，内容与历史记录同类的摘要信息，同样不含密钥与正文），用于宿主重启后把这次检测收尾成「已中断」记录；检测正常结束时会立即删除它，恢复成功或快照损坏时也会被删除，不会长期驻留。
- 页面不使用 `alert` / `confirm` / `prompt`（沙箱 iframe 会拦截），删除类操作一律用「再点一次确认」；所有数据都通过 `textContent` 渲染，不拼接 HTML。
- 不包含统计、遥测或任何外部请求；上游报错原文只在本机页面展示，并截断到 180 字符。

## 本地接口

| 方法 | 路径 | 说明 |
|---|---|---|
| `GET` | `/` | 体检界面 |
| `GET` | `/api/providers` | `{ providers: [{ id, name, off, modelCount, models: [{ id, kind }] }], defaultTimeoutMs, magpieVersion }`，顺序与 `providers.json` 一致，不含任何密钥字段与 `baseAPI`；`models` 是该供应商在网关 `/v1/models` 里的模型（网关顺序，`id` 为完整键 `"provider/model"`，`kind` 为 `chat` / `embedding` / `nontext`），`modelCount` 是其数量；读不到 `/v1/models` 时 `models: []`、`modelCount: null`；`defaultTimeoutMs` 是服务默认的单模型超时，`magpieVersion` 读自 `gateway.json`（未知为 `""`） |
| `GET` | `/api/settings` | `{ settings: { providers, models, modelScope, mode, timeoutMs, updatedAt } }`：上次保存的检测设置（`providers: null` = 全部供应商默认选中；`timeoutMs: null` = 跟随服务默认超时；未保存过时 `updatedAt` 为 `null`） |
| `PUT` | `/api/settings` | 整体替换检测设置，请求体 `{ providers, models, modelScope, mode, timeoutMs }`（缺省字段取默认值）；成功 `200 { saved: true, settings }`，校验失败 `400 bad_request`，请求体超过 64KB `413 payload_too_large`，写盘失败 `500 save_failed` |
| `GET` | `/api/state` | `{ running, startedAt, finishedAt, total, done, gateway, error, selected, mode, modelFilter, providerScope, timeoutMs, magpieVersion, modelTotal, modelDone, results[] }` |
| `POST` | `/api/check` | 启动检测（可选请求体 `{ "providers": ["id", ...], "mode": "selected" \| "representative", "timeoutMs": 30000, "models": ["provider/model", ...], "providerScope": "all" \| "enabled" }`）；正在检测时返回 `409` |
| `GET` | `/api/history` | `{ items: [...] }`，记录摘要（不含 `results` / `attempts`），新记录在前 |
| `GET` | `/api/history/:id` | `{ record: {...} }`，含 `results`；不存在返回 `404` |
| `POST` | `/api/history/delete` | 批量删除，请求体 `{ "ids": ["…"] }`，返回 `{ deleted: N, ids: [...] }` |
| `DELETE` | `/api/history/:id` | `{ deleted: true }`；不存在返回 `404` |
| `DELETE` | `/api/history` | `{ cleared: true, removed: N }` |

`POST /api/check` 的请求体是可选的：

- 不带请求体、`{}`、或 `providers` 为 `null` / 缺省 → 全量检测；
- `{ "providers": ["a", "b"] }` → 只检测这些供应商（去重、按 `providers.json` 顺序，未知 id 忽略）；
- `{ "mode": "selected" }` → **逐个检测所选模型**；`{ "mode": "representative" }` → 每供应商只测 1 个代表模型。**缺省 / `null` 时按 `representative` 处理（与旧版行为一致）**，页面总是显式带上 `mode`（默认 `selected`）；
- `{ "timeoutMs": 60000 }` → 本次运行的单模型单次协议尝试超时（1000–300000 之间的整数）；缺省 / `null` 用服务默认（插件选项 `timeoutMs`，再退到 30000），非法值返回 `400 { error: "bad_request", message: "timeoutMs 需为 1000–300000 之间的整数（毫秒）" }`；
- `{ "models": ["mock-ok/chat-mini", "mock-ok/chat-pro"] }` → 只检测这些模型（完整键，与网关 `/v1/models` 的 id 一致）。缺省 / `null` 表示不按模型过滤；非数组或含非字符串 → `400 bad_request`；空数组 → `400 { error: "empty_selection", message: "请至少选择一个模型" }`。键会去重并与网关最新的 `/v1/models` 求交集（带了 `providers` 且没带 `providerScope` 时只保留这些供应商的模型），顺序按 **`providers.json` 的供应商顺序 + 网关模型顺序**（不是请求数组的顺序）；一个都没命中 → `400 { error: "invalid_selection", message: "所选的模型都不存在或不属于所选供应商" }`。命中后 `selected` 收敛为命中模型所属的供应商、`state.modelFilter` 记下命中的键、有效 `mode` 强制为 `selected`。读不到 `/v1/models` 时请求照常 `202` 启动，错误写进 `state.error`；
- `{ "models": ["p1/m1", "p3/m1"], "providerScope": "all" }` → **模型来源范围**。`providerScope` 只能取 `"all"`（不限供应商）或 `"enabled"`（启用的供应商，即 `providers.json` 里 `off !== true` 的供应商），缺省 / `null` 表示不启用该语义；其他取值（含非字符串）→ `400 { error: "bad_request", message: "providerScope 只能是 all 或 enabled" }`。校验顺序固定为 `mode` → `timeoutMs` → `providerScope` → `providers` → `models`。**只在同时带 `models` 时生效**：`providerScope` 存在时会忽略请求里的 `providers` 子集，允许集合变成全部供应商或未停用的供应商，再与网关 `/v1/models` 求交、去重、按 `providers.json` 顺序 + 网关模型顺序排列；没有命中同样是 `400 invalid_selection`。已停用供应商的模型在 `providerScope: "all"` 下可以被选中，但探测时仍按原规则记为 `skipped`（不发请求）。不按模型过滤时 `providerScope` 被忽略（`state.providerScope` / 记录里为 `null`）；
- 空数组返回 `400 { error: "empty_selection" }`，全部为未知 id 返回 `400 { error: "invalid_selection" }`，非字符串数组、非法 JSON 或非法 `mode` 返回 `400 { error: "bad_request" }`（`mode` 非法时 message 为「mode 只能是 selected 或 representative」），请求体超过 64KB 返回 `413`。

成功启动时返回 `202 { started: true, selected, mode, models, providerScope, timeoutMs }`（`selected` 为 `null` 表示全量；`models` 是本次实际生效的模型过滤键，未指定时为 `null`；`providerScope` 是本次生效的模型来源范围，未按模型过滤时为 `null`；`timeoutMs` 是本次实际使用的超时毫秒数）。

`POST /api/history/delete` 的请求体是 `{ "ids": ["id", ...] }`：

- 合法：过滤出实际存在的 id（字符不合法的 id 直接忽略，不当作错误），一次落盘，返回 `200 { "deleted": N, "ids": [...] }`（`ids` 只含真正被删掉的记录，顺序与历史一致）；一条都没命中时返回 `200 { "deleted": 0, "ids": [] }`（幂等）；
- 非法：非 JSON、非对象、`ids` 不是数组、空数组、数组里含非字符串 → `400 { error: "bad_request", message: "…" }`；请求体超过 64KB → `413 { error: "payload_too_large" }`。

`state.selected` 为 `null` 表示全量检测，否则是选中的供应商 id 数组；子集检测时 `results`、`total`、`done` 只统计选中的供应商（选中的已停用供应商仍以 `skipped` 出现）。`state.mode` 是本次检测的粒度（`selected` / `representative`，尚无检测时为 `null`）；`state.modelFilter` 是本次指定要测的模型键数组（未指定时为 `null`）；`state.providerScope` 是自定义模型检测的模型来源范围（`"all"` / `"enabled"`，未按模型过滤时为 `null`）；`state.timeoutMs` 是本次实际使用的单模型超时毫秒数（尚无检测时为 `null`）；`state.magpieVersion` 是从 `gateway.json` 读到的 magpie 版本号（旧版没有该字段时为 `""`）。`state.total` / `state.done` 数的是供应商，`state.modelTotal` / `state.modelDone` 数的是待探测 / 已探测完的 `(供应商, 模型)` 任务，一个供应商要等它的全部模型测完才计入 `done`（`skipped` / `nomodel` / `nontext` 立即完成）。指定模型检测时，`results` 只包含「至少有 1 个命中模型」的供应商；某个供应商命中的模型全是非文本模型时，它以 `status: "nontext"`、`models: []` 出现在结果里（不发请求）。

`results[]` 每项字段：`{ id, name, status, label, model, protocol, latencyMs, httpStatus, detail, attempts[], at, okModels, totalModels, models[] }`。

- `models[]`：模型明细，每项 `{ model, protocol, status, label, latencyMs, httpStatus, detail, attempts[], at }`（字段与单条结果一致，不含嵌套的 `models`）。只探测到 1 个模型时（快速模式，或该供应商只有 1 个可测模型）供应商行的 `model / protocol / status / label / latencyMs / httpStatus / detail / attempts` 与该模型完全一致，方便老调用方继续用；探测到多个模型时这些字段为空（`model: ""`、`protocol: ""`、`httpStatus: null`、`attempts: []`），`latencyMs` 是可用模型的平均延迟，明细都在 `models[]` 里。
- `okModels` / `totalModels`：该供应商可用模型数与本次探测的模型数（`skipped` / `nomodel` / `nontext` 都是 `0`）。
- `status`：`ok` / `partial`（部分可用）/ 各类异常 / `skipped` / `nomodel` / `nontext` / `interrupted`（已中断）。多模型时全部可用为 `ok`，部分可用为 `partial`，全部不可用取第一个模型的 `status` 与 `label`（被中断的模型也会参与这次汇总）。
- `protocol`：命中的协议 id（`chat` / `responses` / `messages` / `gemini` / `embeddings`）；全部失败时是第一次尝试的协议（通常是 `chat`，配置了 `baseAPI` 时是它对应的协议）；未发请求（`skipped` / `nomodel` / `nontext`）为空字符串。
- `attempts[]`：逐次尝试轨迹，每项 `{ protocol, status, httpStatus, latencyMs, detail }`；未发请求时为空数组。

历史记录字段：`{ id, startedAt, finishedAt, gateway, error, scope: "all" | "selected", selected: string[] | null, mode: "selected" | "representative", timeoutMs: number | null, modelFilter: string[] | null, providerScope: "all" | "enabled" | null, total, summary: { ok, partial, bad, idle }, results[] }`；`GET /api/history` 的摘要不含 `results`、`attempts` 与 `models` 明细（`timeoutMs` / `modelFilter` / `providerScope` 在摘要里保留）。`timeoutMs` 是那次运行实际使用的单模型超时；`modelFilter` 是那次实际检测的模型键（未指定模型时为 `null`）；`providerScope` 是那次自定义模型检测的模型来源范围（`all` = 不限供应商、`enabled` = 启用的供应商；未按模型过滤或旧记录为 `null`）。`summary` 与页面汇总口径一致：`ok` 为可用；`partial` 为部分可用；`bad` 为 `auth / quota / rate / region / risk / model / upstream / bad / timeout / network / empty / interrupted`；`idle` 为 `skipped / nomodel / nontext`。`total` 恒等于 `results.length`。旧版本写下的记录（没有 `mode`、`timeoutMs`、`modelFilter`、`providerScope`、`models[]`、`okModels`、`totalModels`）仍能正常读取：`mode` 补 `representative`，`timeoutMs` / `modelFilter` / `providerScope` 补 `null`，`models` 补 `[]`，`okModels` 按 `status === "ok" ? 1 : 0` 补，`totalModels` 补 `0`，其余字段原样保留。

**检测设置 `provider-health-settings.json`**：与历史文件同目录（`~/.config/magpie/provider-health-settings.json`），格式 `{ version: 1, settings: { providers, models, modelScope, mode, timeoutMs }, updatedAt }`。`PUT /api/settings` 是整体替换：缺省字段取默认值（`providers: null`、`models: []`、`modelScope: "all"`、`mode: "selected"`、`timeoutMs: null`）；`providers` 只能是 `null` 或字符串数组（去重、单条 ≤200 字符、最多 1000 条），`models` 必须是字符串数组（单条 ≤400 字符、最多 2000 条），`modelScope` 只能 `all` / `enabled`，`mode` 只能 `selected` / `representative`，`timeoutMs` 只能 `null` 或 1000–300000 的整数，非法值一律 `400 { error: "bad_request" }`（不静默纠正）。写盘走 `*.tmp` + rename 原子写，写盘失败返回 `500 { error: "save_failed" }` 且内存里的设置保持不变。读取时文件缺失 / 损坏 / 字段非法按默认值逐字段回落。

**进行中快照 `provider-health-current.json`**：与历史文件同目录（`~/.config/magpie/provider-health-current.json`），格式 `{ version: 1, record: { …与历史记录同结构… } }`。检测开始探测前写入一次，之后随模型完成节流更新（最多每 800 毫秒原子写一次，`*.tmp` + rename）；正常结束时先写历史、再删除它。如果检测进行中插件宿主被重启或服务被停止，这份快照会留在磁盘上，下一次启动**在第一次成功绑定端口之后**（端口被占用时待命的新宿主不会抢先收尾）被恢复成一条「已中断」历史记录：快照里仍处于 `pending` 的模型与供应商改成 `interrupted`（`已中断`），多模型供应商重新汇总，`finishedAt` 取恢复时刻，`error` 设为 `检测在完成前被中断（插件宿主重启或服务停止），以下为中断前已得到的结果`，`id` 沿用快照里的 id（因此不会与同一轮检测产生两条记录）；恢复成功后删除快照，损坏 / 结构不对 / 没有任何结果的快照直接删除、不抛错。快照内容与历史记录同类的摘要信息，不含密钥与请求正文。

## 常见问题

<details>
<summary><b>为什么有的供应商显示「超时」？超时怎么调？</b></summary>

单次探测的默认超时是 30 秒（`lib/server.mjs` 里的 `DEFAULT_TIMEOUT_MS`）。中转站排队、模型冷启动或链路本身很慢都可能超过 30 秒。

要调大有两种方式：**页面上**在「检测粒度」那一行的超时下拉里选 10 / 30 / 60 / 90 秒（只对本次检测生效，立即起作用）；**全局默认**用插件选项 `timeoutMs`（1000–300000 毫秒，例如 `magpie plugin options github:Qiqi-Cici/magpie-provider-health '{"timeoutMs":60000}'`，重启插件宿主后生效）。页面的下拉默认会选中 `timeoutMs` 的值，如果它不在四个固定档位里，下拉会多出一项「默认（N 秒）」。本次实际使用的超时会写进 `state.timeoutMs` 与历史记录的 `timeoutMs`，记录详情里能看到「超时」一项。

</details>

<details>
<summary><b>我把超时设成 30 秒了，为什么有的供应商还是跑了一分多钟？</b></summary>

因为 `timeoutMs` 是**单个模型单次协议尝试**的超时，不是「一个供应商总共只等这么久」。当某次尝试被判定为「协议 / 模型不匹配」（状态 `model`，或 HTTP 404 / 405 / 501）时，探测会换下一种协议重试——最多 `chat → responses → messages → gemini` 四次，所以最坏情况会叠加成 4 × 超时。逐个检测模式下，一个供应商有多少个模型就是多少条这样的链路（并发 8，所以实际耗时约等于队列长度 / 8 × 单次耗时）。页面上超时下拉的 `title` 也写了这一点。

</details>

<details>
<summary><b>「自定义模型检测」怎么用？怎么只测某几个模型？</b></summary>

在「检测范围」面板里点开「自定义模型检测（可选）」，先用面板顶部的**模型来源范围**选筛选口径：「**不限供应商**」列出全部供应商在网关里的模型（包括没在供应商 chips 里勾选的，以及已停用的供应商，分组标题会带「已停用」标记）；「**启用的供应商**」只列 `off !== true` 的供应商。然后按供应商分组勾选想测的模型（搜索框可按模型名或供应商名过滤，例如 `gpt-6.1-sol`；「全选可见」一次勾上当前列表里能测的模型，「清空」清空已选）。

勾上任意一个模型后，本次检测就**只测这些模型**：上方的供应商勾选会被忽略（chips 置灰禁用并给出提示）、强制按逐个模型检测（「快速：每供应商 1 个」按钮禁用）、提示行显示「将检测指定的 N 个模型（来自 M 个供应商 · 不限供应商 / 仅启用的供应商）」、右上角按钮变成「检测 N 个模型」。发送时只带 `models` 与 `providerScope`，不带 `providers`。向量模型带「向量」标签，生图 / 语音等非文本模型带「非文本 · 跳过」标签并且不可勾选；已停用供应商的模型即使被选中，探测时也按原规则记为「已停用」不发请求。

</details>

<details>
<summary><b>为什么检测记录里会出现「已中断」？</b></summary>

这表示那一次检测在跑完之前被打断了——最常见的原因是检测进行中 magpie 重启了插件宿主（本地插件文件变动、升级插件、重启 magpie 都会触发宿主重载），或者服务被停止。检测进行中插件会把当前进度写到配置目录的 `provider-health-current.json` 快照里；下一次启动绑定端口成功后，这份快照会被收尾成一条「已中断」记录：已经测完的模型保留原结论，还没测完的模型与供应商标为「已中断」（计入「异常」），记录的 `error` 文案会写明「检测在完成前被中断（插件宿主重启或服务停止），以下为中断前已得到的结果」。想拿到完整结果，重新点一次检测即可。

</details>

<details>
<summary><b>插件宿主重启 / 刷新页面会影响正在进行的检测吗？</b></summary>

- **刷新页面 / 重开插件页**：不影响。检测在本地服务里跑，页面重新打开后只要 `/api/state` 还是 `running: true`，就会继续轮询进度，结束后自动刷新出新的检测记录。
- **magpie 重启插件宿主 / 服务被停止**：正在跑的检测会被打断，但不会凭空消失——下次启动会把它收尾成一条「已中断」记录（见上一条），页面下一次轮询拿到 `running: false` 后会自动刷新「检测记录」把这条记录显示出来。
- **切到「检测记录」标签页等待**：也可以。轮询会一直跑到检测结束，结束后列表与标签页计数自动刷新；如果当时打开着某条旧记录的详情，会自动退回列表。

</details>

<details>
<summary><b>「刷新模型」按钮是干什么的？不点会怎样？</b></summary>

后端每次检测本来就会重新读一次 `/v1/models`，所以**不点刷新也不会用旧数据检测**——刷新按钮（以及点击「一键检测」前的那次静默刷新）只是把**页面上的**可选列表更新到最新：供应商、`modelCount`、每个供应商的模型列表与默认超时，同时保留仍然存在的勾选、剔除已经消失的。当你在 magpie 里刚勾选 / 取消勾选了模型，或者刚登录了一个插件供应商，点一下「刷新模型」就能在面板里看到最新的可选模型；刷新失败只在面板里给一句温和提示，不阻塞检测。

</details>

<details>
<summary><b>一次检测会消耗多少 token / 费用？</b></summary>

每条探测请求都是 `max_tokens: 16` 的最小请求，通常只有几十个 token。**逐个检测所选模型**时，每个供应商里你勾选的每个可测模型各发一条（例如 32 个供应商、100 个模型就是约 100 条起）；**快速模式**每个供应商只发一条。按量计费的中转站消耗极微；按次计费的渠道会消耗相应次数的调用。已停用、无可用模型、仅非文本模型的供应商不发请求，逐个检测模式里生图 / 视频 / 语音这类非文本模型也会跳过不发。检测范围面板的提示行会按网关给出的模型数预估请求量（含非文本模型，是上界；非文本模型实际不发请求），切换粒度时先看一眼再点「一键检测」。

</details>

<details>
<summary><b>为什么要多协议回退？会不会多花钱？</b></summary>

很多中转站 / 官方端点只实现了部分接口：有的只支持 `/v1/responses`，有的只支持 Anthropic 的 `/v1/messages`，Gemini 原生模型只认 `/v1beta/models/{model}:generateContent`。只用 `/v1/chat/completions` 去测，这些其实能用的供应商会被误判成「模型不可用」。

所以探测会按 `chat → responses → messages → gemini` 依次尝试，**但只在「协议 / 模型不匹配」时才继续**（状态为 `model`，或 HTTP 404 / 405 / 501）。一旦拿到 `ok` 立刻停止；遇到密钥失效、额度不足、限流、地区受限、账号受限、超时、网络错误、上游 5xx、空响应这类供应商级问题也立刻停止——这些跟协议无关，继续换协议只是白花钱，还可能触发风控。所以绝大多数情况下每次检测仍然只花一条最小请求，只有「确实不支持当前协议」的供应商才会多试几次，而每次也都只要 16 个 token。

</details>

<details>
<summary><b>逐个检测和快速模式怎么选？</b></summary>

「逐个检测所选模型」是默认粒度：把每个供应商里你勾选的模型逐个测一遍，好处是能立刻看出「这个中转站是只有便宜的模型能用，还是全部都挂了」，也能发现某个模型被单独下架 / 限流；代价是请求数 ≈ 勾选的模型总数，供应商多、模型多时要跑久一点。想快速摸一遍全局就切到「快速：每供应商 1 个」，每个供应商只挑一个最便宜的代表模型，几十秒扫完。两种粒度随时可以切换，切换不影响已勾选的供应商；检测范围面板的提示行会告诉你这次大概要发多少条请求。

</details>

<details>
<summary><b>为什么只测我在 magpie 里勾选的模型，而不是供应商的全量目录？</b></summary>

网关 `/v1/models` 返回的本来就是「你在供应商里勾选、对 Agent 可见的模型」。没勾选的模型 Agent 根本用不到，测它们既费钱又没意义（还可能因为该模型未开通而误报）。所以插件只在这份列表里工作：勾了什么就测什么，想测更多模型，先在 magpie 里勾上它们。

</details>

<details>
<summary><b>「部分可用」是什么意思？</b></summary>

这是逐个检测模式下才会出现的供应商级汇总状态：该供应商里一部分模型能用、一部分不能用。展开这一行就能看到具体是哪些模型可用、哪些失败、失败原因是什么；详情列会写明 `2 / 3 个模型可用；首个异常：<模型>（<原因>）`。供应商行的延迟是可用模型的平均延迟。所有模型都失败时，供应商行会直接沿用第一个模型的状态（如密钥失效 / 模型不可用 / 上游故障）。

</details>

<details>
<summary><b>结果为什么刷新页面还在，重启 magpie 就没了？</b></summary>

「本次结果」保存在插件宿主进程的内存中，重启 magpie 或重新加载插件后会清空；但每次跑出结果的检测都会同时记入「检测记录」，落盘在 magpie 配置目录下的 `provider-health-history.json`（`~/.config/magpie/provider-health-history.json`，最多保留最近 50 条），所以重启后仍能在记录里回看。只有报错、没有产出任何结果的运行不会记录。

</details>

<details>
<summary><b>如何只测其中几个供应商？</b></summary>

结果区上方的「检测范围」面板里，「供应商范围」区块把每个供应商做成一个可勾选的 chip（已停用的会带「已停用」标记，悬停能看到 provider id；供应商多时默认折叠成约 2 行，点「展开全部 N 个」看全）。勾掉不想测的，右上角按钮会变成「检测所选 (N)」，点击即只测这些；「全选」回到一键全量检测，「仅启用」一键排除已停用的供应商，「清空」用于重新挑选。只选了子集时，汇总与表格也只统计这些供应商。注意：一旦在「自定义模型检测」里指定了模型，供应商勾选会被忽略（只测指定的模型）。

</details>

<details>
<summary><b>检测记录存在哪里？能删掉吗？怎么批量删除？</b></summary>

存在 magpie 配置目录的 `provider-health-history.json`（`{ version: 1, records: [...] }`，新记录在前，最多 50 条，超出丢弃最旧的）。

在「检测记录」标签页里：每条记录前面有复选框，表头的复选框可以全选（只选了一部分时显示半选态）；勾好后工具栏左侧会显示「已选 N 条」，点「删除所选 (N)」再点一次确认即可一次删掉这些记录（走 `POST /api/history/delete`，只落一次盘，不存在的 id 会被忽略）。单条记录可以在行内点「删除」，整份记录可以在详情页右上角点「删除这条记录」，右上角「清空历史」则是一次清空全部——这三种同样需要再点一次确认（沙箱页面里不能用浏览器弹窗）。删除都会同步写回文件。

</details>

<details>
<summary><b>为什么有的供应商显示「仅非文本模型」？</b></summary>

网关 `/v1/models` 里该供应商只有生图、视频、语音（TTS / ASR）、重排这类模型，没有任何聊天模型或向量模型。这类模型测一次可能真的会生成一张图或一段音频，所以插件**不发任何请求**，直接标为「仅非文本模型」，它和「无可用模型」「已停用」一样计入汇总里的「停用」一栏。

</details>

<details>
<summary><b>为什么有的供应商一直显示「无可用模型」？</b></summary>

这说明网关 `/v1/models` 里没有该供应商的模型，常见原因：插件供应商未登录、模型没有在 magpie 中勾选。这类供应商不会发出任何请求。

</details>

<details>
<summary><b>页面一直空白或提示「本地体检服务没有应答」？</b></summary>

确认端口 3498 没有被其他程序占用；被占用时可在插件选项中修改 `port`。若修改过端口，需要重启插件宿主生效。

</details>

<details>
<summary><b>检测设置保存在哪里？刷新页面或重启后会丢吗？</b></summary>

不会丢。页面上的检测范围（供应商勾选、已选模型、模型来源范围、检测粒度、单模型超时）会自动保存到 magpie 配置目录下的 `provider-health-settings.json`（走本地接口 `PUT /api/settings`，防抖 400ms），刷新页面或重启 magpie 后重新打开页面会自动读回（`GET /api/settings`），并在底部设置栏提示「已恢复上次保存的设置（MM-DD HH:MM）」。如果某些已选模型已经不在当前网关列表里、或不属于当前的模型来源范围，恢复时会自动剔除；如果保存的供应商都不存在了，会回落成全选。想清空重来，点设置栏的「恢复默认」即可。注意：模型面板的展开 / 收起、供应商 chips 的展开 / 收起、搜索词与标签页切换不属于检测设置，不会被保存。

</details>

<details>
<summary><b>「已选模型」列表在哪里？怎么移除某个模型？</b></summary>

只要指定了任意模型，「自定义模型检测」区块下方就会出现常驻的「已选模型 N · 来自 M 个供应商」列表，**不需要展开模型面板**就能看到全部已选模型：每枚 chip 显示供应商显示名 + 模型名，右侧的 `×` 可以单独移除该模型，列表右上角的「清空」一次清掉全部。超过 10 个模型时列表默认折叠成约 2 行，用「展开全部 N 个 / 收起」切换；运行中所有移除 / 清空按钮都会被禁用。移除后主按钮、提示行与保存的设置都会同步更新。

</details>

## 开发与测试

```sh
# 运行全部测试（分类规则、模型选型、模拟网关端到端、CORS/预检、Host 校验、端口待命接管、
#                 自定义选择供应商、检测记录与批量删除、多协议回退、前端静态检查、
#                 超时设置 / 指定模型 / magpie 多版本兼容、中断恢复与模型来源范围）
node --test

# 不经 magpie 独立启动页面服务（开发调试）
node -e "import('./lib/server.mjs').then(m=>m.startService({port:3498,configDir:process.env.USERPROFILE+'/.config/magpie',standalone:true,log:(l,msg)=>console.log(l,msg)}))"
# 浏览器打开 http://127.0.0.1:3498/
```

### 目录结构

```
magpie-provider-health/
├─ package.json           插件清单（magpie.page / magpie.options 等）
├─ index.mjs              插件入口：启动本地页面服务
├─ lib/server.mjs         HTTP 服务、多协议检测引擎、状态分类（无第三方依赖）
├─ page/                  带路页：index.html、boot.js、icon.svg
├─ app/                   体检界面：index.html、app.js、style.css
├─ docs/preview.svg       主界面示意图（矢量，纯文本）
├─ docs/history.svg       检测记录示意图（矢量，纯文本）
├─ test/plugin.test.mjs   单元测试与端到端测试
├─ test/features.test.mjs 自定义选择、检测记录与批量删除测试
├─ test/protocols.test.mjs 多协议回退、能力选型与状态分类测试
├─ test/selected-models.test.mjs 逐个检测所选模型、partial 汇总、baseAPI 协议优先与 modelCount 测试
├─ test/options-compat.test.mjs 超时设置、指定模型、刷新模型与 magpie 多版本兼容测试
├─ test/recovery-scope.test.mjs 进行中快照 / 已中断恢复、模型来源范围 providerScope、新布局前端静态与文档一致性测试
├─ test/settings-ui.test.mjs 检测设置持久化（GET / PUT /api/settings）、已选模型列表、界面美化与文档一致性测试
├─ .github/workflows/     CI（Node 20 / 22 运行测试）
├─ CHANGELOG.md
├─ LICENSE
└─ README.md / README.en.md
```

### 测试覆盖

共 7 个测试文件、159 个用例，全部通过 `node --test` 运行（另有一次真实浏览器冒烟验证，覆盖页面渲染与交互）：

- **单元测试**（`test/plugin.test.mjs`）：HTTP 状态码与报错文案到各状态的映射；模型选型优先级。
- **端到端测试**（`test/plugin.test.mjs`）：本地模拟网关，覆盖全部状态分类与结果顺序。
- **安全与健壮性**（`test/plugin.test.mjs`）：`Origin: null` 的 CORS 放行与 `OPTIONS` 预检、非回环 `Host` 拒绝、端口被占用时的待命与自动接管。
- **多协议与能力选型**（`test/protocols.test.mjs`）：`chat → responses → messages → gemini` 回退链只在「协议 / 模型不匹配」时触发、拿到 `ok` 立即停止、全部失败时取第一次尝试；向量模型只走 `embeddings`；只有非文本模型时不发请求并记为 `nontext`；`region` / `risk` 分类与 429 `Retry-After` 提示；`results[].protocol` / `attempts[]` 的字段与历史落盘。
- **自定义选择供应商**（`test/features.test.mjs`）：`GET /api/providers` 的顺序与字段（`id` / `name` / `off` / `modelCount`，名称回退、不泄露密钥）；子集检测只请求选中的供应商，按 `providers.json` 顺序、去重、忽略未知 id，未选中的不会被请求；子集里选中的已停用 / 无模型供应商仍分别为 `skipped` / `nomodel`；非法请求体（空数组、非数组、非法 JSON、非法 `mode`）返回 `400`、超过 64KB 返回 `413`，且都不会启动检测；无 body / `{}` / `providers: null` 仍按全量检测（默认 `representative`）；运行中再次提交返回 `409`。
- **逐个检测所选模型 / 快速模式**（`test/selected-models.test.mjs`）：`mode: "selected"` 会遍历供应商在 `/v1/models` 里的全部所选模型并逐个探测（非文本模型跳过、向量模型只走 `embeddings`），`mode` 缺省仍按 `representative` 每供应商只测 1 个代表模型；`baseAPI`（`anthropic` 等）把对应协议排到回退链最前面；多模型汇总为 `ok` / `partial` / 全部不可用取第一个模型，单模型供应商行镜像该模型字段；`summary` 为 `{ ok, partial, bad, idle }` 四元组；历史记录里 `models[]` / `okModels` / `totalModels` / `mode` 的落盘与旧记录兼容；`/api/providers` 的 `modelCount`；`state.mode` / `modelTotal` / `modelDone`。
- **检测记录**（`test/features.test.mjs`）：全量与子集各记一条、摘要不含 `results`、详情与本次结果一致；`summary` 口径覆盖全部状态；`POST /api/history/delete` 批量删除（一次落盘、忽略不存在的 id、空 / 非法请求体返回 `400`、幂等）；删除单条与清空（含删除不存在的 id、非法 id 不会误删）同步落盘；重启后记录仍在、删除后重启不复活；50 条上限（新的挤掉最旧的）；坏文件容错（文件缺失 / 非法 JSON / 结构不对 → 空历史，坏记录被丢弃且 `total`、`summary` 重算）；写盘失败时检测仍正常完成、接口不报 500；只有报错没有结果时不记记录。
- **CORS 与前端静态检查**（`test/features.test.mjs`）：`OPTIONS` 预检放行 `DELETE`、`Origin: null` 下 `DELETE /api/history` 返回 `access-control-allow-origin: null`；`app.js` 语法通过、不含 `alert` / `confirm` / `prompt`、不使用 `innerHTML`，引用的元素 id 与 `index.html` 一致；版本号、CHANGELOG、README 接口表与 50 条上限的文档一致性。
- **超时 / 指定模型 / 多版本兼容**（`test/options-compat.test.mjs`）：`parseTimeout` 的取值边界（1000 / 300000 / 非整数 / 越界）与 `POST /api/check` 的 `timeoutMs` 校验、202 回显、`state.timeoutMs`、历史记录的 `timeoutMs`；`models` 的去重、与网关列表求交、按 providers.json + 网关顺序排列、`empty_selection` / `invalid_selection` / `bad_request`、命中后 `selected` 收敛与 `mode` 强制 `selected`、只探测命中模型（非文本跳过、全非文本记 `nontext`）；`/api/providers` 的 `models` / `defaultTimeoutMs` / `magpieVersion`；`providers.json` 对象映射、`baseAPI` 别名、`/v1/models` 格式异常的明确报错；页面上超时下拉、指定模型面板、刷新模型按钮与页脚 magpie 版本的静态检查。
- **中断恢复与模型来源范围**（`test/recovery-scope.test.mjs`）：进行中快照（`provider-health-current.json`，`{ version: 1, record }`）与 `recoverInterrupted` —— 未完成的模型 / 供应商收尾为 `interrupted`（`已中断`）、多模型供应商重算汇总（有 `ok` → `partial`，全非 ok → 取第一个模型）、`skipped` / `ok` / `nomodel` 原样保留、`error` 追加中断说明、`finishedAt` 为恢复时刻、`id` 沿用快照、历史新的在前且受 50 条上限、损坏 / 非对象 / 非法 id / 空 `results` 的快照只删不报错、写历史失败时保留快照；真实服务 + 慢网关的中断恢复（中途停止服务 → 快照保留 → 下次启动收尾成一条 `已中断` 记录，多次重启不重复）、正常完成不留快照、待命实例不抢先收尾；`providerScope` 的 `parseCheckBody` 校验与顺序（`mode → timeoutMs → providerScope → providers → models`）、`all` 忽略 `providers` 子集、`enabled` 只允许未停用供应商、停用供应商的模型命中后仍为 `skipped` 且不发请求、没有 `models` 时不生效、历史摘要 / 详情 / 落盘文件里的 `providerScope` 与旧记录规整；新布局与新控件（`#picker-toggle` / `#pick-note` / `#model-scope-group` / `.picker-block` / `.block-title` / `.mgroup-off` 等）的前端静态检查与文档一致性。
- **保存检测设置与已选模型列表**（`test/settings-ui.test.mjs`）：`normalizeSettings` 的默认值 / 逐字段回落 / 去重 / trim / 截断（200、400）/ 条数上限（1000、2000）/ `timeoutMs` 边界；`parseSettingsBody` 对空体、坏 JSON、数组、null、非法字段一律 `400 bad_request`，缺省字段取默认、未知字段忽略；`createSettingsStore` 的原子写（`*.tmp` + rename、`{ version: 1, settings, updatedAt }`）、写盘失败抛错且内存不变、每实例一份内存；端到端 `GET / PUT /api/settings`（`provider-health-settings.json` 落盘、跨重启持久化、超 64KB `413 payload_too_large`、写盘失败 `500 save_failed`、`OPTIONS` 预检放行 `PUT`、`Origin: null` 放行、多实例隔离、不影响历史 / 状态接口）；`#model-selected` / `#msel-*` 新 DOM、`renderSelectedModels`、`MSEL_COLLAPSE_THRESHOLD = 10`、400ms 防抖自动保存与恢复顺序（`modelScope` → 已选模型 → `knownIds` → 供应商勾选）、`#settings-bar` / `#settings-reset` 的静态与样式检查（主题块外零硬编码色值、720 / 420 媒体查询覆盖新元素）以及文档计数同步。

## 参与贡献

欢迎提交 Issue 和 Pull Request：新的状态分类规则、模型选型策略、界面改进都很有价值。

1. Fork 本仓库并创建分支：`git checkout -b feat/your-feature`
2. 修改代码并补充相应测试
3. 确保 `node --test` 全部通过
4. 提交 Pull Request，并说明改动内容与动机

如果这个插件对你有帮助，欢迎点一个 Star 支持一下。

## 致谢

- [magpie](https://github.com/yetone/magpie) —— 把所有订阅和 API Key 统一成一个模型池的本地网关，本项目赖以存在的基础
- [magpie-community/plugins](https://github.com/magpie-community/plugins) —— magpie 社区插件列表
- [Magpie-Fingerprint-Lab](https://github.com/2010384626/Magpie-Fingerprint-Lab) —— 同为「页面 + 本地服务」架构的插件，本项目的页面服务模式参考了它

## 免责声明

- 本项目是**独立的第三方开源插件**，与 magpie 官方（[yetone/magpie](https://github.com/yetone/magpie)）及任何模型供应商之间**不存在隶属、合作或背书关系**；「magpie」等名称仅用于说明兼容对象，相关商标归其各自所有者所有。
- 检测会经本机 magpie 网关向所选供应商发送最小推理请求（例如 `max_tokens: 16`），**可能产生少量额度消耗，或触发供应商的计费 / 限流策略**。请在了解自身套餐与计费规则的前提下使用；因检测产生的任何费用由使用者自行承担。
- 检测结果仅反映**检测时刻**的即时可用性，不构成对任何供应商服务质量、稳定性或合规性的保证。因使用本插件产生的任何直接或间接损失，作者不承担责任。
- 历史记录保存在本机配置目录的 `provider-health-history.json` 中，仅包含状态、模型、延迟、协议与报错摘要，**不含密钥**；用户可随时在页面内删除单条、勾选批量删除或一键清空。
- 请遵守所在地区的法律法规及供应商的服务条款。本软件按「现状」提供，不附带任何明示或默示担保，详见 [LICENSE](LICENSE)。

## License

[![License](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

[MIT](LICENSE) © 2026 Qiqi-Cici
