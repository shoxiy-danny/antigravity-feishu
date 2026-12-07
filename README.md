<p align="center">
  <img src="assets/hero.jpg" width="100%" alt="antigravity-feishu — One VPS. Your Feishu. A 24/7 Personal Agent powered by Google Antigravity CLI">
</p>

<h1 align="center">antigravity-feishu</h1>
<p align="center"><strong>一台 VPS + 你的飞书，立享 7×24 私人 Agent——Google Antigravity CLI 原生驱动</strong></p>
<p align="center"><em>One VPS. Your Feishu / Lark. An always-on Personal Agent over official ACP stdio — zero token scraping, zero Docker bloat, 1 runtime dependency.</em></p>

<p align="center">
  <img src="https://img.shields.io/badge/Personal_Agent-1_VPS_%2B_Feishu-0ea5e9" alt="Personal Agent">
  <img src="https://img.shields.io/badge/protocol-Official_ACP_stdio-3370ff" alt="ACP stdio">
  <img src="https://img.shields.io/badge/UI-Feishu_%2F_Lark_Card_2.0-1ea653" alt="Feishu Card 2.0">
  <img src="https://img.shields.io/badge/deps-1_runtime_dep-0f172a" alt="1 runtime dep">
  <img src="https://img.shields.io/badge/runtime-Node_20%2B_ESM-339933" alt="Node 20+">
  <img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT">
</p>

<p align="center">
  <a href="#中文">中文</a> ·
  <a href="#why">对比</a> ·
  <a href="#highlights">12 大核心卖点</a> ·
  <a href="#quickstart">5 分钟上手</a> ·
  <a href="#compliance">合规与安全</a> ·
  <a href="#english">English</a>
</p>

---

<a id="中文"></a>
# 中文

> **一台普通 VPS（或 Mac mini）+ 你的飞书 + Google AI Pro 订阅 = 属于你自己的 7×24 Personal Agent。**

最近各种自托管 **Personal Agent**（像常驻在聊天软件里、能替你跑代码、查资料、管文件、发报告、做完主动叫你的私人 AI 同事）特别火——但真正上手通常会撞上三堵墙：

1. **账单与框架太重**：要么按 Token 付费一月烧掉几百刀 API 账单，要么得伺候一整套 Docker / 数据库 / 自拼 Agent Loop，跑起来笨重且能力不如官方旗舰 CLI。
2. **账号与安全裸奔**：不少第三方桥靠抓 OAuth Token 做反代踩条款红线，或者直接 `--dangerously-skip-permissions` 全放行，AI 一条失控的 `rm -rf` 就能清空工作区。
3. **手机聊感割裂**：一团纯文本刷屏、工具过程卡死在「思考中…」、看不到双池配额余量、任务跑一半想补一句话只能干等或强杀。

**`antigravity-feishu`** 用最克制的架构解决全部痛点：在你的 VPS 上直接拉起未经修改的官方 **Google Antigravity CLI（`agy acp --stdio`）**——不用写一行 Agent 循环，直接继承旗舰 **Gemini 4 + Claude 5.5**、原生 Skills / Rules / MCP 与视觉能力；**不开公网端口、不碰 OAuth 令牌、纯 Node ESM 零编译（运行时仅 1 个飞书 SDK 依赖）**，把进度折叠、双池额度、跑中插话、提问卡、高危审批、多 Bot 分身和出站发文件全部做进飞书 Schema 2.0 卡片。

<p align="center">
  <img src="assets/cards.png" width="100%" alt="Feishu Schema 2.0 Cards: Progress & Done Quota HUD, ACP Interactive Ask Card, Recursive Shell Guard Card, Dual-Pool Usage & Model Picker">
</p>

<a id="why"></a>
## 为什么选这套桥

| 维度 | 常见反代 / 通用 IM 桥 | `antigravity-feishu` |
|---|---|---|
| **协议与账号合规** | 抽取 OAuth Token 转发或改造运行时，存在封号风险 | **官方 `agy acp --stdio` 第三方 UI 包装**，不碰令牌、不做模型代理，落在 2026-12-01 条款明确许可内 |
| **高危命令风控** | `--dangerously-skip-permissions` 全自动放行，无护栏 | **递归拆引号的 `guard.js` 守卫** + 飞书橙头审批卡（透出 ACP `autoReview` 升级原因，打字不算批准）+ 10 分钟超时自动拒绝 |
| **进度与正文体验** | 纯文字刷屏、过程与结果混在一起，或工具状态重复刷行 | **Schema 2.0 折叠进度卡与正文彻底分离**，修复 ACP 同 `toolCallId` 四连推与非零退出码不标红硬坑 |
| **订阅配额感知** | 盲用，撞 429 才知道没额度 | **绿头 Done 卡 0ms 直出 `5h / 周` 剩余比例** + 后台静默回填 + 低额跨池提醒 + `/usage` 进度条面板 |
| **跑中补充需求** | 只能干等当前轮结束，或 `/stop` 强杀重来 | **ACP 原生跑中插话（Steering）**：不打断在途工具，旧进度卡定格迁出，新步骤接在插话下方 |
| **交互提问体验** | 另造重复 MCP 提问工具，或卡片截断选项、选完消失 | **原生接住 ACP `elicitation/create`**，背景正文自动内嵌、左右分栏不截断、多选原生表单、收卡完整留痕 |
| **模型与强度切换** | 手打长模型 ID，设错强度档位直接报错 | `/model` 宽版分组单列全宽直切（超 12 个自动折叠）+ **切模型/会话统一继承思考强度并自动匹配最相近档位** + `/opus <任务>` **单轮临切自动回切** |
| **出站发文件与提醒** | 在回复正文里夹正则魔法标签，易污染输出 | **内置回环 HTTP MCP**（随机端口 + Bearer 令牌）原生暴露 `send_file` / `rename_session` / `buzz_user` |
| **多身份并行** | 一个进程只能绑 1 个 Bot | **单进程 + 单 `agy` 托管 1–4 个独立飞书 Bot**（3 并发实测 ~267MB），`appId::chatId` 全隔离防抢占 |
| **部署与依赖体积** | TypeScript 编译链 + 多层网关 / 容器依赖 | **纯 Node ESM 零编译，仅 1 个运行时依赖**，一台普通 VPS 5 分钟跑起 7×24 私人 Agent（附 Linux systemd / macOS launchd 一键安装） |

---

<a id="highlights"></a>
## 12 大核心卖点

### 一、合规底座与极净 2.0 交互

#### 1. 官方 ACP 原生合规，三不红线
桥只拉起你本机官方安装的 `agy acp --stdio` 子进程，通过本地 stdio 交换 JSON-RPC 2.0。认证、Agent 循环、内置工具和系统提示词全部留在官方运行时里——**不读取/转发 OAuth Token、不做 OpenAI/Anthropic 兼容接口、不做多用户账号池**，也不篡改系统提示词。

#### 2. 折叠进度卡 × 极净正文彻底分离（Schema 2.0）
- **过程收进灰色折叠面板**：Thinking 和每一次工具调用实时聚成一行，行首蓝/绿/红三色圆点标明「进行中 / 完成 / 失败」，标题实时刷新为 `[g4n·xhg 14%] Bash...(3)` → 完成后定格 `Done (3)`。内置 300ms 防抖与飞书限流 `230429` 自动退避。
- **绕过两处 ACP 实测硬坑**：`agy acp` 会对同一 `toolCallId` 连续推送 4 次状态，桥按 ID 原地去重不刷屏；`run_command` 即使退出码非零也会返回 `status: "completed"`，桥额外解析 `rawOutput.exit_code` 与错误输出精准标红。
- **正文独立成卡、原生 2.0 表格**：每步正文发无抬头极净 2.0 卡片（自动将 Markdown 表格转为飞书原生 2.0 `table`、合并紧凑列表），一旦出现过程正文立刻将旧进度卡定格并另起新进度卡在下方；2.0 卡片偶发拒收时自动降级纯 Markdown 重发，绝不丢回复。

#### 3. 绿头 Done 卡零延迟双池配额 HUD + `/usage` 面板
`agy usage --json` 单次 RPC 约 4.6 秒，如果每轮结束现场查会白白拖慢回复。本桥采用**零延迟缓存 + 后台单飞回填**架构：
- 启动时后台预热一次配额缓存；每轮收尾 **0ms** 读缓存直出绿头标题 `Done · g4n · 5h-92% wk-88%`。
- 按当前实际运行的模型（含单轮 `/opus` 临时切模型）自动匹配 **Gemini** 或 **Claude / GPT** 配额池。
- 发卡后后台单飞刷新一次真实配额，**仅在数字变化时原地静默更新绿头标题**；若当前池剩余低于阈值，自动发橙卡提示切换另一组有余额的模型。
- 随时发 `/usage` 查看双池原生进度条与本机时区恢复时间，以及当前上下文窗口占用与上一轮 Token 明细。

#### 4. 跑中原生插话（ACP Mid-Turn Steering）
任务跑到一半突然想起漏说了一个条件，或者想顺手贴两张截图？不用等、不用 `/stop`：
- 运行中直接发文字、引用回复或附件（连发多图自动走 1.5s 短窗聚合），桥直接往同一 `sessionId` 发 ACP 并发 `session/prompt`，**在途工具不被打断**。
- 旧进度卡原地迁出定格，插话后的新工具步骤自动在你的插话下方另开进度卡；多条连续插话按代际交棒，等到最后一条收口才打绿头 Done 卡。
- 单轮临时切模型（`/opus ...`）、独立斜杠命令（`/compact`）、审批/提问卡挂起或并发槽满时自动退回排队，边界干净不乱套。

<p align="center">
  <img src="assets/steering-flow.png" width="100%" alt="Mid-Turn Steering and 24/7 Personal Agent Workflow: /opus single-turn override, outbound send_file PDF delivery, and in-app buzz alert">
</p>

---

### 二、模型操控、原生提问与安全守卫

#### 5. 单轮临时切强模型，跑完自动切回（`/<别名> 任务`）
平时挂 `Gemini 4 Neon` 日常开发省额度，碰到关键方案评审或复杂并发排查，直接发一句：
```text
/opus 帮我审查这段锁机制有没有竞态风险
```
桥会自动在本轮切到 `Claude Opus 5.5` 最高思考档执行（支持附带图片/文件），跑完立刻恢复回你原来的模型与思考强度；如果你在中途手动点 `/model` 切过模型，则尊重你的新选择不会回盖。支持 `/g4n` `/g4c` `/g4h` `/orch-n` `/orch-c` `/orch-a` `/opus` `/sonnet`。

#### 6. 宽版分组 `/model` + 智能继承与近档匹配 `/effort`
- 发 `/model` 弹出宽版按系列分组卡片（Gemini / Orchestrator / Claude / GPT / 其他，兼容 ACP 原生分组 options），单列全宽按钮完整展示模型名与可用 `/alias` 不截断；模型 ≤12 直接展开一键切，>12 自动转为折叠面板仅展开当前组，选完通过回调返回值**原地折叠成结论卡**，绝不在聊天窗堆一排废卡。
- 解决 ACP 协议隐藏坑：`thought_level` 的 4 个选项虽是全局列表，但 Carbon / Claude 封顶 `high`（设 `xhigh` 直接报错），Orchestrator 完全不分档。桥按 `models.availableModels` 精确后缀反推当前模型真实可选档位，`/effort` 只展示真正能用的按钮。
- `/model`、`/clear`、`/resume` 与重启/空闲恢复均会统一沿用切换前的模型与思考强度（切经不分档 Orchestrator 也会记住 `lastEffort`），目标模型不支持原档位时自动切到最相近的合法档位（同距取较低档，不意外升档）并在结果卡写明原因。

#### 7. ACP 原生 2.0 交互提问卡（`elicitation/create`）
不另造重复 MCP 提问工具，直接在 ACP `initialize` 声明 `elicitation: { form: {} }` 接住 `agy` 内置 `ask_question`：
- **背景上下文自动内嵌**：模型在提问前刚输出的分析文字自动塞进第 1 题顶部「背景说明」（≤600 字浅灰块、601–2500 字默认展开折叠面板、>2500 字串行先发独立正文卡防乱序）。
- **宽卡不截断、多选真表单**：单选采用左完整不截断 Markdown（自动识别推荐标签与标题/说明分层）+ 右「选择」按钮；多选走飞书原生 `checker` 勾选表单。
- **多种作答 + 收卡留痕**：支持点选、卡内自定义输入、聊天框直接打字回复、取消按钮与等待 2 分钟自动 `buzz`；作答完成后定格为绿/灰结果卡，**完整保留所有原选项**（已选实心绿点加粗、未选灰字可随时回看）。

#### 8. 递归拆引号的高危审批守卫（`guard.js`）
不同于无脑全放行的桥，本桥在 `session/request_permission` 上挂了经过 28 项专项测试的纯字符串判定守卫：
- 放行正常读写、单测、`rm -rf node_modules/dist/.cache` 等一次性构建产物，不打扰节奏。
- 精准拦截未点名或大范围 `rm`、删家目录受保护资产（`~/Projects`、`~/.ssh`、`~/.gemini`、`.git`）、`find -delete`、`git reset --hard` / `push --force` / `clean -fd`、磁盘擦除与 `DROP DATABASE`。
- **防嵌套绕过**：对 `bash -c 'rm -rf ~'`、`sh -c "..."` 等 shell 载荷递归跑完整规则，引号里藏高危命令一样精准抓出；同时识别有界 `xargs rm` 避免误报。
- 命中后弹出橙头审批卡（打字回复「同意」不会放行，必须点按钮），若 `agy` 1.5.25+ 在请求中附带 ACP `autoReview` 元数据还会记录日志并在卡头透出「AGY 升级」原因，支持 2 分钟等待加急与 10 分钟超时自动拒绝并同步标红进度行。

---

### 三、多 Bot、双向多媒体与生产级常驻

#### 9. 单进程多 Bot 全链路隔离
同一份 Node 桥 + 同一个 `agy acp` 子进程（实测基座 ~175MB，3 并发仅 ~267MB）可同时挂 1–4 个独立飞书应用，在 `.env` 里加 `FEISHU_APP_ID_2` / `FEISHU_APP_SECRET_2` 即可：
- 每个 `(appId, chatId)` 组合键独立映射会话、进度卡、排队器、提问卡、附件目录与出站 MCP。
- `/resume` 列出本地历史会话（每页 8 条原地翻页），自动标出每条会话的来源 Bot 与当前占用态，并硬拦截抢占其他窗口正在持有的会话。
- 未显式配置 `MAX_SESSIONS` 时，并发上限自动按 `max(3, bot数)` 放开。

#### 10. 内嵌回环出站 MCP 外设三件套
桥启动时在 `127.0.0.1` 随机端口起一个零依赖 Streamable HTTP MCP 服务（每次启动生成 256-bit 随机 Bearer 令牌，全局统一 URL，由桥按 ACP `sessionId` 精准路由防止多会话/多 Bot 串发），随 `session/new` / `session/load` 自动注入给 `agy`：
- **`send_file`**：图片（≤10MB）直发原生图片消息；报告/HTML/PDF/压缩包（≤25MB）发文件附件；音频带 `voice: true` 时自动经 `ffmpeg` 转 `.opus` 发语音消息，并可补发文字原文。
- **`rename_session`**：让 Agent 在定题或收尾时自己给飞书会话起短标题。
- **`buzz_user`**：长任务收尾或用户要求「跑完叫我」时触发飞书应用内横幅 + 铃声加急（同时内置 ≥5 分钟长任务自动加急）。

#### 11. 双向富媒体与引用消息全打通
- **入站视觉原生直通**：单图及飞书富文本（`post`）里夹带的图片，直接编码为 ACP `image` 块喂给模型原生视觉；富文本里的附带文件一并捞取不漏收。
- **入站文件智能处理**：≤512KB 的文本/代码文件自动内联进 Prompt 省一次读盘，超限或二进制文件落盘到按会话隔离的 `logs/inbox/` 并告知路径。
- **引用回复自动带上下文**：在飞书里直接「引用回复」任意历史文本或卡片消息，桥自动拉取原消息正文拼进当前轮（带本地发送缓存减少 API 调用）。
- **入站语音可选转写**：配置 `TRANSCRIBE_MCP_URL` 即可自动转写飞书 `.opus` 语音（本机回环直传路径，远程服务自动携带 `TRANSCRIBE_MCP_TOKEN` 先 `POST /files` 上传再转写）；未配置时平滑降级为传递本地 `.opus` 路径，不阻塞整轮。

#### 12. 生产级常驻、空闲自愈与带遗言自重启
- **三层单实例防护**：Linux `systemd --user`（`KillMode=control-group`，停服务或 `SIGKILL` 同步收走 `agy` 子进程）+ 应用层 `O_EXCL` PID 文件锁 + 启动时清理 `PPID=1` 孤儿 `agy acp --stdio`（不误伤手动开的 TUI）。
- **空闲回收 + 无感恢复**：空闲 30 分钟自动 `session/close` 释放内存，会话映射持久保存在 `logs/sessions.json`，下次发消息经 `session/load` 自动接回历史并还原模型与强度偏好。
- **带遗言自重启**：`bash scripts/restart-bridge.sh "重启后继续核查日志"` 先做全量 JS 语法预检，原子写入 10 分钟过期的续跑遗言，再经 `systemd-run --user` 在独立 cgroup 内重启，新进程拉起后发青色「agy 已重启」卡片并自动投递遗言继续干活。

---

## 架构一览

<p align="center">
  <img src="assets/architecture.png" width="100%" alt="Architecture: One VPS, One Process, Your 24/7 Personal Agent over WebSocket and Official ACP stdio">
</p>

---

<a id="quickstart"></a>
## 5 分钟上手

### 1. 前置准备
- **Node.js 20+**（推荐 22/24）
- **安装并登录 Antigravity CLI（`agy`）**：
  ```bash
  curl -fsSL https://antigravity.google/cli/install.sh | bash
  agy   # 按提示完成 Google OAuth 登录并确认顶部显示账号权益
  ```
  *(无头 VPS 建议在 `tmux` 里运行 `agy` 完成首次登录。)*
- **（可选）`ffmpeg`**：仅当你需要让 `agy` 通过 `send_file(voice=true)` 发送飞书语音消息时安装。

### 2. 配置飞书自建应用
在 [飞书开放平台](https://open.feishu.cn/app) 创建企业自建应用（国际版 Lark 在 [open.larksuite.com/app](https://open.larksuite.com/app) 并在 `.env` 设置 `FEISHU_DOMAIN=lark`）：
1. 开启 **机器人** 能力。
2. **【安全红线】可用范围务必限制为仅你本人**（切勿对全员开放）。
3. 开通权限：`im:message`、`im:message:send_as_bot`、`im:message.p2p_msg:readonly`、`im:chat`、`im:resource`（推荐加 `im:message:readonly`、`im:message.reactions:write_only`；加急提醒需 `im:message.urgent`）。
4. 事件订阅选 **使用长连接接收事件（WebSocket）**，添加 `im.message.receive_v1`。
5. 回调配置选 **使用长连接接收回调（WebSocket）**，添加 `card.action.trigger`。
6. **发布新版本**并审核通过。

完整核对清单与排障见 [docs/feishu-setup.md](docs/feishu-setup.md)。

### 3. 克隆、配置并启动

```bash
git clone https://github.com/shoxiy-danny/antigravity-feishu.git
cd antigravity-feishu
npm ci
cp .env.example .env
# 编辑 .env，填入 FEISHU_APP_ID 与 FEISHU_APP_SECRET（多 Bot 再填 _2 / _3）
npm start
```

看到日志输出 `[agy] initialize ok` 和 `[lark] WS 已启动` 后，在飞书单聊里发一句 `你好` 或 `/status` 即可开始使用。

### 4. 一键装成后台常驻服务（Linux / macOS）

```bash
npm run install:service
```

- **Linux**：自动生成并启用 `~/.config/systemd/user/antigravity-feishu.service`（无头服务器记得执行 `sudo loginctl enable-linger $USER` 让服务开机自启、退出 SSH 不掉线）。
- **macOS**：自动生成并加载 `~/Library/LaunchAgents/com.antigravity.feishu.plist`。

---

## 常用命令速查

| 命令 | 说明 |
|---|---|
| `/model` | 宽版按系列分组单列全宽切模型（>12 自动折叠），沿用原思考强度并自动匹配最相近档位 |
| `/effort` | 切换思考强度（只列当前模型真实支持的档位） |
| `/<别名> <任务>` | 单轮临时切强模型最高档执行，跑完自动切回原模型（如 `/opus 审方案`） |
| `/usage` | 查看 Gemini 与 Claude/GPT 双池 5h/周配额进度条 + 上下文占用 |
| `/resume` / `/sessions` | 列出本地历史会话（8 条/页翻页），标来源与占用态防双窗抢占 |
| `/clear` | 开启新会话（继承当前模型与思考强度） |
| `/status` | 瓦片卡查看会话、模型、并发、排队、空闲时长与主机水位 |
| `/stop` | 中断当前轮、拒绝待审批项并清空排队 |
| `/rename <名字>` | 修改当前会话标题 |
| `/help` | 查看桥内置命令与透传提示 |
| 其余 `/命令` | 原样透传给 `agy`（`/compact` `/plan` `/goal` `/bye` 及自定义 Skills） |

全部环境变量见 [docs/env.md](docs/env.md)，交互细节见 [docs/commands.md](docs/commands.md)。

---

<a id="compliance"></a>
## 合规边界与安全须知

### Antigravity 服务条款对应
依据 [Google Antigravity Additional Terms of Service](https://antigravity.google/terms)（2026-12-01 修订版），官方条款在禁止提取凭证、绕过运行时与多人共享池化之后，紧接着明确许可：

> *However, running the unmodified Antigravity harness through its supported interfaces—such as wrapping it with a third-party user interface (e.g., via agent client protocol), calling it as a tool or subagent from another harness, using the Antigravity CLI in headless mode, or configuring it through supported customization and extension mechanisms (such as custom agents, MCP servers, skills, rules, hooks, plugins, or supported prompt extensions)—is permitted.*

本项目严格遵守上述许可边界：仅驱动未修改的官方 `agy acp` 与正式子命令 `agy usage --json`，不读取 OAuth 令牌、不暴露裸模型 API、不支持账号池。

> **免责与边界提示**：请仅用于个人合法单账号自用，切勿二次改造为对外模型代理或共享池；第三方模型（Claude / GPT）在 ACP 下的可用策略请始终以 Google 官方最新条款为准。`agy` 启动时会自动检查更新二进制，偶发协议字段变化时请及时更新本桥。

### 安全提醒
- **权限边界在飞书**：`agy` 具备你本机当前用户的完整文件与命令执行能力。**务必在飞书开放平台把应用可用范围限定为你本人**，不要拉进不可信的外部群聊。
- **守卫是安全带，不是沙箱**：`src/guard.js` 用于拦截常见破坏性误操作（大范围删除、强制重置、删库），并非 OS 级隔离沙箱。若需要硬隔离，请在专用容器或低权限用户下运行。

---

<a id="english"></a>
# English

> **One VPS (or Mac mini) + Your Feishu / Lark + Google AI Pro = Your own 24/7 Personal Agent.**

Always-on self-hosted **Personal Agents** that live directly inside your chat app—running code, managing files, researching the web, delivering reports, and pinging you when long tasks finish—are everywhere right now. Most setups, however, force painful trade-offs: burning hundreds of dollars a month on raw API bills, maintaining heavy Docker/database stacks with DIY agent loops, scraping OAuth tokens into risky proxies, or running with `--dangerously-skip-permissions` and zero safety guardrails.

**`antigravity-feishu`** takes the cleanest path possible: wrap the unmodified official **`agy acp --stdio`** runtime over Google's documented Agent Client Protocol (ACP) on your own machine. Inherit flagship **Gemini 4 + Claude 5.5**, native skills, rules, vision, and MCP out of the box—no public port, no webhook, no build step, and **1 runtime dependency** (`@larksuiteoapi/node-sdk`).

### Key Highlights

1. **Compliant by Design (Official ACP stdio)** — Leaves auth, agent loop, built-in tools, and system prompt entirely inside Google's unmodified `agy` binary. Zero OAuth token access, zero OpenAI/Anthropic proxy, zero account pooling—aligned with the 2026-12-01 Antigravity Terms explicitly permitting third-party ACP UIs and headless CLI usage.
2. **Feishu Schema 2.0 Progress & Prose Separation** — Live Thinking and tool calls fold into a compact grey collapsible panel (blue/green/red status dots, 300ms debounce, `230429` rate-limit backoff) while prose renders as clean cards with native 2.0 tables and automatic plain-Markdown fallback. Fixes real ACP edge cases (4× duplicate `toolCallId` events and non-zero `run_command` exit codes still reporting `completed`).
3. **Zero-Latency Dual-Pool Quota HUD (`Done` Card + `/usage`)** — Pre-warms `agy usage --json` cache on boot so every final green `Done` card stamps `5h-XX% wk-YY%` in **0ms**, automatically matching the active model's pool (**Gemini** vs **Claude/GPT**), silently refreshing in the background and warning when a pool runs low.
4. **Native Mid-Turn Steering (ACP Interruption)** — Send follow-up text, quoted replies, or multi-image bursts (1.5s aggregation) while `agy` is mid-turn; steers the active turn directly without killing in-flight tools and migrates the previous progress card cleanly.
5. **Single-Turn Model Override (`/<alias> <task>`)** — Keep Gemini 4 Neon as your daily driver, then type `/opus review this lock implementation` to temporarily boost to Claude Opus 5.5 at its highest effort for one turn and automatically revert afterward.
6. **Grouped Wide `/model` + Smart Effort Inheritance** — Full-width grouped model picker (Gemini / Orchestrator / Claude / GPT, auto-collapsing non-active groups above 12 models, showing `/alias` inline) that collapses in place upon selection. Computes valid thinking levels per model from `models.availableModels` and inherits your preferred model & effort across `/model`, `/clear`, `/resume`, and restarts—automatically picking the nearest supported level when switching across models with different effort caps.
7. **Native ACP Interactive Ask Cards (`elicitation/create`)** — Handles `agy`'s built-in `ask_question` with wide Schema 2.0 cards: embeds preceding context cleanly at the top, full non-truncated option descriptions with right-aligned buttons, native multi-select checkboxes, custom form or direct-chat answers, and locked result cards preserving all original choices for review.
8. **Quote-Recursive High-Risk Approval Guard (`guard.js`)** — Allows routine reads/edits and disposable build artifacts while pausing dangerous `rm`, `find -delete`, destructive `git`, disk wipes, and DB drops on an orange approval card (typing "yes" does not approve). Recursively inspects nested shell payloads such as `bash -c 'rm -rf ~'` to stop quote-bypass tricks, logs ACP `autoReview` escalation metadata and surfaces escalation reasons directly on the approval card, with 2-minute buzz alerts and 10-minute auto-reject.
9. **Multi-Bot Single Process** — Host 1–4 independent Feishu/Lark apps on one bridge + one `agy acp` process (~267MB RSS at 3 concurrent turns), isolated per `appId::chatId` with paginated `/resume` and cross-bot hijack protection.
10. **Built-in Loopback Outbound MCP** — Zero public exposure: spawns a localhost random-port Streamable HTTP MCP server protected by a per-boot random Bearer token, injecting `send_file` (images ≤10MB, files ≤25MB, `ffmpeg` opus voice notes), `rename_session`, and `buzz_user` directly into `agy`.
11. **Full Inbound Media & Reply Context** — Feeds images (including inline rich-text `post` images) directly into ACP native vision, inlines text files ≤512KB, resolves Feishu quoted messages into prompt context, and supports optional local or remote HTTP MCP voice transcription (`TRANSCRIBE_MCP_URL`).
12. **Daemon-Ready & Self-Restart with Continue Prompt** — Three-layer single-instance safety (`systemd` `KillMode=control-group` + `O_EXCL` PID lock + orphan cleanup), 30-minute idle session eviction with `session/load` resume, detached self-restart (`scripts/restart-bridge.sh "next step"`), and a one-command Linux/macOS service installer (`npm run install:service`).

### Quick Start

```bash
# 1. Install & sign in to Antigravity CLI
curl -fsSL https://antigravity.google/cli/install.sh | bash
agy

# 2. Clone & install (Node 20+, 1 runtime dependency)
git clone https://github.com/shoxiy-danny/antigravity-feishu.git
cd antigravity-feishu
npm ci
cp .env.example .env
# Fill FEISHU_APP_ID & FEISHU_APP_SECRET (set FEISHU_DOMAIN=lark for international Lark)
# IMPORTANT: Restrict app availability to YOURSELF ONLY in Feishu / Lark Open Platform.

# 3. Run or install as background daemon (Linux systemd / macOS LaunchAgent)
npm start
# or:
npm run install:service
```

### Documentation

| Document | Contents |
|---|---|
| [docs/feishu-setup.md](docs/feishu-setup.md) | Step-by-step Feishu / Lark app scopes, WebSocket events, card callbacks, and troubleshooting |
| [docs/env.md](docs/env.md) | Complete environment variables table with defaults and tuning options |
| [docs/commands.md](docs/commands.md) | Slash commands, mid-turn steering, and outbound MCP tool reference |
| [examples/GEMINI.md](examples/GEMINI.md) | Clean starter global rules for `~/.gemini/GEMINI.md` |

### License

[MIT](LICENSE) — Issues and PRs welcome.
