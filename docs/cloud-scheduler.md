# Cloudflare 云端调度

Cloudflare Workers Free + SQLite Durable Object 队列负责触发，Render 免费 Web Service 执行业务逻辑，Turso 保存应用数据。GitHub Actions 不再执行任务，旧工作流和手动入口均已移除，月度备份由同一 Cloudflare 队列执行，Vercel Cron 已移除。

2026-12-23 至 12-31 北京时间临时由 Vercel 正式环境执行队列中的排期及通信窗口请求。2027-01-01 00:00 自动恢复 Render，时限与应用端一致，继续使用原队列与三条 Cron。月度备份始终使用 Render。

| 北京时间 | 工作 |
| --- | --- |
| 00:01、06:01–23:01 | 普通重排、固定今日、具体时刻显隐 |
| 05:01 | 显隐恢复 → 经期归档 → 完整排程（含当天重排），不重复投递小时任务 |
| 07:01 | 阅读日间隐藏 → 小时重排 |
| 12:00 / 17:00 | 经期归档、完整排程 |
| 20:00 | 洗头与阅读显示、经期归档、完整排程 |
| 22:00 | 夜间 routine、未完成运动 |
| 00:00 | 凌晨临时隐藏、固定今日 |
| 每月 1 日 08:10 | Cloudflare 调度 Render 月度备份和 Notion 书影剧月报 |

## 部署

全部自动任务在北京时间 00:30–05:01 暂停，UTC cron 为 `1 0-16,21-23 * * *`；延迟进入休息窗口的任何任务由队列与服务端再次拦截。晨间显隐恢复、经期归档与完整同步在 05:01 依次执行；每日计划邮件已于 2026-11-04 取消。`always-today` 当天完成过时保留下一次日期，次日再固定为当天。

使用官方 Wrangler CLI，固定版本 `4.152.0`，不连接 GitHub Builds。首次部署需要 Cloudflare Workers Scripts Write 权限；日志检查使用 Workers Tail Read。

1. `npx wrangler@4.152.0 login --scopes account:read user:read workers_scripts:write workers_tail:read`
2. `npx wrangler@4.152.0 deploy -c workers/scheduler/wrangler.jsonc`
3. 通过 `wrangler secret put` 或私有临时 JSON 的 `secret bulk` 配置 两枚新生成的独立随机密钥 `SCHEDULER_RUN_SECRET` 和 `DISPATCH_SECRET`，不复制旧生产定时密钥。不得写入仓库、命令行参数或公开日志。
4. Render 生产环境配置 `CLOUD_SCHEDULER_URL` 为部署后的 HTTPS workers.dev 地址，`CLOUD_SCHEDULER_SECRET` 与 `DISPATCH_SECRET` 相同，`CLOUD_SCHEDULER_RUN_SECRET` 与 Worker 的 `SCHEDULER_RUN_SECRET` 相同。沿用已验证的生产密钥，不输出明文。Worker 的 `ORIGIN` 固定为 `https://bonbills.onrender.com`，与自定义域名切换解耦。
5. 禁用并移除 GitHub 三个旧工作流，检查没有旧运行仍在排队；发布 Render 并完成认证、只读数据验证后，启用 Cloudflare Cron。Cron 配置传播可能需要最多 15 分钟。

Worker 固定调用 Render 服务地址，不接受请求方提供目标 URL、任意 action 或邮件指令。公开 HTTP 入口全部检查独立调度密钥。应用的 `scheduler=1` 只在 原有 CRON 或专用调度授权通过后返回精简响应，Cloudflare 不存储应用记录或错误正文。

2026-11-13：已通过原 Worker 所属账号发布版本 `7a93667a-6c1f-4dbc-8e38-0b2fde6d0ac3`。保留原 Durable Object、三条 Cron、Render ORIGIN、月度备份及所有现有密钥；上线部分完成响应识别，未新增定时任务。

2026-12-17 起，完整或小时排期仅缺当天降雨预报时，队列在原任务上保存排期时间，并用专用调度凭据请求 `rain-retry`。重复失败、等待服务就绪与队列重启都保留该范围。成功后仍按原任务类型投递 Orche 记录。运行时间、队列与密钥保持不变。发布顺序为先更新 Render，再更新调度 Worker。

## 检查与恢复

2026-11-14 显隐核查：Cron 持续入队，但北京时间 11:01、12:00／12:01、13:01 的任务在 `/healthz` 就绪阶段连续得到 502，耗尽预热重试后记录 `origin-not-ready`，这些步骤尚未发送业务请求。09:01、10:01 曾进入业务并部分完成，14:01 再次进入业务；随后的 TickTick API 回读确认三个已到点样本均已显示。此事实只能定位到 Render 入口就绪失败，不能仅据 502 断言具体冷启动原因。另已解除订阅失败对 boncal 地点显隐的错误阻断，地点与最新日程占用分别判断。

- BonLog 账号所有者可通过已登录的 `GET /api/ticktick-trips?action=scheduler-status` 读取同一队列的脱敏状态；只返回触发时间、阶段、状态、HTTP 状态和固定失败类别，不触发任务，也不返回密钥或业务记录。
- 所有者可按需读取 `GET /api/outlook-calendar?action=diagnostics&source=0`（source 为订阅索引），对比系统 DNS 与两家公共 DNS 的 IPv4、逐地址 TCP/TLS 连接、原订阅读取、TLS 参数及系统 curl；个人日历另对比微软 `outlook.com` 入口。仅返回阶段、耗时、状态和字节数，不返回私密订阅地址、响应正文或日程，不保存快照、不投递任务。连接只针对固定 Outlook 主机，保留证书校验、不跟随重定向，拒绝私网探测地址；每次读取最多 12–15 秒及 4MB，curl 的订阅地址只经 stdin 传入，不进入命令行参数。
- 点击 Orche 后自动展开排期详情，按本次返回的任务 ID 显示排队、执行、完成或失败；提交成功只代表入队。详情关闭或页面隐藏时暂停状态读取。没有当天快照但已有当日失败记录时，显示失败原因；不将失败显示为空白排期，也不因读取状态触发重跑。
- Worker 的 `[scheduler-origin]` 日志区分就绪探测和业务调用，只保存 HTTP 状态、耗时、响应类型、Render 来源标记和固定失败阶段。`application-json` 且 `rulesComplete=false` 表示应用内规则未完成；非应用响应不能直接当作同一原因。历史无此记录时，不凭 502 状态码断言冷启动。运行日志不保存响应正文、任意响应头、请求地址、凭据或任务内容。
- `GET /status`：附 `Authorization: Bearer <DISPATCH_SECRET>`，返回最近 3 天、最多 200 条队列状态和 `lastCronAt`。仅输出固定阶段、时间、HTTP 状态和失败类别。
- `POST /dispatch`：同样鉴权，JSON `{ "kind": "full", "id": "<唯一请求ID>" }` 或 `kind=hourly`。相同 ID 去重，正在排队或执行的同类请求合并；不发邮件。
- 一次 Durable Object alarm 至多执行一次有超时的业务 HTTP 调用，完成状态持久化后唤醒下一步。调用 Render 前先做一次最长 10 秒、无凭据的只读 `/healthz` 检查；仅收到 `200` 和 `ok: true` 才发业务请求。冷启动、502、加载页或就绪读取超时均由持久队列每 30 秒复查，最多 12 次；此时尚未发送业务请求，不会重复写待办。任务不会依赖 HTTP 客户端保持连接，也不依赖本地进程。
- 排期阶段内的快速恢复仍有上限。Render 未就绪、已确认的临时读取故障、锁占用，以及应用确认可安全重新计算的部分完成，由同一持久任务继续补跑。间隔为 2、4、8、10 分钟，之后最多每 10 分钟一次。成功步骤已确认时直接保留；待补规则从最新来源重新计算。老任务超过 45 分钟、跨上海日期或进入凌晨休息窗口时结束，由原有下一轮定时任务重新读取当前安排。结果不明的写入不直接重发。
- 手动／完整／小时 Orche 每轮成功、部分完成或失败（包括补跑的结果）由 Worker 持久排队，以事件 ID 去重，独立写入同一条 TickTick「Orche 通信窗口」。已有系统失败待办优先沿用原 ID。打开的通信窗口保持高优先级、全天且截止为实际投递时的北京时间当天；保留已关闭状态和人工正文。最近 60 条以最新在前写入正文的自动记录区，完整记录按月保存在 Turso，通过所有者鉴权的 `GET /api/ticktick-trips?action=orche-journal&month=YYYY-MM` 查看。凌晨暂停沿用 00:30–05:01；服务暂不可用时保留待投记录并退避，创建及更新以回读确认。
- 设备通知在 BonLog 的「Orchestrator → 开启失败通知」配置，只对所有者开放。手动任务每个失败轮次通知一次，自动任务同类失败 6 小时内合并，同类成功后可以再次提醒；凌晨正常跳过不发通知。Worker 持久化浏览器推送订阅和待发通知，直接向浏览器推送服务发送空通知，Render 中断时也能送出。通知正文由 BonLog 在本机生成，点击打开当前排期状态。iPhone／iPad 从添加到主屏幕的 BonLog 开启。
- Outlook ICS 的临时网络、超时、429 或 500/502/503/504 响应在服务端只重试读取一次；fetch 连接超时后改用独立 IPv4 HTTPS 连接，沿用 Outlook 主机白名单、证书验证、4MB 上限及禁止重定向。每次最多 15 秒，不重放排程写入。两次均失败则保留旧数据并报告失败，不使用旧日程冒充本轮可用时段。
- 连接超时、网络错误及上游 5xx 显示 Outlook 暂不可用，只有授权／订阅不存在或重定向才建议检查订阅链接；经期读取采用同样分类。遇到多日历同时连接失败，先核对[微软服务状态](https://status.cloud.microsoft/)（页面数据为 `/api/posts/mac` 与 `/api/posts/m365Consumer`），再分析网络；不能仅凭应用超时断言订阅失效或 Render 故障。2026-11-13 已核对微软覆盖 Outlook.com 的大范围服务降级，生产端在 DNS 正常、CPU 和内存未耗尽时仍无法完成 TCP/TLS 连接。微软未恢复期间不借用旧日历排新计划，原有云端任务继续按既定频率尝试。
- Turso 网络中断发生在 SQL 事务提交前时，关闭并回滚该事务后最多重试两次；读事务也可重试。写事务一旦发出 COMMIT，响应不明时立即停止，不重放增量或条件写入。
- 经期导入失败仍执行完整排程并记录失败。旧任务等待超过 45 分钟或跨上海日期则失败，避免过时执行。
- 需要补跑时，检查业务状态后通过 Worker `/dispatch` 或网页 Orche 入口触发。GitHub 不再提供任务执行入口，不能重新启用旧工作流。
- 书影剧月报随既有月度请求执行，使用 Render 的 `NOTION_TOKEN` 读取精确匹配的 Reading List 和上个北京时间自然月的 `Completed`。书含漫画，影为电影，剧含电视剧、动画、综艺。未评分也计数，榜单列各类前三及末位并列，附原评分、完成时间和评论。月报写入 BonLog 已连接的 TickTick 清单，日期为投递当天、全天、高优先级（5）、标题以 🧾 开头，清空具体时刻提醒，长月报的全文通过所有者鉴权链接读取。按月保留 Turso 投递凭据，写入结果不明时只回读核对；Render 日志的 `[reading-recap]` 记录投递状态，失败独立于备份结果。

## 额度

只使用 Workers Free 和 SQLite Durable Objects Free，不升级套餐。免费额度内包含 Cron、持久队列及少量运行状态存储；超额会失败，不能保证平台永远不调整规则。Render 免费实例闲置 15 分钟会休眠，冷启动可能延长一次任务；队列分步继续，不把整个流程塞进一个 15 分钟 Cron 调用。队列串行等待意味着 01 分是触发时间，不是业务完成时间。

官方说明：[Cron](https://developers.cloudflare.com/workers/configuration/cron-triggers/)、[Durable Objects 免费额度](https://developers.cloudflare.com/durable-objects/platform/pricing/)、[alarm 行为](https://developers.cloudflare.com/durable-objects/api/alarms/)。

专用执行密钥只授权 `ticktick-trips` 的 `scheduler=1` 固定动作，原有白名单使用 GET，写入通信窗口仅接受固定 POST `orche-journal` 和结构化事件；不授权账本、照片、账号或月度备份接口。独立 `BACKUP_RUN_SECRET` 对应 Render 的原 `CRON_SECRET`，只用于每月 1 日北京时间 08:10 的备份接口；`MONTHLY_BACKUP_ENABLED=true`，原 Vercel Cron 必须保持关闭。

手动完整重排依次执行 `routine-visibility → life-periods → full`，涵盖所有现行 TickTick 专项处理；不发送邮件。每小时与完整同步均先对齐出门／搬家模板的 10 组二级子任务，保留容器前缀与各自排期。

每天 05:01 起首次有效 replan 在服务端核对当日完整专项同步状态；未成功时补做完整排程（含充电、接车、洗头、洗衣的 TickTick 与 Outlook），全部成功后标记当天完成。接车固定充电次日 07:20–07:40。小时补做不发邮件；接车失败由服务端返回同步失败，现有 Worker 会记录失败。


### 规则配置与结果（2026-11）

`PATCH /api/ticktick-trips?action=rules` 完成版本校验及账号配置保存后，复用现有完整重排队列投递一次任务。投递失败不回滚已保存配置，前端显示「已保存，Orchestrate 未提交」并允许通过 `trigger-replan` 重试。无需新增 Cron、服务、密钥或本机进程。

所有规则入口固定读取一份配置版本，按稳定拓扑顺序计算；实际范围保持原入口语义，范围外前序不可借用历史结果。调度响应只提供 `rulesComplete` 等脱敏结果：全部适用规则完成才视为成功；已确认写入结果的部分完成可触发安全补跑；写入结果未知时保留原状态等待核对。具体规则结果和冲突原因通过登录后的 DoneList／排期详情读取，不进入队列日志。
