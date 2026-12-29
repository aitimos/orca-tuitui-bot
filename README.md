# Tuitui Bot for Orca (`tuitui-bot`)

Bidirectional **Tuitui (推推)** integration plugin for **Orca** (`manifestVersion: 2`, `execution: "trusted-worker"`, `pluginApi: 1`). Built for single-bot / multi-chat team hosts on top of `@qihoo/tuitui-bot-sdk`.

## Key Features

- **Dual-Mode Routing Engine**
  - **Workspace Direct Control (Default, 100% local):** Bind Tuitui direct chats, group chats, or Teams channels to Orca workspaces. Route `@bot` messages intelligently to blocked/waiting terminals first, fall back to the most recent active terminal, prompt with a selector card when multiple terminals are waiting, or launch your default CLI agent (`claude`, `codex`, `gemini`, etc.) automatically.
  - **Orca Bot Webhook Bridge:** Route bound conversations or `/<BotName> <prompt>` invocations to Orca Native Bot `webhook.call` Automations and return progress, interactive decision cards, files, and final answers via local MCP Bridge tools without exposing Tuitui credentials to the Bot.
- **Native Interactive UX**
  - Automatic `👀` → `✅` reaction state machine on inbound messages and Teams posts.
  - Interactive approval & custom-input cards when agents enter `blocked` / `waiting`, updated in place via `modifyInteractive`.
  - Rich inbound extraction (quotes, merged forwards, media URLs) and automatic `.log` / `.md` file attachment when outbound replies exceed 3,000 characters.
- **Teams Channel Post-as-Thread Sync**
  - New `@bot` posts in a bound Teams channel launch an agent terminal tied to `postId`, post a placeholder reply, route follow-up comments to the same terminal, and edit the reply in place upon completion.
- **Agent Step Reporting (`/openclaw/report`)**
  - Non-blocking, redacted step reporting from `agent.prompt.before`, `agent.tool.before`, `agent.tool.after`, and `agent.status.changed` for Tuitui-triggered runs.
- **Built-in Local Streamable HTTP MCP Server (`http://127.0.0.1:19471/mcp`)**
  - Exposes general Tuitui tools (`tuitui_list_bindings`, `tuitui_send_message`, `tuitui_get_chat_history`, `tuitui_send_teams_post`, `tuitui_get_teams_post_chain`, `tuitui_filespace_list`, `tuitui_filespace_upload`) and Orca Bot Bridge tools (`tuitui_bridge_*`), strictly bound to `127.0.0.1` with `Host`/`Origin` validation.
- **Team Governance & Observability**
  - RBAC (`allowlist` default) with Admin / Operator roles and one-click 6-digit `/pair <code>` admin claiming.
  - `[REFERENCE_CONTEXT]` prompt-injection boundary for untrusted quoted/group history, hourly rate-limited rejection in groups, and 6-round bot-loop circuit breaker.
  - Sidebar console (`src/panel.tsx`) with Setup Checklist, encrypted Secrets management, binding/route editor, live audit logs, and one-click redacted Diagnostics JSON export.

---

## Installation & Verification

Install directly in Orca from GitHub:

```sh
orca plugin install aitimos/orca-tuitui-bot
```

Or build and load locally for development:

```sh
npm install
npm run types
npm run build
npm run verify
orca plugin dev load .
```

---

## Quick Setup

1. Open the **Tuitui Bot** panel in Orca's right sidebar.
2. In the **Credentials & Security** tab, enter your Tuitui `AppID` and `AppSecret` (stored encrypted in Orca's OS keyring via `secrets:own`) and save.
3. Click **Generate Pair Code** to create a 6-digit code (valid for 10 minutes, single use), then DM your bot `/pair <code>` in Tuitui to register yourself as Admin.
4. Click **Connect** (or enable **Auto Connect on Startup**). On every successful connection, the plugin automatically syncs Tuitui shortcut commands.
5. In the **Bindings & Bot Routes** tab (or via `/bind` in Tuitui), map conversations to Orca Workspaces or Orca Bot webhook routes.

---

## Tuitui Slash Commands

| Command | Role | Description |
| --- | --- | --- |
| `/help` | Operator / Admin | Show available commands and current conversation binding. |
| `/status` | Operator / Admin | Show bound workspace, active agents, and terminal states. |
| `/projects` | Operator / Admin | List Orca projects available on the host. |
| `/workspaces` | Operator / Admin | List Orca workspaces and send an interactive bind card. |
| `/bind <workspace>` | Admin | Bind the current chat or channel to an Orca workspace. |
| `/unbind` | Admin | Remove the current conversation binding. |
| `/launch [agent] <prompt>` | Operator / Admin | Launch an agent in the bound workspace (Operators use default agent). |
| `/new-wt <project> [name]` | Admin | Create a new Git worktree workspace. |
| `/reply [terminalId] <text>` | Operator / Admin | Send text input to a waiting or active agent terminal. |
| `/read [terminalId] [lines]` | Operator / Admin | Read recent cleaned output from a terminal. |
| `/sessions` | Operator / Admin | List recent agent sessions with one-click resume cards. |
| `/automations` | Admin | Inspect and toggle Orca scheduled automations. |
| `/stop [terminalId]` | Admin | Close a plugin-managed or focused terminal. |
| `/pair <code>` | Any (with valid code) | Claim Admin role via DM using the panel-generated 6-digit pairing code. |
| `/<BotName> <prompt>` | Operator / Admin | Forward a prompt to a configured Orca Bot webhook route. |

---

## Orca Bot Bridge & MCP

- **Workspace CLI Agents** can automatically discover the `tuitui` MCP server declared in `orca-plugin.json` (`http://127.0.0.1:19471/mcp`). By default (`mcpAllowAnyTarget: false`), outbound MCP sends are restricted to bound conversations and allowlisted targets.
- **Orca Native Bots** should follow [docs/bot-bridge-protocol.md](docs/bot-bridge-protocol.md) for webhook payloads, `[REFERENCE_CONTEXT]` handling, and `tuitui_bridge_*` completion tools.

---

## Troubleshooting

- **Status bar shows `Tuitui: Offline` or `Error`:** Open the **Logs & Diagnostics** tab and click **Export Diagnostics** to generate a redacted JSON bundle containing WebSocket state transitions, recent API errors, and setup checklist status (zero secrets or message bodies included).
- **MCP calls rejected with `403`:** Ensure requests target `127.0.0.1:<mcpPort>` without a spoofed browser `Origin` header.
- **Commands ignored in a group:** Check `accessMode`, `allowedGroups`, and whether the sender is listed in `adminAccounts` or `allowedAccounts` (or bound as an allowed group).
