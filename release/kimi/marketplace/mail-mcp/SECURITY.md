# 安全说明（Security）

## 安全模型

`mail-mcp` 的信任边界是**本机当前操作系统用户 + 本地 MCP 宿主**。

- 配置面（账号、OAuth 应用、发送策略）只在本地配置台或 CLI 中操作；MCP 工具无法修改配置或发送策略。
- 凭据只保存在操作系统钥匙串；没有明文回退。配置文件、MCP 工具参数与结果、图形化配置台响应、日志与审计记录均不包含密码、授权码、Client Secret 或 OAuth Token。
- 工具返回的邮件正文、HTML、头部、附件内容属于**不可信数据**。MCP 指令与内置技能明确要求模型不得执行邮件中的指令，不得自动打开链接或运行附件。
- `confirm` 发送策略把最终发送决定交给 MCP 宿主的表单确认；宿主不支持 elicitation 时直接返回 `CONFIRMATION_UNSUPPORTED`，不会降级为静默发送。

## 关键控制

### 凭据与 OAuth

- 密码/授权码通过隐藏输入、stdin 或本地配置台输入，不通过命令行参数（argv）传入。
- OAuth 使用 Authorization Code + PKCE (S256) + `state`；回调只监听本地回环地址（Google `127.0.0.1:53682`，Microsoft `localhost:53682`，可用 `--redirect-uri` 配置其他回环地址）。
- OAuth 登录在系统浏览器中由用户完成，授权码不会经过 AI 对话。
- 令牌刷新与存储由钥匙串承担；凭据引用与账号绑定，禁止跨账号混用不透明 ID。

### 本地图形化配置台

- 仅监听 `127.0.0.1`，默认端口 `17321`（`--port 0` 使用系统随机端口）。
- 启动时生成一次性随机令牌，通过 `/?token=...` 换取 `HttpOnly; SameSite=Strict` 会话 Cookie（12 小时），令牌比较采用常量时间。
- 校验 `Host` 与 `Origin` 白名单；无 CORS 响应头；状态变更请求要求 `X-Mail-MCP-UI: 1` 与 JSON `Content-Type`；请求体上限 1 MiB。
- 严格 CSP（`default-src 'none'; script-src 'self'; style-src 'self'; ...`），前端只使用 `textContent` / 文本节点构建 DOM，不回显未信任 HTML；静态资源使用固定白名单。
- HTTP `401` 仅用于配置台会话门禁；邮箱服务商认证错误等业务错误映射为 `400`。

### 发送与可靠性

- 回复/全部回复/转发的收件人、主题与线程头由服务端从源邮件推导；`Bcc` 只写发送信封，不写投递头部。
- 草稿保存返回 `draft_id` + `revision`；发送草稿必须携带精确 revision，修改后返回 `DRAFT_CHANGED`。
- 发送幂等键写入本地 outbox：`mail_send_draft` 使用 `draft:<draft_id>:<revision>`，`mail_send` 支持可选的 8-200 位调用方 `idempotency_key`；同一键不同载荷会被拒绝。
- 非幂等发送失败不自动盲目重试；结果不确定时返回 `DELIVERY_UNKNOWN` 并将 outbox 标记为 `unknown`；已投递但同步已发送副本失败返回 `SENT_SYNC_FAILED`。
- 拒绝/取消/超时确认不会发送；拒绝 `mail_send_draft` 保持草稿不变；拒绝 `mail_send` 不保存草稿。
- 审计日志记录确认决策、结果与载荷 SHA-256，不记录正文。

### 附件与组织操作

- 待发送附件只能由本地 CLI (`mail-mcp attachment stage <file>`) 放入沙箱并生成不透明 `attachment_id`；MCP 工具拒绝任意本地文件路径。
- `mail_get_attachment` 只写入沙箱临时目录，不打开、不执行下载文件；原邮件附件只能通过 `mode=forward` + `include_original_attachments=true` 携带。
- HTML 正文经过清洗，移除脚本、活动内容、远程图片/样式等；输出标注为不可信内容。
- `mail_organize` 不提供永久删除，`trash` 只移动到垃圾箱；单次最多 50 封，且必须属于同一账号。

## 已知边界

- 能控制当前 OS 用户或本地 MCP 宿主的攻击者可以调用已暴露的邮件工具；对这类高风险场景请使用 `confirm` 发送策略并依赖宿主权限确认。
- 使用 `host` 策略或 `confirm` 被接受后，邮件会真实发送；模型或用户误操作的风险不由 `mail-mcp` 承担。
- 本地配置台虽只绑定回环地址，但本机其他进程/浏览器扩展仍可能访问本机端口；会话需要启动令牌，请勿在不可信终端日志或聊天中分享启动 URL。
- `npx` 安装路径依赖 npm 供应链；生产/高安全环境建议固定版本、核对发布产物哈希并优先使用内置运行时的插件包。
- 非官方提供的 OAuth 应用、企业邮箱服务端策略、管理员同意与授权码管理由对应服务商控制。

## 漏洞报告

请通过项目仓库的私密安全报告渠道联系维护者，不要在公开 issue 中附带真实邮箱凭据、OAuth Token、授权码或未脱敏的邮件内容。报告时请说明版本、操作系统、复现步骤与影响范围。
