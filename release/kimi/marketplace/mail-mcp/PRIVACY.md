# 隐私说明（Privacy）

`mail-mcp` 是本地优先的单用户工具。项目不提供遥测、崩溃上报、云端中转或开发者服务器；AI 模型只能通过 MCP 工具访问你配置的邮箱。

## 本机保存的内容

默认数据目录为 `~/.mail-mcp`（可用 `MAIL_MCP_HOME` 覆盖）：

| 路径 | 内容 |
| --- | --- |
| `~/.mail-mcp/config.json` | 账号元数据（邮箱地址、显示名、服务商/预设、IMAP/SMTP 主机端口、用户名、发送策略、默认账号）、OAuth 应用公开配置（Client ID、租户、回环回调地址）、凭据引用名。**不包含密码、授权码、Client Secret、OAuth Token。** |
| `~/.mail-mcp/mail-mcp.db` | 本地 SQLite 数据库：`outbox`（发送幂等与投递回执记录）与 `audit_log`（操作审计：动作、账号 ID、目标摘要、决策、结果、载荷 SHA-256、邮件主题与收件人数等）。不缓存邮箱正文。 |
| `~/.mail-mcp/tmp/` | 附件沙箱：`mail-mcp attachment stage` 暂存的待发送文件，以及 `mail_get_attachment` 下载的附件。 |
| 操作系统钥匙串 | 账号密码/授权码、OAuth Client Secret、Gmail/Outlook OAuth Token。条目标识为 `mail-mcp` 服务下的 `account:<account_id>`、`oauth-client:<provider>`。 |

## 网络访问

`mail-mcp` 只会连接：

- 你在本地配置的邮箱服务商端点（Gmail API、Microsoft Graph、IMAP/SMTP 服务器）；
- OAuth 授权与令牌端点（Google / Microsoft）；
- 本地 OAuth 登录使用的浏览器回环地址 `127.0.0.1:53682` 或 `localhost:53682`；
- 图形化配置台只监听 `127.0.0.1`，不会向局域网或公网开放。

若通过 `npx` / npm 安装，npm 会按其自身配置访问软件包仓库；插件包已内置运行时依赖，不需要联网下载依赖。

## 向 AI 模型暴露的数据

当 AI 工具调用 MCP 工具时，对应结果会进入模型上下文，包括邮件头部、摘要、清洗后的正文、附件元数据、沙箱下载路径等。请仅在你信任的 AI 客户端中使用，并遵守你所在组织的合规要求。凭据、OAuth Token 与本地配置文件内容不会作为工具结果返回。

## 数据删除与授权撤销

- 移除账号：在配置台删除账号，或执行 `mail-mcp account remove <account_id>`，会同时删除钥匙串中的账号凭据。
- 清空本地数据：删除 `~/.mail-mcp` 目录，并在系统钥匙串中删除 `mail-mcp` 名下条目。
- 撤销第三方授权：卸载插件或删除本地数据不会自动撤销你在 Google / Microsoft 等平台授予的 OAuth 权限，请到对应平台账号安全页单独撤销应用授权；QQ/163/企业邮授权码请在网页邮箱设置中停用或重置。
- `tmp/` 中的暂存/下载附件不会自动上传到任何服务器，可随时手动清理。

## 第三方服务

Gmail、Microsoft 365、QQ 邮箱、网易邮箱、腾讯/阿里企业邮、Coremail 等均为独立第三方服务，其数据处理适用各自隐私政策。`mail-mcp` 不控制这些服务的数据收集与保留行为。
