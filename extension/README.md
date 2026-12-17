# 简历填表助手（Edge / Chrome 扩展）

保存简历文档 → 解析为内置固定简历模板 → 与网申表单字段对齐填充（**不自动提交**）。

方案文档：`../doc/REFACTOR-RESUME-AGENT.md`

## 当前进度

| 里程碑 | 状态 | 内容 |
|---|---|---|
| M0 工程骨架 | ✅ | MV3 工程、存储封装、LLM 双链路、Side Panel / Options |
| M1 模板与简历保存 | ✅ | 内置固定模板 schema、上传/替换/删除简历（PDF/DOCX）、pdf.js + mammoth 抽取 |
| M2 解析与校对 | ✅ | LLM 结构化解析为模板、`evidence` / 低置信标记、校对面板、导入导出 JSON |
| M3 表单扫描与对齐 | ✅ | content script 扫描器、同义词表 + 模糊匹配 + LLM 兜底、纠错记忆 |
| M4 填充与校验 | ✅ | 原生 setter + 事件派发、下拉/单选/复选/日期/自定义下拉、回读校验、页面报错扫描 |
| M5 问答起草与审核 | ✅ | LLM 按简历事实起草开放性问答，预览里审核后才填入 |
| M6 智能编排 | ✅ | LangGraph 图：条件边 + 失败自动修复重试 + IndexedDB checkpointer 断点续跑 |
| 模板扩充 v2 | ✅ | 参考「牛客网申助手」补齐在校经历 / 证书 / 语言能力三个区块与实习类型、奖项描述、兴趣爱好 |

## 内置简历模板（v2）

区块：基本信息、教育经历、实习经历、项目经历、**在校经历**、科研经历、论文、专利、获奖、**证书**、**语言能力**、技能、家庭成员（敏感）、开放性问答、自定义补充。

- 多段经历是数组，按结束时间倒序；逐条的证书/语言能力走数组，只有一句概述时用 `skills.certificates` / `skills.language_ability`（两者不重复填）。
- 模板版本 `TEMPLATE_VERSION = 2`；旧版模板打开时会提示「内置模板已升级，建议重新解析并校对」，缺失的新数组自动补空。
- 字段清单与敏感标记的唯一事实来源是 `src/lib/template/fields.ts`（`SECTIONS`）——解析 prompt、LLM 候选清单、空模板、校对面板都从它派生。

## 智能填表 Agent（LangGraph）

图定义在 `src/lib/agent/graph.ts`，跑在 Side Panel 页面里（不是 service worker，避免 30 秒空闲被回收）。

```
START → scan → align ─┬─(有未命中/低把握)→ llm_align ─┐
                      └──────────────────────→ build_plan ←┘
build_plan → draft → [人工审核：静态中断在 fill 之前] → fill → verify
                              ↑                                  │
                              └──── repair ←─(失败且未超 3 次)────┤
                                                                  └→ summarize → END
```

| 节点 | 作用 |
|---|---|
| `scan` | 动态注入 content script，扫描表单字段（标签、类型、约束、区块、可重复块） |
| `align` | 规则对齐：纠错记忆 → 同义词精确命中 → 编辑距离/关键词模糊打分 |
| `llm_align` | 未命中与低把握字段交给 LLM（fast 档）兜底，带置信度与理由 |
| `build_plan` | 汇总计划，标记敏感 / 需确认 / 待补充 |
| `draft` | 为页面上的开放性问题按简历事实起草答案（pro 档），必须人工审核 |
| `fill` | 只填用户批准的项；敏感字段默认不填 |
| `verify` | 回读校验 + 页面校验错误扫描 |
| `repair` | 失败项交给 LLM 给出修正值后重试（最多 3 轮） |
| `summarize` | 生成报告，并把用户手工改过的映射记进「纠错记忆」 |

**浏览器环境的两个关键取舍**

1. 不用 `interrupt()`——它依赖 `AsyncLocalStorage`，浏览器没有。改用编译期静态中断 `interruptBefore: ['fill']` + `updateState` 写回用户决策 + `invoke(null)` 继续。
2. 状态落在自写的 **IndexedDB checkpointer**（`src/lib/agent/checkpointer.ts`，实现官方 `BaseCheckpointSaver`），Side Panel 被关闭或 SW 被回收后可从最近 checkpoint 恢复。

## 目录

```
extension/
├─ manifest.config.ts        # MV3 manifest（crxjs 读取）
├─ vite.config.ts            # 主构建（含 pdf.js worker 打包插件）
├─ vite.content.config.ts    # content script 单独打成 dist/content.js（IIFE）
├─ .env.example              # 端点与模型名（无 Key，可提交）
├─ .env                      # 本地密钥（被 .gitignore 忽略，切勿提交）
├─ src/
│  ├─ background/index.ts    # Service Worker：消息路由、sidePanel 行为
│  ├─ content/index.ts       # 表单扫描器 + 填充执行器 + 回读校验（动态注入）
│  ├─ sidepanel/             # 主工作台：简历 / 模板 / 填表
│  ├─ options/               # 设置（LLM 通道、测试连接）
│  ├─ types/mammoth.d.ts     # mammoth 最小类型声明
│  └─ lib/
│     ├─ config.ts           # 构建期注入的内置 API 配置 + 脱敏
│     ├─ storage.ts          # chrome.storage.local 封装（模板、设置、纠错记忆）
│     ├─ idb.ts              # IndexedDB：简历原文档
│     ├─ template/           # 内置固定简历模板（方案 §3）
│     ├─ resume/             # 简历文档与文本抽取
│     ├─ llm/                # LlmProvider（双链路）
│     └─ agent/              # LangGraph 智能填表 Agent
│        ├─ types.ts         # 字段/计划/填充结果等共享类型
│        ├─ align.ts         # 同义词表 + 三级匹配 + 区块加权消歧
│        ├─ llmTasks.ts      # 解析 / 兜底对齐 / 问答起草 / 填充修复
│        ├─ graph.ts         # StateGraph 编排
│        ├─ checkpointer.ts  # IndexedDB Checkpointer
│        ├─ runner.ts        # 线程管理、权限申请、与页面通信
│        └─ selftest.ts      # LangGraph 可行性自检
└─ scripts/
   ├─ test-llm.ts            # Node 实测 LLM 客户端
   ├─ test-extract.ts        # 抽取与模板路径单测（可传真实简历文件）
   ├─ test-align.ts          # 对齐引擎单测（纯 Node）
   ├─ smoke-extension.mjs    # Edge 加载 dist 做冒烟测试（含 M2 解析）
   ├─ e2e-fill.mjs           # 端到端：真实 UI 跑完整填表链路
   └─ test-form.html         # e2e 用的网申表单测试页
```

## 开发与构建

```bash
cd extension
npm install
cp .env.example .env        # 填入 VITE_BUILTIN_LLM_API_KEY
npm run dev                 # 开发
npm run build               # 类型检查 + 主构建 + content script
npm run typecheck
```

## 加载到浏览器

1. Edge：`edge://extensions` → 开启「开发人员模式」→「加载解压缩的扩展」→ 选择 `extension/dist`
2. Chrome：`chrome://extensions` → 开启「开发者模式」→「加载已解压的扩展程序」→ 选择 `extension/dist`
3. 点击工具栏图标打开 Side Panel；设置页可切换 LLM 通道并「测试连接」

## 测试

```bash
npm run test:llm                       # Node 里实测两条链路
npm run test:extract                   # 抽取与模板路径单测
npm run test:extract -- 简历.pdf 简历.docx
npm run test:align                     # 对齐引擎单测（纯 Node：新增区块、同名标签消歧、弱匹配不越门槛）
npm run test:smoke                     # Edge 加载 dist：入口、连接、上传/抽取/回看/删除
npm run test:smoke -- 简历.pdf          # 追加 M2：真实简历解析成模板
npm run test:e2e                       # 端到端：真实 UI 点「扫描 → 全选 → 执行填充」，核对页面写入
```

e2e 覆盖：规则对齐、多段经历区块、LLM 兜底对齐、开放性问答起草与审核、敏感字段默认不填、日期格式化、下拉按文本匹配、单选组、回读校验。

## 简历文档与文本抽取（M1）

- 单一槽位：再次上传即替换；原文件 Blob + 抽取文本 + 抽取摘要都存在 IndexedDB，不上传服务器。
- PDF：pdf.js，worker 由 `vite.config.ts` 的插件原样打进 `dist/pdf.worker.min.mjs`（MV3 禁止远程脚本），并关闭 `eval` 以满足 CSP。
- DOCX：mammoth 浏览器构建。
- 抽取文本会做行重建与清洗（去中文间多余空格、修复被拆开的邮箱/链接、折叠空行）。
- **扫描件 / 图片型 PDF 抽不出文字**：抽取字符数过少时标记「疑似扫描件」并提示换文字版或手工补录，不做 OCR。

## LLM 双链路

| 链路 | 配置 | 说明 |
|---|---|---|
| A 自配 API Key | 设置页填 `base_url` / Key / 模型 | OpenAI 兼容接口，简历文本直连所选服务商 |
| B 内置 API | 构建期环境变量注入 | 默认端点 `https://token-plan-cn.xiaomimimo.com/v1`，模型 `mimo-v2.6-pro`（起草问答）/ `mimo-v2.6-flash`（解析、对齐兜底、修复）；**不使用 ultraspeed** |

实测耗时（2000 字简历）：解析用 flash 约 50–110 秒；pro 解析同一份要 130–265 秒且可能截断，因此解析固定走 flash。

## 权限

- 常驻权限只有 `sidePanel` / `storage` / `activeTab` / `scripting`。
- 站点权限走 `optional_host_permissions`，首次扫描某站点时按需申请；content script 动态注入，不常驻。
- `host_permissions` 里另有内置 LLM 端点与 `localhost` / `127.0.0.1`（本地测试页）。

## 密钥安全约定

- Key 只写在 `extension/.env`（已被 `.gitignore` 忽略），仓库仅提交 `.env.example`。
- 界面只显示脱敏后的 Key（前 6 位 + 长度），不回显完整值。
- **注意**：浏览器扩展无法避免内置 Key 被从安装包中提取，因此内置 Key 仅用于自用/测试；公开分发前请改用自配 Key 链路或做服务端限流与轮换。
- 构建产物 `extension/dist` 已忽略，切勿提交。

## 红线

- 无证据的字段一律留空并进「待人工补充」；开放性问答只出草稿、必须人工审核。
- **永不自动点击提交**；不做验证码绕过、不做登录自动化、不做批量群投。
- 敏感字段（身份证、期望薪资、是否接受出差/加班/调剂、证明人、家庭成员）默认不填，预览里需手动勾选。
