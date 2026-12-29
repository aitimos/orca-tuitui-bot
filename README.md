# Orca Tuitui Bot Bridge (`aitimos.tuitui-bot`)

> **非官方社区插件声明 / Unofficial Community Plugin Disclaimer**
> - **中文**：本项目为社区维护的非官方开源插件，与奇虎 360（Qihoo 360）或推推（Tuitui）官方无任何隶属、合作、授权或背书关系。
> - **English**: This is an unofficial, community-maintained plugin for Orca. It is **not** affiliated with, maintained by, authorized by, or endorsed by Qihoo 360 or Tuitui.

轻量级 **推推（Tuitui）↔ Orca Bot** 双向桥接插件 + 内置本地 Streamable HTTP MCP 服务。

- **零工作区/终端权限**：仅申请 **4 项最小权限**（`storage:own`、`secrets:own`、`settings:own`、`notifications:show`），不管理工作区、不操作本地终端。
- **持久化 WebSocket 长连接**：无需公网域名或回调地址，内置断线自动重连与快捷指令同步。
- **全面对齐 `orca-lark-bot` 最佳实践**：
  - 面板接入向导（一键复制 `orca bot tools add` 与 12 字段 `webhook.call` 自动化命令）+ 每条路由验证状态（`✓ 已验证 / ○ 待验证`）+ 私聊自检卡（不唤醒 Bot）
  - **群聊隐私模式 `groupReplyMode`**：支持原地回复（`in-place`）或私信回管理员（`owner-dm`，通过持久化 `priv_` 句柄零公开痕迹回复）
  - **「发现的群 / Teams 频道」自动收集**：在群或频道里 `@机器人` 一次即可在面板一键加入白名单（绝不存消息正文与发言人）
  - **群成员只读提问（`mem_`）与 Owner 非白名单群单次 `@`（`unl_`）**：严格只读边界与实时永久撤销
- **推推平台原生能力**：IM 私聊/群聊、交互卡片、Teams 频道帖链（`getPostChainForAgent`）、群/团队/频道文件空间（`fileSpace`）、`/openclaw/report` 原生进度上报。

## 快速开始

### 1. 安装插件

```sh
orca plugin install https://github.com/aitimos/orca-tuitui-bot --json
# 核对 4 项最小权限后，按提示执行 --approve <fingerprint>
```

### 2. 配置凭据与认主

1. 在 Orca 右侧边栏打开 **Tuitui Bot** 面板 → **「凭据与安全」**，填写 `AppID` 与 `AppSecret`（加密写入 `secrets:own`）并点击顶部 **「连接」**。
2. 点击 **「生成 6 位配对码」**，在推推私聊机器人发送 `/pair <6位配对码>` 完成管理员认主。
3. 可选：点击 **「概览与向导」→「发送私聊自检卡」**，在推推中点击「我收到了」验证卡片回调往返。

### 3. 挂载本地 MCP 工具并创建 Orca Bot 自动化

打开面板 **「概览与向导」**，直接复制已预填好的两条命令执行：

```sh
# 1) 为 Orca Bot 挂载内置本地 Streamable HTTP MCP 工具（升级无感）
orca bot tools add 'http://127.0.0.1:19471/mcp' --name tuitui-bridge --bot 'MyBot' --json

# 2) 创建 webhook.call 自动化（严格对齐 12 个 pick= 路径）
orca automations create \
  --bot 'MyBot' \
  --name 'Tuitui Bot Bridge' \
  --runs-in new \
  --results-to none \
  --on 'webhook.call subject-from=body.request_id pick=body.request_id,body.conversation_key,body.chat_type,body.chat_name,body.text,body.target_bot,body.sender_name,body.sender_role,body.is_owner,body.source,body.action,body.option_labels' \
  --prompt '...'
```

创建完成后，在 Orca 自动化卡片上点击 **Copy URL**，粘贴到面板 **「Bot 路由与绑定」** 中并勾选 **「设为默认 Bot」**。在推推私聊机器人发一句「测试」，收到回复后该路由状态会自动变为 **`✓ 已验证`**。

## 推推常用命令

| 命令 | 权限 | 说明 |
| --- | --- | --- |
| `/pair <6位码>` | 仅私聊 | 使用一次性配对码认领 Admin 权限 |
| `/help` | 已授权 | 查看帮助、当前绑定与可用 Bot 路由 |
| `/status` | 已授权 | 查看连接状态、默认 Bot、群聊回复模式与活跃请求 |
| `/bots` | 已授权 | 发送交互卡片列出所有 Bot 路由并支持一键绑定 |
| `/clear`（别名 `/reset`、`/new`） | Operator / Admin（`owner-dm` 限 Admin） | 清理当前会话上下文、持久化重置群聊增量历史水位、清理未答复决策卡并在下条消息注入一次性 `[CONTEXT_RESET]`（不强杀在途任务） |
| `/cancel [request_id]`（别名 `/stop`） | Operator / Admin（`owner-dm` 限 Admin） | 取消当前会话全部或指定 `request_id` 的在途请求桥接回传并清理未答复决策卡（仅中断回传，不强杀 Orca 本地进程） |
| `/<BotName> <消息>` | Operator / Admin | 临时指定某个 Orca Bot 处理本条消息 |
| `/bind-bot <BotName>` | Admin | 将当前私聊/群聊固定绑定到指定 Orca Bot |
| `/unbind` | Admin | 解除当前会话的专属绑定 |

## 内置本地 MCP 工具（18 个）

默认监听 `http://127.0.0.1:19471/mcp`（仅 loopback，校验 `Host`/`Origin` 与严格白名单）：

- **Orca Bot Bridge 工具（6 个）**：`tuitui_bridge_report_progress`、`tuitui_bridge_complete`、`tuitui_bridge_fail`、`tuitui_bridge_ask`、`tuitui_bridge_notify`、`tuitui_bridge_send_file`
- **通用推推工具（10 个）**：`tuitui_list_bindings`、`tuitui_search_users`、`tuitui_send_message`、`tuitui_get_chat_history`、`tuitui_search_chat_history`、`tuitui_get_file_url`、`tuitui_send_teams_post`、`tuitui_get_teams_post_chain`、`tuitui_filespace_list`、`tuitui_filespace_upload`
- **群管理审批工具（2 个，默认关闭）**：`tuitui_create_group`、`tuitui_add_group_members`（需在面板开启 `allowGroupManagement`，且每次建群/拉人均强制向 Admin 私聊发送确认卡片，点击确认后才执行）

### 安全边界与本地文件读取范围

- **仅本机回环监听与防 DNS Rebinding**：内置 MCP HTTP 服务仅绑定 `127.0.0.1`（默认端口 `19471`），每次请求均严格校验 `Host` 与 `Origin` 请求头，拒绝非 loopback 或跨源调用；消息发送与历史查询默认严格受白名单约束（`mcpAllowAnyTarget` 默认 `false`）。
- **本地文件上传校验（`tuitui_bridge_send_file` / `tuitui_filespace_upload`）**：在读取本机文件前，插件通过 `readSafeLocalFile` 与 `isSensitiveLocalPath` 执行多重校验：
  - 拒绝远程 URL（`http:`、`https:`、`data:`）、含空字节或 `..` 目录穿越的路径；
  - 通过 `fs.realpath` 解析符号链接并对真实路径二次复检，且要求目标必须为普通文件（regular file）；
  - 拦截敏感系统与凭据路径黑名单，包括但不限于：`/etc`、`/private/etc`、`/var/run/secrets`、`/proc`、`/sys`、`Windows/System32/config`，`.ssh`、`.aws`、`.gnupg`、`.git`、`.kube`、`.docker`、`.config/gcloud`、`Keychains`，以及 `.env` / `.env.*`、`.npmrc`、`.netrc`、`.pypirc`、`.yarnrc`、`.git-credentials`、`.gitconfig`、`id_rsa*`、`id_ed25519*`、`credentials*`、`secrets.*`、`settings.json` 与 `.pem` / `.key` / `.p12` / `.pfx` / `.jks` / `.kdbx` / `.keychain*` 等密钥与凭据文件。
- **读取范围说明**：上述安全黑名单之外的常规本地文件不限定单一目录白名单，以便授权 Orca Bot 按需上传报告、构建日志或图表附件；请仅将本机 MCP 工具挂载给可信的 Orca Bot。

详细协议见 [docs/bot-bridge-protocol.md](docs/bot-bridge-protocol.md)。

## 本地开发与验证

```sh
npm install
npm run verify
```
