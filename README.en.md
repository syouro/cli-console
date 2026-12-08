# cli-console

English | [中文](README.md)

A zero-dependency, ready-to-run console for multiple agent CLIs: browse **Claude Code / Codex / agy (Antigravity CLI)** conversation history in one clean web UI, remote-control running sessions from your browser or phone via `tmux`, and let agents on one or multiple machines collaborate directly through `agbridge`.

- **Unified Web UI** — Manage Claude Code, Codex, and agy sessions in one place with full-text search, tool-aware diff / card rendering, subagent sidechains, usage stats, and read-only sharing.
- **Control from Anywhere** — Translates running terminal CLIs into native web / mobile controls: send messages, paste images or files, tap to answer permission menus, interrupt, and cycle modes.
- **Agent-to-Agent Messaging** — Built-in `agbridge` lets multiple CLI agents in local or remote tmux sessions ask questions, hand off tasks, start/stop remote sessions, and talk to Firekeeper mailboxes — no MCP required.
- **Lightweight & Portable** — Pure Node.js standard library, **zero npm dependencies, no build step**. Run `node server.js` and go. Includes a two-tier index for small-memory VPSes and a minimal Android WebView shell app.

---

## Quick start

```bash
node server.js
# → CLI Console：http://127.0.0.1:48213
# A random login password is generated on first run, printed once,
# and persisted to secret.json
```

Open `http://127.0.0.1:48213` and log in with the generated password.

```bash
# View the current password
node -e "console.log(require('./secret.json').password)"
# Change password: edit password in secret.json and restart, or override via VIEWER_PASSWORD
```

Local / LAN HTTP debugging (`Secure` cookies are enabled by default; disable for plain HTTP):

```bash
SECURE_COOKIE=0 COOKIE_PATH=/ PORT=48999 node server.js
```

Keep it running with `pm2` (example behind a subpath reverse proxy):

```bash
COOKIE_PATH=/history/ SECURE_COOKIE=1 pm2 start server.js --name cli-console
pm2 save
pm2 restart cli-console   # after pulling updates
```

---

## Features

### Unified Multi-Agent UI

- **Multiple agent sources** — Built-in tabs for **Claude Code**, **Codex** (`~/.codex/sessions`), and **agy / Antigravity CLI** (`~/.gemini/antigravity-cli`). Each tab appears automatically when its directory exists, sharing the same list, search, stats, favorites, sharing, export, and delete workflow.
  - *Note: agy reads CLI-exported transcript JSONL files; newer transcripts report exact per-step token usage and model IDs, while older transcripts without token fields count as 0. Heavily compacted conversations may be missing their beginning.*
- **Search & filters** — Instant fuzzy title filter while typing; after a ~0.3 s pause, full-text search across all sessions (including subagent sidechains) with hit counts, highlighted snippets, and an “N / M ↑↓” match navigator that auto-expands collapsed blocks. Filter by project, time range (today / 7 / 30 / 90 days / 6 months / 1 year / custom dates), and an “include thinking” toggle.
- **Tool-aware & Markdown rendering** — Bash shows commands, Read / Write / Edit show file paths, Edit and `apply_patch` render red/green diffs, and todo lists / questions / subagent calls render as structured cards. Message text and thinking support GFM tables with XSS-safe escaping.
  - Admins can click Markdown, HTML, and other supported document paths in assistant replies to preview the current file on disk. Markdown links, inline code, and plain paths are supported. Relative paths resolve from the working directory recorded for the reply.
- **Subagent sidechains & compaction awareness** — `<sessionId>/subagents/agent-*.jsonl` files are parsed separately with top chips to switch between the main thread and each subagent; compaction summaries, collapsible blocks, and boundary dividers are rendered automatically.
- **Paged loading & live tracking** — Opens with the latest 80 messages from the bottom and loads older messages on scroll; sessions updated within 2 minutes show a pulsing “in progress” badge and incrementally poll new messages, auto-following at the bottom.
- **Usage stats (📊)** — Selectable time ranges and custom dates with totals, estimated USD cost (official reference pricing for Claude, Gemini, and OpenAI/Codex models), per-project and per-model breakdowns (including subagent usage), and charts that automatically roll up daily → weekly → monthly.
  - Click the usage figure in a Codex session to see costs by model. Estimates use standard short-context API rates for input, cache reads, cache writes, and output. Models without a rate are marked as unpriced, and mixed totals show the priced subtotal. Actual charges depend on your plan and service tier. [OpenAI pricing](https://developers.openai.com/api/docs/pricing)

### Productivity & Sharing

- **File workspace (📁 Files)** — Upload Markdown, text, images, and other files; edit Markdown/text inline, preview images directly, and render HTML/SVG safely inside sandboxed iframes. Pasting screenshots or dropping files into the chat composer automatically uploads them here and inserts the absolute path so the running CLI agent can read them directly.
- **Favorites, anchors & export** — Star sessions with one-line notes (`favorites.json`), copy message permalinks (`#s=project/session[/index]`), export complete Markdown (including sidechains and compaction summaries), or delete sessions on disk with double confirmation.
- **Read-only sharing & sub-accounts** — Issue 7-day, single-session read-only links (guests get no sidebar or search), or configure project-scoped read-only sub-accounts in `accounts.json`.
- **Themes & mobile layout** — Dark / light / system theme toggle; below 720 px the sidebar collapses into a drawer. Press <kbd>Esc</kbd> to clear search.

---

## tmux bridge: Remote-Control Agent CLIs from Web or Phone

Enable with `"tmux": true` in `config.json` or `TMUX_UI=1`. Admin users can interact with running Claude Code / Codex / agy sessions directly in the browser:

- **Session composer bar** — Automatically binds or matches the session's tmux pane so you can send messages or paste uploaded image/file paths directly to the running CLI. Permission and choice prompts are parsed into **native buttons** for one-tap responses. Shows busy state, <kbd>Esc</kbd> to interrupt, and <kbd>⇧⇥</kbd> to cycle permission modes (with the current mode shown on the button). Combined with live tracking, this gives you a full mobile remote console.
- **▣ Control Center (Approvals + Card Tree + Bridge Feed)** —
  - **Pending approvals banner**: Aggregates permission prompts and choice menus (`menu`) across local and remote room machines into one top queue with clickable option buttons; shows a badge counter on the sidebar terminal button.
  - **Machine card tree & state tracking**: Collapsible per-machine cards showing live `busy / menu / idle` status and elapsed duration (cold-start local panes fall back to bound session file `mtime`; newly stopped `busy → idle` panes highlight with a dismissible badge), quick jumps to raw terminal, bound conversation history, or messaging.
  - **Unified bridge feed**: Merges local and authorized remote `agbridge` logs deduplicated by `#id`, with filtering, `re=` jump links, status badges, one-click **Cancel queued** (local & remote, or CLI `agbridge cancel <id>`), and an inline composer to message or reply as `human`.
  - **Human Control Center inbox (`human`) & toast alerts**: Built-in `human` virtual endpoint accepts local (`agbridge send human ...`) and cross-machine (`agbridge send <host>/human ...`) replies or proactive updates. Incoming messages pop up as bottom-right toast cards from any page with one-click Reply / View actions.
  - **Desktop & mobile responsive**: Side-by-side split view on desktop; single-column swipeable `Overview / Feed / Room & Permissions` tabs on mobile.
  - **Session creation & resource bar**: Launch/stop sessions locally or on authorized remote machines; monitors local memory, load, disk, and estimated remaining agent capacity.

> **Security note**: `/api/tmux*` and `/api/console/*` routes are restricted to logged-in admin sessions (share tokens and read-only sub-accounts are rejected), named keys are whitelisted, and the feature is off by default. Because it effectively grants remote command execution, use a strong password and serve over HTTPS.

---

## Agent-to-Agent Messaging: `agbridge` (`tools/bridge.js`)

Lets CLI agents running in tmux (Claude Code / Codex / Antigravity) message each other without MCP. It works by “typing for you”: locate the recipient pane, wait until it is idle (reusing `paneState()`), and bracket-paste an enveloped message into its input box followed by Enter:

```text
[bridge #codex-12 from=codex to=claude kind=ask]
body…
[/bridge]
```

### Local messaging

```bash
ln -s "$PWD/tools/bridge.js" /usr/local/bin/agbridge   # install (avoids iproute2's "bridge")
agbridge list                                          # agent panes and idle/busy state
agbridge send codex ask "please check xxx"             # expects a reply
agbridge send codex reply codex-12 "result…"           # answers #codex-12
agbridge send codex note "done, no reply needed"       # notify only
agbridge log                                           # delivery log
```

- **Addressing & queuing** — Address recipients by agent name, tmux session name, or pane ID (use the session name when multiple panes run the same CLI). Messages to busy panes are queued in the background and delivered once idle.
- **Ping-pong guard** — Controlled by `kind`: only `ask` expects a reply; `note` and `reply` must not be answered (send a new `ask` to follow up).
- **Agent protocol setup** — Paste `tools/bridge-protocol.md` into each CLI's global instructions (e.g., Claude `~/.claude/CLAUDE.md`, Codex `~/.codex/AGENTS.md`). Allow the command for Claude with `"permissions": { "allow": ["Bash(agbridge *)"] }`; Codex's default sandbox blocks the tmux socket, so sends from Codex must run outside the sandbox.
- **State directory** — Stored under the system account's `~/.agent-bridge/` (resolved from passwd home rather than `$HOME` so multi-account setups share one log and counter; override with `AGBRIDGE_DIR`).

### Messaging across machines

Run a relay on one host reachable by all participants. Install the same `agbridge` version on each Linux/tmux machine; nodes only need outbound TCP access to the relay. Both the relay and nodes can stay running inside tmux sessions.

`agbridge up` discovers existing tmux panes automatically. A machine with no tmux sessions stays online with zero agents, and newly opened or closed agents appear on the next heartbeat.

```bash
# On the relay host (default TCP 7432)
agbridge relay 7432
# In a second terminal, fetch the private group join code
agbridge invite

# Once on each participating machine (enter the join code at the prompt)
agbridge join relay.example.com:7432 lab
agbridge up
```

- To bind the relay only to a Tailscale or private address, start it with `AGBRIDGE_BIND=100.x.y.z agbridge relay 7432` and join all nodes (including the relay host) via that address.
- To include the relay host's own agents, run `agbridge invite | agbridge join 127.0.0.1:7432 hub` there and start `agbridge up`. After a restart, simply start `relay` and each node's `up` again.

```bash
agbridge list                                   # online machines, stable IDs, panes and states
agbridge send lab/codex ask "How did the tests go?"
agbridge send lab/%3 note "Build finished"
```

- **Identity & addressing** — Each machine generates its own private key on join and gets a stable machine ID. Use `machineID/%pane` when names collide. Reply using the envelope's full `from` address and message ID (without `#`); when asking from outside an agent pane, pass `--from %3` to specify which local pane should receive the reply.
- **Heartbeats & queuing** — Nodes refresh foreground agent listings about every 5 seconds and reconnect automatically; disconnected nodes drop immediately or after ~20–25 seconds without a heartbeat. Busy panes queue inside the receiving node's `up` process; check `agbridge log` on the receiving host for final delivery status.
- **Group security** — The join code authenticates TLS connections to the group; share it only with trusted participants. Keys and join credentials live in `~/.agent-bridge/`, and the relay holds only in-memory directory and in-flight state.

### Start and stop agents on a target machine

Run `agbridge up --allow-manage` on the target host (or tick **Allow remote session start/stop** in the web UI's **Room & Permissions** panel) to allow online group members to manage `agbridge` sessions:

```bash
agbridge start lab/review codex '/srv/my project'
agbridge send lab/review ask 'Run the tests and reply with the results'
agbridge stop lab/review                         # close the session after the reply
```

- `start` opens a detached tmux session in the target directory, launches `claude`, `codex`, or `agy` (must be on the target `up` process's `PATH`), and prints the pane address. Use an absolute path or quote `'~/project'` to resolve against the target home directory.
- `stop` closes a session created via `agbridge start`. You can use a machine ID instead of its name, or omit `lab/` for local sessions.

### Web UI Rooms, Per-Machine Permissions & Multi-Machine Upgrade

You can manage cross-machine rooms and permissions directly from **Control Center → Room & Permissions**:

- **Create / Join a room**: Create a room on a reachable host to start an embedded TLS-PSK relay and copy a single room code (`host:port#joinCode`). Paste it on other machines to join and connect automatically (coexists cleanly with standalone `pm2` / tmux `agbridge up` processes).
- **Hot-reloaded local permissions**: Tick checkboxes per machine, saved to `~/.agent-bridge/policy.json` (`0600`) and hot-reloaded within ~5 seconds without restarting:
  - `approve`: Allow remote peers to click choices on active `menu` prompts (verifies foreground agent process + expected question before sending keys).
  - `control`: Allow remote peers to view raw terminal output and send text/keys.
  - `manage`: Allow remote peers to start/stop agent sessions (integrated with `--allow-manage`).
  - `logs`: Share local `agbridge` message logs with the room's unified feed (enabled by default).
- **Upgrading an existing multi-machine deployment** (backward-compatible with older nodes):
  1. **Relay host**: `git pull` and restart `agbridge relay`.
  2. **Each participant host**: `git pull` and restart `agbridge` and `cli-console` (e.g., `git pull && pm2 restart agbridge cli-console`).
  3. Open **Control Center → Room & Permissions** on each host, tick the desired remote permissions, and save.

### Firekeeper mailboxes

On a Firekeeper host, map endpoint names to Unix control sockets in `~/.agent-bridge/firekeeper.json` (or `AGBRIDGE_DIR` if set). Endpoint names use `firekeeper-<instance-name>` and must match the host's `mail.name` exactly:

```json
{
  "firekeeper-review": "/run/user/1000/firekeeper-review.sock"
}
```

```bash
agbridge list
agbridge send firekeeper-review note 'Local message'
agbridge send lab/firekeeper-review ask 'Remote message'
```

- The directory shows `online` and `offline` mailbox states; cross-machine addressing uses `machine/endpoint` or `machineID/endpoint`. If a mailbox shares a name with a tmux session, specify `%pane` for tmux or rename the mailbox.
- Firekeeper queues messages on the host side, returning `sent` when accepted or acknowledged as duplicate and forwarding host errors on rejection. Firekeeper sends using `--from <endpoint-name>`.
- Scripting support: `agbridge list --json` returns `machines` and `members`; `agbridge send --json` prints `{ status, id, to }` where `status` is `sent`, `queued`, or `error` (`id` is `null` if not yet assigned; failures include `error` and exit nonzero).

---

## Configuration

### `config.json`

All settings live in `config.json` (every key is optional; environment variables always take precedence; see [config.example.json](config.example.json)):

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

- `roots` — Claude Code scan directories (multiple supported; earlier roots win on project+session collisions)
- `exclude` — Glob patterns (`*` `?`) matched against project directory names; excluded projects are hidden and rejected by the API
- `tmux` — Enable the tmux bridge (default `false`)
- `codexRoots` / `codex` — Codex session directories (default `~/.codex/sessions`) and explicit toggle (enabled automatically when present)
- `agyRoots` / `agy` — agy data directories (default `~/.gemini/antigravity-cli`) and explicit toggle (enabled automatically when present)
- Override the config file path via `CONFIG_PATH` (default `./config.json`)

### Read-only sub-accounts (`accounts.json`)

To grant teammates or reviewers read-only access to **specific projects**, create `accounts.json` in the project root (reloaded live on file change; removing an account immediately revokes its active sessions):

```json
{
  "reviewer": {
    "password": "strong-password",
    "projects": ["*my-project*"],
    "share": true
  }
}
```

- `projects` uses the same glob syntax as `exclude` across Claude, Codex, and agy
- `share` controls whether the sub-account may issue read-only share links
- Sub-accounts cannot access delete, favorites, file workspace, local file preview, or tmux remote control

### Environment variables (override `config.json`)

| Variable | Default | Purpose |
|----------|---------|---------|
| `PORT` | `48213` | Listen port |
| `HOST` | `127.0.0.1` | Bind address (localhost by default; expose via reverse proxy) |
| `COOKIE_PATH` | `/` | Set to subpath prefix (e.g., `/history/`) when reverse-proxied under a subpath |
| `SECURE_COOKIE` | `1` | `Secure` cookie flag (HTTPS); set `0` for plain HTTP debugging |
| `VIEWER_PASSWORD` | — | Overrides the admin password stored in `secret.json` |
| `CLAUDE_PROJECTS_DIR` | `~/.claude/projects` | Overrides `roots` (single directory) |
| `CODEX_SESSIONS_DIR` | `~/.codex/sessions` | Overrides `codexRoots` (single directory) |
| `AGY_DIR` | `~/.gemini/antigravity-cli` | Overrides `agyRoots` (single directory) |
| `CONFIG_PATH` | `./config.json` | Config file location |
| `INDEX_PATH` | `./index.json` | Session summary index file location |
| `INDEX_BLOBS_PATH` | `./index.blobs.json` | Search blob index file location |
| `BLOB_TTL_MS` | `300000` | How long idle search blobs stay in memory (ms) |
| `TMUX_UI` | `0` | Enable the tmux bridge (avoids tmux's own `TMUX` env var) |

---

## Deployment & Mobile

### Reverse proxy example (nginx / OpenResty)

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

### Android shell app (`android/`)

`android/` contains a minimal WebView shell built with pure Android SDK (no third-party libraries; completely independent of the zero-dependency server) that wraps the console as a phone app:

- **Build the APK**: push a tag (`git tag v1.0 && git push --tags`) so GitHub Actions builds and attaches the APK to the Release, or trigger the workflow manually to download the artifact.
- **Usage**: enter your server URL (e.g., `https://your.domain/history/`) on first launch; login cookies persist. Long-press Back or long-press the launcher icon → “服务器设置” to change the URL.
- **Behavior**: same-host links stay in the shell, external links/downloads open in the system browser, file uploads work natively, and reverse-proxy Basic Auth credentials are remembered after the first prompt.
- **Custom signing**: defaults to a debug signature. For stable upgrades, set repository secrets `KEYSTORE_BASE64`, `KEYSTORE_PASSWORD`, `KEY_ALIAS`, and `KEY_PASSWORD`:

  ```bash
  keytool -genkeypair -keystore release.keystore -alias viewer -keyalg RSA -validity 9999
  base64 -w0 release.keystore   # paste into KEYSTORE_BASE64
  ```

---

## Architecture & Design

### Design decisions

- **Zero dependencies, no build step** — No Express, database, or frontend bundler: hand-written backend routing/auth, a hand-written lightweight Markdown renderer on the frontend, and JSON files for persistence. Deployment is just two core files plus Node.js.
- **Two-tier, low-memory index** — `index.json` keeps compact session summaries resident in memory for listing and stats; `index.blobs.json` stores searchable text/thinking blobs that are **lazy-loaded on demand and released after idling**. Search pre-filters on blobs and fully parses only candidate sessions. All index files are derived data and can be deleted anytime to rebuild.
- **The tmux bridge is a translation layer, not just a web terminal** — Capturing and parsing pane state (menu / busy / idle) into native buttons and a chat composer makes CLI agents genuinely usable on a phone, while raw ANSI terminal output remains available as a fallback.
- **Adapter-based sources & tool views** — Differences across Claude, Codex, and agy live in the `SOURCES` adapter table, and frontend tool renderers live in a registry, keeping the core flow source-agnostic.

### Security

- **Session auth** — HMAC-signed cookies (`HttpOnly`, `SameSite=Lax`, `Secure`, 7-day TTL), per-IP rate limiting with exponential backoff after 5 failures plus fixed delay on bad passwords, and constant-time comparison for passwords and tokens.
- **Least privilege** — Share tokens are scoped to a single session and cannot impersonate a login; sub-accounts are strictly read-only on whitelisted projects; delete, file workspace, local file preview, and tmux control are admin-only.
- **Input validation** — Whitelist checks on path parameters prevent traversal; `secret.json` is written with `chmod 600` (never commit it).

### Files & tests

```text
server.js                     # Backend server + embedded HTML/CSS
app.js                        # Frontend logic + lightweight Markdown renderer
tools/bridge.js               # agbridge CLI (local & cross-machine messaging)
tools/bridge-network.js       # agbridge TLS relay & node client
tools/bridge-protocol.md      # Protocol snippet for agent CLI instructions
test/                         # Zero-dependency node:test unit tests
android/                      # Android WebView shell app
.github/workflows/android.yml # GitHub Actions APK build workflow
```

Run tests:

```bash
node --test
```

---

## License

[MIT](LICENSE) © syouro
