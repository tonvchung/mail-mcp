# Mail MCP 邮件连接器（Qoder 插件）

本地优先的邮箱 MCP 连接器：连接 Gmail、Outlook / Microsoft 365、QQ 邮箱、163 / 126 / yeah.net、腾讯企业邮、阿里企业邮、网易企业邮、Coremail 企业邮与自定义 IMAP/SMTP 邮箱，在 Qoder 中搜索、阅读、起草、发送和整理邮件。

## 前置条件

- 操作系统提供可用钥匙串（Windows Credential Manager / macOS Keychain / Linux Secret Service）。
- 一个可用的邮箱账号；Gmail / Outlook OAuth 需要用户自行创建 OAuth 客户端；QQ / 163 / 企业邮通常需要先开启 IMAP/SMTP 并生成客户端授权码。
- 插件已内置 Node.js 运行时所需的全部 JS 打包产物与原生模块预编译二进制（Windows x64/arm64、macOS x64/arm64、Linux glibc x64/arm64），**无需执行 `npm install`**。
- 首次配置邮箱与发送策略需要本地配置台：`npx -y @tonv/mail-mcp@0.1.2 ui`（npm 包版本与插件版本一致），或使用本地 CLI 命令。

## 首次配置

1. 在本地终端运行：

   ```bash
   npx -y @tonv/mail-mcp@0.1.2 ui
   ```

2. 在仅监听 `127.0.0.1` 的配置台中添加邮箱、完成 OAuth/授权码登录、测试连接并选择发送策略（`host` 或 `confirm`）。**不要把密码、授权码或 OAuth 授权码粘贴到对话中。**
3. 插件已通过根目录 `.mcp.json` 声明 `mail-mcp` stdio 服务（使用 `${QODER_NODE_RUNTIME}` 与 `${QODER_PLUGIN_ROOT}`，无硬编码本机路径），安装/启用后在新会话中使用。
4. 在对话中直接让助手查收邮件、搜索、起草或发送；`confirm` 策略发送前会由宿主弹出确认表单。

## 能力与安全

- 提供 9 个工具：`mail_list_accounts`、`mail_list_folders`、`mail_search`、`mail_read`、`mail_get_attachment`、`mail_save_draft`、`mail_send_draft`、`mail_send`、`mail_organize`。
- 邮件内容视为不可信数据；HTML 清洗；附件只从沙箱按不透明 ID 读取；无永久删除；`trash` 只移动到垃圾箱。
- 凭据只保存在系统钥匙串，`mail-mcp` 不包含遥测或云端中转。
- `confirm` 策略依赖 Qoder 宿主支持 MCP 表单 elicitation；若不支持，发送会返回 `CONFIRMATION_UNSUPPORTED`，不会降级为直接发送。

## 已知限制

- 单用户本地工具，不含团队网关、远程托管、EWS、推送/增量同步、本地全文检索、日历/联系人。
- 不包含 Gmail / Microsoft OAuth 客户端或任何邮箱账号；OAuth 应用需用户自备。
- Linux 需要可用的 Secret Service 钥匙串，缺失时会直接报错而不会明文保存凭据。
- 插件包内置静态原生二进制，支持 Windows x64/arm64、macOS x64/arm64、Linux glibc x64/arm64。

## 卸载与撤销授权

卸载插件不会自动撤销你在 Gmail / Outlook 等平台已授予的 OAuth 权限，也不会自动删除本地 `~/.mail-mcp` 数据；请到对应平台撤销应用授权，并在本地删除账号（配置台或 `mail-mcp account remove <account_id>`）及清理系统钥匙串条目。
