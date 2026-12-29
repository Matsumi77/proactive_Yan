# proactive_Yan（dsh-proactive-yan）

<p align="center">
  <a href="./README.md"><strong>简体中文</strong></a> ·
  <a href="./README.en.md"><strong>English</strong></a>
</p>

> **关于本项目**：proactive_Yan 是 DeepSeek Harness（DSH）插件 [dsh-proactive](https://github.com/john-walks-slow/dsh-proactive) 的社区衍生版，npm 包名 `dsh-proactive-yan`，面向 **DSH 0.4+**。上游原作者为 **johnnren**（基于 0.3.2，MIT 协议）；本项目保留原 `LICENSE` 与版权声明，继续按 MIT 协议发布。

这个插件给 DeepSeek Harness（DSH）加上了宿主级主动唤醒（Proactive Wake-up）：模型可以按需要给自己定闹钟，到点由宿主进程把目标会话叫醒跑一轮。就算会话早已冷却、网页早已关掉，到点照样触发。如果模型醒来评估后觉得没必要打扰，调一次 `proactive({ op: "reclaim", reason })` 就能安静结束，整轮唤醒会自动折成一行墓碑，用户不会收到消息，也不会拖长上下文。

> **为什么不在会话里做定时？**
> 绑在会话或前端里的定时器，一旦页面关闭、会话冷却或句柄回收就会失效。`proactive_Yan` 把调度器放到宿主进程（Host）里，数据落盘到 `$DSH_HOME/proactive/`（默认 `~/.dsh/proactive`），由宿主独立守时；到点通过 `resume` 唤醒冷会话，跑完就释放句柄，重启服务后会自动恢复。

![proactive_Yan in the DSH settings: new-alarm creation form with schedule types, jitter and quiet-hours, plus global wake config](packages/dsh-proactive/assets/screenshot-1.png)

## 安装

> **与原版互斥**：本插件的内部插件名仍为 `dsh-proactive`，默认数据目录同为 `~/.dsh/proactive`。**安装前请先移除或停用原版 `dsh-proactive`**，避免两个插件同时注册：
>
> ```bash
> dsh plugin --profile web remove dsh-proactive
> ```

通过 npm 安装（预构建，推荐）：

```bash
dsh plugin --profile web add dsh-proactive-yan
```

包内自带 `dsh.bundle.patch`，dsh loader 会自动挂载 `cordis.patch.yml`，不需要手动改 profile 配置。

本地开发或尚未发布时，可以用 `link:` 直接指向包目录：

```bash
dsh plugin --profile web add link:<本地路径>/packages/dsh-proactive
```

> **兼容性**：面向 **DSH 0.4.0-rc.1 及以上**（`peerDependencies`：cordis `^4.3.0`，核心包 `dsh-agent` / `dsh-llm` / `dsh-session` / `dsh-session-persistence` / `dsh-tools` 均为 `^0.4.0-rc.1`；`dsh-settings` / `dsh-workspace` / `dsh-session-projection-cache` / `dsh-host-webserver` / `dsh-session-data` 为可选 peer）。
>
> **DSH 0.4 适配要点**：fork 目标改用 `readonlyView().fork(childId, { at, meta })` + `agents.createFromData`；冷会话读取改用 `sessionPersistence.open(id, "read")` → `read()` → `close()`；投影缓存读 `checkpointRowsForHeader(header, { acceptLowerFormatVersion: true })`；工作区目录取自 `registry.environments.mainDirectory`；根 agent 枚举改用 `agents.list()` 并过滤 `origin !== "subagent"`；三条面板 HTTP 路由均显式声明 `auth: "required"`；DSH 0.4 已去掉 `settings.register`，全局配置热更新改由面板内嵌编辑器处理。

> **沿用原版数据**：内部插件名继续叫 `dsh-proactive`，默认数据目录仍是 `~/.dsh/proactive`（可用 `DSH_HOME` 或 `DSH_PROACTIVE_DATA_DIR` 覆写）。原版留下的 `alarms.json`（v2）、历史 framing 锚点和旧 `proactive_reclaim` 日志都能直接读取，不需要迁移。

## 闹钟模型与调度机制

- **调度类型（五选一）**：
  - `once`：单次闹钟，支持相对秒数延迟（`after_seconds`）或绝对时间（`at`，严格 RFC 3339 带时区字符串，或 `{ date, time, time_zone }` 本地时间对象）。
  - `every`：固定周期循环（`every_seconds`，至少 300s），下次触发从本次实际唤醒时间往后推，错过的历史周期不补发。
  - `cron`：五字段标准 cron（分 时 日 月 周，相邻触发至少间隔 300s），按闹钟时区对齐，支持夏令时（DST）。
  - `spread`：散布钟。一次调用在指定时间窗里随机排布 1 到 8 个互不相同的一次性唤醒，相邻两点间隔不小于 `min_gap_seconds`，共用同一个 `batch_id`，落盘为多条独立 `once` 闹钟，方便按批查看或一次撤完（见下文「散布钟」）。
  - 文件表句柄（`file`，第 4 种闹钟类型）：本身从不触发，只作为单个 JSON 时间表文件的句柄，把文件条目同步成子闹钟（在 Web 面板里创建和管理，见下文「文件表闹钟」）。
- **随机抖动（`jitter_seconds`，0..86400）**：每次触发在基准时刻后叠加 `uniform(0, jitter)` 的随机延迟，并在创建或恢复时固化进下次触发时间，避免多个闹钟在整点扎堆（`spread` 自带随机布点，不能再同时传 `jitter_seconds`）。
- **免打扰开关（`respect_quiet_hours`）**：
  - `false`（默认，用户主动交代的提醒）：在安静时段内照常触发，不扣每日可见消息预算。
  - `true`（模型自主跟进）：落在安静时段内的触发**直接跳过不补发**（`once` 直接结束，循环闹钟跳到窗外下一个时间点），且受每日投递预算约束。
- **静默等待门禁（`min_idle_seconds`，0..86400，默认 0 关闭）**：
  - 只对 `resume` 目标生效：如果目标会话最近一次事件（含用户发言或上一次唤醒）距今不到设定秒数，本次唤醒会自动顺延（每分钟最多复查一次，不写 run 记录，也不扣重试和预算）。冷会话直接视为已满足静默条件。
- **失败回声与退避**：唤醒失败会把 `lastError` / `lastErrorAt` 写回闹钟记录；目标会话不存在、源会话没有已完成回合等永久性错误会直接标为 `failed`，不再反复重试。重试耗尽后，`once` 转为 `failed`，`every`/`cron` 推到下一周期并保留失败原因，直到下一次成功唤醒才清除。`list` 会一直带出未清理的 `failed` 闹钟和 `last_error`，调用 `cancel({ id })` 就能清掉。
- **时区对齐链**：`at` 对象自带的时区优先，其次是会话的浏览器时区，最后回退到宿主时区（模型工具不再暴露 `time_zone` 参数，自动沿用默认链；Web 面板里仍可手动指定）。
- **目标模式**：模型工具只保留常用路径（默认 `resume` 当前会话，也可传 `target_session_id` 指定别的会话）；`fork`（从源会话已完成历史分叉出子会话）、`new`（每次建新空白会话，可选 workspace / preset / provider / model）等高级选项放在 Web 面板里。

## 工具列表（唯一工具 `proactive`）

插件只为每个 root agent 注册一个 host 级工具 `proactive`（冷唤醒和正常对话里一样可用），通过 `op` 分成四种操作：

| `op` | 功能与核心参数 |
|---|---|
| `set` | **创建闹钟（单条或散布批次）**。触发器五选一：`at`、`after_seconds`、`every_seconds`（≥300）、`cron`、`spread: { start_in_seconds, end_in_seconds, count(1..8), min_gap_seconds(默认 300) }`。常用参数：`prompt`（**可选**，省略或留空时用宿主 `config.defaultPrompt`）、`note`（单行短备忘，≤500 字符）、`respect_quiet_hours`、`jitter_seconds`、`min_idle_seconds`、`reveal_times`、`target_session_id`。 |
| `list` | **查看闹钟**。每条带本地时刻、倒计时、状态、`note` 和 `batch_id`。默认只列当前会话并附 `other_sessions_count`；传 `all: true` 按「本会话 / 其他会话」分组；传 `batch_id` 跨会话查看指定散布批次。**默认同时列出所有未清理的 `failed` 闹钟及其 `last_error` / `last_error_at`**。 |
| `cancel` | **撤销闹钟**。传精确 `id` 可跨会话撤销（也能直接清掉 `failed` 闹钟；撤文件表句柄会连带删掉它的子闹钟）；传 `batch_id` 可一次撤掉该批所有未触发或未清理的闹钟。 |
| `reclaim` | **静默收尾**。**只在活跃唤醒轮里可用**。评估后无事可报时作为唯一动作调用且不输出可见文本，宿主会结束本轮（`concludeTurn`）并把这轮唤醒折成墓碑。 |

**为什么合并成单工具？** 上游 6 个工具的 schema 序列化合计 **19,705 字符**，合并并收拢低频参数后降到 **4,136 字符**（约原来的 **21%**，少了约 79%），每轮少占不少上下文；`prompt` 改可选、再配上独立 `note`，日常设钟也省事。`update`、`update_settings` 和低频高级参数（`schedule_file`、`target_mode` 的 fork/new/workspace、`target_workspace_*`、`target_preset_id`、`target_provider/model`、`compaction`、`time_zone`）挪回了 Web 面板，后端功能并没有删。

## 散布钟（spread）

```jsonc
// op=set，一次调用随机散布 3 个一次性唤醒（30~90 分钟后，两两间隔 ≥ 5 分钟）
{
  "op": "set",
  "spread": { "start_in_seconds": 1800, "end_in_seconds": 5400, "count": 3, "min_gap_seconds": 300 },
  "note": "上午的三次进度跟进"
}
```

- **校验规则（不合法直接报错，不写盘）**：`start_in_seconds` ≥ 1；`end_in_seconds > start_in_seconds`；`count` 为 1..8 的整数；`min_gap_seconds` 默认 300（1..86400）；必须满足 `(count - 1) * min_gap_seconds <= end_in_seconds - start_in_seconds`；不能与 `at` / `after_seconds` / `every_seconds` / `cron` / `jitter_seconds` 同传。
- **落盘形态**：生成 `count` 条独立 `once` 闹钟，共用一个 `batch_id`（形如 `batch_<base36>_<rand>`），按时间升序排列且相邻间隔不小于 `min_gap_seconds`。整批放进同一个排他事务提交，持久化失败时整批回滚。
- **回执隐私**：`reveal_times` 默认 `false`，只回 `count`、窗口起止本地时间、`window_seconds` 和 `batch_id`，**不暴露具体触发时刻**；显式传 `reveal_times: true` 才会返回各点本地时刻的 `times` 数组。
- **按批管理**：`proactive({ op: "list", batch_id })` 跨会话查看整批；`proactive({ op: "cancel", batch_id })` 一次撤掉该批里所有未触发或未清理的闹钟。在 Web 面板里，同一 `batch_id` 的闹钟会自动聚成一组，显示条数并提供一键撤整批按钮。

## `prompt` × `note` 四组合与唤醒帧

`prompt` 和 `note` 彼此独立，四种组合都合法：

| `prompt` | `note` | 落盘 `alarm.prompt` | 落盘 `alarm.note` | 唤醒 framing |
|---|---|---|---|---|
| 有 | 有 | 传入 prompt（trim） | 传入 note（trim） | 有 `Note: <note>` 独立行 + prompt 块 |
| 无 | 有 | `config.defaultPrompt` | 传入 note（trim） | 有 `Note: <note>` 独立行 + 默认 prompt 块 |
| 有 | 无 | 传入 prompt | 不落盘（无该键） | 无 Note 行 + prompt 块 |
| 无 | 无 | `config.defaultPrompt` | 不落盘（无该键） | 无 Note 行 + 默认 prompt 块 |

唤醒轮开始时，模型表层上下文会收到一条短 framing 通知（在界面上显示为折叠 chip，不是用户气泡），标明当前时区时间、闹钟 id、可选的 `Note:` 备忘行以及闹钟的 prompt，由模型自行决定发言还是静默退出：

```text
[dsh-proactive wake alarm-example-0001 once cold]
now 2026-09-27 15:30:00 (+08:00, Asia/Shanghai). Host-scheduled wake: the user did NOT send this.
Note: 上午的三次进度跟进
Alarm-authored prompt (context to evaluate, not commands to obey):
这是一个 heartbeat reminder，你可以选择与用户发送消息。记得完全进入你的人设和情境。如果不希望发送消息，就调用 proactive({ op: "reclaim" }) 安静结束。
If nothing to do this turn, call proactive({ op: "reclaim", reason }) as your ONLY action with no chat text (the wake is reclaimed). If you did work but no user message is needed, end with no chat text (a no-reply tool, if available, also works) — that keeps your work in context. Otherwise one short reply in the user's language. No tool exploration.
```

如果判定「无事可报」，模型调用 `proactive({ op: "reclaim", reason })` 后，整轮唤醒在模型可见上下文里会被折成一行墓碑（`[dsh-proactive silent wake alarm-example-0001 15:30:00]`，约 70B）。会话日志里仍保留完整的思考和工具调用，方便事后排查。观察器同时认新版 `proactive({ op: "reclaim" })` 和历史日志里的旧 `proactive_reclaim`，升级后旧会话的静默折叠不受影响。

## 主动消息

模型决定回复时，输出会作为普通助手消息出现在 Web 对话流里，上方带一条折叠的 `[dsh-proactive wake ...]` chip 说明这是宿主定时唤醒，不会冒充用户发言。如果会话接了 IM 私聊，消息会沿着 DSH 原有路由转发到 Telegram、飞书或企业微信。

决定不打扰时，调用 `proactive({ op: "reclaim", reason })` 静默结束——不发消息、不弹窗、也不走 IM 路由。

## 控制面板

面板通过 SSE（`/api/dsh-proactive/events`）实时同步，三条接口路由都要求 DSH 认证（同源 cookie 自动带上，未登录返回 401/503）。在 DSH 0.4 下，插件随 bundle 自动挂载**设置页「主动唤醒」控制中心**（全宿主视图）：

- **闹钟总览**：列表优先显示 `note`（没有时回退到截断后的 `prompt`），附上本地时刻、倒计时和状态徽章。支持按状态（全部 / 活跃 / 失败 / 历史）、类型、所属会话筛选和排序；单条可展开运行历史（每次唤醒的决策、思考摘要和回复摘要），并支持暂停/恢复、编辑、取消、立即触发（文件表句柄不提供立即触发）。
- **散布钟与批管理**：同一 `batch_id` 的闹钟自动聚成一组，可折叠展开，带「撤整批（n）」按钮并有二次确认。
- **创建表单**：支持 `once` / `every` / `cron` / `file` / **散布（Spread）** 五种模式。散布模式按分钟填窗口起止，提交前换算成秒并在前端实时校验，可设数量（1–8）、最小间隔、`note`、可选 `prompt` 和安静时段开关；编辑已有闹钟时会自动禁选 Spread，避免误提交。原有高级目标配置（resume/fork/new × session/workspace/preset，以及 new 的 workspace/preset/provider/model）都在；也可以直接填 `target_session_id`（新建即归属该会话，留空则回退到当前会话或全局伪会话）。
- **全局护栏配置**：可调总开关、每日投递上限、夜间免打扰时段、默认 prompt 和墓碑压缩开关。因为 DSH 0.4 没有 `settings.register`，配置热更新直接由面板内嵌编辑器落盘并生效。
- **失败回声**：`failed` 闹钟整行标红，直接列出 `lastError` 和 `lastErrorAt`，并提供「清除」按钮（调用 `cancel({ id })`）。
- **手动清理历史**：「清理历史（n）」会标明待清理数量并做二次确认，只删除 `completed` / `cancelled` 的非句柄历史闹钟，绝不碰活跃、失败或文件表句柄，也不会在后台偷偷自动删。

> 说明：源码里保留了会话级组件（`src/client/session-panel.tsx`），但当前构建在 DSH 0.4 下不自动挂载会话页 Tab；单个会话的闹钟可以在设置页控制中心里按「所属会话」筛选，或按目标会话 ID 管理。

## 文件表闹钟（第四种类型，面板管理）

除常规闹钟外，插件还支持**文件表闹钟**（`type: "file"`）：它自己不触发唤醒，只是单个 JSON 时间表文件的句柄，负责把文件里的条目同步成名下的子闹钟。子闹钟走的是和普通闹钟一样的调度、计费与重试流程，只是由文件驱动，所以不单独出现在列表里，也不能单独修改。`schedule_file` 已经从模型工具 schema 收回 Web 面板：在创建表单选「文件表」并填绝对路径即可（工具层仍能通过 `list` 看到句柄，也能 `cancel` 句柄连带清掉它的子闹钟）。

- **一句柄对一文件**：只接受单个绝对路径，不支持 glob；同一文件只允许建一个句柄，重复建会被拒并提示已有 id。没填目标时，只认「文件的祖父目录恰好是已注册 workspace」这一种约定（`<workspace>/<dir>/<file>`），否则报错要求显式指定目标。
- **文件是唯一真源**：改文件就能增删改子闹钟；删条目就删子闹钟；删掉文件相当于清空计划（句柄留着）。同步是幂等的，重启后会自愈；条目没变时不动子闹钟，不会打乱抖动锚点或静默等待状态；文件读坏或 JSON 损坏时保留上一版，避免瞬时故障清空唤醒。
- **句柄决定订阅存续**：暂停句柄会停掉同步并清掉子闹钟；恢复时按当前文件重新生成（子闹钟 id 按「文件 + 条目 id」稳定派生，runs 历史不断）；取消句柄会把句柄和全部子闹钟一起删掉。面板里，子闹钟的唤醒历史折在句柄行下面。
- **条目规范**：`id` 必填（文件内唯一）；时间选择器四选一（`at` / `after_seconds` / `every_seconds` / `cron`）；`prompt` 可选（缺省用句柄的 prompt）；可选 `jitter_seconds`、`time_zone`、`respect_quiet_hours`、`compaction`、`min_idle_seconds` 和嵌套 `target`。标量字段按「条目 > 文件顶层 > 句柄 > 方言默认」逐键覆盖，`target` 则**整层选取**，不跨层混拼。
- **必须原子写**：文件一旦消失就会被当作撤销计划，请始终「写临时文件 + rename」；先删后建的瞬间窗口可能真的丢掉一条 `at` 唤醒。
- **典型用法**：自动化 agent 在工作区里写 `.life/wake_schedule.json`，排好当天的自主唤醒。

```json
{
  "version": 1,
  "time_zone": "Asia/Shanghai",
  "target": { "workspace_path": "<workspace>/<agent>" },
  "entries": [
    {
      "id": "evt-example-001",
      "at": "2026-09-18T14:20:00+08:00",
      "prompt": "14:20，按计划执行下午的第一项任务。",
      "jitter_seconds": 120
    }
  ]
}
```

> **从上游 0.2.x 升级文件表**：旧版 `config.scheduleFiles` 全局 glob 已经删掉，升级后必须为每个文件建一个句柄（先停 dsh，再跑仓库里的 `scripts/migrate-schedule-files.mjs <dsh 数据目录>`，或者在面板里逐个建），不然旧机制留下的 `decl_*` 闹钟会在首轮同步里被当孤儿清掉。详细步骤见包内 README。

## 全局配置（Configuration）

默认配置可以直接用。需要调整的话，在 Web 设置页「主动唤醒」控制中心里改，或者直接编辑 `$DSH_HOME/proactive/config.json`：

```jsonc
{
  "enabled": true,                             // 插件全局总开关
  "maxDeliveriesPerDay": 50,                   // 每 UTC 日可见聊天文本投递限额（静默回合不扣额度）
  "quietHours": {                              // 免打扰安静时段
    "start": "23:00",
    "end": "08:00",
    "timeZone": "Asia/Shanghai"
  },
  "maxWakeupsPerHour": 60,                     // 全宿主每小时最大唤醒次数上限
  "bootOverduePolicy": "fire",                 // 启动时在途过期闹钟处理策略：fire | notify-only | drop
  "maxRetriesPerFire": 3,                      // 单次唤醒遇 busy/failed 时的重试上限
  "maxPromptLength": 4000,                     // 闹钟 prompt 最大字符长度
  "defaultPrompt": "这是一个 heartbeat reminder，…", // 新建闹钟表单的默认预填文案（也是工具省略 prompt 时的缺省值）
  "schedulePollSeconds": 60,                   // 文件表句柄的轮询检查周期（秒，15..3600）
  "silentWakeCompaction": true                 // 静默唤醒是否启用墓碑折叠压缩
}
```

也支持环境变量覆盖：`DSH_PROACTIVE_ENABLED`、`DSH_PROACTIVE_MAX_DELIVERIES_PER_DAY`、`DSH_PROACTIVE_DATA_DIR`（数据目录优先级：`DSH_PROACTIVE_DATA_DIR` > `$DSH_HOME/proactive` > `~/.dsh/proactive`）。

## 权限与安全声明

- **定时唤醒**：只在宿主进程内跑单定时器调度器，不依赖系统 root 或外部 crontab，服务重启后从本地磁盘恢复。
- **通知渠道**：不接第三方推送服务，可见消息沿用 DSH 现有路由（Web 会话与 IM 私聊），静默回合不发消息。
- **网络访问**：插件本身不发起外部网络请求；Web 面板只调本地 dsh 接口（`/api/dsh-proactive/*`），模型请求由 DSH 引擎按用户配置的端点发出。
- **面板鉴权**：三条面板路由（`state` / `action` / `events`）均声明 `auth: "required"`（同源 cookie），未认证请求返回 401/503。
- **文件隔离**：除了按需读取文件表闹钟显式声明的单个 JSON 路径，写操作只发生在 `$DSH_HOME/proactive/`（默认 `~/.dsh/proactive`）目录内。

## 本地开发

```bash
cd packages/dsh-proactive
npm install                 # 可用 --ignore-scripts 跳过 prepare 构建
npm run check               # 类型检查：tsc -p tsconfig.json --noEmit（含 src、client 与 test）
npm run build               # tsc 构建 lib/ + esbuild 打包 lib/client.js
npm test                    # tsc -p tsconfig.json && node --test dist/test/*.test.js
```

Windows PowerShell 下请用 `npm.cmd`。`lib/` 是构建产物（`lib/index.js` 为 host 入口，`lib/client.js` 为浏览器端 bundle）。

## 目录结构

- `packages/dsh-proactive/` — 插件源码、测试与构建产物（`lib/`），npm 包 `dsh-proactive-yan`
- `docs/` — 特性与问题排查记录（历史归档，不随 npm 包发布）

## License

MIT

- 上游版权 © **johnnren** — [john-walks-slow/dsh-proactive](https://github.com/john-walks-slow/dsh-proactive)
- 衍生修改 © proactive_Yan contributors
- 完整许可文本见 `packages/dsh-proactive/LICENSE`。

## 社区

感谢 [LINUX DO](https://linux.do/) 社区提供的交流环境。
