# proactive_Yan（dsh-proactive-yan）

<p align="center">
  <a href="./README.md"><strong>简体中文</strong></a> ·
  <a href="./README.en.md"><strong>English</strong></a>
</p>

> **关于本项目**：proactive_Yan 是 DeepSeek Harness（DSH）插件 [dsh-proactive](https://github.com/john-walks-slow/dsh-proactive) 的社区衍生版，npm 包名 `dsh-proactive-yan`，面向 **DSH 0.4+**。上游原作者为 **johnnren**（基于 0.3.2，MIT 协议）；本项目保留原 `LICENSE` 与版权声明，继续按 MIT 协议发布。

这个插件给 DeepSeek Harness（DSH）加上了宿主级主动唤醒（Proactive Wake-up）：模型可以按需要给自己定闹钟，到点由宿主进程把目标会话叫醒跑一轮。就算会话早已冷却、网页早已关掉，到点照样触发。如果模型醒来评估后觉得没必要打扰，调一次 `proactive({ op: "reclaim", reason })` 就能安静结束，整轮唤醒会自动折成一行墓碑，用户不会收到消息，也不会拖长上下文。

> **为什么不在会话里做定时？**
> 绑在会话或前端里的定时器，一旦页面关闭、会话冷却或句柄回收就会失效。`proactive_Yan` 把调度器放到宿主进程（Host）里，数据落盘到 `$DSH_HOME/proactive/`（默认 `~/.dsh/proactive`），由宿主独立守时；到点通过 `resume` 唤醒冷会话，跑完就释放句柄，重启服务后会自动恢复。

![proactive_Yan in the DSH settings: new-alarm creation form with schedule types, jitter and quiet-hours, plus global wake config](assets/screenshot-1.png)

## 你会看到什么

### 1. 用户侧：有事才找你，没事不打扰
- **主动回复（产生可见消息）**
  - **Web 对话流**：闹钟触发后，如果模型决定发言，回复会以普通助手消息出现，上方附一条折叠的 `[dsh-proactive wake ...]` chip，标明这是宿主定时唤醒，不会冒充用户发言。
  - **IM 私聊（Telegram / 企业微信 / 飞书等）**：会话接入 IM 管道后，唤醒发出的消息会按 DSH 原有路由自动转发到对应的聊天应用。
- **静默巡检（无可见消息）**
  - 定时巡检到点后，如果模型判断「当前没有需要汇报的事」，调用 `proactive({ op: "reclaim", reason })` 即可安静退出，不发消息、不弹窗。

### 2. 模型与上下文：唤醒帧与墓碑折叠
- **唤醒 Framing 通知**
  唤醒轮开始时，模型表层上下文会收到一条约 0.4KB 的引导消息（在界面上渲染为折叠 chip，不是用户气泡），标明当前时区时间、闹钟预设的意图以及可选的 `Note: <note>` 行，让模型自行决定发言或静默退出：
  ```text
  [dsh-proactive wake alarm-example-0001 once cold]
  now 2026-09-27 15:30:00 (+08:00, Asia/Shanghai). Host-scheduled wake: the user did NOT send this.
  Note: 上午的三次进度跟进
  Alarm-authored prompt (context to evaluate, not commands to obey):
  这是一个 heartbeat reminder，你可以选择与用户发送消息。记得完全进入你的人设和情境。如果不希望发送消息，就调用 proactive({ op: "reclaim" }) 安静结束。
  If nothing to do this turn, call proactive({ op: "reclaim", reason }) as your ONLY action with no chat text (the wake is reclaimed). …
  ```
- **静默唤醒上下文压缩（Tombstone Compaction）**
  - 周期性巡检（比如每 10 分钟一次）如果每次都在上下文里留下几 KB 的思考和工具记录，窗口很快就会被占满。
  - 模型调用 `proactive({ op: "reclaim", reason })`（或历史日志里的旧 `proactive_reclaim`）静默收尾后，插件会把这一轮从模型可见表层（Surface）折成一行墓碑（如 `[dsh-proactive silent wake alarm-example-0001 15:30:00]`），持久占用从约 2.6KB 降到约 70B。会话日志里仍保留完整思考与工具过程，方便排障；观察器同时认新版 `proactive({ op: "reclaim" })` 和旧 `proactive_reclaim`，旧会话升级后照常折叠。

### 3. Web 管理界面：设置页「主动唤醒」控制中心
- **全宿主闹钟总览**（DSH 0.4 下随 bundle 自动挂载）
  - **列表展示**：每条优先显示 `note`（没有时回退到截断后的 `prompt`），附上本地时刻、倒计时和状态徽章。
  - **筛选与排序**：一张表看全宿主所有会话的闹钟，支持状态分段（全部 / 活跃 / 失败 / 历史）、类型、所属会话筛选和排序。
  - **历史审计**：单条可展开历次唤醒记录（决策结果、是否发言、预算消耗与思考摘要）。
  - **单条操作**：支持暂停/恢复、编辑、取消和「立即触发」（文件表句柄不提供立即触发）。
  - **失败回声**：`failed` 闹钟整行标红，直接列出 `lastError` / `lastErrorAt` 并提供「清除」按钮。
  - **散布钟批分组**：同一 `batch_id` 的闹钟自动聚成一组，可折叠展开并「撤整批（n）」（二次确认）。
  - **全局护栏配置**：直接调整总开关、每日可见消息限额（`maxDeliveriesPerDay`）、夜间免打扰时段（`quietHours`）、默认提示词和墓碑压缩开关；DSH 0.4 已移除 `settings.register`，热更新由面板内嵌编辑器承担。
  - **手动清理历史**：「清理历史（n）」会标明数量并二次确认，只删除 `completed` / `cancelled` 的非句柄历史闹钟，绝不碰活跃、失败或文件表句柄，也不自动静默删。
  - **实时刷新**：面板订阅 SSE（`/api/dsh-proactive/events`）；三条接口路由都要求 DSH 认证（同源 cookie）。
- **说明**：源码里保留了会话级组件（`src/client/session-panel.tsx`），但当前构建在 DSH 0.4 下不自动挂载会话页 Tab；单个会话的闹钟可在设置页面板按「所属会话」筛选或按目标会话 ID 管理。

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

> **兼容性**：面向 **DSH 0.4.0-rc.1 及以上**（`peerDependencies`：cordis `^4.3.0`；核心包 `dsh-agent` / `dsh-llm` / `dsh-session` / `dsh-session-persistence` / `dsh-tools` 均为 `^0.4.0-rc.1`；`dsh-settings` / `dsh-workspace` / `dsh-session-projection-cache` / `dsh-host-webserver` / `dsh-session-data` 为可选 peer）。
>
> **DSH 0.4 适配**：fork 改用 `readonlyView().fork` + `agents.createFromData`；冷会话读取改用 `sessionPersistence.open(id, "read")` → `read()` → `close()`；投影缓存走 `checkpointRowsForHeader`；工作区目录取 `registry.environments.mainDirectory`；根 agent 枚举改用 `agents.list()` 并过滤 `origin !== "subagent"`；面板路由显式要求 `auth: "required"`；`settings.register` 降级为面板内嵌配置编辑器。

> **沿用原版数据**：内部插件名继续叫 `dsh-proactive`，默认数据目录仍是 `~/.dsh/proactive`（可用 `DSH_HOME` 或 `DSH_PROACTIVE_DATA_DIR` 覆写），原版留下的 `alarms.json`（v2）、历史 framing 锚点和旧 `proactive_reclaim` 日志都能直接继续用。

本地开发或未发布前，用 `link:` 指向包目录：

```bash
cd packages/dsh-proactive && npm install && npm run build   # 生成 lib/（含 lib/client.js）
dsh plugin --profile web add link:<本地路径>/packages/dsh-proactive
```

## 闹钟模型与调度机制

- **调度类型（五选一）**：
  - `once`：单次闹钟，支持相对秒数延迟（`after_seconds`）或绝对时间（`at`）。
  - `every`：固定周期循环（`every_seconds`，至少 300s），下次触发从本次实际唤醒时刻往后推，错过的历史周期不补发。
  - `cron`：五字段标准 cron（分 时 日 月 周，相邻触发至少间隔 300s），按闹钟时区对齐并处理夏令时（DST）。
  - `spread`：散布钟。一次调用在时间窗内随机排布 1 到 8 个互不相同的一次性唤醒，两两间隔不小于 `min_gap_seconds`，共用 `batch_id`，落盘为多条独立 `once`，方便按批查看或一次撤完。
  - 文件表句柄（`file`，第 4 种闹钟类型）：本身从不触发，只作为单个 JSON 时间表文件的句柄把条目同步成子闹钟（在 Web 面板创建和管理）。
- **随机抖动（`jitter_seconds`，0..86400）**：每次触发在基准时刻后叠加 `uniform(0, jitter)` 的随机延迟，并在创建或恢复时固化进下次触发时间，避免整点扎堆（`spread` 不能同时传 `jitter_seconds`）。
- **免打扰开关（`respect_quiet_hours`）**：
  - `false`（默认，用户主动交代的提醒）：在安静时段内照常触发，不扣每日可见消息预算。
  - `true`（模型自主跟进）：落在安静时段内的触发**直接跳过不补发**（`once` 直接结束，循环闹钟跳到窗外下一个时间点），且受每日投递预算约束。
- **静默等待门禁（`min_idle_seconds`，0..86400，默认 0 关闭）**：
  - 只对 `resume` 目标生效：如果目标会话最近一次事件（含用户发言或上一次唤醒）距今不到设定秒数，本次唤醒自动顺延（每分钟最多复查一次，不写 run 记录，也不扣重试和预算）。冷会话直接视为已满足静默条件。
- **失败回声与退避**：唤醒失败把 `lastError` / `lastErrorAt` 写回闹钟记录；目标会话不存在、源会话无已完成回合等永久性错误直接标为 `failed`，不再空转重试。重试耗尽后 `once` 转为 `failed`，`every`/`cron` 推到下一周期并保留失败原因，下一次成功唤醒才清除。`list` 会一直带出未清理的 `failed` 闹钟及其 `last_error`，调用 `cancel({ id })` 即可清掉。
- **时区对齐链**：`at` 对象自带时区优先，其次取会话浏览器时区，最后回退到宿主时区（模型工具不再暴露 `time_zone`，自动沿用默认链；面板仍可手动填写）。
- **目标模式**：模型工具只保留常用路径（默认 `resume` 当前会话，也可传 `target_session_id` 指定目标）；`fork`（从源会话已完成历史分叉子会话）、`new`（每次建新空白会话，可选 workspace / preset / provider / model）等高级配置放在 Web 面板里。

## 工具列表（唯一工具 `proactive`）

插件只为每个 root agent 注册一个 host 级工具 `proactive`（冷唤醒和正常对话里一样可用），通过 `op` 分成四种操作：

| `op` | 功能与核心参数 |
|---|---|
| `set` | **创建闹钟（单条或散布批次）**。触发器五选一：`at`、`after_seconds`、`every_seconds`（≥300）、`cron`、`spread: { start_in_seconds, end_in_seconds, count(1..8), min_gap_seconds(默认 300) }`。常用参数：`prompt`（**可选**，省略或留空时用宿主 `config.defaultPrompt`）、`note`（单行短备忘 ≤500 字符）、`respect_quiet_hours`、`jitter_seconds`、`min_idle_seconds`、`reveal_times`、`target_session_id`。 |
| `list` | **查看闹钟**。每条带本地时刻、倒计时、状态、`note` 和 `batch_id`。默认只列当前会话并附 `other_sessions_count`；传 `all: true` 按「本会话 / 其他会话」分组；传 `batch_id` 跨会话查看指定散布批次。**默认同时列出所有未清理的 `failed` 闹钟及其 `last_error` / `last_error_at`**。 |
| `cancel` | **撤销闹钟**。传精确 `id` 可跨会话撤销（也能直接清掉 `failed` 闹钟；撤文件表句柄连带删掉它的子闹钟）；传 `batch_id` 可一次撤掉该批所有未触发或未清理的闹钟。 |
| `reclaim` | **静默收尾**。**只在活跃唤醒轮里可用**。评估后无事可报时作为唯一动作调用且不输出可见文本，宿主会结束本轮（`concludeTurn`）并把这轮唤醒折成墓碑。 |

**为什么合并成单工具？** 上游 6 个工具的 schema 序列化合计 **19,705 字符**，合并并收拢低频参数后降到 **4,136 字符**（约原来的 **21%**，少了约 79%），每轮上下文轻得多；`prompt` 改可选加上独立 `note`，日常设钟也顺手。`update`、`update_settings` 以及低频高级参数（`schedule_file`、`target_mode` 的 fork/new/workspace、`target_workspace_*`、`target_preset_id`、`target_provider/model`、`compaction`、`time_zone`）收进了 Web 面板，后端功能没有删。

## 散布钟（spread）与 `prompt` × `note`

### 散布钟

```jsonc
// op=set：30~90 分钟后随机散布 3 次一次性唤醒（两两间隔 ≥ 5 分钟）
{
  "op": "set",
  "spread": { "start_in_seconds": 1800, "end_in_seconds": 5400, "count": 3, "min_gap_seconds": 300 },
  "note": "上午的三次进度跟进"
}
```

- **校验规则（不合法直接报错，不写盘）**：`start_in_seconds` ≥ 1；`end_in_seconds > start_in_seconds`；`count` 为 1..8 整数；`min_gap_seconds` 默认 300（1..86400）；必须满足 `(count - 1) * min_gap_seconds <= end_in_seconds - start_in_seconds`；不能与 `at` / `after_seconds` / `every_seconds` / `cron` / `jitter_seconds` 同传。
- **回执隐私**：`reveal_times` 默认 `false`，只回 `count`、窗口起止本地时间、`window_seconds` 和 `batch_id`，不暴露具体时刻；传 `reveal_times: true` 才会返回升序本地时刻 `times`。
- **按批管理**：`list({ batch_id })` 跨会话查看整批；`cancel({ batch_id })` 一次撤掉该批里所有未触发或未清理的闹钟；面板里同批行自动聚成一组，显示条数并带「撤整批（n）」按钮（二次确认）。

### `prompt` × `note` 四组合

| `prompt` | `note` | 落盘 `alarm.prompt` | 落盘 `alarm.note` | 唤醒 framing |
|---|---|---|---|---|
| 有 | 有 | 传入 prompt（trim） | 传入 note（trim） | 有 `Note: <note>` 独立行 + prompt 块 |
| 无 | 有 | `config.defaultPrompt` | 传入 note（trim） | 有 `Note: <note>` 独立行 + 默认 prompt 块 |
| 有 | 无 | 传入 prompt | 不落盘（无该键） | 无 Note 行 + prompt 块 |
| 无 | 无 | `config.defaultPrompt` | 不落盘（无该键） | 无 Note 行 + 默认 prompt 块 |

## GUI 管理面板

在 DSH 0.4 下，插件随 bundle 自动挂载**设置页「主动唤醒」控制中心**（三条接口路由均要求 DSH 认证，同源 cookie 自动带上，未登录返回 401/503）：

- **闹钟总览**：
  - 表格集中列出宿主内所有会话的闹钟，优先显示 `note`（没有时回退到截断后的 `prompt`），配本地时刻、倒计时、状态徽章、类型与目标。
  - 支持状态分段按钮（全部 / 活跃 / 失败 / 历史）、类型/所属会话筛选和排序。
  - 单行可暂停/恢复、编辑、取消和「立即触发」（文件表句柄不提供立即触发）；失败或终态行只提供「清除」按钮。
  - 点击可展开单条闹钟的历史运行记录（唤醒时间、模型决策、思考摘要与回复内容）。
  - 内嵌全局配置编辑器（总开关、每日消息预算、免打扰时段、默认预填文案、墓碑压缩开关）。
  - 头部「清理历史（n）」按钮标明待清理条数并二次确认，只清 `completed` / `cancelled` 非句柄闹钟，不会自动静默删除。
  - 自动解析会话标题，方便分辨闹钟归属。
- **新建闹钟表单**：
  - 指令框默认预填 `defaultPrompt`，**允许留空**（省略时落宿主默认指令）；新增独立的单行 `note` 备忘输入。
  - 支持单次、周期、Cron、文件表和**散布（Spread）**五种模式；散布模式按分钟填窗口起止，提交前换算成秒并实时校验，可配数量（1–8）、最小间隔、`note`、可选 `prompt`、安静时段和目标会话；编辑模式自动禁选 Spread。
  - 文件表行内显示文件路径和当前子条数，子闹钟的唤醒历史折在句柄行下面，不提供「立即触发」。
  - 高级目标区（resume/fork/new × session/workspace/preset，以及 new 的 workspace/preset/provider/model）保留；目标会话输入框支持实时标题探测与软提示，不阻断离线创建。
- **实时同步**：
  - 界面订阅 SSE（`/api/dsh-proactive/events`），工具调用、面板操作或后台调度带来的变更都会实时刷新。
  - 无 webserver 的 headless 部署会自动跳过面板路由，不影响调度器。
- **说明**：源码里保留了会话级组件（`src/client/session-panel.tsx`），但当前构建在 DSH 0.4 下不自动挂载会话页 Tab。

## 文件表闹钟（第四种类型，面板管理）

除常规闹钟外，还有**文件表闹钟**（`type: "file"`）：它自己永远不触发唤醒，只是单个 JSON 时间表文件的句柄，负责把文件条目同步成名下的子闹钟。子闹钟走的是和普通闹钟一样的调度、计费与重试路径，只是由文件维护，因此不单独出现在列表里，也不能单独改。

`schedule_file` 已经从模型工具 schema 收回面板：在 Web 面板创建表单选「文件表」并填绝对路径即可建句柄（工具层仍能 `list` 看到句柄行、`cancel` 句柄连带删子闹钟）。

- **一句柄对一文件**：只接受**单个绝对路径**，不支持 glob（多个文件就建多个句柄）。同一文件只允许建一个句柄，重复建会被拒并提示已有 id，避免每条触发两次。
- **文件是唯一真源**：改文件即可增删改子闹钟；删条目就删对应子闹钟；删掉整个文件等于撤销计划（句柄留着）。同步幂等、重启自愈；条目没变时不动子闹钟，不会打乱抖动锚点和静默等待状态；文件读坏或 JSON 损坏时保留上一版，避免瞬时故障清空唤醒。
- **句柄决定订阅存续**：暂停句柄会停掉同步并清掉子闹钟；恢复时按当前文件重新生成（子闹钟 id 按「文件 + 条目 id」稳定派生，runs 历史连续）；取消句柄会把句柄和全部子闹钟一起删掉。
- **条目规范**：`id` 必填（`[A-Za-z0-9._-]{1,100}`，文件内唯一）；时间选择器四选一（`at` / `after_seconds` / `every_seconds` / `cron`）；`prompt` 可选（缺省用句柄的 prompt）；可选 `jitter_seconds`、`time_zone`、`respect_quiet_hours`、`compaction`、`min_idle_seconds` 和嵌套 `target`。
- **参数优先级**：`prompt` 和标量键按「条目 > 文件顶层 > 句柄闹钟 > 方言默认」逐键覆盖；`target` 则**整层选取**（条目 target > 文件顶层 target > 句柄 target），不跨层混拼。
- **target 缺省**：句柄没填任何 `target_*` 时，只认「文件的**祖父目录**恰好是已注册 workspace」这一约定（`<workspace>/<目录>/<文件>`），否则直接报错并要求显式指定目标。这里刻意不做「向上找最近的已注册 workspace」，防止外层目录本身是工作区时把未注册子目录误指到无关会话。
- **必须原子写**：文件消失会被当作撤销计划。请始终「写临时文件 + rename」；先删后建的瞬间窗口可能真的丢掉一条 `at` 唤醒（截断中间态由 JSON 损坏兜底）。
- **编辑句柄会重排子条目**：改动句柄的 prompt 或 target 会改变所有条目的 hash，`every`/`after` 子闹钟会按当前时刻重建锚点，下一次唤醒会顺延。
- **保护机制**：文件派生的子闹钟不允许单独编辑或取消（会拦截并提示改源文件）；`list` 只列句柄（附 `schedule_file` 和子条数），不列子闹钟。面板里同样一行句柄加子条数，子闹钟的唤醒历史折在该行下，且不提供「立即触发」。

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

### 谁会创建句柄

文件不会自动被读取，**必须先建句柄**。常见做法是自动化流程为每个 agent 工作区在面板里建好句柄（显式指定工作区目标），之后每天只管重写 `wake_schedule.json`，不用再动闹钟。

### 从上游 0.2.x 升级文件表

0.2.x 的 `config.scheduleFiles`（宿主 glob 自动读取）**已删除**，而且**不会**自动补建句柄——升级后这些时间表文件不再产生闹钟，旧机制留下的 `decl_*` 闹钟也会在首轮同步里被当孤儿清掉。

升级步骤（**务必先停 dsh 服务**，否则运行中的进程会用内存状态覆盖写盘）：

```bash
# 先停止 dsh 服务（按你的部署方式，如 sv stop dsh / systemctl stop dsh）
node scripts/migrate-schedule-files.mjs ~/.dsh        # 读 config.json 的 scheduleFiles 建句柄；也可显式传文件路径
# 再启动 dsh 服务
```

脚本会为每个文件写一条句柄闹钟（目标 workspace 按「文件祖父目录是已注册 workspace」判定）。启动后首轮同步会领养这些旧闹钟：子闹钟 id 按「文件 + 条目 id」稳定派生，id 不变、runs 历史连续。文件不多的话也可以不跑脚本，直接在 Web 面板逐个建句柄，效果一样。

> 这个脚本只留在仓库里（`packages/dsh-proactive/scripts/migrate-schedule-files.mjs`），不随 npm 包发布；从 npm 安装请直接在面板建句柄。

## 全局配置（Configuration）

默认配置可以直接用。需要改的话，在 Web 设置页「主动唤醒」控制中心里调，或编辑 `$DSH_HOME/proactive/config.json`：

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
  "schedulePollSeconds": 60,                   // 文件表闹钟的轮询检查周期（秒，15..3600）
  "silentWakeCompaction": true                 // 静默唤醒是否启用墓碑折叠压缩
}
```

- **环境变量覆盖**：支持 `DSH_PROACTIVE_ENABLED`、`DSH_PROACTIVE_MAX_DELIVERIES_PER_DAY`、`DSH_PROACTIVE_DATA_DIR`（数据目录优先级：`DSH_PROACTIVE_DATA_DIR` > `$DSH_HOME/proactive` > `~/.dsh/proactive`）。
- **配置热更新**：DSH 0.4 没有 `settings.register`，`update_settings` 也已移出模型工具表；在 Web 设置页内嵌编辑器保存后，会原子写回 `config.json` 并直接热应用到调度器。

## 预算与安静时段规则

- **可见消息预算**：只有唤醒回合输出了可见聊天文本才扣 1 次每日额度；静默回合（`proactive({ op: "reclaim" })`）不扣预算。额度用完后，`respect_quiet_hours=true` 的自主跟进闹钟会被直接跳过，`false` 的用户提醒照常触发。
- **免打扰安静时段**：`respect_quiet_hours=true` 的闹钟落在安静时段内时**直接跳过不补发**——`once` 直接完结，循环闹钟跳到窗外下一个计划时间点，不会在夜间每分钟反复空转。
- **重试与容灾**：会话忙（busy）或临时失败时按退避重试；永久性错误直接转 `failed` 不再重试；重试耗尽后 `once` 转 `failed`，周期闹钟推到下一周期并保留失败回声（`lastError` / `lastErrorAt`）；认领（claim）持久化遇到 IO 故障时按闹钟单独内存退避 30 秒，不阻塞其他正常闹钟，故障恢复后只触发一次。

## 数据文件存储（$DSH_HOME/proactive/）

所有运行数据都放在 `$DSH_HOME/proactive/`（默认 `~/.dsh/proactive`，可用 `DSH_HOME` / `DSH_PROACTIVE_DATA_DIR` 覆写）：

- `alarms.json` — 闹钟定义与状态表（v2，原子写盘；新增可选字段 `note` / `batchId` / `lastError` / `lastErrorAt`，旧记录无损兼容）
- `runs.jsonl` — 唤醒审计日志（触发时间、决策、预算变化与摘要）
- `state.json` — 每日预算计数及插件自建会话登记
- `config.json` — 全局配置文件

## 权限与安全声明

- **定时唤醒**：只在宿主进程内跑单定时器调度器，不依赖系统 root 或外部 crontab，重启后从本地磁盘恢复。
- **通知渠道**：不接第三方推送服务，可见消息沿用 DSH 原有路由（Web 会话与 IM 私聊），静默回合不发消息。
- **网络访问**：插件本身不发起外部网络请求；Web 面板只调本地 dsh 接口（`/api/dsh-proactive/*`），模型调用由 DSH 引擎按用户配置的端点发出。
- **面板鉴权**：三条面板路由（`state` / `action` / `events`）均声明 `auth: "required"`（同源 cookie），未认证请求返回 401/503。
- **文件隔离**：除了按需读取文件表闹钟显式声明的单个 JSON 路径，写操作只发生在 `$DSH_HOME/proactive/` 目录内。

## 本地开发

```bash
npm install         # 可用 --ignore-scripts 跳过 prepare 构建
npm run check       # 类型检查：tsc -p tsconfig.json --noEmit（含 src、client 与 test）
npm run build       # 编译：tsc 构建 lib/，esbuild 打包 lib/client.js
npm test            # tsc -p tsconfig.json && node --test dist/test/*.test.js
```

Windows PowerShell 下请用 `npm.cmd`；`lib/` 是构建产物。发版前 `npm run release` 会跑全量测试、升 patch 版本并打包。

## License

MIT

- 上游版权 © **johnnren** — [john-walks-slow/dsh-proactive](https://github.com/john-walks-slow/dsh-proactive)
- 衍生修改 © proactive_Yan contributors
- 完整许可文本见包内 `LICENSE`。

## 社区

- 感谢 [LINUX DO](https://linux.do/) 社区提供的交流环境。
