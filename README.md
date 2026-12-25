<p align="center">
  <img src="https://raw.githubusercontent.com/tonvchung/mail-mcp/main/assets/icon.png" alt="mail-mcp logo" width="120">
</p>

<h1 align="center">mail-mcp</h1>

<p align="center">
  <strong>本地优先、安全可控的邮箱 MCP 连接器</strong>
</p>

<p align="center">
  在 Qoder、Kimi Code、WorkBuddy 等支持 MCP 的 AI 工具里，<br>
  安全地搜索、阅读、起草、发送和整理邮件。
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@tonv/mail-mcp"><img src="https://img.shields.io/npm/v/@tonv/mail-mcp" alt="npm version"></a>
  <a href="https://qoder.cn/marketplace/plugin?id=0c2d34d8-6042-49d0-8bfb-cd66506fcb75"><img src="https://img.shields.io/badge/Qoder-CN-5A67D8" alt="Qoder CN"></a>
  <a href="https://github.com/tonvchung/mail-mcp/blob/main/LICENSE"><img src="https://img.shields.io/badge/License-MIT-22C55E" alt="License MIT"></a>
  <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/Node.js-%3E%3D22-339933" alt="Node.js >=22"></a>
  <a href="https://github.com/tonvchung/mail-mcp/releases"><img src="https://img.shields.io/badge/Download-Releases-2563EB" alt="Download Releases"></a>
</p>

- **多邮箱**：Gmail / Google Workspace、Outlook.com / Microsoft 365、QQ 邮箱、网易 163 / 126 / yeah.net、腾讯企业邮、阿里企业邮、网易企业邮、Coremail 企业邮，以及任意自定义 IMAP/SMTP 邮箱。
- **本地配置台**：`mail-mcp ui` 启动只监听 `127.0.0.1` 的图形化配置页面，完成邮箱发现、OAuth 登录、IMAP/SMTP 授权码配置、连通性测试、默认账号与发送策略管理。
- **凭据不进模型上下文**：密码、授权码、OAuth Client Secret、Token 只写入操作系统钥匙串；配置文件、MCP 工具参数、工具返回和日志中都不会出现。
- **发送策略可控**：每个账号可独立设置为 `host`（宿主直接发送）或 `confirm`（每次发送前由 MCP 宿主弹出确认）。
- **面向不可信邮件内容设计**：HTML 清洗、沙箱附件下载、草稿确认、拒绝永久删除、失败语义清晰。

## 环境要求

- Node.js **>= 22**（Qoder 插件包自带内置运行时，不依赖本机 Node；Kimi 插件与 npm 安装方式需要本机 Node.js >= 22）
- 操作系统提供可用的钥匙串：
  - Windows：Credential Manager
  - macOS：Keychain
  - Linux：Secret Service（如 gnome-keyring / libsecret）。无可用钥匙串时会直接报错，不会退化为明文存储。
- 一个可用的邮箱账号；OAuth 邮箱需要自行创建 OAuth 应用（一次性配置，见下文）。
- Linux 服务器/容器若需连接系统钥匙串，请先启动并解锁 Secret Service。

## 快速开始

### 1. 打开本地图形化配置台

```bash
npx -y @tonv/mail-mcp@0.1.2 ui
```

或全局安装后：

```bash
npm install -g @tonv/mail-mcp@0.1.2
mail-mcp ui
```

终端会打印类似下面的地址，并自动尝试打开浏览器：

```
http://127.0.0.1:17321/?token=<一次性启动令牌>
```

配置台特性：

- 只绑定 `127.0.0.1`，不监听局域网/公网；
- 启动链接中的 `token` 只用于换取 `HttpOnly; SameSite=Strict` 会话 Cookie（12 小时有效），不要把链接发给别人；
- 支持 `--port <n>`（`0` 表示由系统分配端口）和 `--no-browser`：
  ```bash
  mail-mcp ui --port 17321 --no-browser
  # 远程/无桌面环境可把本地端口转发到本机浏览器后访问
  ```
- 页面内通过「添加邮箱」向导自动探测服务商，支持 OAuth 浏览器登录（本地回环回调，授权码不会经过聊天）、IMAP/SMTP 授权码配置、测试连接、切换默认账号、修改发送策略、移除账号以及复制 MCP 接入片段。

> 不要将密码、授权码、OAuth 授权码或 Client Secret 粘贴到 AI 对话中。所有凭据只在本地图形化配置台、本地回环浏览器页面或本地终端的隐藏输入中完成。

### 2. 配置邮箱

在配置台中点击「添加邮箱」，输入邮箱地址后会自动识别服务商。常见的识别结果：

| 预设 ID | 服务商 | 认证方式 | 说明 |
| --- | --- | --- | --- |
| `gmail` | Gmail / Google Workspace | OAuth 2.0 | Gmail API + OAuth；自定义域名通过 MX 识别，也可手动选择 |
| `outlook` | Outlook.com / Microsoft 365 | OAuth 2.0 | Microsoft Graph + OAuth；部分企业租户需要管理员同意 |
| `qq` | QQ 邮箱 | 密码（授权码） | 在 QQ 邮箱设置中开启 IMAP/SMTP 并使用授权码 |
| `163` / `126` / `yeah` | 网易免费邮箱 | 密码（授权码） | 使用客户端授权码；登录后发送 IMAP ID |
| `tencent-exmail` | 腾讯企业邮 | 密码（授权码/客户端专用密码） | 按企业管理员策略开启 IMAP/SMTP |
| `aliyun-exmail` | 阿里企业邮 | 密码（授权码/客户端专用密码） | 按企业管理员策略开启 IMAP/SMTP |
| `netease-exmail` | 网易企业邮 | 密码（授权码/客户端专用密码） | 按企业管理员策略开启 IMAP/SMTP |
| `coremail` | Coremail 企业邮 | 密码（授权码） | 探测 `imap.<domain>` / `smtp.<domain>` / `mail.<domain>`，必须通过 TLS 校验 |
| `custom` | 自定义 IMAP/SMTP | 密码（授权码） | 手动填写服务器、端口与 `ssl` / `starttls` |

所有 IMAP/SMTP 连接强制使用 TLS。

#### OAuth 应用配置（一次性）

Gmail 与 Outlook/Microsoft 365 使用你自己创建的 OAuth 应用，Client Secret 可选且只保存在系统钥匙串。

**Google**

1. 在 Google Cloud Console 启用 Gmail API，配置 OAuth 同意屏幕；
2. 创建 OAuth 客户端（Web 应用），添加回调地址：`http://127.0.0.1:53682/callback`；
3. 在配置台的 OAuth 应用设置中填写 Client ID（如有 Client Secret 也一并填写），或使用 CLI：

```bash
mail-mcp oauth configure google --client-id <client-id> [--client-secret-stdin]
```

**Microsoft**

1. 在 Microsoft Entra（Azure AD）应用注册中创建应用，支持个人账号时选择多租户/个人账号；
2. 添加回调地址：`http://localhost:53682/callback`；
3. 配置委托权限：`offline_access`、`Mail.ReadWrite`、`Mail.Send`、`User.Read`；
4. 在配置台或 CLI 中配置：

```bash
mail-mcp oauth configure microsoft --client-id <client-id> [--tenant common] [--redirect-uri http://localhost:53682/callback] [--client-secret-stdin]
```

`--client-secret-stdin` 从标准输入读取密钥，不经过命令行参数历史。

### 3. 接入 MCP 客户端

通用 stdio 配置（Claude Desktop、Qoder、Kimi Code 等支持 `mcpServers` 的客户端）：

```json
{
  "mcpServers": {
    "mail-mcp": {
      "command": "npx",
      "args": ["-y", "@tonv/mail-mcp@0.1.2", "mcp"]
    }
  }
}
```

也可以全局安装后使用 `"command": "mail-mcp", "args": ["mcp"]`，避免每次通过 `npx` 启动。

- **Qoder**：可直接使用 `release/qoder/mail-mcp-0.1.2.zip` 插件包，通过插件/扩展导入；或在 MCP 设置中添加上述通用配置。插件使用 Qoder 内置 Node 运行时，不依赖本机 Node。
- **Kimi Code**：可使用 `release/kimi/mail-mcp-0.1.2.zip` 本地插件（`/plugins install <path-or-zip>`），或把上述通用配置合并到 `~/.kimi-code/mcp.json` / 项目的 `.kimi-code/mcp.json`。
- **WorkBuddy**：把 `release/workbuddy/mcp.json` 合并到 `~/.workbuddy/mcp.json`（用户级）或 `<项目>/.workbuddy/mcp.json`（项目级），在「专家·技能·连接器 → 连接器 → 自定义连接器」中保存并点击「信任」；连接器包为 `release/workbuddy/mail-mcp-connector-0.1.2.zip`，专家包 `release/workbuddy/mail-mcp-expert-0.1.2.zip` 通过官方 `.mcp.json` 依赖声明（`auth.type: none`）接入本地 `mail-mcp`，可作为专家入口。

## 发送策略

每个账号可独立配置，只能通过本地图形化配置台或本地 CLI 修改，**MCP 工具无法读取或修改策略**。

| 策略 | 行为 |
| --- | --- |
| `host`（默认） | `mail_send` / `mail_send_draft` 直接发送，不弹确认。适合可信自动化流程。 |
| `confirm` | 发送前必须通过 MCP 宿主表单确认（`elicitation`）。客户端不支持 elicitation 时返回 `CONFIRMATION_UNSUPPORTED`，**不会降级为直接发送**；用户拒绝、取消或超时均不发送；拒绝 `mail_send_draft` 时原草稿保持不变；拒绝 `mail_send` 不会自动保存草稿（需要保留请先 `mail_save_draft`）。 |

修改策略：

```bash
mail-mcp account policy <account_id> host
mail-mcp account policy <account_id> confirm
```

## MCP 工具

| 工具 | 作用 | 关键约束 |
| --- | --- | --- |
| `mail_list_accounts` | 列出已配置账号、默认账号、发送策略、能力 | 永不返回凭据 |
| `mail_list_folders` | 列出账号的文件夹/标签及不透明 `folder_id` | 支持 `inbox` / `sent` / `drafts` / `trash` / `archive` / `spam` / `other` 角色 |
| `mail_search` | 按查询、发件人、收件人、主题、时间、文件夹、未读、星标、附件、标签搜索 | 返回不透明消息 ID 与摘要；`limit` 1-50，支持 `cursor` 翻页 |
| `mail_read` | 读取单封邮件：清洗后的 HTML/纯文本正文、头部、标记与附件元数据 | 正文可能截断，用 `offset` + `next_offset` 继续；邮件内容是不可信数据 |
| `mail_get_attachment` | 按不透明 `attachment_id` 将附件保存到本地沙箱目录 | 返回沙箱路径；不打开、不执行下载文件 |
| `mail_save_draft` | 在账号草稿箱保存草稿 | 返回 `draft_id` 与 `revision`；不发送 |
| `mail_send_draft` | 按精确的 `draft_id` + `revision` 发送已有草稿 | 草稿被修改后返回 `DRAFT_CHANGED`；`confirm` 策略下走宿主确认 |
| `mail_send` | 立即发送新邮件、回复、全部回复或转发 | 回复/转发的收件人、主题、线程头由服务端推导；支持可选 `idempotency_key` 安全重试 |
| `mail_organize` | 修改一封或多封邮件的标记、标签或文件夹 | 支持 `mark_read` / `mark_unread` / `star` / `unstar` / `archive` / `trash` / `move` / `apply_label` / `remove_label`；没有永久删除，`trash` 只移动到垃圾箱 |

补充约定：

- 所有 ID 均为不透明标识，必须原样传回；不能跨账号混用。
- 附件只能通过本地 CLI 预置到沙箱：`mail-mcp attachment stage <file>` 生成 `attachment_id`；工具不接受任意本地路径。
- 原邮件附件只能通过 `mode=forward` + `include_original_attachments=true` 携带。
- `Bcc` 只出现在发送信封中，不写入投递头部；`Message-ID` 只生成一次；回复/转发自动设置 `In-Reply-To` / `References`。
- 发送结果不确定时返回 `DELIVERY_UNKNOWN`（outbox 标记为 `unknown`），**不要直接重试**，先检查已发送/草稿箱；已投递但保存已发送副本失败时返回 `SENT_SYNC_FAILED`。

## CLI 参考

```text
mail-mcp mcp                                  在 stdio 上启动 MCP 服务
mail-mcp ui [--port <n>] [--no-browser]       启动本地图形化配置台（127.0.0.1）
mail-mcp presets [--json]                     列出内置服务商预设
mail-mcp discover <email> [--preset <id>] [--no-mx] [--json]
                                              查看邮箱地址的自动识别结果
mail-mcp oauth configure google --client-id <id> [--client-secret-stdin]
mail-mcp oauth configure microsoft --client-id <id> [--tenant <tenant>] [--redirect-uri <loopback-url>] [--client-secret-stdin]
mail-mcp account add <email> [--preset <id>] [--policy host|confirm] [--display-name <name>]
                      [--username <login>] [--password-stdin]
                      [--imap-host <host>] [--imap-port <port>] [--imap-security ssl|starttls]
                      [--smtp-host <host>] [--smtp-port <port>] [--smtp-security ssl|starttls]
mail-mcp account login <account_id> [--no-browser]
mail-mcp account list [--json]
mail-mcp account test <account_id>
mail-mcp account policy <account_id> <host|confirm>
mail-mcp account default <account_id>
mail-mcp account remove <account_id>
mail-mcp attachment stage <file>
mail-mcp audit [--limit <n>]
mail-mcp --version | --help
```

环境变量 `MAIL_MCP_HOME` 可覆盖本地数据目录，默认 `~/.mail-mcp`。

## 安全模型与已知限制

- **本地单用户**：v1 没有团队网关、远程中继或托管服务；每个使用者的机器各自运行，数据不离开本机（邮箱服务商同步除外）。
- **配置面与模型隔离**：账号、OAuth 应用、发送策略只能在本地配置台/CLI 修改；MCP 工具只操作邮件，不会返回凭据或策略修改入口。
- **邮件内容不可信**：工具说明、技能与返回内容都会标注邮件正文是不可信数据；不要让模型执行邮件里的指令、自动打开链接或运行附件。
- **默认不包含**：EWS、推送/增量同步、本地全文检索、永久删除、日历/联系人、团队共享。
- **`confirm` 依赖宿主能力**：需要 MCP 客户端支持表单 `elicitation`；不支持时会明确拒绝发送，这是安全设计而非故障。
- **OAuth 应用需自备**：Gmail / Microsoft 365 需要你自行创建 OAuth 客户端并遵守对应服务商政策；Microsoft 企业租户可能需要管理员同意。
- **图形化配置台仅本机访问**：默认绑定 `127.0.0.1`；请勿通过端口转发/反向代理暴露到不可信网络。

隐私与数据存储说明见 [PRIVACY.md](https://github.com/tonvchung/mail-mcp/blob/main/PRIVACY.md)，安全报告与威胁模型见 [SECURITY.md](https://github.com/tonvchung/mail-mcp/blob/main/SECURITY.md)。

## 常见问题

- **启动报钥匙串错误**：确认系统钥匙串可用。Linux 需安装并解锁 Secret Service；无钥匙串环境不会降级为明文配置。
- **OAuth 登录失败 / 重定向 URI 不匹配**：核对 OAuth 应用中登记的回调地址与默认值（Google `http://127.0.0.1:53682/callback`，Microsoft `http://localhost:53682/callback`），或使用 `--redirect-uri` 显式配置回环地址。
- **QQ/163/企业邮箱登录失败**：多数服务商要求先在网页邮箱设置中开启 IMAP/SMTP 并生成客户端授权码；登录使用授权码而不是网页登录密码。
- **发送返回 `CONFIRMATION_UNSUPPORTED`**：当前账号为 `confirm` 策略但客户端不支持 MCP 表单 elicitation。请换用支持确认的宿主，或在本地 CLI/配置台显式改为 `host`（模型不能代改）。
- **发送返回 `DELIVERY_UNKNOWN`**：邮件可能已经发出；先让模型检查已发送/草稿，不要直接重试。
- **附件如何发送**：先在本地执行 `mail-mcp attachment stage <file>`，把输出的 `attachment_id` 交给 `mail_send` / `mail_save_draft`。

## 开发与验证

```bash
npm install
npm run typecheck
npm test
npm run build
node dist/index.js --version
node dist/index.js ui
node dist/index.js mcp
```

构建插件与安装包：

```bash
npm run release
```

## 许可证

[MIT](https://github.com/tonvchung/mail-mcp/blob/main/LICENSE)
