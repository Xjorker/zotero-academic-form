# 重构方案 v3：简历模板对齐填表（Edge · Chrome 扩展）

> 项目：`zotero-academic-form` → 目标形态：Chromium 系（Edge / Chrome）Manifest V3 扩展
> 内核：智能填表 Agent —— **保存简历文档 → 解析为内置固定简历模板 → 与网页简历表单字段对齐填充**
> 状态：**M0–M6 全部完成**（工程骨架、模板与简历保存、解析校对、表单扫描与对齐、填充与校验、问答起草审核、LangGraph 智能编排），端到端测试在真实 Edge 里全绿
> 新增决策（2026-12-17）：**填表内核改用 LangGraph（JS 版 `@langchain/langgraph/web`）编排**，实现条件边、失败自动修复重试与断点续跑
> 日期：2026-12-17
> 关系：本文档**取代** v2（含知识库/向量检索/变体等设计，已按需求简化）与 `doc/REFACTOR-EDGE-CHROME.md`（v1，学术成果表方向，仅留作现状盘点参考）
> 已定决策：**纯扩展**（无本地服务）· **LLM 双链路**（自配 API Key / 内置代理服务）· **开放性问答由 LLM 起草 + 用户预览审核后填入**

---

## 1. 需求边界（本方案的唯一依据）

用户明确要求的三件事：

1. **保存用户上传的简历文档**（PDF / DOCX 原文件留档，可查看、可替换）
2. **根据内置的固定简历模板保存**（解析结果落到一份固定结构的模板里，字段由程序内置，用户不建库、不定义结构）
3. **填写时根据这个模板与网页简历填写页面进行对齐填写**（模板字段 ↔ 网页表单字段做对齐，然后填充）

由此排除的内容：

| 排除项 | 说明 |
|---|---|
| 知识库 / 向量库 / 混合检索 | 不需要 Chroma、BM25、RRF、embedding；不做 RAG 取值 |
| 自由数据模型 | 不做「用户自定义表结构」；模板字段内置固定 |
| 简历变体、投递记录、站点规则库 | 一期不做（字段纠错记忆作为轻量本地缓存保留，见 §4.3） |
| 论文远程补全（DBLP / ORCID / 学术 API） | 不做；论文信息只来自简历原文 |
| Zotero、学术成果表、作者消歧 | 全部丢弃 |
| 新建 git 仓库 | 不需要；就在当前工作目录原地重构 |

---

## 2. 目标架构：纯扩展

### 2.1 为什么推荐纯扩展（不保留 Python 后端）

网页简历表单填充的本质是 **DOM 操作 + 字段对齐决策**，这两件事浏览器端天然能做，Python 后端帮不上手；而后端原本的价值（DOCX XML 表格填充、向量检索、SQL 知识库）在这个方向上基本用不上。

| 能力 | 纯扩展实现 | 代价 |
|---|---|---|
| 简历文档保存 | IndexedDB 存原文件 Blob | 无 |
| PDF 文本抽取 | `pdf.js`（worker 本地打包，不走 CDN） | **扫描件/图片型 PDF 抽不出文字** → 提示用户上传文字版，或手工补录 |
| DOCX 文本抽取 | `mammoth.js` | 无 |
| 解析成模板 | LLM 结构化抽取，**双链路**：自配 API Key（OpenAI 兼容）或内置代理服务，见 §4.4 | 需要可用 LLM 通道（Key 或代理端点） |
| 模板存储 | `chrome.storage.local`（JSON） | 无 |
| 网页表单扫描 / 对齐 / 填充 / 校验 | content script | 无 |
| 字段对齐决策 | 内置同义词表 + 模糊匹配 + LLM 兜底 | 无 |
| 开放性问答起草 | LLM 按简历起草 → 用户预览审核 → 才允许填入 | 见 §4.5 |

纯扩展的收益：**零安装、零本地端口、零权限争议、简历数据默认不出浏览器**（走内置代理链路时，简历文本会经该代理服务，见 §4.4 与 §7 风险）、商店审核最简单。

放弃的东西：现有 Python 内核（`parse_docx`、`core/__init__.py` 的 DOCX 表格填充、`kb/*`、`hybrid_rag`、LangGraph 编排、LLM 工厂）**基本作废**。其中「填充已有 DOCX 模板表格」这项能力（部分国企/事业编网申要下载表格填写）会一并失去——若需要，可在扩展端用 JSZip + XML 操作重做，但那是另一件事，一期不做。

> D1 已定：**纯扩展，不保留本地 Python 服务**。图片型/扫描件 PDF 抽不出文字时，提示用户换文字版或手工补录，不做 OCR。若后续确实需要 OCR 或 DOCX 模板填充，再单独立项引入本地服务，接口边界不变。

### 2.2 结构图

```
┌──────────────────────── Edge / Chrome 扩展 (MV3) ────────────────────────┐
│                                                                          │
│  Options / Side Panel「简历」页                                           │
│   · 上传简历文档（PDF/DOCX）→ 保存原文件                                  │
│   · 解析为内置模板 → 展示表单供校对 → 保存                                │
│   · 导出/导入模板 JSON、清除数据                                          │
│                                                                          │
│  Side Panel「填表」页                                                     │
│   · 一键扫描当前页面 → 字段对齐预览（网页字段 ↔ 模板字段 ↔ 取值）         │
│   · 已填 / 待补 / 需确认 三类清单，可逐项编辑                             │
│   · 开放性问答草稿审核（LLM 起草 → 用户确认后才可填）                     │
│   · 「执行填充」按钮（不提交）                                            │
│                                                                          │
│  Content Script（主战场）                                                 │
│   · 表单字段扫描（label / 类型 / 约束 / 区块 / 可重复块 / 框架特征）       │
│   · 填充执行（原生 setter + 事件派发 / 下拉 / 日期 / 多段 / 文件上传）      │
│   · 回读校验 + 页面错误提示扫描                                          │
│                                                                          │
│  Background Service Worker：消息路由、跨页面状态、IndexedDB 访问代理        │
│                                                                          │
│  LLM 通道（双链路，§4.4）                                                 │
│   · 链路 A：自配 API Key → OpenAI 兼容接口（直连，数据不经第三方代理）      │
│   · 链路 B：内置代理服务（免 Key，简历文本会经该服务）                     │
│                                                                          │
│  本地存储                                                                │
│   · IndexedDB：简历原文档（Blob）                                          │
│   · chrome.storage.local：模板 JSON、LLM 配置、字段纠错记忆、UI 偏好        │
└──────────────────────────────────────────────────────────────────────────┘
```

### 2.3 MV3 约束要点

| 主题 | 设计 |
|---|---|
| 长任务 | Service Worker 约 30 秒空闲被回收。LLM 解析/对齐可能 10–40 秒：**解析与对齐由 Side Panel 页面直接发起**（页面存活期间不会被回收），SW 只做消息路由；不用后台长任务 |
| 页面动态渲染 | MutationObserver + 手动「重新扫描」；懒加载区块需滚动触发 |
| iframe | `all_frames: true` 注入，跨域 iframe 独立扫描后合并 |
| 文件上传 | 网申常需上传简历附件：`input[type=file]` 不能直接赋值，用 `DataTransfer` 构造 `File` 赋给 `input.files` 并派发 `change` |
| 权限 | `permissions`: `sidePanel`, `storage`, `activeTab`, `scripting`；站点权限用 `optional_host_permissions` **逐站授权**，避免全站权限 |
| CSP | 不加载远程代码、不用 `eval`、不内联脚本；pdf.js worker 打包进扩展 |
| Edge / Chrome | 同一套代码与产物 |

---

## 3. 内置固定简历模板（核心资产）

模板是**程序内置的一份固定字段清单**，覆盖国内网申（校招/社招、国企/互联网/外企）常见填写项。结构固定，字段可空；多段经历用数组。

### 3.1 字段清单

**基本信息 `profile`**

| 字段 | 说明 | 敏感 |
|---|---|---|
| `name` / `name_en` | 姓名 / 英文名 | |
| `gender` | 性别 | |
| `birth_date` | 出生日期 | |
| `ethnicity` | 民族 | |
| `political_status` | 政治面貌 | |
| `native_place` | 籍贯 / 生源地 | |
| `current_city` | 现居住城市 | |
| `address` / `zip_code` | 通讯地址 / 邮编 | |
| `phone` / `email` / `wechat` | 联系方式 | |
| `id_card` | 身份证号 | ✔ |
| `highest_degree` | 最高学历 | |
| `graduation_date` | 毕业时间 | |
| `expected_city` | 期望工作城市 | |
| `expected_position` | 期望岗位 | |
| `expected_salary` | 期望薪资 | ✔ |
| `available_date` | 到岗时间 | |
| `accept_travel` / `accept_overtime` / `accept_relocation` | 是否接受出差 / 加班 / 调剂 | ✔ |
| `marital_status` / `health` | 婚姻状况 / 健康状况（国企、银行常要） | |
| `github` / `blog` / `portfolio` | 链接类 | |

**教育经历 `educations[]`**

`school`、`college`、`major`、`degree`（学历）、`degree_type`（学位）、`start_date`、`end_date`、`full_time`（是否全日制）、`gpa`、`rank`（排名/百分比）、`advisor`、`research_area`、`courses`、`city`

**实习经历 `internships[]`**

`company`、`department`、`position`、`type`（实习 / 全职）、`city`、`start_date`、`end_date`、`description`（工作内容）、`achievements`（业绩成果）、`reference`（证明人及电话，敏感）

**项目经历 `projects[]`**

`name`、`role`、`start_date`、`end_date`、`description`、`results`（主要成果）、`tech_stack`、`url`

**在校经历 `campus_experiences[]`**（社团 / 学生工作 / 志愿活动，参考牛客网申助手的「校园实践」模块）

`name`（活动名称）、`role`（担任角色）、`organization`（组织/社团）、`start_date`、`end_date`、`description`（活动描述/工作内容）

**科研经历 `researches[]`**

`title`、`role`、`start_date`、`end_date`、`funding`（资助来源）、`results`

**论文 `papers[]`**

`title`、`authors`、`author_rank`（本人位次）、`venue`（期刊/会议）、`publish_date`、`doi`、`indexing`（SCI/CCF-A 等）、`impact_factor`

**专利 `patents[]`**

`title`、`type`、`number`、`grant_date`、`inventor_rank`

**获奖 `awards[]`**

`name`、`level`（国家级/省部级/校级）、`grade`（等级）、`date`、`issuer`、`description`（奖项描述）

**证书 `certificates[]`**（逐条列出；只有一句概述时用 `skills.certificates`）

`name`、`date`（获得时间）、`type`（证书类型）、`issuer`（颁发机构）

**语言能力 `languages[]`**（逐条：英语 CET-6 580、日语 N2；只有一句概述时用 `skills.language_ability`）

`language`（语言种类）、`reading_writing`（读写能力）、`listening_speaking`（听说能力）、`level`（等级/分数）

**技能 `skills`**

`programming_languages`、`frameworks_tools`、`certificates`（证书概述）、`language_ability`（外语能力概述）、`skill_summary`（专业技能描述）、`hobbies`（兴趣爱好/特长）

**家庭成员 `family_members[]`**（国企/银行常要，敏感）

`relation`、`name`、`workplace`、`position`

**开放性问答 `open_answers`**（网申常见问题，固定几项）

`self_intro`（自我评价）、`why_us`（求职动机/为什么选择我们）、`career_plan`（职业规划）、`strengths`（优点）、`weaknesses`（缺点）、`other`（其他补充）

**自定义补充 `custom_fields[]`**

`label`、`value` —— 模板里没有的字段，用户可手工加；不参与自动对齐，仅在页面上出现同名 label 时提示。

### 3.2 模板约定

- `template_version`：模板结构版本号，升级时做字段迁移（当前为 `2`；v1 → v2 新增在校经历 / 证书 / 语言能力三个区块）。
- 每个字段值附带 `source`：`parsed`（解析所得）/ `user`（用户手填或校对过）。**用户校对过的值优先于解析值**。
- 数组型经历按 `end_date` 倒序（未结束填「至今」）。
- 敏感字段（表中标 ✔）默认**不自动填充**，在填表预览里标为「需确认」，用户点一下才填（策略可在设置里放宽）。
- 描述型长文本（工作内容、项目描述）填充时若超过页面 `maxlength`，只做**删减压缩，不新增事实**。

---

## 4. 三步流程

### 4.1 第一步：保存简历文档

1. 用户在「简历」页选择 PDF / DOCX（也可拖拽）。
2. 原文件存 IndexedDB（记录文件名、大小、上传时间），可随时查看/替换/删除。
3. 立即做文本抽取（pdf.js / mammoth），把纯文本留存一份（用于解析与人工核对）。

### 4.2 第二步：解析为固定模板

1. 把抽取的文本 + 内置模板字段清单交给 LLM（通道见 §4.4），要求**只输出 JSON、只填文本中明确出现的信息、找不到就留空**（与现有 `kb_routes.py:597-682` 的严格规则思路一致，但输出 schema 换成 §3 的模板）。
2. 解析结果以「待校对草稿」形式展示：按模板分区渲染成表单，标出空字段与低置信字段（时间线、论文位次、学校/专业/学历这类硬字段重点提示）。
3. 用户校对 → 保存为正式模板（`source` 标记为 `user` 的字段后续不被覆盖）。

> 硬约束：**不编造**。简历里没有的信息一律留空；解析出的每个值旁边可展开查看原文片段（存一份 `evidence` 文本），便于核对。

### 4.3 第三步：与网页表单对齐填充

**① 扫描（content script，本地确定性）**

对每个可填控件收集：
- 控件类型：`text / textarea / select / radio / checkbox / date / month / file / contenteditable / 自定义下拉`
- 标签来源（优先级）：`<label for>` → `aria-label`/`aria-labelledby` → `placeholder` → 邻近文本（上下左右约 40px）→ 表格同行/同列表头 → `name`/`id` 启发式
- 约束：`required`、`maxlength`、格式提示（手机/邮箱/身份证）、选项列表（select/radio 全部 option）、单位后缀（如「万元」）
- 区块归属：容器标题（教育经历/实习经历/项目经历）+ 是否属于「可重复块」（有「添加/+」按钮）
- 框架特征：React/Vue 受控组件、虚拟下拉、日期选择器

**② 对齐（模板字段 ↔ 网页字段）**

三级通道，逐级兜底：

| 级别 | 做法 | 是否调 LLM |
|---|---|---|
| L1 精确命中 | label 归一化（去空格/全半角/大小写/常见前后缀）后查内置同义词表 | 否 |
| L2 模糊命中 | 编辑距离 / 包含关系 / 关键词组合打分，超阈值即采用 | 否 |
| L3 语义兜底 | 把「未命中字段清单 + 模板字段清单」交给 LLM，输出字段路径 + 置信度 | 是（仅未命中部分） |
| 记忆 | 用户手工纠正过的映射，按「站点域名 + label」记住，下次直接命中 | 否 |

同义词表是核心资产（示例）：

| 网页常见 label | 模板路径 |
|---|---|
| 姓名 / 真实姓名 / 中文姓名 | `profile.name` |
| 出生年月 / 生日 | `profile.birth_date` |
| 政治面貌 | `profile.political_status` |
| 生源地 / 籍贯 | `profile.native_place` |
| 最高学历 / 学历 | `profile.highest_degree` |
| 毕业院校 / 学校名称 | `educations[0].school` |
| 院系 / 学院 | `educations[0].college` |
| 专业名称 | `educations[0].major` |
| 入学时间 / 毕业时间 | `educations[0].start_date` / `end_date` |
| GPA / 绩点 / 成绩排名 | `educations[0].gpa` / `rank` |
| 实习公司 / 单位名称 | `internships[i].company` |
| 工作内容 / 工作描述 | `internships[i].description` |
| 项目名称 / 项目描述 | `projects[i].name` / `description` |
| 论文题目 / 发表论文 | `papers[i].title` |
| 获奖情况 / 荣誉奖项 | `awards[*].name` |
| 掌握技能 / 专业技能 | `skills.*` |
| 英语等级 / CET-6 | `skills.language_ability` |
| 自我评价 / 个人简介 | `open_answers.self_intro` |
| 求职动机 / 为什么选择我们 | `open_answers.why_us` |
| 职业规划 | `open_answers.career_plan` |
| 期望薪资 | `profile.expected_salary`（需确认） |
| 是否接受调剂 / 出差 / 加班 | `profile.accept_*`（需确认） |
| 家庭成员 / 亲属姓名 | `family_members[i].name`（需确认） |

**③ 预览与确认（Side Panel）**

对齐结果渲染成表：网页字段 → 模板路径 → 将填入的值 → 命中级别（L1/L2/L3/记忆）→ 状态。分三类：
- **已对齐**：可直接填
- **需确认**：敏感字段、L3 低置信度、多段经历的第 2 段以后（避免错位）、**开放性问答草稿**（见 §4.5，未审核不可填）
- **待人工补充**：模板里为空，或页面必填但模板没有

**④ 填充执行（content script）**

- 文本类：聚焦 → 原生 setter 写值 → 依次派发 `input` / `change` / `blur`
- select / radio / checkbox：按 **option 文本**匹配（而非 value），失败时用同义词映射（如「硕士」↔「硕士研究生」）
- 自定义下拉：模拟点击展开 → MutationObserver 等选项 → 点击目标项
- 日期：识别 `type=date` / 年月日三段下拉 / 掩码文本，按站点格式转换（`2024-09` / `2024/09/01` / `2024年9月`）
- 多段重复块（教育/实习/项目）：先点「添加」补足段数再逐段填；模板段数不足时**不删页面已有段**，只提示
- 文件上传：`DataTransfer` 构造简历原文件（从 IndexedDB 取回）→ 赋 `input.files` → 派发 `change`
- 长文本超 `maxlength`：删减压缩，不新增事实

**⑤ 回读校验**

填完重新读取控件实际值与预期比对，并扫描页面校验错误（`aria-invalid`、`.error` 类、红色提示文本）。未通过项不计入「已填」，进重试或待补清单。

### 4.4 LLM 调用：双链路

扩展内置一层 `LlmProvider` 抽象，对上层（解析、对齐兜底、问答起草）暴露统一接口 `complete({system, user, json})`，底下两个实现可随时切换：

| 项 | 链路 A：自配 API Key | 链路 B：内置 API（已确定，见下） |
|---|---|---|
| 端点 | 用户填 `base_url` + `api_key` + `model`（OpenAI 兼容：`/chat/completions`） | `https://token-plan-cn.xiaomimimo.com/v1`（OpenAI 兼容，实测可用） |
| 鉴权 | 用户 Key | 内置 Key（构建期环境变量注入，**不入库**） |
| 数据流向 | 简历文本直连用户所选服务商 | 简历文本**会经过该服务** |
| 适用 | 有自己的 Key、注重隐私 | 免配置开箱即用 |
| 失败降级 | 报错提示，可切 B | 报错提示，可切 A |

**链路 B 已确定（2026-12-17 实测）**

| 项 | 值 |
|---|---|
| `base_url` | `https://token-plan-cn.xiaomimimo.com/v1`（支持 `/models`、`/chat/completions`） |
| 模型 | `mimo-v2.6-pro`（解析简历、起草问答）、`mimo-v2.6-flash`（对齐兜底等轻量任务） |
| 禁用 | `mimo-v2.6-pro-ultraspeed`（明确不用）；`mimo-v2.5-asr / tts / tts-voiceclone / tts-voicedesign` 与填表无关，不用 |
| JSON 输出 | 支持 `response_format: {"type":"json_object"}`，实测返回**纯 JSON**；不传该参数时可能返回 ` ```json ` 包裹，需做剥离兜底 |
| 响应结构 | `choices[0].message.content` 为结果；`reasoning_content` 是思考过程，**解析时忽略**，不计入正文 |
| 延迟（实测小样本） | flash 约 2–4 s，pro 约 6 s；长简历解析会明显更慢 |
| 抽取质量 | 多段教育经历、论文标题、实习公司均正确抽取，未出现编造字段 |

实现要点：
- 设置页有「LLM 通道」选择器 + 「测试连接」按钮；两条链路的配置都存 `chrome.storage.local`，Key 只写不读回显（日志脱敏）。
- **内置 Key 通过构建期环境变量注入**（如 `VITE_BUILTIN_LLM_BASE_URL` / `VITE_BUILTIN_LLM_API_KEY` / `VITE_BUILTIN_LLM_MODEL`），不写进源码、不提交仓库；`.env` 加入 `.gitignore`，仓库只留 `.env.example`（仅端点与模型名）。
- 统一超时：轻量任务 60s，简历解析 120s；一次重试；JSON 解析失败时做一次「修复重试」（把报错原文回喂），再失败则提示用户。
- 端点均为 HTTPS；`host_permissions` 放行内置端点域名，用户自填的 `base_url` 用 `optional_host_permissions` 动态申请。
- **UI 明确提示**：走链路 B 时，简历文本会离开本机；默认选中链路 A（若已配置 Key），未配置 Key 时才引导使用 B。
- 保留「无内置 Key」的纯 A 模式可构建（环境变量缺省时链路 B 显示为「未配置」）。

### 4.5 开放性问答：LLM 起草 + 用户审核

适用字段：`open_answers.*`（自我评价、求职动机/为什么选择我们、职业规划、优点、缺点、其他）。

流程：
1. 页面扫描到这类字段（label 命中开放问答同义词，或属长文本且无对应结构化字段）→ 标记为「问答字段」。
2. 起草输入 = 模板中的相关事实（教育/实习/项目/获奖/技能）+ 该题原文 + 可选的公司/岗位信息（页面 title、JD 片段、用户手填的「目标公司」）。
3. LLM 输出草稿 + **依据引用**（用了模板里哪几段事实）。**硬约束：只能基于模板已有事实组织语言，不得新增经历、不得编造数字与头衔。**
4. 草稿进入 Side Panel「需确认」区，状态为 `draft`：**未审核的草稿不参与填充**。
5. 用户可编辑 / 重写 / 采纳 / 丢弃；采纳后状态变 `approved`，可填入；并写回模板 `open_answers`（`source: user`），下次同题直接复用。
6. 页面有 `maxlength` 时，填充前按上限压缩（只删减，不新增事实）。

不同公司的「为什么选择我们」需要分别起草：草稿按「公司域名 + 问题原文」缓存，避免串用。

---

## 5. 现有代码处置

| 现有内容 | 处置 |
|---|---|
| `server/word_fill_app/**`（Python 内核：`agent/*`、`core/*`、`kb/*`、`api/*`、`main.py`） | **整体不再使用**（已定纯扩展）。保留在仓库中仅作参考，后续可删 |
| `server/word_fill_app/server.js` | 删除 |
| `src/**`（Zotero 插件前端，21 文件约 1.09 万行） | 整体删除；`preferenceScript.ts` 的简历 PDF 导出（`:644-960`）与 `llmService.ts` 的 baseUrl 归一化/模型列表拉取可作为实现参考 |
| `zotero-plugin.config.ts`、`typings/*.d.ts`、`package.json`（Zotero 工具链依赖） | 删除 |
| 可借鉴的思路（不搬代码） | ① 反幻觉硬校验（`agent/tools/fill_docx.py:137-273`）：危险字段清空、编造检测 → 改为「无证据留空 + 待补清单」；② CV 解析的严格规则 prompt（`api/kb_routes.py:599-682`）；③ 表头匹配评分（`core/__init__.py` 表头比例评分）→ 用于 label 模糊匹配打分 |

---

## 6. 分期实施

> 粗估按「单人」计，仅用于排期参考。

| 阶段 | 目标 | 内容 | 验收 | 粗估 |
|---|---|---|---|---|
| **M0 工程骨架** ✅ | 扩展能装能跑 | MV3 工程（Vite + `@crxjs/vite-plugin` 或 Plasmo）、manifest、SW、Side Panel + Options 空壳、IndexedDB 封装、storage 封装、**`LlmProvider` 抽象与双链路骨架**（A 自配 Key / B 代理端点可配置 + 测试连接） | Edge 与 Chrome 各装一次，三个入口可打开；两条链路至少一条能连通并返回内容 | 3–4 天 |
| **M1 模板与简历保存** ✅ | 简历能存能看 | 内置模板 schema（§3）、上传 PDF/DOCX 存 IndexedDB、pdf.js / mammoth 文本抽取、简历查看/替换/删除 | 上传一份真实简历，文本抽取完整，原文件可回看 | 3–4 天 |
| **M2 解析与校对** ✅ | 简历变模板 | LLM 结构化抽取 prompt（严格不编造）、待校对表单 UI、空字段与重点字段提示、`source` 标记、`evidence` 原文片段、导出/导入 JSON | 真实简历解析后，学校/专业/学历/时间线/论文位次等硬字段正确率人工评估 ≥ 90%，无编造内容 | 4–5 天 |
| **M3 表单扫描与对齐** ✅ | 能认出字段 | content script 扫描器（label 多来源、类型、约束、区块、可重复块、框架特征）、同义词表、L1/L2 匹配、L3 LLM 兜底、纠错记忆、对齐预览 UI | 3 个真实网申页面（建议：一家自研 ATS、一家北森/Moka 类、一家简单表单）字段识别覆盖率 ≥ 90%，对齐正确率 ≥ 85% | 6–8 天 |
| **M4 填充与校验** ✅ | 真能填进去 | 填充执行器（各控件类型、日期格式、多段重复块、文件上传、长文本压缩）、回读校验、错误扫描、重试、需确认/待补清单闭环 | 上述 3 个页面填充成功率 ≥ 90%（回读通过），必填项无遗漏，页面无校验报错 | 6–8 天 |
| **M5 问答起草与审核** ✅ | 开放题可用 | 问答字段识别、按模板事实 + 题目起草、依据引用、`draft → approved` 状态机、审核 UI、按「公司域名 + 问题」缓存、超长压缩 | 自我评价/求职动机/职业规划三类题各产出草稿且带依据；未审核草稿在填充时被跳过（可测） | 3–4 天 |
| **M6 智能编排（LangGraph）** ✅ | 可用可分发 | 隐私说明（默认不出浏览器；走代理链路时明示）、权限逐站授权引导、数据导出/一键清除、扩展打包与商店提交、README 与使用说明 | Edge Add-ons 提交通过；干净浏览器装上一次跑通全流程 | 3–5 天 |

每个阶段结束打 tag，保证可回滚。

---

## 7. 风险与边界

| 风险 | 影响 | 对策 |
|---|---|---|
| **编造简历内容**（最高风险） | 求职诚信事故 | 解析严格「找不到就留空」；每个值可展开看原文片段；填表预览逐项可见可改；提供「一键清空本次填充」 |
| 扫描件 / 图片型 PDF 抽不出文字 | 无法解析 | 检测到抽取文本过少时明确提示，引导上传文字版或手工补录（不做 OCR） |
| 网申站点结构差异大（自研 ATS、北森、Moka、牛客、智联、前程无忧） | 识别/对齐失败 | L1/L2/L3 三级通道 + 纠错记忆；失败项明确列出，不静默跳过；逐站授权 |
| 受控组件「填了没生效」 | 假成功 | 原生 setter + 事件派发；**强制回读校验** |
| 自定义下拉 / 日期控件难自动化 | 部分字段填不上 | 常见组件库适配层；无法自动化的字段降级为「页面高亮 + 提示手动选」 |
| 动态渲染 / 懒加载 / 虚拟滚动 | 漏扫 | MutationObserver + 滚动触发 + 手动「重新扫描」；预览里显示字段总数供核对 |
| 误触提交 | 严重后果 | **永不自动点击提交**；对提交类按钮一律不触碰；检测页面只读/已提交状态时拒绝填充 |
| 验证码、登录态、风控 | 被拦 | 不做验证码绕过、不做登录自动化；只在用户已登录的正常会话内工作 |
| 合规（服务条款、批量群投） | 账号与合规风险 | 手动逐页触发、逐页确认、不批量并发；不提供「一键海投」 |
| 隐私（身份证、手机、家庭信息、简历全文） | 泄露 | 数据全在浏览器本地；敏感字段默认不自动填；日志脱敏；提供一键清除 |
| LLM Key 存在扩展本地存储 | 本机可读 | 明示风险；只申请必要权限；Key 只用于解析、兜底对齐与问答起草，不上传第三方 |
| **走内置代理链路时简历文本出境** | 隐私 | 默认优先链路 A；使用链路 B 前 UI 明确告知并需用户确认；代理必须 HTTPS；不记录简历正文日志 |
| 问答草稿被当成事实直接填入 | 求职诚信事故 | 草稿状态 `draft` 不参与填充；必须用户审核为 `approved` 才可填；草稿强制附依据引用，禁止新增经历与数字 |
| LLM 成本与延迟 | 体验 | L1/L2 命中即跳过 LLM；仅未命中字段与首次解析调用；纠错记忆减少重复调用 |

**明确不做**：自动提交、验证码绕过、登录自动化、批量群投、编造或改写事实（仅允许删减压缩与重排）、多用户/云同步、Firefox/Safari、保留 Zotero 与学术链路、DOCX 模板表格填充（一期）。

---

## 8. 已定决策（2026-12-17 确认）

| # | 决策 | 结论 | 落地要点 |
|---|---|---|---|
| D1 | 文档解析放在哪 | **纯扩展**（pdf.js + mammoth，零安装、无本地服务） | 图片型/扫描件 PDF 抽不出文字时提示换文字版或手工补录，不做 OCR |
| D2 | LLM 由谁提供 | **双链路同时支持**：A 自配 API Key（OpenAI 兼容）／B 内置 API（端点已确定） | `LlmProvider` 抽象 + 设置页切换 + 测试连接；默认优先 A；用 B 前明确告知简历文本会经该服务（§4.4） |
| D3 | 开放性问答 | **LLM 按简历起草 → 用户预览审核 → 审核通过才填入** | 草稿状态机 `draft → approved`；未审核不参与填充；草稿附依据引用，禁止新增事实（§4.5） |

### 链路 B 端点已确定（2026-12-17，实测通过）

- `base_url`：`https://token-plan-cn.xiaomimimo.com/v1`（OpenAI 兼容，`/models` 与 `/chat/completions` 均验证可用）
- 模型：`mimo-v2.6-pro`（解析简历、起草问答）、`mimo-v2.6-flash`（对齐兜底等轻量任务）
- **不使用** `mimo-v2.6-pro-ultraspeed`（用户明确要求）；ASR/TTS 系列与填表无关，不用
- Key：已提供，**不写入仓库与文档**，构建期用环境变量注入（`.env` 进 `.gitignore`，仓库只留 `.env.example`）
- 实测结论：支持 `response_format: {"type":"json_object"}` 且返回纯 JSON；响应含 `reasoning_content` 需忽略；小样本延迟 flash 约 2–4 s、pro 约 6 s；抽取准确且未编造字段

### 仍需注意

- 该 Key 已在对话中明文出现过，若后续仓库公开或分享代码，建议在服务端轮换一次。
- 走链路 B 时简历文本会离开本机，UI 需在首次启用前提示并确认。

---

## 9. 实施记录

### M0 工程骨架（已完成）

- `extension/`：Vite 7 + React 19 + TypeScript 5.9 + `@crxjs/vite-plugin` 3.0；权限仅 `sidePanel / storage / activeTab / scripting`，站点权限走 `optional_host_permissions`。
- `LlmProvider` 双链路（自配 Key / 内置 API）共用 OpenAI 兼容客户端；支持 `response_format: json_object`、剥离 ```json 兜底、忽略 `reasoning_content`、超时 + 一次重试。
- 验证：typecheck / build 通过；`test:llm` 双档位连通；`test:smoke` 在本机 Edge 加载 `dist` 通过（Options 测试连接、Side Panel 页签、SW 消息通路）。
- 密钥：仅存 `extension/.env`（已 gitignore），仓库只留 `.env.example`；界面只显示脱敏值。

### M1 模板与简历保存（已完成）

| 模块 | 文件 | 要点 |
|---|---|---|
| 内置模板 | `src/lib/template/{types,fields,paths,index}.ts` | 结构固定、字段可空；`meta` 按字段路径存 `source / evidence / confidence`；开放性问答带 `empty / draft / approved` 状态；`normalizeTemplate` 对脏数据不抛错（缺字段补空、非对象数组项丢弃、非法状态回落） |
| 文本抽取 | `src/lib/resume/{pdfText,extract}.ts` | PDF 用 pdf.js（worker 由 Vite 插件原样产出 `dist/pdf.worker.min.mjs`，`isEvalSupported: false` 满足 CSP）；DOCX 用 mammoth；按 y 坐标重建行、按 x 间隙补空格，再做清洗（去中文间空格、修复被拆开的邮箱/链接、折叠空行）；字符数过少判为「疑似扫描件」 |
| 文档存取 | `src/lib/resume/documents.ts` | 单一槽位（再次上传即替换）；原文件 Blob + 抽取文本 + 抽取摘要存 IndexedDB；类型与 20 MB 大小校验；任一步失败不写入，保留原简历 |
| 简历页 | `src/sidepanel/ResumePanel.tsx` | 拖拽/选择上传、文档信息与警告、抽取文本预览（可展开）、查看原文（blob 新标签页）/下载/两步确认删除 |

实测结果（2026-12-17）：

- 真实简历 PDF：2 页、1860 字，邮箱等未被拆词；真实简历 DOCX：1267 字（仅 3 条无害的 VML 元素警告）。
- Edge 内全链路通过：上传 → 抽取 → 存 IndexedDB → 刷新后回看 → 查看原文 → 删除；控制台无错误。
- Node 单测：`npm run test:extract`（纯函数 + 模板路径 + 真实文件）全部通过。

实施中的取舍：

- **只保留一份简历文档**（方案 §4.1 的「查看/替换/删除」按单槽位实现），避免「填表时用哪一份」的歧义。
- 不做 OCR；扫描件只识别并提示。旧版 `.doc` 不支持，提示另存为 `.docx` 或 PDF。
- 抽取文本只存在本机；只有在用户触发解析（M2）时才会按所选 LLM 通道发送。

### M2–M6 智能填表链路（已完成，2026-12-17）

**架构决策：上 LangGraph。** 填表内核由 LangGraph JS 版（`@langchain/langgraph/web`）编排，跑在 Side Panel 页面内，不需要任何服务器；状态持久化用自写的 IndexedDB checkpointer。

| 模块 | 文件 | 要点 |
|---|---|---|
| Agent 图 | `src/lib/agent/graph.ts` | `scan → align →(条件)llm_align → build_plan → draft → [人工审核] → fill → verify →(条件)repair/fill 重试 → summarize`；最多 3 轮填充重试 |
| Checkpointer | `src/lib/agent/checkpointer.ts` | 实现官方 `BaseCheckpointSaver`（getTuple/list/put/putWrites/deleteThread）落 IndexedDB；事务完成屏障；pendingWrites 按 `writesSortKey` 排序 |
| 对齐引擎 | `src/lib/agent/align.ts` | 纠错记忆 → 同义词精确 → 编辑距离+关键词模糊；区块推断消歧（同名标签如「毕业时间」）；多段经历优先落到数组字段 |
| LLM 任务 | `src/lib/agent/llmTasks.ts` | 简历解析、对齐兜底、问答起草、填充修复；统一 JSON 输出 + 一次修复重试 |
| 运行器 | `src/lib/agent/runner.ts` | 按站点申请权限、动态注入 content script、线程管理、流式推送状态 |
| content script | `src/content/index.ts` | 扫描器（标签多来源、控件类型、约束、区块、可重复块）+ 填充执行器（原生 setter + 事件派发、下拉/单选/复选/日期/自定义下拉）+ 回读校验 + 页面报错扫描 |
| 界面 | `src/sidepanel/{TemplatePanel,FillPanel}.tsx` | 模板校对面板；填表预览（全部/可直填/需确认/待补）、全选、敏感字段默认不勾、执行报告 |

两个浏览器环境的关键取舍：

1. **不用 `interrupt()`**：它依赖 `AsyncLocalStorage`，浏览器没有（实测报 `Called interrupt() outside the context of a graph`）。改用编译期静态中断 `interruptBefore: ['fill']` + `updateState` 写回用户决策 + `invoke(null)` 继续。
2. **自写 checkpointer**：官方 saver 只有内存版与服务端数据库版，没有浏览器版；IndexedDB 实现让 Side Panel 关闭或 SW 被回收后仍可续跑。

实测结果：

- `npm run test:smoke -- 王梓亦_简历.pdf`：上传 → 抽取（1860 字）→ 解析（flash，51 s）→ 姓名/学校正确、教育 2 段、实习 2 段、证据 70 条 → 保存 → 删除，全链路通过。
- `npm run test:e2e`（真实 UI 点击）：23 个字段、22 项对齐、19 项填充、0 失败；22 项断言全绿，覆盖规则对齐、多段经历区块、LLM 兜底对齐（`代码托管平台地址 → profile.github`）、开放性问答起草与审核、敏感字段默认不填、日期格式化、下拉按文本匹配、单选组、回读校验。
- 解析模型选择：pro 解析同一份简历需 130–265 秒且可能截断，flash 质量相当且快得多，因此解析固定走 flash。

实施中修掉的问题：

- LangGraph 节点名不能与状态通道同名（`plan` / `report`），已改名 `build_plan` / `summarize`。
- 流式末尾可能是 `{__interrupt__}` 信封，最终状态需回读 checkpoint。
- 可重复块判定过宽（整页 fieldset 被当成一组多段经历），改为「兄弟容器标签集合重合度 ≥ 0.5」才认定为同类重复块。
- 单选组标签误取第一个选项文字（「男」）或 fieldset 标题，改为优先取组所在行内的说明文字。
- 预览草稿在图流式推进时不刷新（开放性问答草稿晚到会被旧值覆盖），改为未手工编辑的项跟随图状态更新。

### 模板扩充 v2（已完成，2026-12-17，参考「牛客网申助手 1.1.8」）

内置模板升级到 `TEMPLATE_VERSION = 2`，对照牛客网申助手的数据模型（`basicInfo / educationList / workList / projectList / campusExperienceList / certificateList / languageAbilityList / awardList`）补齐了我们原先缺的模块：

| 变化 | 内容 |
|---|---|
| 新增区块 | 在校经历 `campus_experiences[]`、证书 `certificates[]`、语言能力 `languages[]` |
| 新增字段 | `internships[].type`（实习/全职）、`awards[].description`、`skills.hobbies`（兴趣爱好/特长） |
| 语义澄清 | `skills.certificates` / `skills.language_ability` 改为「概述」；逐条信息走新数组，解析 prompt 明确要求二者不重复填 |
| 工程改动 | `emptyTemplate()` 的数组区块改为从 `SECTIONS` 派生，新增区块不必再手工补一行；解析 prompt 增加两条规则（证书/语言逐条 vs 概述、在校经历与实习/项目的边界） |
| 迁移 | 旧版（v1）模板打开时会提示「内置模板已升级，建议重新解析并校对」；`normalizeTemplate` 对缺失的新数组自动补空，不抛错 |

对齐侧同步补了同义词与区块关键词（在校 / 校园 / 社团 / 学生工作 / 志愿 / 证书 / 资格 / 语言 / 外语），并修了一个消歧缺陷：

- **同名标签跨区块消歧**：原先只做「区块命中 ±0.15」，`校园实践` 里的「担任职务」「工作内容」会先到先得落到 `internships`。改为**关键词加权**（`校园` 只指向在校经历权重 1，`实践` 同时指向实习与在校各 0.5）+ **字面区块名命中**加分，只用于候选之间排序。
- **门槛不被加分抬高**：模糊匹配阈值 0.72 只看基础分，区块加分只参与排序。否则 `代码托管平台地址` 会被抬到 0.73 误判成 `profile.address`，本该走 LLM 兜底（→ `profile.github`）。

验证：

- 新增 `npm run test:align`（纯 Node 单测）：19 条对齐用例 + 2 条「应保持未命中交给 LLM」+ 空模板结构 + LLM 候选清单 + 敏感模式，**全部通过**。
- `npm run test:e2e`：22 项断言全绿（23 字段 / 22 对齐 / 20 填充 / 0 失败），无回归。
- `npm run test:smoke -- resume(2).pdf`：解析 44.8 s，姓名/学校正确、教育 2 段、实习 1 段、证据 59 条。

---

## 附录：现状证据索引（供核对）

- CV 解析严格规则（思路可借鉴，schema 需换）：`server/word_fill_app/api/kb_routes.py:599-682`
- 反幻觉硬校验（思路可借鉴）：`server/word_fill_app/agent/tools/fill_docx.py:137-273`
- 表头匹配评分（思路可借鉴）：`server/word_fill_app/core/__init__.py`（表头比例评分）
- 简历 PDF 导出（UI 思路可参考）：`src/modules/preferenceScript.ts:644-960`
- LLM 配置 / baseUrl 归一化（可参考）：`src/modules/llmService.ts`
- 现有 Python 内核与 `src/**` 的处置：整体不再使用（§5）
