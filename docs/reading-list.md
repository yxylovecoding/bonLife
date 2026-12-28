# Reading List

微信独立小工具通过 PA 通用 MCP 调用 bonLife，再由 bonLife 调用当前账号的 Notion。

## 账号绑定

Web 首页的 Notion 入口位于 `/notion`。密码登录后可保存自己的 Notion API Key、断开连接或生成微信绑定码。Key 以账号作为附加隔离条件加密保存，不传入 PA。连接页面的请求固定当前页面账号，其他标签页切换账号后拒绝旧页面提交。

主账号第一次读取连接时，服务端核对旧凭据可访问的数据源是否为已有 Reading List，然后通过 NX 保存到主账号。其他账号不读取旧凭据。断开后保留墓碑，避免旧环境变量令连接复活。月报沿用原收据和 TickTick 任务编号，已确认的月份不重新发送。

微信绑定码有效期为十分钟。PA 在授权页加密提交绑定码，发现工具后由用户确认。执行 `reading_bind` 后，该 MCP 凭据固定到已验证的微信用户和小工具。更新 Notion Key 或解绑会改变连接版本，原 MCP 授权随即失效。

## 接口

- `/api/notion-readinglist?action=connection` 支持 GET、PUT 和 DELETE，仅接受密码验证过的当前账号会话。
- `/api/notion-readinglist?action=bind-code` 接受 POST，返回短期微信绑定码及 MCP 地址。
- `/api/notion-readinglist` 支持按自然月、自然年分页查询，以及带记录版本和请求编号的增改删。
- `/api/reading-mcp` 提供 MCP initialize、tools/list 和 tools/call。

MCP 工具包括 `reading_bind`、`reading_list`、`reading_get`、`reading_create`、`reading_update` 和 `reading_delete`。工具定义列出当前清单的类型和评分原选项，避免 PA 将星数误写成数字。写入请求必须携带唯一 requestId。更新和删除还必须携带从读取结果得到的 revision。未知结果不自动重试，先读取远端记录。

Notion 数据源必须有 Name、Type、Score、评论和 Completed 字段。绑定普通 Notion 账号并不要求存在这个清单。首版不提供其他用户的数据库模板适配。

## PA 配套改动

PA 的公司源码保存在微信开发仓库的独立工作区 `reading-mcp-1228`，不复制到本公开仓库。独立小工具源码保存于开发机 `~/reading-list-1228/miniprogram`。

通用手机密钥授权由 `PERSONAL_AGENT_MCP_GENERIC_MOBILE=1` 启用，复用现有主密钥托管、地址检查、工具发现、加密存储和撤销检查。第三方服务只收到它自己的凭据。

页面通过 PersonalAgent 管理流调用 `mcp_page_services`、`mcp_page_preview`、`mcp_page_confirm`、`mcp_page_call` 和 `mcp_page_revoke`。页面权限单独确认并绑定现有服务授权。查询直接返回原始 MCP 结果，写入先返回短期确认引用，注册表只保存参数摘要。确认时重新校验参数，并通过原子状态更新领取一次执行权。页面读取不占用待确认操作。

仅 `https://www.bonbills.cn/api/reading-mcp` 接收 PA 的微信身份签名。签名覆盖用户、小工具、请求正文及短期时间戳，使用现有业务身份密钥和独立的用途前缀。普通第三方 MCP 不接收该签名。单独复制 MCP Key 无法调用清单数据工具。

## 验收记录

本地账号认证、连接隔离、清单、月报及签名回归通过。PA 完整 MCP 与控制帧离线回归 687 项通过，后续通用授权与原有手机入口兼容回归 15 项通过。独立小工具 WXML、WXSS 编译通过，确认界面三项检查通过，覆盖修改前后字段展示、页面关闭后的旧回调及记录版本变化。

主号真实微信管理流已通过个人环境 g47825 验证。bonLife 与另一 MCP 地址均可生成加密授权表单并取消，测试没有提交真实 Notion Key。PA 分支 `bonyang/reading-mcp-1228` 最新提交 `7b3f823621da`，测试镜像 `46695459`。

独立入口 AppID 尾号 `05e2c1` 的 v0.1.2 已核对平台版本、运行包、头像与「我的小工具」列表一致，完整版本为 `4846305013738323968`，上一版为 `4846281223327268864`。源文件摘要为 `622a1676bbf8c218c453412a1be0aa539d2d4f37c2ddade5c020dc1c64d04e07`。PA 对话确认显示作品名和字段前后变化，确认前核对记录版本。

正式网站目前需要 bon 本人密码登录，首次访问才会触发已验证主账号的连接迁移。实际书单回读尚未完成。共享 PA 正式发布仍等待本次方案约定的单独授权。手机实际操作和双账号真机隔离分别验收，不能用离线结果代替。共享 PA 正式发布和小工具正式发布沿用本次方案的单独授权范围。
