# AGENTS.md

本文件为所有 AI Agent（Claude Code、Codex、Cursor 等）在此代码库中工作时提供指导。

## 项目概述

Iris-Creatorium 是基于 **Tauri v2 + React** 的本地小说／剧本创作工作台：
- 作品与资料管理
- 章节写作、分场编排与改稿
- AI 规划、审阅与长期记忆
- 人物、关系、线索与连续性维护

## 开发命令

```bash
# 开发
pnpm install --frozen-lockfile
pnpm --dir webui install --frozen-lockfile  # webui 是独立 lockfile，不在根 pnpm workspace
pnpm run dev              # 仅启动前端开发服务器（端口 1421）
pnpm run tauri:dev        # 完整桌面开发模式（推荐）

# 构建
pnpm run build            # 仅构建前端
pnpm run tauri:build      # 构建桌面应用

# 测试与代码检查
pnpm run test             # 运行 Vitest 测试
pnpm run test:watch       # 监视模式运行测试
pnpm run lint             # TypeScript 类型检查

# 移动端（如需要）
pnpm run tauri:android:dev
pnpm run tauri:ios:dev
```

## 架构

### 前端 (`webui/`)

`src-react/`（旧桌面端 Lexical 前端）已于 2026-11 退役删除，`webui/` 是唯一前端。要点：

- **`api/backend.ts`** - 类型化 RPC 命令绑定（与 `rpc_dispatch.rs` 一一对应）；普通 `write_text` 给 Agent/系统写文件，编辑器用 `write_text_if_current` 提交时由服务端校验基线，冲突不会静默覆盖
- **`api/health.ts`** - 本地后端启动探测、短超时和有限退避；App 启动门显示连接进度、重试和可复制诊断信息
- **`api/editorDraft.ts`** - 编辑草稿崩溃恢复 envelope 与 baseline 对比；localStorage 只暂存，不替代工程文件保存
- **`api/documents.ts`** - 文档索引、章节标题读取、文件名/标题/路径多关键词排序、工作区隔离的最近文档；排除隐藏/生成目录，同名引用有歧义时不得随意打开第一个
- **`api/markdown.ts`** - 预览与目录共用的带源行块解析；支持 CRLF、反引号/波浪线围栏和重复标题锚点，检索定位必须使用源行，不能按渲染高度比例猜测
- **`api/novel.ts`** - 作品内数据层：章节元数据、人物卡、设定集 Codex、情节线、记忆索引、写作历史、章节排序（Markdown/JSON 直读直写，`parseCharacters`/`parsePlotLines`/`parseCodex` 等纯函数有单测）；工坊结果直写章节（`chapterBodyFromResult` 剥 AI 首行标题 + `createChapterWithContent` 落盘登记）
- **`api/screenplay.ts` / `services/screenplay.rs`** - 剧本场次、场景信息、编排、导出与剧本工坊模板。使用 `workspaceRoot` 绑定剧本 RPC；排序以旧列表为基线，不改场次文件名；剧本 Agent 只读工程参考资料。
- **`api/storyboard.ts`** - 剧本分镜：镜头/素材 RPC 绑定、参考图导入（魔数校验 + base64 上限）与草稿恢复（`parseStoryboardDraft`）；UI 在 StoryboardDialog（场次绑定、排序不改原稿、导出清单）
- **`api/creative.ts`** - 媒体工作台：图像/视频生成任务 RPC（`generate_creative_media` 等七个命令）+ 服务设置（密钥走 secrets 通道，浏览器只见“已配置”布尔值）；媒体字节不经 JSON RPC，就绪产物走流式 `GET /api/creative-media/{id}`（Range/206 支持视频拖动）；UI 在 MediaStudio（小说/剧本均可入口）
- **`api/planner.ts`** - 规划队列：run-queue.md JSON frontmatter 读写 + 大纲→任务链导入（`parseOutlineChapters`/`outlineToTasks`，与旧桌面端格式兼容）；AI 拆解（`buildTaskDraftPrompt`+`parseAiTasks`，id/依赖链重建防 AI 输出不可信字段）；UI 在 ToolsDialog「任务队列」页签（拆解/导入/逐章生成/连续生成）
- **`api/stylefp.ts`** - 文风指纹持久化（concept/style-fingerprint.json，随工程走）：工坊学习一次全工程共用——StudioDialog 学/存/删，PlannerTab 逐章生成自动携带
- **`api/lint.ts`** - 正文铁律体检：对齐 novel-ai-lexicon 的规则引擎（一级套路/二级限频/句式模板）
- **`api/import.ts`** - 存量作品导入：智能切章（第X章/Chapter X/数字序号，中文数字转阿拉伯）
- **`api/consistency.ts`** - 一致性检查：人物断档/情节线推进/伏笔回收/章节健康四维交叉核对
- **`api/writing.ts`** - AI 写作工作流：续写/大纲/细纲/润色提示词构建 + Pi 流式补全
- **`api/studio.ts`** - 创作工坊工具集：16 个 AI 快捷创作工具（构思/写作/润改/实用四分类），prompt 模板化 + Pi 无工具补全通道（不要求打开作品目录）；多稿对照（`generateVariants`，同输入 2-4 稿不同视角并排择优）；风格学习（`learnStyleFingerprint`+`parseStyleFingerprint`，范文 → 六维文风指纹注入所有文风类工具），有单测
- **`api/search.ts`** - 作品级全文检索：stories/concept/outline 三范围字面量搜索；每批 8 文件并让出主线程，`AbortSignal` 传至 RPC/fetch，停止/重搜/关闭弹层会终止在途读取；分批展示结果、统计读取失败、结果保留提交时的词/大小写/范围，避免输入改变后误标色；`locateSearchMatch` 将源行命中转换成编辑器选区
- **`api/exportCenter.ts`** - 导出中心纯函数层：整本 TXT 前端组装（章节标题独立行 + `stripMarkdown` 去语法）、资料册合并（人物卡/设定集/情节线三区，`assembleDossier`）、备份快照报告（`assembleBackupReport` + `collectBackupFiles` 排除 exports/ + `sha256Hex` Web Crypto 校验值）、文件名净化与时间戳（`buildExportFilename`）；落盘统一走 `write_text` 到作品目录 `exports/`（`exports/backups/` 为备份），全部纯函数有单测
- **`api/writingStats.ts`** - 写作会话统计纯函数：`recentWritingDays`（.novel 写作历史 → 最近 N 天零补位窗口）/`trendBarHeights`（趋势条高度归一）/`summarizeWritingDays`（按有产出天计日均）/`trendAxisLabels`，目标闭环：`isGoalHit`（单日达标判定）/`dayGoal`（逐日固化目标回退全局）/`streakGoalDays`（连续达标天数，今天未达标不断链），有单测；UI 在「作品统计」页签 30 天趋势条 + 每日目标设置（持久化 writing-history.json 既有 `dailyWordCount` 字段，`saveDailyGoal` 只增不改）；数据写入方为编辑器保存与任务队列逐章生成（`recordTodayWords` 按净增字数日累计）
- **`api/loreGraph.ts`** - 人物关系图纯函数层：人物卡「关系」自由文本 → 边投影（`parseRelationSegments` 分隔符切段 + `buildRelationEdges` 括号注记剥取关系标签/双向合并/长名优先防误配）+ `loreGraphLayout` 确定性力导向布局（环形初始位 + 斥力/弹簧/向心迭代，无随机数同输入恒同输出，孤节点也落位），有单测；UI 在 LorePanel「关系图」页签（LoreGraph.tsx：SVG 节点/边、悬浮显关系描述、点击节点打开人物卡）
- **`api/editorFind.ts`** - 章节编辑器内查找纯函数：`findHits`（命中位置序列，重叠命中步进 1 逐一列出、大小写开关）/`nextHit`（循环导航，之前无则回绕到最后、之后无则回绕到首个），有单测；UI 为编辑器右上查找条（AgentWorkspace 内 EditorFindBar：Ctrl+F 唤起/Esc 关闭、第 n/共 m 计数、Enter/Shift+Enter 与按钮循环导航、命中 selection 定位滚动）
- **`api/rpc.ts`** - Web RPC 客户端 + WS 事件订阅：流式事件走全局共享 WS 连接（`subscribeStreamEvents`，多流并发不漏帧；旧的 `subscribeEvent` 每订阅一条连接仅限低频事件使用）
- **`features/launch/`** - 启动页：继续上次工程（last_workspace + 书架统计）、点选式目录选择器（`browse_dir`/`quick_locations`，拒绝手输路径）、新建标准工程
- **`features/agent/`** - Agent 工作台（2026-11 重构，主流 Agent 布局，视觉规范：实体表面+SVG 图标，禁 emoji/玻璃拟态/胶囊按钮）：
  - `AgentWorkspace.tsx` - 三栏主体：会话侧栏 | 中央对话流 | Artifacts 文件面板；草稿 700ms 本地暂存、恢复确认、beforeunload 保护与专注模式；写入前校验磁盘基线，冲突时选择载入/覆盖；Ctrl/Cmd+S 保存并显示状态
  - `SessionSidebar.tsx` - 历史会话（`list/get/save_chat_session`，按工程过滤，标题自动取首条用户消息）
  - `Markdown.tsx` - 零依赖 Markdown 渲染器（围栏代码块/表格/列表/行内格式，有单测）
  - `StepCard.tsx` - 工具步骤卡（订阅 `ai_agent_step` WS 事件，Cline 式可折叠）
  - `SettingsDialog.tsx` - 模型 Provider 管理（Key 走 secrets 通道、测试连接、单选激活）；配置保存失败会保留草稿并阻止错误地切换激活 Provider，所有设置写入串行化
  - `FileTree.tsx` - 递归文件树（重命名/删除/新建，`fs_changed` 事件驱动刷新）
  - `ChaptersPanel.tsx` - 章节页签（字数/状态三态循环/拖拽排序/新建/导入直跳）
  - `LorePanel.tsx` - 设定页签（人物卡/关系图/情节线/设定集四合一，直读 novel.ts 解析 concept|outline 下的 Markdown）
  - `LoreGraph.tsx` - 人物关系图页签：人物为节点、人物卡「关系」字段文字投影为边（loreGraph.ts 纯函数），确定性力导向 SVG 布局（零依赖自写，孤节点也显示）；悬浮节点/连线显关系描述，点击节点打开人物卡
  - `ToolsDialog.tsx` - 工具中心（检索/任务队列/统计/导出/备份/一致性/铁律/导入切章八页签；检索=作品级全文搜索跨 stories/concept/outline；任务队列=AI 拆解目标或大纲导入→逐章连续生成正文；统计=汇总卡+30 天趋势+每日目标闭环；导出=整本 TXT/MD/资料册三式落盘 exports/（UI 在 ExportTab）；备份=工程快照报告落盘 exports/backups/（UI 在 BackupTab））
  - `ExportTab.tsx` - 导出页签：整本 TXT（前端组装去语法）/整本 Markdown（复用 `export_work` RPC）/资料册（人物/设定/情节线区块勾选合并），文件名带时间戳防覆盖，完成显示落盘路径
  - `BackupTab.tsx` - 备份页签：工程快照报告（零新依赖，非压缩包）——全工程文件清单（排除 exports/）逐文件字数/大小/SHA-256，分批采集不冻 UI，落盘 exports/backups/
  - `PlannerTab.tsx` - 任务队列页签（Pi 无工具补全通道逐章生成 + 人物卡/前章结尾/文风指纹上下文 + lint 一级套路质检闸门不过即标待重试、连写遇拦截即停；手动添加任务/内联编辑细纲/批量重试/导出 Markdown 写作计划（`tasksToPlanMarkdown`）；`buildChapterPrompt`/`gateIssues` 纯函数有单测）
  - `StudioDialog.tsx` - 创作工坊（16 个 AI 快捷创作工具四分类；支持 initialText 预填——编辑器选中文本经浮动工具条直达润改；风格学习：范文提取六维文风指纹徽章可移除；多稿对照开关 2-4 稿不同视角选稿卡片；五个出口：复制 / 存为 studio/*.md / 存为章节（stories/chapter-XXXX.md 纳入章节管理）/ 插入编辑器 / 替换选区（编辑器有选区时出现，润改闭环）；Ctrl+K 有快捷入口）
  - `CommandPalette.tsx` - Ctrl+K 命令面板（模糊过滤/键盘导航）
  - `QuickOpen.tsx` - Ctrl/Cmd+P 快速打开：按章节标题/文件名/路径检索，最近打开优先、最多 80 条渲染、键盘循环选择与 IME 守护；复用工作台未保存保护
  - `FilePreview.tsx` - 目录与真实源行跳转，支持已打开文件重复定位；「编辑此处」在 textarea 选中命中原文，找不到旧词时只移动光标不误选
  - `MarkdownView.tsx` - 轻量只读渲染（真实源行和标题锚点，目录与预览共享解析结果，有单测）
  - `DiffView.tsx` - 文件变更历史 diff（覆盖写自动留快照；LCS 行级对比、±统计、上下文折叠、版本恢复）
- **`api/diff.ts`** - 零依赖行级 diff（LCS/collapseDiff，有单测）
- **`api/sessionExport.ts`** - 会话导出 Markdown 分享稿（工具步骤 details 折叠，有单测）
- **`components/Icon.tsx`** - 全应用统一 SVG 图标系统（lucide 线性风格 54 枚，`<Icon name size />`；界面图标禁止 emoji）
- **`workspace/Dialogs`** - 全局 Prompt/Confirm 对话框（唯一从旧工作台保留的组件）
- **`hooks/useChat.ts`** - Pi Agent 流式聊天：原生工具调用步骤、错误/取消处理、会话恢复与并发运行隔离；Provider 请求经本机 Rust 代理，API 密钥不发送到浏览器
- **`state/ProjectContext.tsx`** - workRoot/activePath/书架状态；`openDir` 自动登记 external_projects
- **`state/ThemeContext.tsx`** - dark/light 主题（`data-theme` 写入 documentElement，localStorage 持久）

### 后端 (`src-tauri/src/`)

- **`lib.rs`** - 共享库：桌面（Tauri）与 `iris-creatorium-server` 共用的服务层
- **`main.rs`** - Tauri 桌面壳入口：资源目录加载随包 `frontend/`、系统应用数据目录迁移旧设置、绑定本机 RPC/WS 后再显示窗口；开发态用 Vite devUrl，发行态启动本地 HTTP 服务后导航到实际绑定地址
- **`desktop.rs`** - 发布启动辅助：前端资源路径校验（不依赖当前工作目录）、仅补迁移旧配置且不覆盖现有设置/密钥/书架、不移动作品文件；含回归单测
- 模式判断使用 `tauri::is_dev()`，不能使用 `debug_assertions`（`tauri build --debug` 也是打包模式）。Windows 安装不强制切换盘符。
- **`bin/iris-creatorium-server.rs`** - 本地 Web 服务端入口：托管 webui 静态资源 + RPC + WS
- **`server/`** - HTTP/WS 服务：`rpc_dispatch.rs`（88 命令分发分支，157 个命令名含 16 组新旧别名；媒体工作台命令含 `load/save_creative_board`、`list/import/generate/refresh_creative_media`、`get/save_creative_media_settings`）、WS 升级与 cancel 指令；媒体字节走专用流式端点 `GET /api/creative-media/{id}`（Range/206）而非 JSON RPC
- **桌面启动回归** - `tests/desktop_startup.rs` 验证打包式前端目录、空闲端口启动、health/RPC/SPA/静态资源与资源缺失错误
- **`commands.rs`** - 命令实现（`*_impl` 共用函数供 Tauri/RPC 双通道调用）
- **`agent_system.rs`** - Pi 工具注册表、服务端工作区文件工具桥接和长期记忆存储；工具只接受 RPC 绑定的当前作品根目录
- **`skills/mod.rs`** - 写作技能：内置技能 + Novelist-Skills 子模块（`skills/` 目录，编译期内嵌 + 运行时目录覆盖）
- **`app_settings.rs`** - 应用设置和提供商配置
- **`secrets.rs`** - API 密钥存储：Windows DPAPI；当前 macOS/Linux 仅 Base64 编码本地文件，并非 keyring 或加密，不得宣称跨平台加密存储
- **`chat_history.rs`** - 聊天会话持久化

### 作品目录结构

每个小说作品使用固定结构：
```
<work>/
  concept/   # 设定、人物、关系等资料（.md）
  outline/   # 大纲与规划资料（.md）
  stories/   # 正文章节（.md）
  .novel/    # 状态、缓存、历史、索引
```

剧本使用 `scenes/` 的直属 Markdown 文件代替 `stories/`；`.novel/work.json` 保存 `kind: "screenplay"`，`.novel/.settings/scene-order.json` 保存编排。无类型字段的旧作品按小说处理。场次标题写在文件首行，稳定文件名用于后续分镜关联。路线见 `docs/creative-workflow.md`。

### 应用数据位置

- 桌面端根目录：系统用户应用数据目录；server 可用 `IRIS_CREATION_DATA_DIR` 覆盖
- 设置： `<app-data>/config/settings.json`
- 写作助手： `<app-data>/data/agents.json`
- 聊天历史： `<app-data>/data/chat_history.json`
- 书架状态： `<app-data>/state/last_workspace.json`, `<app-data>/state/external_projects.json`
- API 密钥： `<app-data>/secrets/secrets.json`

## 关键技术细节

### AI 工作流模式

1. **审阅优先**（默认）：AI 生成审阅建议，用户逐条接受/拒绝
2. **自动应用**：AI 修改直接应用到内容

### 记忆索引系统

位于 `.novel/state/`：
- `character-state-index.md` - 人物状态追踪
- `foreshadow-index.md` - 伏笔/线索索引

每个索引支持：
- 自动生成（`source: auto`）
- 手动修订（`source: manual`）
- 锁定保护（`locked: true`）

### 代理系统

- Web UI 中的 Pi Agent 负责 AI 对话与原生工具调用循环；Rust 后端保留工作区工具授权与执行：
- 工具注册表用于文件操作（`fs_read_text`、`fs_write_text`、`fs_list_dir` 等）
- 每次 Pi 工具调用由本机 RPC 绑定至当前作品根目录，前端直接渲染调用步骤；Provider 流量通过本机 HTTP 代理，密钥只由 Rust 服务读取
- **工程上下文注入**：`bookshelf::render_work_context` 每轮对话自动把作品名/简介/章节统计/两层目录树注入 system prompt（`<work-context>` 块）
- 小说与剧本有独立服务端工具白名单；剧本只提供场次列举和 `scenes/`、`concept/`、`outline/` 参考资料读取工具
- 写作技能通过 composer 技能下拉选用，作为 Pi 对话的 system prompt 扩展（与 work-context 合流）
- 记忆存储用于长期上下文（`memory_search`/`memory_upsert`）

### 技能库（Novelist-Skills 子模块）

`skills/` 是 git submodule（https://github.com/KurohaneKaoruko/Novelist-Skills.git ），提供场景写作、正文铁律、剧情规划、连续性维护、风格库（热血/轻小说/悬疑/言情/科幻/仙侠）等 SKILL.md 技能：

- 加载优先级：`IRIS_CREATION_SKILLS_DIR` 环境变量 > 可执行文件旁 `skills/` > 编译期内嵌（build.rs 生成 `skills_data.rs`）
- 克隆后需 `git submodule update --init --recursive`
- 每个技能是 `<skills>/<id>/SKILL.md`，YAML frontmatter（name/description）+ 正文（prompt）

### 前后端通信

Web 前端与后端通过 **HTTP RPC + WebSocket** 通信（见下方「新版 Web UI」）；桌面壳另保留 Tauri invoke 通道。

### Web UI（`webui/`）

`webui/` 是唯一 Web 前端（React 18 + Vite + TS strict），由 `iris-creatorium-server` 托管静态资源并暴露 RPC/WS：

```bash
cd webui
pnpm exec vite build      # 构建到 webui/dist（生产由 iris-creatorium-server 托管）
npx tsc -b tsconfig.json --noEmit   # 类型检查
pnpm exec vite            # dev 服务器端口 1421，/api /ws 代理到 8765
```

- 运行方式：`./src-tauri/target/debug/iris-creatorium-server --port 8765 --static-dir webui/dist --data-dir <data>`（Rust 改动后需 `CARGO_HTTP_PROXY='' cargo build --bin iris-creatorium-server` 并重启）
- Tauri 桌面发布版把 `webui/dist/` 映射到资源目录 `frontend/`，服务从 Tauri resource_dir 读取；所有相对路径不依赖启动 CWD。桌面用户数据使用 OS 应用数据目录；桌面启动回归为 `cargo test --manifest-path src-tauri/Cargo.toml --test desktop_startup`
- RPC：`POST /api/rpc/{cmd}` 返回 `{ok}|{err}`，全部命令绑定在 `webui/src/api/backend.ts`（新增命令改 `src-tauri/src/server/rpc_dispatch.rs` 后在此扩展）
- `export_work`：合并 stories/ 全章导出 md/txt（剥 frontmatter 与首个标题防重复，元数据 title 优先）
- `delete_chat_session`：保留式删除（四通道：service/Tauri/dispatch/backend.ts）
- 前端错误中文化：`useChat.ts` 的 `localizeError`（11 类映射，未命中透传）
- WS：帧格式 `{"event","payload"}`，事件 `ai_stream_start/token/done/status`、`ai_agent_step`（工具步骤）、`ai_perf`（性能）、`ai_error`（后端发 ai_error 后**不一定**跟 done，前端必须自行终止流）、`fs_changed`；取消流发 `{"type":"cancel","streamId"}`
- useChat 竞态教训：事件订阅必须在组件挂载时建立一次（ref 过滤 streamId），**不能**按 streamId 动态挂订阅——RPC 先于订阅到达会丢事件
- 作品内数据（人物卡/情节线/章节元数据/记忆索引/写作历史）在 `webui/src/api/novel.ts`，直读直写 Markdown/JSON，与旧桌面端格式双向兼容
- vite **不要**手动分包（manualChunks 会破坏 Prism 全局初始化契约，导致白屏）
- 视觉规范教训：emoji 图标+玻璃拟态+999px 胶囊是「廉价感」三大来源（2026-11 用户否决）；设计令牌用 global.css 的 --radius-sm/radius/lg/xl 四档圆角与 --bg-primary/secondary/tertiary/elev 四级实体表面；弹层遮罩一律 var(--overlay) 不写死 rgba（浅色主题会发黑）
- 测试：`pnpm exec vitest run`（include `src/**/*.test.ts(x)`；`.gitignore` 白名单已放开 `.test.tsx`）

### 候选版发布与验收

- `scripts/version.mjs` 统一校验/设置根 package、webui package、Tauri config、Cargo.toml 与 Cargo.lock 的本项目版本；标签必须一致。
- `scripts/release.test.mjs` 为 Node 原生测试，验证版本同步、安装包集、HTTP/JSON 错误、已有 Release 不覆盖与上传哈希闸门。
- `scripts/smoke-test.mjs` 启动真实服务并隔离临时数据，用本机模拟 Provider 验证保存、冲突、历史恢复、导出、流式/停止/错误和重启；不能冒充真实模型或安装器验收。
- GitHub 发布先做测试和跨平台打包，再由 `scripts/publish-release.mjs` 创建草稿、核对五类安装包及 SHA256SUMS；服务端大小/哈希通过后公开，预发布不设 Latest。不删除既有 Release；失败草稿需人工检查。
- Linux 候选版本的 RPM 不允许 SemVer `-rc` 在 RPM Version 字段；`scripts/build-linux-bundles.mjs` 先构建 rc 版 DEB/AppImage，再独立生成基础版本 + `0.<prerelease>` Release 字段的 RPM。Windows/macOS 与 DEB/AppImage 仍使用完整 SemVer 候选版本。
- “备份”页仅是文件校验清单，不包含正文副本；完整备份/恢复必须另行复制作品目录，不得误报备份完成。
- 人工平台验收清单在 `docs/acceptance-v0.1.1-rc.5.md`；构建成功不等于真机验收成功。

## 代码约定

- React 组件使用 `.tsx` 扩展名
- 服务是模块文件导出的单例实例
- Tauri 命令使用域前缀（如 `set_workspace`、`get_app_settings`）
- 设置变更应通过设置服务进行，不直接操作文件
- AI 响应为流式；通过 `chat_cancel_stream` 处理取消
