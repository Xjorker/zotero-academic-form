# 重构方案：从 Zotero 插件改为 Edge / Chrome 浏览器扩展

> **⚠️ 本文档已被 `doc/REFACTOR-RESUME-AGENT.md` 取代（2026-12-17）。**
> 内核方向已从「学术成果 DOCX 表格填充」改为「求职简历 / 网申表单智能填充」。
> 本文档仅保留作为**现状盘点、Zotero 耦合分析与原方案对比**的参考，不再作为实施依据。

> 项目：`zotero-academic-form` → 目标形态：Chromium 系（Edge / Chrome）Manifest V3 扩展
> 内核：保持「LangGraph 智能填表 Agent」不变，彻底去除 Zotero 运行时依赖
> 状态：**方案文档，尚未改动任何代码**（本文档为新增文件）
> 日期：2026-12-17

---

## 1. 结论摘要

| 项 | 结论 |
|---|---|
| 内核可复用度 | 后端 Agent（`server/word_fill_app/agent/*`、`core/*`、`kb/*`）**与 Zotero 无关，约 85% 可直接保留**；论文数据来自远程学术 API，不依赖 Zotero 库 |
| 需重写部分 | 前端整体（`src/*` 共 21 个文件、约 1.09 万行）几乎全部重写：Zotero UI 工具链、Zotero.DB、Zotero.Prefs、右键菜单、XPCOM 文件读写均不可用 |
| 推荐架构 | **方案 A：薄扩展（MV3）+ 本地 Agent 服务（FastAPI，PyInstaller 打包）**，扩展只做 UI 与任务编排，填表内核仍在 Python 侧 |
| 一期范围 | DOCX 模板智能填表（与现状一致）+ 知识库管理 + 设置；**不做**网页表单填充（列为二期可选） |
| 必须先修的硬伤 | ① 仓库缺 `addon/` 目录，插件无法构建；② 后端 `kb/__init__.py` 导入了 `kb/database.py` 中不存在的函数，**后端当前 import 即失败** |

需要你拍板的三个决策见 [§9](#9-待确认决策)。

---

## 2. 现状盘点

### 2.1 仓库与构建

| 项 | 现状 |
|---|---|
| 构建工具 | `zotero-plugin-scaffold` + `zotero-plugin-toolkit` + `zotero-types`，esbuild target `firefox115`（`zotero-plugin.config.ts:36`） |
| 硬伤 1 | `zotero-plugin.config.ts:5,17` 引用 `addon/` 目录（manifest、prefs XHTML、locale FTL），**仓库中不存在该目录** → `npm run build` 无法产出可用插件 |
| 硬伤 2 | `server/word_fill_app/kb/__init__.py:18-21` 从 `.database` 导入 `import_author_info / import_projects / import_patents / import_datasets`，而 `kb/database.py` 只定义了 `kb_documents` 一张表（`:47-62`），**这四个函数不存在** → 后端启动即 `ImportError`，`api/kb_routes.py:125-191` 的四个导入端点随之失效 |
| 遗留代码 | `server/word_fill_app/server.js`（386 行 Node 版填表服务，已被 Python 版取代）；`main.py:217-767` 与 `core/__init__.py` 存在重复实现（Markdown 解析、表格匹配、XML 填充） |
| 死代码 | `src/modules/kbManager.ts:55` 调用 `POST /kb/import`，后端不存在该端点（只有 `/kb/import/document`、`/kb/import/parse_cv` 等） |

### 2.2 前端（Zotero 插件）能力与耦合点

| 文件 | 行数 | 主要能力 | Zotero 耦合 | 处置 |
|---|---:|---|---|---|
| `src/hooks.ts` | 182 | 启动/关闭/菜单注册 | `Zotero.initializationPromise`、`ztoolkit`、右键菜单（`:36-42`） | 重写为 service worker |
| `src/modules/academicForm.ts` | 732 | 填表主流程：选论文 → DBLP 查作者 → 选作者 → 上传 DOCX → 调 Agent → 下载 | `ztoolkit.Menu`、`ztoolkit.Dialog`、`nsIFilePicker`（`:366-381`）、XPCOM 读文件（`:671-719`） | 重写为 side panel 工作台 |
| `src/modules/database.ts` | 264 | 个人/项目/专利/数据集四张表的建表与读写 | 全部走 `Zotero.DB.queryAsync`（`:7-62`） | **删除**，数据模型迁到后端 `personal.db` |
| `src/modules/authorProfile.ts` | 1 692 | DBLP/CrossRef 作者画像、论文列表、导入 Zotero、PDF 向量索引 | `Zotero.Item`、导入条目（`:363-617`）、读附件 PDF（`:1545-1685`） | 拆：DBLP/ORCID 识别逻辑迁后端；「导入 Zotero」「从 Zotero 附件建索引」删除 |
| `src/modules/preferenceScript.ts` | 4 837 | 设置面板：LLM 配置、作者信息、成果表格、ORCID/DataCite 导入、DBLP pid 推断、OpenAlex 推荐、简历 PDF 导出、AI 对话、知识库面板 | `Zotero.Prefs`、XPCOM、Zotero 打印导出（`:804`） | 逻辑拆到后端 + 扩展 options/side panel 重写 |
| `src/modules/llmService.ts` | 886 | 多厂商 LLM 配置、模型列表拉取、baseUrl 归一化 | 依赖 `Zotero.Prefs`、`ztoolkit` 日志 | 配置逻辑迁后端；扩展只保留表单 |
| `src/modules/llmProcessor.ts` | 681 | 前端直连 LLM 做解析（旧链路） | 同上 | 删除（Agent 化后前端不再直连 LLM） |
| `src/modules/agentClient.ts` | 228 | 调后端 `/agent/fill` 等 | 无直接 Zotero 依赖，但 **API Key 由前端读取并传给后端**（`:97-102`） | 保留请求形状，改为任务制 + 后端侧配置 |
| `src/modules/kbManager.ts` | 206 | 知识库导入 | XPCOM 读文件、调用不存在的端点 | 重写 |
| `src/modules/docxParser.ts` / `wordProcessor.ts` | 164 / 220 | DOCX → 文本、Markdown → 填充（调后端 `/fill_base64`） | 无 | 后端已具备同等能力，扩展侧删除 |
| `src/modules/academicApi.ts` | 174 | 调远程学术 API（`81.70.12.153:8060`） | 仅日志 | 删除（后端 `fetch_academic` 已覆盖） |
| `src/modules/pluginMarketplace.ts` | 213 | Zotero 插件市场 | Zotero 插件安装 | 删除 |
| `src/modules/examples.ts`、`src/utils/*` | 356 | 模板示例、Fluent 本地化、prefs、窗口工具 | 全部 | 删除，改用 `chrome.i18n` / `chrome.storage` |

### 2.3 后端 Agent 内核（可复用）

```
main.py (FastAPI)
 ├─ api/agent_routes.py     POST /agent/fill（同步，一次调用跑完整图）、/agent/schema、/agent/sql/validate、/agent/memory、/agent/download
 │   └─ agent/graph.py      LangGraph StateGraph：agent ⇄ tools，MemorySaver checkpointer
 │       └─ agent/tools/*   parse_docx / query_knowledge_base / get_kb_schema / hybrid_rag_retrieve / fetch_academic_data / fill_docx
 ├─ api/kb_routes.py        14 个 KB 端点（导入、文档管理、检索、CV 解析）
 ├─ core/__init__.py        DOCX ZIP 修复、Markdown 表格解析、表头比例评分、XML 表格填充（无 Zotero 依赖）
 └─ kb/                     personal.db（SQLite）+ zotero.db（Zotero 同步论文）+ Chroma 向量 + 简化 BM25 + RRF
```

Agent 三段式流程（`agent/graph.py:57-420` system prompt 定义）：

1. **数据采集**：`parse_docx` → `query_knowledge_base` → `hybrid_rag_retrieve` → `fetch_academic_data`
2. **整理输出**：LLM 为每个 Word 表格生成列名一一对应的 Markdown 表格 + 映射关系 + 待填表格清单
3. **写入文档**：`fill_docx` 按表头比例评分匹配、动态扩行、深复制 XML 保留格式（`core/__init__.py:419-563`）

反幻觉机制：硬校验危险字段清空、`returned_fields` 标注、论文截断检测、SSCI/SCI/EI 等字段强制留空。

### 2.4 数据来源现状

| 数据 | 现状来源 | 是否依赖 Zotero |
|---|---|---|
| 论文 | 远程学术 API `POST http://81.70.12.153:8060/agent/run-academic-form`（DBLP + CrossRef），按 `author_name` + `user_fields` 查询（`agent/tools/fetch_academic.py:18-19,223-258`） | 否 |
| 论文（离线库） | `zotero.db` 的 `zotero_items/creators/tags`，由前端从 Zotero 库同步 | **是** |
| 个人/项目/专利/数据集 | 前端写在 **Zotero 自己的库**（`src/modules/database.ts`），后端 `personal.db` 里并没有这些表 | **是** |
| CV / 文档 | 上传 PDF/DOCX → pypdf/python-docx 提取 → 分块 → SQLite + Chroma | 否 |
| LLM | 前端读取 prefs 后随请求传给后端（`agentClient.ts:97-102`），后端 `_create_llm` 工厂 | 否 |

### 2.5 现状问题清单（重构时需一并处理）

| 编号 | 问题 | 证据 |
|---|---|---|
| P1 | 后端 import 失败（缺 4 个导入函数与 4 张表 DDL） | `kb/__init__.py:18-21` vs `kb/database.py:47-62` |
| P2 | 插件不可构建（缺 `addon/`） | `zotero-plugin.config.ts:5,17` |
| P3 | 工具状态用**模块级全局变量**注入（`docx_base64`、`user_context`、`user_fields`、论文总数），多任务并发会串数据 | `agent/graph.py:461-542`、`agent/tools/*.py` 的 `set_*` 函数 |
| P4 | `fetch_academic` 硬编码公网 IP，无超时/重试/可配置项 | `agent/tools/fetch_academic.py:18-19` |
| P5 | 仅凭姓名查论文，同名作者会拉到他人成果（`user_context` 只是姓名字符串） | `academicForm.ts:439`、`fetch_academic.py:280-294` |
| P6 | CORS 全开、无鉴权；填表结果落临时文件 5 分钟有效 | `main.py:160-171`、`api/agent_routes.py:33-70` |
| P7 | API Key 在扩展与后端之间传递并可能落到日志/请求体 | `agentClient.ts:97-102` |
| P8 | system prompt 中「阶段二」整段重复两次，且与 Zotero 表名耦合 | `agent/graph.py:88-190` 与 `:157-190` 重复；`:354` 出现 `zotero_items` |
| P9 | SQL 安全靠关键字黑名单 + 「SQL 中出现任一已知表名即放行」，可被绕过 | `kb/database.py:571-606` |
| P10 | 无任何自动化测试（`npm test` 依赖 Zotero 运行环境） | `package.json` scripts |
| P11 | 论文字段白名单（170+ 条中英表头映射）硬编码在 Python 里，前端/后端各有一份 | `fetch_academic.py:25-178`、`academicApi.ts:113-133` |
| P12 | 依赖体积大：`chromadb` + `sentence-transformers`（影响后续打包分发） | `requirements.txt:14-18` |

---

## 3. 目标架构

### 3.1 方案对比

| 维度 | A. 薄扩展 + 本地 Agent 服务（推荐） | B. 纯扩展（内核移植到 JS） | C. 远程后端（SaaS） |
|---|---|---|---|
| 内核改动 | 约 15%（去 Zotero 化 + 任务制 + 并发安全） | 100% 重写（LangGraph.js、DOCX XML、RRF、向量检索） | 约 15% + 多租户/鉴权 |
| 用户安装 | 需装本地服务（PyInstaller + 安装器），扩展装一次 | 仅装扩展 | 仅装扩展 |
| 隐私 | 数据全部留在本机 | 数据全部留在浏览器 | CV/成果需上传服务器 |
| 回归风险 | 低（填充算法原样保留） | 高（XML 填充、扩行、匹配评分需逐项对齐） | 低 |
| 商店审核 | 本地服务通信需说明（见 §3.4） | 最简单 | 需后端合规 |
| 离线可用 | 是 | 是 | 否 |
| 长期演进 | 可作为 B 的过渡，接口契约不变 | 体验最好 | 需运营成本 |

**建议：先 A，接口按「Agent API v2」契约实现，传输层抽象为单一 `AgentTransport`；未来若要转 B/C，只换实现。**

### 3.2 推荐架构图

```
┌──────────────────────────── Edge / Chrome 扩展 (MV3) ────────────────────────────┐
│  Side Panel（主工作台）        Options（设置）         Content Script（二期可选）  │
│  · 上传 DOCX 模板              · 后端地址 + 配对令牌    · 网页表单识别/填充         │
│  · 任务进度 / Agent Trace      · LLM 配置（写入后端）   · 网页成果采集             │
│  · 结果预览 / 下载             · 隐私说明                                        │
│  Background Service Worker：仅做消息路由与下载，不承载长任务                      │
│  chrome.storage.local：后端地址、配对令牌、UI 偏好（不存 API Key）                 │
└───────────────────────────────┬──────────────────────────────────────────────────┘
                                │ AgentTransport（HTTP 127.0.0.1 + Bearer 令牌）
                                ▼
┌──────────────────── 本地 Agent 服务（FastAPI，PyInstaller 打包） ─────────────────┐
│  API v2：jobs（异步任务 + SSE/轮询）、kb、sources、settings、health               │
│  LangGraph Agent：parse_docx → query_kb → hybrid_rag → fetch_academic → fill_docx│
│  本地数据：personal.db（profile/projects/patents/datasets/documents/papers）      │
│           Chroma 向量库（可降级为纯 BM25）                                        │
└───────────────┬───────────────────────────────┬──────────────────────────────────┘
                │                               │
     远程学术 API（DBLP+CrossRef）      DBLP / ORCID / OpenAlex / CrossRef（直连后备）
     （base_url 可配置，去掉硬编码 IP）
```

### 3.3 扩展侧形态与 MV3 关键约束

| 主题 | 设计 |
|---|---|
| 主 UI | `chrome.sidePanel`（Edge 114+ / Chrome 114+）：填表工作台 + 知识库 + 任务历史 |
| 设置 | `options_page`（独立页），也可在 side panel 内嵌 |
| 长任务 | **不能放在 service worker**（约 30 秒空闲即被回收）。填表一次 1–5 分钟：任务状态归后端（`job_id`），side panel 页面持有 SSE 或 2 秒轮询；panel 关闭任务继续跑，重开后按 `job_id` 恢复 |
| 文件读入 | `<input type="file" accept=".docx">` 或 File System Access API；避免把大 base64 塞进 `chrome.storage` |
| 文件下载 | 后端返回二进制流，扩展用 `chrome.downloads.download`（需 `downloads` 权限）或 Blob URL |
| 存储 | `chrome.storage.local`：后端地址、配对令牌、最近任务、UI 偏好。**API Key 不进扩展存储**，由后端配置文件持有 |
| 权限最小化 | `permissions`: `sidePanel`, `storage`, `downloads`；`host_permissions`: 仅 `http://127.0.0.1/*`（学术 API 全部走后端，减少权限与隐私面） |
| 国际化 | `chrome.i18n`（`_locales/zh_CN`、`en`），替换 Fluent（`src/utils/locale.ts`） |
| Edge / Chrome 差异 | 代码同一套；打包产物相同。Edge Add-ons 上架免费、审核较快；Chrome Web Store 需一次性开发者费。Firefox 需 MV3 差异适配，一期不做 |
| 禁止项 | 不加载远程代码、不用 `eval`、不内联脚本（MV3 CSP 默认） |

### 3.4 通信与安全

| 项 | 方案 |
|---|---|
| 传输（开发期） | HTTP `http://127.0.0.1:<port>`，扩展 `host_permissions` 放行 |
| 传输（上架前） | 备选 **Native Messaging**（`chrome.runtime.connectNative` + 本地 host manifest，由安装器写注册表）：商店审核最稳妥，代价是安装器复杂度上升。二者通过 `AgentTransport` 接口切换 |
| 鉴权 | 后端首次启动生成随机配对令牌（写入用户数据目录），扩展设置页粘贴一次；请求带 `Authorization: Bearer <token>` |
| CORS | 后端 `allow_origins` 收敛为 `chrome-extension://<扩展ID>`（Edge/Chrome ID 分别登记），不再 `*`（现状 `main.py:165`） |
| 监听 | 仅绑定 `127.0.0.1`，不暴露局域网 |
| API Key | 扩展只写不读；后端存储并在日志中脱敏 |
| 结果文件 | 任务结果保留 N 分钟（默认 30 分钟）后清理，取代现状 5 分钟临时 token（`api/agent_routes.py:33-70`） |

### 3.5 论文数据源（替代 Zotero 库）

现状的「Zotero 论文库」在三处被使用：`zotero.db` 表、system prompt 中的 SQL 示例、工具的库路由。替换方案如下：

| 层 | 新设计 |
|---|---|
| 身份锚点 | 用户提供 `name` + 可选 `orcid` / `dblp_pid` / `affiliation`。扩展内提供「作者识别」向导：DBLP author search + ORCID public API 列出候选，用户确认一次后固化到 profile |
| 消歧 | 后端复用前端已有的「标题重叠度推断 pid」逻辑（`preferenceScript.ts:2054-2326`）迁到 Python：先用用户已导入论文的标题与 DBLP 候选作者的作品做重叠打分，选出 pid；远程 API 仍只接受 `author_name` 时，至少把消歧后的姓名 + 机构传给 API 并在返回后做二次校验 |
| 在线拉取 | 保留远程学术 API，base_url 改为配置项（环境变量/配置文件），去掉硬编码 IP（P4）；增加超时、重试与「接口不可用 → 退回本地 papers 表」的降级 |
| 离线库 | `zotero_items/creators/tags` → `papers / paper_authors / paper_tags`（增加 `source` 字段：`zotero_export` / `orcid` / `dblp` / `manual` / `remote_api`）。导入方式：Zotero 导出的 BibTeX / RIS / CSV、ORCID works、DBLP XML 抓取、手动录入 |
| 与 Zotero 的关系 | Zotero 降级为**可选导入源之一**（用户可从 Zotero 导出文件导入），不再是运行时依赖 |
| 表名策略 | `academic_form_person/projects/patents/datasets` 保留原名（它们本身与 Zotero 无关），避免连带改动 prompt 与工具；只把 `zotero_*` 三张表改名 |
| 迁移 | 提供 `migrate_v1_to_v2.py`：旧 `zotero.db` → `papers`；旧 `academic_form_*`（若存在）→ 新表；Chroma collection 改名或重建 |

---

## 4. 改造清单（文件级）

### 4.1 扩展端（新建 `extension/`，替换 `src/`）

| 动作 | 内容 |
|---|---|
| 删除 | `src/index.ts`、`src/addon.ts`、`src/hooks.ts`、`src/utils/*`、`src/modules/{examples,pluginMarketplace,llmProcessor,docxParser,wordProcessor,academicApi,database}.ts` |
| 迁移到后端 | `authorProfile.ts` 的 DBLP/CrossRef 解析与作者识别；`preferenceScript.ts` 的 ORCID/DataCite 导入、DBLP pid 推断、OpenAlex 推荐、成果合并去重；`llmService.ts` 的 baseUrl 归一化与模型列表拉取 |
| 重写 | `academicForm.ts` → side panel 填表工作台；`preferenceScript.ts` 设置部分 → options 页；`agentClient.ts` → `lib/agent-client.ts`（任务制 + 传输抽象）；`kbManager.ts` → 知识库面板 |
| 新增 | `manifest.json`（MV3）、`background/service-worker.ts`、`sidepanel/`、`options/`、`lib/{transport,storage,download,types}.ts`、`content/`（二期）、`_locales/` |
| 依赖替换 | 移除 `zotero-plugin-scaffold`、`zotero-plugin-toolkit`、`zotero-types`、`@zotero-plugin/eslint-config`；引入 Vite + `@crxjs/vite-plugin`（或 Plasmo）、UI 框架（建议 React 或 Preact，轻量优先） |
| 配置移除 | `zotero-plugin.config.ts`、`typings/*.d.ts`（Zotero 类型） |

### 4.2 后端（`server/word_fill_app/`）

| 文件 | 改造点 |
|---|---|
| `kb/database.py` | 补齐 `academic_form_person/projects/patents/datasets` DDL 与 `import_author_info/import_projects/import_patents/import_datasets`（修 P1）；`zotero_*` → `papers/paper_authors/paper_tags` 并加 `source`；只读查询改用 `file:...?mode=ro` URI，SQL 校验改为「解析出的表名必须全部在白名单内」（修 P9）；列语义描述同步更新 |
| `kb/__init__.py` | 导出与实现对齐；去掉 Zotero 命名 |
| `agent/graph.py` | 去掉模块级全局注入，改为**每次运行构造工具上下文对象**（修 P3）；system prompt 去重并去 Zotero 化（修 P8）；`user_context` 字符串升级为 identity 结构；`max_steps`、数据源开关保留 |
| `agent/tools/query_kb.py` | 库路由 `zotero` → `papers`（`:56-62`）；docstring 与字段提示更新 |
| `agent/tools/fetch_academic.py` | base_url 可配置、超时/重试（修 P4）；优先使用消歧后的 identity；`unavailable_fields` 反幻觉提示保留；白名单抽到 `config/paper_fields.yaml`（修 P11） |
| `agent/tools/parse_docx.py` / `fill_docx.py` / `hybrid_rag.py` | 逻辑不变；仅把 `set_*` 全局注入改为上下文参数 |
| `core/__init__.py` | 保留；补 golden-file 单元测试（模板 + 期望输出） |
| `api/agent_routes.py` | 同步 `/agent/fill` → 异步任务 `/api/v2/jobs`（提交、状态、SSE、结果下载）；LLM 配置不再由请求传入（修 P7）；鉴权与 CORS 收敛（修 P6）；`_create_llm` 的代理兼容补丁保留并集中到 `llm/factory.py` |
| `api/kb_routes.py` | 四个导入端点随 P1 修复后可用；补 `POST /kb/import`（前端旧调用）或确认前端改用新端点；文件大小与类型校验 |
| `main.py` | 删除与 `core` 重复的 legacy 实现（`:217-767`）与 `/fill`、`/fill_base64`、`/docx_to_text` 旧端点（确认无外部依赖后）；只保留路由装配、鉴权中间件、`/health` |
| `server.js` | 删除 |
| `requirements.txt` | 评估替换 `sentence-transformers`（体积大）为 ONNX 嵌入或远程 embedding API；`chromadb` 保留但保证可降级 |
| 新增 | `api/v2/`（jobs/kb/sources/settings）、`llm/factory.py`、`config/`（`paper_fields.yaml`、`settings.json` 模板）、`migrations/migrate_v1_to_v2.py`、`tests/` |

### 4.3 建议目录结构

```
zotero-academic-form/            # 是否改名见 §9
├─ extension/                    # 新：Edge/Chrome 扩展
│  ├─ manifest.json
│  ├─ src/{background,sidepanel,options,content,lib}
│  ├─ public/icons
│  └─ vite.config.ts
├─ server/word_fill_app/         # 保留：Agent 内核（去 Zotero 化）
│  ├─ api/v2/  agent/  core/  kb/  llm/  config/  migrations/  tests/
├─ docs/                         # 文档（本文档）
├─ doc/                          # 现有 README-zhCN.md（同步更新）
└─ .github/workflows/            # 扩展打包 + 后端打包（PyInstaller）流水线
```

---

## 5. 接口契约草案（Agent API v2）

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/v2/health` | 存活、版本、LLM 是否已配置（不返回 Key） |
| POST | `/api/v2/jobs` | 提交填表任务：`multipart/form-data`（模板文件 + identity + 选项）→ `{job_id}` |
| GET | `/api/v2/jobs/{id}` | 状态：`queued/running/succeeded/failed`、进度、`agent_trace`、`mapping_summary`、`word_headers_summary`、`error` |
| GET | `/api/v2/jobs/{id}/events` | SSE 进度流（可选；不可用时前端轮询） |
| GET | `/api/v2/jobs/{id}/result` | 下载填好的 DOCX（保留 N 分钟） |
| DELETE | `/api/v2/jobs/{id}` | 取消/清理 |
| GET/PUT | `/api/v2/kb/profile` | 个人信息 |
| GET/POST/DELETE | `/api/v2/kb/{projects,patents,datasets}` | 结构化成果 |
| POST | `/api/v2/kb/documents` | 上传 CV/文档（分块 + 向量化） |
| POST | `/api/v2/kb/documents/parse-cv` | LLM 解析 CV → 结构化入库 |
| GET/DELETE | `/api/v2/kb/documents[/{source}]` | 文档列表 / 删除 |
| POST | `/api/v2/kb/search` | 混合检索（调试/预览用） |
| POST | `/api/v2/sources/identity/resolve` | 姓名/ORCID → DBLP pid 候选（含标题重叠度打分） |
| POST | `/api/v2/sources/papers/import` | 导入 BibTeX / RIS / CSV / ORCID works / DBLP XML |
| GET | `/api/v2/sources/papers` | 本地论文库分页查询 |
| GET/PUT | `/api/v2/settings` | LLM 配置（Key 只写不读）、远程学术 API base_url、数据目录 |
| GET/POST/DELETE | `/api/v2/agent/memory/{session_id}` | 会话记忆（保留现状能力） |

统一约定：请求头 `Authorization: Bearer <token>`；错误体 `{success:false, error, code}`；大文件一律 multipart，不走 base64 JSON（现状 base64 会放大 33% 且易损坏，见 `core/__init__.py:17-80` 的 ZIP 修复逻辑）。

---

## 6. 分阶段实施计划

> 粗估按「单人、熟悉本仓库」计，仅用于排期参考。

| 阶段 | 目标 | 主要内容 | 验收标准 | 粗估 |
|---|---|---|---|---|
| **M0 基线** | 让现状可运行、可回归 | 修 P1（补 4 张表 + 4 个导入函数）、修 P2（补 `addon/` 或改用最小 manifest）、删 `server.js`、为 `core/__init__.py` 补 golden-file 测试、记录一份现状填表样例（模板 + 输出） | `uvicorn` 可启动；`pytest` 通过；样例填表结果与重构前一致 | 2–3 天 |
| **M1 后端去 Zotero 化** | 内核与 Zotero 解耦、并发安全 | `papers` 表与迁移脚本、库路由与 prompt 更新、工具上下文对象替代全局注入、identity 结构、远程 API 可配置、只读 SQL 校验 | 同一模板在 M0/M1 输出逐字节一致（除论文来源外）；两个并发任务互不串数据 | 3–4 天 |
| **M2 API v2 + 任务制** | 长任务可控 | `/api/v2/jobs` 异步任务 + 状态/SSE/结果、鉴权与 CORS、LLM 配置后端化、结果保留策略 | 扩展未实现前可用 `curl` 完成「提交 → 轮询 → 下载」全流程 | 3–4 天 |
| **M3 扩展骨架与主流程** | 填表可用 | MV3 工程、side panel 工作台（上传/进度/trace/下载）、service worker 路由、传输抽象、任务恢复 | Edge 与 Chrome 各装一次，能跑通完整填表；panel 关闭后任务仍完成 | 4–6 天 |
| **M4 知识库与设置** | 数据可维护 | options 页（后端地址、令牌、LLM 配置）、知识库面板（CV 上传、profile/项目/专利/数据集 CRUD、文档管理）、作者识别向导 | 不接触 Zotero 即可完成「建库 → 填表」 | 4–6 天 |
| **M5 论文数据源** | 论文可离线、可消歧 | BibTeX/RIS/CSV/ORCID/DBLP 导入、`papers` 表联查、消歧与二次校验、降级策略 | 断网时仍可用本地论文库填表；同名作者不再串数据 | 3–4 天 |
| **M6 打包与分发** | 用户可安装 | PyInstaller 打包后端 + 安装器（含 native messaging host 或本地服务自启）、扩展商店打包与隐私声明、CI 流水线、迁移指南 | 干净 Windows 机器一键安装后可用；Edge Add-ons / Chrome Web Store 提交 | 5–8 天 |
| **M7（可选）** | 能力扩展 | 网页表单识别与填充（content script）、纯扩展化（内核迁 JS）、Firefox 适配 | 视需求再定 | — |

每个阶段结束打 tag（如 `m1-backend-dezotero`），保证可回滚；M1 之前不动 `src/`（Zotero 版本仍可作为对照基线）。

---

## 7. 风险与对策

| 风险 | 影响 | 对策 |
|---|---|---|
| MV3 service worker 被回收导致长任务中断 | 填表失败 | 任务状态归后端；side panel 持有 SSE/轮询；重开后按 `job_id` 恢复；必要时用 `chrome.alarms` 兜底 |
| 商店审核对「扩展调用本地服务」有疑问 | 上架受阻 | 一期 Edge 侧载自用；上架前切 Native Messaging，并准备隐私声明与数据流说明 |
| 后端安装门槛（Python 运行时、依赖体积） | 用户流失 | PyInstaller 单目录 + 安装器；评估去掉 `sentence-transformers`；提供「仅 BM25」降级 |
| 无测试基线，填充算法重构后静默退化 | 填错表 | M0 先补 golden-file 测试；每次改动跑同一模板对比 |
| 全局状态导致的并发串数据（现状已存在） | 填错文档 | M1 改为每次运行独立上下文；并发测试作为验收项 |
| 同名作者误匹配 | 填入他人论文 | identity 消歧 + 标题重叠校验 + 结果页展示来源与置信提示 |
| 远程学术 API 不可用/变更 | 论文数据缺失 | base_url 可配置；本地 `papers` 表兜底；错误明确提示而非静默留空 |
| API Key 泄露（日志、请求体、扩展存储） | 安全 | Key 只存后端；日志脱敏；扩展不读 Key |
| 隐私（CV、成果数据） | 合规 | 默认全本地处理；仅向远程学术 API 发送姓名与字段名；设置页明示 |
| 旧用户数据迁移（`zotero.db`、旧 `personal.db`、Chroma） | 数据丢失 | 提供迁移脚本 + 备份指引；迁移前自动备份 |

---

## 8. 不做的事（一期明确排除）

- 网页表单自动填充（列为 M7 可选）
- 多用户、云端同步、账号体系
- 与 Zotero 库的实时同步（只支持导出文件导入）
- Firefox / Safari 适配
- 内核迁到 JS（方案 B）

---

## 9. 待确认决策

| # | 决策 | 选项 | 建议 |
|---|---|---|---|
| D1 | 后端形态 | A 本地服务（PyInstaller）/ B 纯扩展（内核迁 JS）/ C 远程 SaaS | **A**，接口按 v2 契约，便于日后切 B/C |
| D2 | 仓库与命名 | ① 在当前仓库 `main` 直接重构；② 新建仓库（如 `academic-form-filler`），旧仓库归档；③ 当前仓库开 `refactor/edge-chrome` 分支 | **③** 分支重构，完成后合并；仓库名是否改由你定 |
| D3 | 论文数据源 | ① 仅远程学术 API；② 远程 API + 本地 `papers` 表（导入 BibTeX/RIS/ORCID）；③ 直连 DBLP/OpenAlex/CrossRef 替代自建 API | **②**（离线可用 + 可消歧）；③ 可作为 API 不可用时的后备 |
| D4 | 上架范围 | ① 仅本地侧载自用；② Edge Add-ons；③ Edge + Chrome Web Store | 先 ①，M6 再 ③ |
| D5 | 传输方式 | ① 本地 HTTP + 配对令牌；② Native Messaging | 开发用 ①，上架前评估 ② |
| D6 | 旧用户数据 | ① 提供迁移脚本；② 不迁移，重建知识库 | **①**（成本低，避免老用户重填 CV） |
| D7 | 设置页形态 | ① 独立 options 页；② 全部收进 side panel | ②（单入口，交互更集中） |

---

## 附录 A：证据索引（便于核对）

- 插件不可构建：`zotero-plugin.config.ts:5,17`（引用 `addon/`，仓库无该目录）
- 后端 import 失败：`server/word_fill_app/kb/__init__.py:18-21` ↔ `kb/database.py:47-62`
- 前端死代码端点：`src/modules/kbManager.ts:55`（`POST /kb/import` 不存在）
- 全局状态注入：`server/word_fill_app/agent/graph.py:461-542`
- 硬编码学术 API：`server/word_fill_app/agent/tools/fetch_academic.py:18-19`
- CORS 全开：`server/word_fill_app/main.py:160-171`
- API Key 前端传递：`src/modules/agentClient.ts:97-102`
- prompt 重复段：`server/word_fill_app/agent/graph.py:88-190`（`:157-190` 为重复）
- prompt 中的 Zotero 表名：`server/word_fill_app/agent/graph.py:354`
- 库路由依赖 Zotero 表名：`server/word_fill_app/agent/tools/query_kb.py:56-62`
- SQL 校验薄弱：`server/word_fill_app/kb/database.py:571-606`
- legacy 重复实现：`server/word_fill_app/main.py:217-767` ↔ `core/__init__.py`
- 遗留 Node 服务：`server/word_fill_app/server.js`
- 姓名消歧可复用逻辑：`src/modules/preferenceScript.ts:2054-2326`
- ORCID/DataCite 导入逻辑：`src/modules/preferenceScript.ts:1623-2032`
- Zotero 写库：`src/modules/database.ts:7-62`
- Zotero 文件/对话框耦合：`src/modules/academicForm.ts:328-621,671-719`

## 附录 B：术语对照

| 现状 | 重构后 |
|---|---|
| Zotero 插件（XPI） | Edge / Chrome 扩展（MV3） |
| `ztoolkit.Dialog` / 右键菜单 | Side Panel / Options 页 |
| `Zotero.Prefs` | `chrome.storage.local` + 后端配置文件 |
| `Zotero.DB`（Zotero 库内建表） | 后端 `personal.db` |
| `zotero.db`（`zotero_items` 等） | `papers` / `paper_authors` / `paper_tags` |
| `nsIFilePicker` / XPCOM | `<input type=file>` / File System Access API |
| Fluent（`.ftl`） | `chrome.i18n`（`_locales`） |
| `POST /agent/fill`（同步） | `POST /api/v2/jobs`（异步任务） |
