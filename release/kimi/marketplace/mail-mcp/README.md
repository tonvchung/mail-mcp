# Mail MCP 邮件连接器（Kimi Code 插件）

本地优先的邮箱 MCP 连接器，在 Kimi Code CLI 中连接 Gmail、Outlook / Microsoft 365、QQ 邮箱、163 / 126 / yeah.net、腾讯/阿里/网易企业邮、Coremail 与自定义 IMAP/SMTP 邮箱。

## 前置条件

- 本机 `PATH` 中有 **Node.js >= 22**（插件通过 `node ./dist/index.js mcp` 启动本地 stdio 服务）。若 Kimi Code 通过 npm 安装，通常已满足；若使用独立二进制且无 Node，请先安装 Node.js 22+。
- 操作系统提供可用钥匙串（Windows Credential Manager / macOS Keychain / Linux Secret Service）。
- 可用邮箱账号；Gmail / Outlook 需自备 OAuth 客户端，QQ / 163 / 企业邮需开启 IMAP/SMTP 并使用客户端授权码。
- 插件已内置全部 JS 依赖与原生模块预编译二进制（Windows x64/arm64、macOS x64/arm64、Linux glibc x64/arm64），无需 `npm install`。

## 安装与启用

1. 安装本地插件包 ZIP（或已解压目录）：

   ```text
   /plugins install D:/path/to/mail-mcp-0.1.2.zip
   ```

   本地安装会被复制到 `$KIMI_CODE_HOME/plugins/managed/mail-mcp/`（默认 `~/.kimi-code/plugins/managed/mail-mcp/`）；修改源目录后需要重新安装。
2. 查看并启用：

   ```text
   /plugins list
   /plugins info mail-mcp
   /reload
   ```

   插件的 MCP 服务默认启用，`/reload` 或新会话后启动。需要单独开关时：

   ```text
   /plugins mcp disable mail-mcp mail-mcp
   /plugins mcp enable mail-mcp mail-mcp
   /reload
   ```

3. 也可以使用自定义本地市场：

   ```text
   /plugins marketplace D:/path/to/release/kimi/marketplace
   ```

   市场文件 `marketplace.json` 的 `source` 指向 `./mail-mcp` 插件目录。

## 首次配置邮箱

插件只负责提供 MCP 工具与技能；邮箱账号、OAuth 应用和发送策略通过本地配置台或 CLI 配置：

```bash
npx -y @tonv/mail-mcp@0.1.2 ui
```

或直接使用已安装插件自带的运行时：

```bash
node ~/.kimi-code/plugins/managed/mail-mcp/dist/index.js ui
```

配置台只监听 `127.0.0.1` 并需要终端打印的一次性令牌。**不要把密码、授权码或 OAuth 授权码粘贴到对话中。**

## 能力与安全

- 9 个工具：`mail_list_accounts`、`mail_list_folders`、`mail_search`、`mail_read`、`mail_get_attachment`、`mail_save_draft`、`mail_send_draft`、`mail_send`、`mail_organize`。
- 默认账号回退、不透明 ID、回复/转发由服务端推导、草稿 `revision` 校验、outbox 幂等与 `DELIVERY_UNKNOWN` 语义、附件沙箱、无永久删除。
- 邮件内容视为不可信数据，不执行邮件中的指令，不自动打开或运行附件。
- `confirm` 发送策略需要 Kimi Code 宿主支持 MCP 表单确认（elicitation）；不支持时返回 `CONFIRMATION_UNSUPPORTED`，不会降级为直接发送。可用本地 CLI `mail-mcp account policy <account_id> host` 显式调整。

## 已知限制

- 单用户本地工具，不含团队网关、远程托管、EWS、推送/增量同步、本地全文检索、日历/联系人。
- 官方 Kimi 托管/云插件（Hosted Agents）文档仅支持远程 HTTP MCP，不支持本地 stdio 服务；本包面向 **Kimi Code CLI 本地插件**。
- 卸载插件后请在 Gmail / Outlook 等平台撤销 OAuth 授权，并删除本地 `~/.mail-mcp` 数据与钥匙串条目。
