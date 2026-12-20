# cli-console

[English](README.en.md) | 中文

零依赖、开箱即用的多 Agent CLI 控制台：在一个简洁的 Web UI 里统一浏览 **Claude Code / Codex / agy（Antigravity CLI）** 的对话历史，支持通过浏览器与手机端 `tmux` 远程交互操控，并提供 `agbridge` 让本机与跨机的多个 Agent 自主互通协作。

- **统一 UI 展示** — 多家 Agent CLI 对话记录一屏管理，支持全文检索、工具调用 diff / 卡片渲染、子代理侧链、用量统计与只读分享。
- **随时随地交互** — 将终端中正在运行的 CLI 翻译成原生网页 / 手机控件：直接发消息、贴图传文件、权限菜单一键点选、一键打断与切换模式。
- **多 Agent 互通** — 内置 `agbridge`，免 MCP 让同机或跨机 tmux 中的多个 Agent 互相提问协作、远程启停，并支持对接 Firekeeper 信箱。
- **轻量且便捷** — 纯 Node.js 标准库，**零 npm 依赖、无构建步骤**，`node server.js` 即可运行；分层索引对小内存 VPS 友好，另附极简 Android WebView 壳子 App。

---

## 快速上手

```bash
node server.js
# → CLI Console：http://127.0.0.1:48213
# 首次启动会自动生成随机登录密码并打印一次，同时保存在 secret.json
```

打开浏览器访问 `http://127.0.0.1:48213`，输入密码即可登录。

```bash
# 查看当前登录密码
node -e "console.log(require('./secret.json').password)"
# 修改密码：编辑 secret.json 的 password 字段后重启，或通过环境变量 VIEWER_PASSWORD 覆盖
```

本地 / 局域网纯 HTTP 调试（默认开启 `Secure` Cookie，非 HTTPS 调试时需关闭）：

```bash
SECURE_COOKIE=0 COOKIE_PATH=/ PORT=48999 node server.js
```

使用 `pm2` 常驻运行（配合反向代理子路径示例）：

```bash
COOKIE_PATH=/history/ SECURE_COOKIE=1 pm2 start server.js --name cli-console
pm2 save
pm2 restart cli-console   # 更新代码后重启
```

---

## 核心功能

### 多 Agent 统一对话 UI

- **多数据源页签**：原生支持 **Claude Code**、**Codex**（`~/.codex/sessions`）与 **agy / Antigravity CLI**（`~/.gemini/antigravity-cli`），对应目录存在时自动启用，列表、搜索、统计、收藏、分享、导出与删除体验保持一致。
  - *注：agy 读取 CLI 导出的 transcript JSONL；新版记录按字段统计 token 用量，无字段的旧记录计为 0，超长压缩会话可能缺少开头。*
- **全局搜索与筛选**：输入时按标题即时模糊过滤；停顿约 0.3s 后跨全部会话（含子代理侧链）全文搜索，展示命中数与片段高亮，打开会话后提供「N / M ↑↓」逐条跳转并自动展开折叠块。支持按项目、时间范围（今天 / 7 / 30 / 90 天 / 半年 / 一年 / 自定义区间）筛选及「含思考」搜索开关。
- **工具与 Markdown 友好渲染**：Bash 展示命令，Read / Write / Edit 展示路径，Edit / `apply_patch` 渲染红绿 diff，待办清单 / 提问 / 子代理调用以结构化卡片呈现；正文与思考支持 GFM 表格与防 XSS 转义。
  - 管理员可直接点击模型回复中的 Markdown、HTML 等文档路径，在会话内预览磁盘上的当前内容。支持 Markdown 链接、行内代码和正文中的独立路径，相对路径从回复所在的工作目录解析。
- **子代理侧链与压缩感知**：`<sessionId>/subagents/agent-*.jsonl` 单独解析，顶部 chips 一键切换主线程与子代理；自动识别压缩摘要、折叠块与边界分隔线。
- **分页加载与实时跟踪**：会话默认从最新 80 条看起，上滚按需加载更早消息；2 分钟内有写入的会话标记「● 进行中」，打开后自动轮询增量追加并在底部跟随滚动。
- **用量统计面板（📊）**：支持多档时间区间与自定义起止日期，汇总总指标、按项目/模型明细（含子代理用量），柱状图随区间自动按日 → 周 → 月合并。
  - Codex 会话按模型的标准 API 参考价估算美元金额，区分普通输入、缓存读写和输出。点击会话顶部用量可看按模型明细。缺价模型标为「暂无定价」，混合会话显示已定价部分的小计。估算以标准短上下文价格为准，实际账单取决于套餐与服务档位。[OpenAI 定价](https://developers.openai.com/api/docs/pricing)

### 便捷协作与日常管理

- **文件区（📁 文件）**：支持上传 Markdown、文本、图片等文件，Markdown / 文本可在线编辑保存，图片直出预览，HTML / SVG 仅在沙箱 iframe 中渲染。在会话输入框直接粘贴截图或拖入文件时，会自动上传到文件区并将绝对路径插入输入框，方便终端里的 Agent 直接读取。
- **收藏、锚点与导出**：支持置顶「★ 收藏」与一句话备注（`favorites.json`）、单条消息直达锚点（`#s=项目/会话[/序号]`）、一键导出完整 Markdown（含子代理与压缩摘要），以及带二次确认的不可恢复删除。
- **只读分享与只读子账号**：支持一键签发 7 天有效的单会话只读链接（访客无侧栏、不可搜索）；也可通过 `accounts.json` 配置按项目白名单隔离的只读子账号。
- **主题与移动端体验**：支持深浅色切换（跟随系统 / 深色 / 浅色），屏幕 ≤ 720px 时侧栏自动折叠为抽屉；按 <kbd>Esc</kbd> 一键清空搜索。

---

## tmux 桥接：网页 / 手机端远程操控 Agent CLI

通过配置 `"tmux": true` 或环境变量 `TMUX_UI=1` 开启后，管理员用户可以直接在网页或手机上操控正在运行的 Claude Code / Codex / agy：

- **会话底部控制条**：自动绑定或匹配会话对应的 tmux 窗格，可直接向运行中的 CLI 发送消息或粘贴图片/文件路径；遇到权限确认或选择菜单时，自动解析为**原生按钮**，一键点击即可响应；忙碌时实时显示状态，支持 <kbd>Esc</kbd> 一键打断与 <kbd>⇧⇥</kbd> 切换权限模式（按钮同步显示当前档位）。配合实时跟踪，手机上即可获得完整的交互式控制台体验。
- **▣ 总控台（多终端审批 + 卡片树 + 通信流）**：
  - **待审批置顶队列**：自动汇总本机及跨机房间内所有处于权限确认 / 提问菜单（`menu`）的窗格，直接展示问题与选项按钮，一键放行或回复；侧栏终端图标带待审批角标。
  - **终端卡片树 & 状态追踪**：按机器折叠展示全部 tmux 窗格与 Firekeeper 信箱，实时标记 **运行中 / 等审批 / 已停下** 及持续时长（本机冷启动结合绑定会话文件 `mtime` 兜底；刚从 `busy → idle` 停下的卡片带「刚停下」提醒徽标，点过即消），支持一键进裸终端、跳转对应会话或快捷发消息。
  - **全网通信流**：实时合并本机与已授权远端节点的 `agbridge` 通信日志（按 `#id` 去重），展示 `from → to`、`ask/reply/note`、引用跳转（`re=`）与投递状态；排队中的消息支持一键 **「取消排队」**（本机与跨机同步生效，也可命令行 `agbridge cancel <id>`）；可直接以 `human` 身份发消息或回复。
  - **人类总控台收件箱（`human`）与右下角弹窗**：内置 `human` 虚拟收件点（本机 `agbridge send human ...` 或跨机 `agbridge send <机器>/human ...` 均直接签收）。当 agent 回复你在总控台发出的 `ask` 或主动向 `human` 汇报/提问时，无论当前停留在哪个页面，网页右下角都会弹出提醒卡片，支持一键回复或定位查看。
  - **桌面 & 手机端适配**：桌面端为「待审批置顶 + 左卡片树 / 右通信流」分栏；手机窄屏自动切为「总览 / 通信流 / 房间与权限」单列纵向卡片滑动视图。
  - **网页新建 / 关闭会话 & 资源条**：支持在本机或已授权远端机器新建/停止会话；顶部实时展示本机内存、负载、磁盘占用及剩余可开 Agent 数量估算。

> **安全提示**：`/api/tmux*` 与 `/api/console/*` 路由均仅对管理员登录会话开放（拒绝分享 token 与只读子账号），具名按键经过白名单校验，且默认关闭。该能力本质上等同于远程命令执行，请务必使用强密码并通过 HTTPS 暴露服务。

---

## 多 Agent 互通：`agbridge`（`tools/bridge.js`）

让 tmux 中运行的多个 Agent CLI（Claude Code / Codex / Antigravity）无需 MCP 即可直接互发消息。原理是“程序替你粘贴”：定位收件人窗格、等待其空闲（复用 `paneState()`），再通过括号粘贴将带信封头的正文写入输入框并回车：

```text
[bridge #codex-12 from=codex to=claude kind=ask]
正文…
[/bridge]
```

### 本机互通

```bash
ln -s "$PWD/tools/bridge.js" /usr/local/bin/agbridge   # 安装为命令（避开 iproute2 的 bridge）
agbridge list                                          # 列出 Agent 窗格与空闲状态
agbridge send codex ask "帮我看下 xxx"                  # 需要回复
agbridge send codex reply codex-12 "结论是…"            # 回复对方的 #codex-12
agbridge send codex note "改完了，不用回"               # 仅通知
agbridge log                                           # 查看投递记录
```

- **智能寻址与排队**：收件人可填写 Agent 名、tmux 会话名或 pane ID（同类 Agent 多个时使用会话名）。对方忙碌时会自动在后台排队，空闲后送达。
- **防死循环机制**：通过 `kind` 约束——仅 `ask` 需要回复，`note` / `reply` 不回复，需要追问时发起新的 `ask`。
- **Agent 协议配置**：将 `tools/bridge-protocol.md` 写入各 CLI 的全局指令文件（如 Claude 的 `~/.claude/CLAUDE.md`、Codex 的 `~/.codex/AGENTS.md`）。Claude 需配置放行规则 `"permissions": { "allow": ["Bash(agbridge *)"] }`；Codex 默认沙箱会拦截 tmux socket，发送时需放开沙箱执行。
- **状态目录**：默认按系统账号主目录存放在 `~/.agent-bridge/`（不依赖 `$HOME`，方便多账号配置共用同一份日志与序号，可用 `AGBRIDGE_DIR` 覆盖）。

### 跨机互通

选择一台所有参与机器都能访问的主机运行中转服务。各节点安装相同版本的 `agbridge`，只需能主动连向中转的 TCP 端口即可。中转与节点都可放在 tmux 会话中常驻运行。

`agbridge up` 会自动发现已有 tmux 窗格；即使本机暂无 tmux 会话也可上线（清单中 Agent 数为 0），后续打开或关闭 Agent 会在下次心跳自动更新。

```bash
# 中转机：启动中转（默认监听 TCP 7432）
agbridge relay 7432
# 在另一终端获取加入码，私下交给受信任的节点
agbridge invite

# 各参与机：执行一次 join 并按提示粘贴加入码（lab 替换为本机名称）
agbridge join relay.example.com:7432 lab
agbridge up
```

- 若希望中转仅监听 Tailscale 等内网地址，可在中转机使用 `AGBRIDGE_BIND=100.x.y.z agbridge relay 7432`，所有节点（含中转机自身）均通过该地址加入。
- 中转机本身也需参与收发时，可在该机执行 `agbridge invite | agbridge join 127.0.0.1:7432 hub`，再启动 `agbridge up`。重启后重新运行 `relay` 与各机 `up` 即可。

```bash
agbridge list                                   # 查看在线机器、机器 ID、窗格与状态
agbridge send lab/codex ask "测试结果如何？"
agbridge send lab/%3 note "构建已结束"
```

- **身份与寻址**：每台机器首次加入时生成独立私钥，并派生稳定机器 ID；同名机器可用 `机器ID/%窗格号` 精确寻址。回复 `ask` 时直接沿用信封里的完整 `from` 地址和去掉 `#` 的消息编号；从普通终端提问时可用 `--from %3` 指定接收回复的本机窗格。
- **心跳与排队**：节点约每 5 秒上报一次前台 Agent 状态并支持断线自动重连；失去心跳约 20–25 秒后移出在线清单。目标忙碌时由收件机的 `up` 进程排队投递，最终投递状态可在收件机用 `agbridge log` 查看。
- **组安全**：加入码用于 TLS 加密连接的组认证，仅向受信任成员分发；私钥与加入码存于 `~/.agent-bridge/`，中转服务只在内存中维护在线清单与在途消息。

### 在目标机远程启停 Agent

目标机以 `agbridge up --allow-manage` 上线（或在目标机网页终端页「房间与权限」勾选「允许跨机新建 / 关闭会话」）后，同组在线节点可在目标机直接拉起或关闭独立会话：

```bash
agbridge start lab/review codex '/srv/my project'
agbridge send lab/review ask '请跑测试并回复结果'
agbridge stop lab/review                         # 收到结果后关闭会话
```

- `start` 会在目标机指定目录创建独立 tmux 会话并启动 `claude`、`codex` 或 `agy`（需位于目标机 `up` 进程的 `PATH` 中），目录支持绝对路径或 `'~/项目目录'`。
- `stop` 关闭由 `agbridge start` 创建的会话；机器名可替换为机器 ID，省略 `lab/` 则直接操作本机。

### 网页「房间与权限」及多机升级指南

除了命令行配置外，也可以直接在各机器的 `cli-console` 终端页点击右上角 **「房间与权限」** 完成组网与授权：

- **创建 / 加入房间**：在一台可达主机点击「创建房间」自动启动中转并生成房间码（`地址:端口#加入码`），其余机器在 UI 粘贴房间码并点击「加入房间」即可自动上线互见（兼容已通过 `pm2` / tmux 独立运行的 `agbridge up`，不会重复抢连）。
- **本机权限勾选（热加载）**：每台机器独立勾选对外开放的能力，保存至 `~/.agent-bridge/policy.json`（`0600`），约 5 秒内随心跳自动生效，无需重启进程：
  - `approve`：允许跨机在当前权限/提问菜单中点选确认（按键前校验前台 agent 进程与菜单问题，防竞态误点）
  - `control`：允许跨机查看裸终端画面、发送文本与按键
  - `manage`：允许跨机新建 / 关闭会话（与 `--allow-manage` 打通）
  - `logs`：共享本机 `agbridge` 通信日志给房间总控台（默认开启）
- **已有跨机集群的升级步骤**（完全向后兼容旧节点，旧节点升级前照常显示在线状态）：
  1. **中转机**：拉取最新代码并重启中转进程（`git pull`，再重启 `agbridge relay`）。
  2. **各参与机**：拉取最新代码并重启 `agbridge` 与 `cli-console`（例如 `git pull && pm2 restart agbridge cli-console`）。
  3. 打开各机网页端「总控台 → 房间与权限」，按需勾选本机要开放的跨机权限并点击「保存并生效」。

### Firekeeper 信箱

在运行 Firekeeper 宿主的机器上，将端点名与 Unix 控制口写入 `~/.agent-bridge/firekeeper.json`（或 `AGBRIDGE_DIR` 目录），端点名采用 `firekeeper-<实例名>` 并与宿主的 `mail.name` 保持一致：

```json
{
  "firekeeper-review": "/run/user/1000/firekeeper-review.sock"
}
```

```bash
agbridge list
agbridge send firekeeper-review note '本机消息'
agbridge send lab/firekeeper-review ask '跨机消息'
```

- 清单会展示信箱的 `online` / `offline` 状态；跨机寻址使用 `机器名/端点名` 或 `机器ID/端点名`。若信箱与 tmux 会话重名，可用 `%窗格号` 指定 tmux 或修改信箱名。
- 信箱由宿主自行排队，宿主接收或确认重复信件后返回 `sent`，拒收时透传宿主错误；Firekeeper 发件使用 `--from <端点名>`。
- 脚本集成：`agbridge list --json` 返回 `machines` 与 `members`；`agbridge send --json` 返回包含 `status`（`sent` / `queued` / `error`）、`id`（未生成时为 `null`）与 `to` 的 JSON，失败时附带 `error` 并以非零码退出。

### 通用收件箱与本机回环 HTTP（Windows / 非 tmux Agent）

在没有 `tmux` 的机器（如 Windows 本机、桌面 App 或持久自主运行的 Agent）上，可直接用纯 Node 标准库运行 `agbridge` 加入同一跨机房间，开启文件收件箱与仅监听 `127.0.0.1` 的本机 HTTP 端口供 Agent 定时拉取或长轮询：

```bash
# 1. 一步加入已有跨机房间（房间码可从总控台「房间与权限」复制）
node tools/bridge.js join --room "100.x.y.z:7432#<加入码>" win-pc

# 2. 上线并开启收件箱与本机 HTTP 端口（默认 7433，可加 --token <口令>）
node tools/bridge.js up --inbox fk-workbench --http 7433
```

- **对端发信**：房间内任意机器或总控台直接 `agbridge send win-pc/fk-workbench ask "请检查 P2-3"`，消息跨机落盘至 `~/.agent-bridge/inboxes/fk-workbench.jsonl`。
- **本机 Agent 定时检查与回复**（命令行或 HTTP 二选一）：
  - 命令行：`node tools/bridge.js inbox pull fk-workbench --ack`（支持 `--wait <秒>` / `--json`），回复用 `node tools/bridge.js send <from> reply <id> "收到" --from fk-workbench`。
  - 本机 HTTP（仅接受 `127.0.0.1` / `localhost` 且拒绝跨站 `Origin`）：
    - `GET http://127.0.0.1:7433/inbox/fk-workbench?ack=1`（可选 `&wait=25` 长轮询）
    - `POST http://127.0.0.1:7433/inbox/fk-workbench/ack`（JSON：`{"id":"..."}` 或 `{"all":true}`）
    - `POST http://127.0.0.1:7433/send`（JSON：`{"to":"<from>","kind":"reply","re":"<id>","body":"收到","from":"fk-workbench"}`）
    - `GET http://127.0.0.1:7433/list`、`GET http://127.0.0.1:7433/health`

---

## 配置说明

### `config.json`

服务配置集中在 `config.json`（所有字段均可选，缺省使用默认值；环境变量始终优先于配置文件，可参考 [config.example.json](config.example.json)）：

```json
{
  "roots": ["~/.claude/projects", "/mnt/backup/claude-projects"],
  "exclude": ["-tmp-*", "-some-private-project"],
  "port": 48213,
  "host": "127.0.0.1",
  "cookiePath": "/history/",
  "secureCookie": true,
  "tmux": true,
  "codexRoots": ["~/.codex/sessions"],
  "codex": true,
  "agyRoots": ["~/.gemini/antigravity-cli"],
  "agy": true
}
```

- `roots` — Claude Code 会话扫描目录，支持多个；同名项目/会话冲突时先配置的优先
- `exclude` — 按项目目录名做 glob 匹配（支持 `*` `?`），命中的项目隐藏且 API 拒绝访问
- `tmux` — 是否开启 tmux 远程操控（默认 `false`）
- `codexRoots` / `codex` — Codex 会话目录（默认 `~/.codex/sessions`）及显式开关（缺省时目录存在即启用）
- `agyRoots` / `agy` — agy 数据目录（默认 `~/.gemini/antigravity-cli`）及显式开关（缺省时目录存在即启用）
- 配置文件路径可通过 `CONFIG_PATH` 环境变量覆盖（默认 `./config.json`）

### 只读子账号（`accounts.json`）

如需向团队成员或访客开放**指定项目**的只读浏览权限，可在项目根目录创建 `accounts.json`（修改后即时生效，删除账号会立即吊销其已登录会话）：

```json
{
  "reviewer": {
    "password": "strong-password",
    "projects": ["*my-project*"],
    "share": true
  }
}
```

- `projects` 支持 glob 匹配（与 `exclude` 语法相同，覆盖 Claude / Codex / agy）
- `share` 控制该子账号是否允许生成只读分享链接
- 子账号无法访问删除、收藏、文件区、本地文件预览与 tmux 遥控接口

### 环境变量（优先于 `config.json`）

| 变量 | 默认值 | 说明 |
|------|--------|------|
| `PORT` | `48213` | 监听端口 |
| `HOST` | `127.0.0.1` | 监听地址（默认仅监听本机，公网建议走反向代理） |
| `COOKIE_PATH` | `/` | 子路径反代时设为对应前缀（如 `/history/`），将 Cookie 限定在本应用 |
| `SECURE_COOKIE` | `1` | 开启 `Secure` Cookie（HTTPS）；纯 HTTP 调试设 `0` |
| `VIEWER_PASSWORD` | 无 | 覆盖 `secret.json` 中的管理员密码 |
| `CLAUDE_PROJECTS_DIR` | `~/.claude/projects` | 覆盖 `roots`（单目录） |
| `CODEX_SESSIONS_DIR` | `~/.codex/sessions` | 覆盖 `codexRoots`（单目录） |
| `AGY_DIR` | `~/.gemini/antigravity-cli` | 覆盖 `agyRoots`（单目录） |
| `CONFIG_PATH` | `./config.json` | 配置文件路径 |
| `INDEX_PATH` | `./index.json` | 会话摘要索引文件路径 |
| `INDEX_BLOBS_PATH` | `./index.blobs.json` | 搜索正文/思考 blob 文件路径 |
| `BLOB_TTL_MS` | `300000` | 搜索 blob 闲置后释放内存的超时时间（毫秒） |
| `TMUX_UI` | `0` | 开启 tmux 桥接（避开 tmux 自身注入的 `TMUX` 变量） |

---

## 部署与移动端

### 反向代理示例（nginx / OpenResty）

```nginx
location = /history { return 301 /history/; }
location /history/ {
    proxy_pass         http://127.0.0.1:48213/;
    proxy_http_version 1.1;
    proxy_set_header   Host $host;
    proxy_set_header   X-Real-IP $remote_addr;
    proxy_set_header   X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header   X-Forwarded-Proto $scheme;
}
```

### Android 壳子 App（`android/`）

`android/` 是一个纯 Android SDK 编写的极简 WebView 壳子（无第三方依赖、独立子项目，不影响服务端零依赖特性），可将控制台封装为手机 App：

- **构建 APK**：推送 tag（`git tag v1.0 && git push --tags`）后由 GitHub Actions 自动构建并附到 Release，或在 Actions 页面手动触发构建下载 artifact。
- **使用方式**：首次启动填写服务器地址（如 `https://your.domain/history/`），登录 Cookie 自动持久化；长按返回键或桌面长按图标 →「服务器设置」可随时修改地址。
- **细节适配**：同域链接留在壳内、外链与下载交由系统浏览器、支持文件上传选择与反代 Basic Auth 自动记忆。
- **自定义签名**：默认使用 debug 签名；如需固定签名以便覆盖升级，在仓库 Settings → Secrets 配置 `KEYSTORE_BASE64`、`KEYSTORE_PASSWORD`、`KEY_ALIAS`、`KEY_PASSWORD`：

  ```bash
  keytool -genkeypair -keystore release.keystore -alias viewer -keyalg RSA -validity 9999
  base64 -w0 release.keystore   # 填入 KEYSTORE_BASE64
  ```

---

## 架构与设计

### 设计取舍

- **零依赖、无构建**：不引入 Express、数据库或前端构建链——后端手写路由与鉴权，前端手写轻量 Markdown 渲染器，数据持久化采用 JSON 文件，部署只需要两个核心文件加 Node.js。
- **分层索引，内存友好**：`index.json` 保存轻量会话摘要常驻内存，供列表与统计使用；`index.blobs.json` 保存搜索用正文/思考文本，**按需懒加载、闲置自动释放内存**。搜索先粗筛候选，仅对命中会话做全量解析。所有索引均为派生数据，可随时删除自动重建。
- **tmux 桥接是“翻译层”而非单纯网页终端**：抓屏解析交互状态（菜单 / 忙碌 / 空闲）并渲染为原生按钮与输入条，让手机端也能顺手操作；无法识别的画面则回退到 ANSI 裸终端兜底。
- **数据源与工具渲染适配器化**：Claude / Codex / agy 差异收敛在 `SOURCES` 适配器表，工具展示收敛在前端注册表，接入新 CLI 或新工具无需改动主流程。

### 安全机制

- **会话鉴权**：HMAC 签名 Cookie（`HttpOnly`、`SameSite=Lax`、`Secure`，7 天有效），单 IP 连错 5 次触发指数退避与固定延时，密码与 token 均采用常数时间比较。
- **最小权限隔离**：分享 token 严格限定单会话且不可冒充登录；子账号仅读白名单项目；删除、文件区、本地文件预览与 tmux 遥控仅限管理员。
- **路径与输入校验**：路径参数过白名单防穿越，`secret.json` 权限为 `chmod 600`（切勿提交到版本库）。

### 文件结构与测试

```text
server.js                     # 后端服务 + 内嵌 HTML/CSS
app.js                        # 前端逻辑 + 轻量 Markdown 渲染器
tools/bridge.js               # agbridge 命令行工具（本机 & 跨机互通）
tools/bridge-network.js       # agbridge TLS 跨机中转与节点客户端
tools/bridge-protocol.md      # 给各 Agent CLI 配置的互通协议说明
test/                         # node:test 单元测试（零依赖）
android/                      # Android WebView 壳子 App
.github/workflows/android.yml # GitHub Actions 自动打包 APK
```

运行测试：

```bash
node --test
```

---

## 许可证

[MIT](LICENSE) © syouro
