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

通用手机密钥授权由 `PERSONAL_AGENT_MCP_GENERIC_MOBILE=1` 启用，正式启动脚本默认开启，部署可显式设置为 `0` 关闭。复用现有主密钥托管、地址检查、工具发现、加密存储和撤销检查。第三方服务只收到它自己的凭据。

页面通过 PersonalAgent 管理流调用 `mcp_page_services`、`mcp_page_preview`、`mcp_page_confirm`、`mcp_page_call` 和 `mcp_page_revoke`。页面权限单独确认并绑定现有服务授权。查询直接返回原始 MCP 结果，写入先返回短期确认引用，注册表只保存参数摘要。确认时重新校验参数，并通过原子状态更新领取一次执行权。页面读取不占用待确认操作。

仅 `https://www.bonbills.cn/api/reading-mcp` 接收 PA 的微信身份签名。签名覆盖用户、小工具、请求正文及短期时间戳，使用现有业务身份密钥和独立的用途前缀。普通第三方 MCP 不接收该签名。单独复制 MCP Key 无法调用清单数据工具。

## 验收记录

本地账号认证、连接隔离、清单、月报及签名回归通过。PA 在合入最新 master 后，完整 MCP 与控制帧离线回归 688 项通过。独立小工具 WXML、WXSS 编译通过，确认界面七项检查通过，覆盖修改前后字段展示、页面关闭后的旧回调、记录版本变化、两种查询授权、无效范围及其他 MCP 地址。

主号真实微信管理流已通过个人环境 g47825 验证。bonLife 与另一 MCP 地址均可生成加密授权表单并取消，测试没有提交真实 Notion Key。PA 的 [MR !224661](https://git.woa.com/wxg-mp/mmbiz/merge_requests/224661) 已合入，合并提交 `1de4b90724ccdb35c967745c3d42b7ac7d361bdf`。

正式构建 [42716862](https://unibuild.woa.com/unibuild/viewbuilds/GetJobs?build_id=42716862) 使用主线 `0031d8ecb702ed8f21c853dee540c21f83556e9d`，在个人编译机以 Clang、tlinux2 和 PA Docker 目标完成，产品库镜像 `4293196`，源镜像标签 `46696301`，摘要 `sha256:52715491901800c9f940f8353a5963010045926d8d96f9483ceea9a490fc8a8f`。现网发布单 [25233153](https://poseidon.woa.com/web/main/module/task?deploy_id=25233153) 已按默认灰度策略完成全面上线，版本 52，3/3 实例更新，失败和告警均为 0；回退点为版本 51、镜像 `4292387`。

主号从不带个人组路由的正式微信流式入口调用 `mcp_page_services` 返回成功，bonLife 与 DeepWiki 两个地址均生成 32 字节公钥的加密授权表单，随后确认取消；没有提交 Key、启用第三方服务或向其发送书单数据。

独立入口 AppID 尾号 `05e2c1` 的 v0.1.5 已核对平台版本、运行包、头像与「我的小工具」列表一致，完整版本为 `4846379304408399872`，上一版为 `4846369583102246912`。源文件摘要为 `b0ab6067187c1c588b81e0145431ac22db6de0ee33ae2a7908770dd31c7cc5bf`。PA 对话确认显示作品名和字段前后变化，确认前核对记录版本；已补充首次私有查询授权卡片的展示与确认按钮，且只接受 bonLife 端点。

bon 已本人密码登录，主账号迁移后页面显示 Reading List 已连接。通过同一密码会话只读核实本月、上月、今年和去年四个范围，作品名、评分、完整评论、完成时间及分页返回正常。未修改真实书单，也不在公开仓库记录书单内容。

v0.1.3 在手机和同版本服务端截图均复现整页空白。仅移除 `app.json` 的 `lazyCodeLoading` 后，相同业务代码的预览首屏恢复。v0.1.4 保留该修正，并设置输入框高度；已查看该编译包的真实运行截图，标题、四个范围、连接按钮和底部 PA 输入栏均可见。bon 随后确认手机页面显示成功。

v0.1.5 修正服务授权确认协议：通用 Bearer 授权使用加密提交返回的原申请确认号，确认号核对服务地址、完整工具集合并绑定原会话；不调用只支持原试点范围的 V1 确认接口。允许明确取消同会话的旧申请后重新输入绑定码，确认结果不明时不重发。页面授权及 `reading_bind` 继续使用页面 MCP 的短期引用。客户端加密、拒绝、取消、旧申请恢复、未知结果、过期和错误地址七项测试通过；使用 PA 实际代码与当前六个工具定义的隔离协议测试，完成加密授权、服务确认、页面绑定、四范围读取及一次增改删。未使用真实书单做写入测试。

bon 已单独授权共享 PA 合入、正式发布和开启通用 MCP。微信绑定、手机实际操作和双账号真机隔离分别验收，不能用服务端和离线结果代替。独立小工具保留体验版，本次没有正式发布小工具。
