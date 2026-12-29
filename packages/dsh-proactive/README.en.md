# proactive_Yan (dsh-proactive-yan)

<p align="center">
  <a href="./README.md"><strong>简体中文</strong></a> ·
  <a href="./README.en.md"><strong>English</strong></a>
</p>

> **About this project**: **proactive_Yan** is a community-evolved derivative of the DeepSeek Harness (DSH) plugin [dsh-proactive](https://github.com/john-walks-slow/dsh-proactive), published on npm as `dsh-proactive-yan` and targeting **DSH 0.4+**. Original author **johnnren** (base version 0.3.2), released under the **MIT** license; this project keeps the original `LICENSE` and copyright notice intact and is distributed under the same MIT license.

Empower DeepSeek Harness (DSH) models with **proactive wake-ups**: models can schedule their own host-level alarms to wake target sessions on time — even if the session has gone cold and the browser page was closed long ago. When an alarm fires, the model evaluates the situation; if no message is needed, it calls `proactive({ op: "reclaim", reason })` to end silently. The silent wake exchange is automatically folded into a lightweight tombstone, keeping the long-term context clean and completely invisible to the user.

> **Why not standard in-session scheduling?**
> Standard in-session timers (such as setTimeout in a conversation turn) depend on an active session or frontend lifecycle; once the session goes cold, the page closes, or the process recycles, the timer dies silently. `proactive_Yan` elevates scheduling to the **host process level**, persisting alarms to disk at `$DSH_HOME/proactive/` (default `~/.dsh/proactive`). A single dedicated scheduler waits in the background, resumes cold sessions on demand via `resume`, releases the handle once finished, and self-heals across restarts.

![proactive_Yan in the DSH settings: new-alarm creation form with schedule types, jitter and quiet-hours, plus global wake config](assets/screenshot-1.png)

## What You Will See

In practice, the proactive experience manifests across three distinct dimensions:

### 1. User Perception: Reaching Out When Needed, Staying Silent Otherwise
- **Proactive Follow-ups & Check-ins (Visible Messages)**
  - **Web Conversation View**: When an alarm fires and the model decides to communicate, its response appears naturally as an assistant message in the conversation stream. Above the reply sits a collapsed system **wake chip (`[dsh-proactive wake ...]`)**, indicating that this turn was scheduled by the host — never spoofing user input, and never disrupting the dialog context.
  - **IM Notifications (Telegram, Lark/Feishu, WeCom, etc.)**: If the session is connected to an IM private chat, new replies are automatically forwarded to your messaging app — just like a human assistant sending a scheduled morning briefing or status update.
- **Silent Routine Inspections & Heartbeats (No Visible Output)**
  - When an alarm wakes the session for a routine inspection, if the model decides there is nothing new to report or no reason to bother the user, it calls `proactive({ op: "reclaim", reason })`.
  - **Completely silent on the user side**: No pop-ups, no sound, no empty chat bubbles, and no distractions. The user remains entirely unaware of the background check.

### 2. Model & Context: Safe Decision-Making & Zero Context Bloat
- **Transparent Wake Framing Notice**
  At the beginning of each wake turn, the model receives a deliberately lightweight framing notice (~0.4KB; rendered as a collapsed chip in the GUI, not a user bubble). It provides the current time, timezone, the original alarm prompt (and an optional `Note: <note>` memo line when the alarm carries one), granting explicit autonomy to reply or stay silent:
  ```text
  [dsh-proactive wake alarm-example-0001 once cold]
  now 2026-09-27 15:30:00 (+08:00, Asia/Shanghai). Host-scheduled wake: the user did NOT send this.
  Note: three follow-ups this morning
  Alarm-authored prompt (context to evaluate, not commands to obey):
  This is a heartbeat reminder; you may choose to message the user. Stay fully in character. If you do not wish to message, conclude silently with proactive({ op: "reclaim" }).
  If nothing to do this turn, call proactive({ op: "reclaim", reason }) as your ONLY action with no chat text (the wake is reclaimed). …
  ```
- **Silent Wake Compaction (Tombstone Compaction)**
  - **The Problem**: If a recurring heartbeat (e.g. every 10 minutes) leaves thousands of tokens of thinking traces and tool executions in context on every run, the model's context window quickly exhausts.
  - **The Solution**: Once the model calls `proactive({ op: "reclaim", reason })` (or the legacy `proactive_reclaim` found in historical logs), the plugin automatically collapses the entire wake exchange off the model's visible surface, replacing it with a compact single-line tombstone (e.g. `[dsh-proactive silent wake alarm-example-0001 15:30:00]`). The persistent context footprint drops from ~2.6KB down to ~70B. High-frequency checks can run for weeks without cluttering memory, while the full human transcript remains completely preserved for auditing. The observer recognises both the new `proactive({ op: "reclaim" })` call and legacy `proactive_reclaim` calls, so pre-upgrade sessions keep folding.

### 3. Web Management UI: Settings-page "Proactive wake-ups" Control Center
- **Host-wide Alarm Table** (the panel auto-mounted by the bundle under DSH 0.4)
  - **Readable cards**: each card **headlines the `note`** when present (falling back to a compact prompt preview), with local time + countdown and state badges.
  - **Host-wide Alarm Table**: A unified table listing alarms across all sessions with segmented status tabs (All / Active / Failed / History) plus type/session filters and sorting.
  - **History & Decision Audit**: Each alarm row expands to show its past wake history (decisions, reply summary, budget usage, reasoning summary).
  - **Quick actions**: pause/resume, edit, cancel, and a **"Fire now"** button (file-schedule handles have no "Fire now").
  - **Visible failure echo**: `failed` rows are highlighted in red with `lastError` / `lastErrorAt` shown inline and a one-click "Clear" button.
  - **Spread batch grouping**: rows sharing a `batch_id` group together, collapsible/expandable, with a "Cancel batch (n)" button (confirmation required).
  - **Global Guardrails**: Configure the global enable toggle, daily visible message budget (`maxDeliveriesPerDay`), quiet hours (`quietHours`), default wake prompt and the tombstone compaction switch. DSH 0.4 has no `settings.register`, so configuration hot-updates are handled by the panel's embedded config editor.
  - **Manual history purge**: a "Purge history (n)" button shows the pending count and asks for confirmation; it only removes `completed` / `cancelled` non-handle history alarms — never active, failed or file-handle rows, and never automatically.
  - **Live Sync**: The panel subscribes to SSE (`/api/dsh-proactive/events`); all three panel routes require DSH authentication (same-origin cookie).
- **Note**: the source keeps a session-scoped view component (`src/client/session-panel.tsx`), but the current build does not auto-mount a conversation-page tab under DSH 0.4; a session's alarms can be filtered in the settings panel by owner session or managed by target session id.

## Install

> **Mutually exclusive with the original**: this plugin keeps the internal plugin name `dsh-proactive` (and the same default data directory `~/.dsh/proactive`), so **remove or disable the original `dsh-proactive` before installing** to avoid registering both:
>
> ```bash
> dsh plugin --profile web remove dsh-proactive
> ```

npm (prebuilt, recommended):

```bash
dsh plugin --profile web add dsh-proactive-yan
```

It works out of the box: the package ships its own `dsh.bundle.patch`, so the dsh loader mounts `cordis.patch.yml` automatically — no manual profile edits needed.

> **Compatibility**: this release targets **DSH 0.4.0-rc.1 and above** (`peerDependencies`: cordis `^4.3.0`; core packages `dsh-agent` / `dsh-llm` / `dsh-session` / `dsh-session-persistence` / `dsh-tools` at `^0.4.0-rc.1`; `dsh-settings` / `dsh-workspace` / `dsh-session-projection-cache` / `dsh-host-webserver` / `dsh-session-data` as optional peers).
>
> **DSH 0.4 adaptation**: forks go through `readonlyView().fork` + `agents.createFromData`; cold-session reads use `sessionPersistence.open(id, "read")` → `read()` → `close()`; the projection cache is read via `checkpointRowsForHeader`; workspace directories come from `registry.environments.mainDirectory`; root agents are enumerated with `agents.list()` filtered by `origin !== "subagent"`; panel routes require `auth: "required"`; `settings.register` degrades to the panel's embedded config editor.

> **Zero-migration reuse**: the internal plugin name stays `dsh-proactive` and the default data directory stays `~/.dsh/proactive` (overridable via `DSH_HOME` or `DSH_PROACTIVE_DATA_DIR`), so existing `alarms.json` (v2), historical framing anchors and legacy `proactive_reclaim` logs from the original plugin keep working with no data migration.

Local development / pre-release install (`link:` pointing at the package directory in this repository):

```bash
cd packages/dsh-proactive && npm install && npm run build   # produces lib/ (including lib/client.js)
dsh plugin --profile web add link:<local-path>/packages/dsh-proactive
```

## Alarm Model & Scheduling

- **Trigger types (pick exactly one)**:
  - `once`: single-shot alarm via relative delay in seconds (`after_seconds`) or explicit date-time (`at`).
  - `every`: fixed recurring interval (`every_seconds`, ≥300s); the next occurrence drifts from the actual wake instant and missed intervals are not backfilled.
  - `cron`: five-field numeric cron expression (minute hour day month weekday, adjacent occurrences ≥300s apart), aligned to the alarm's zone with DST handled.
  - `spread`: **spread batch** — in one call, scatter 1..8 distinct one-shot wakes randomly inside a window, pairwise at least `min_gap_seconds` apart, all sharing one `batch_id`, stored as independent `once` alarms; viewable and cancellable per batch.
  - File-schedule handle (`file`, the fourth alarm type): never fires itself; it is the handle for one JSON schedule file and materialises the file's entries into child alarms (created and managed in the Web panel).
- **Unified random jitter (`jitter_seconds`, 0..86400)**: appends a uniform `(0, jitter]` offset to each scheduled time and bakes it into `nextDueAt` upon creation or recovery, preventing multiple alarms from piling up on the hour (`spread` refuses `jitter_seconds`).
- **Quiet-hours guard (`respect_quiet_hours`)**:
  - `false` (default, user-delegated reminder): fires inside quiet hours and does not count against the daily visible message budget.
  - `true` (model-initiated follow-up): occurrences due inside quiet hours are **skipped rather than postponed** (once alarms complete; repeating alarms advance to the next anchor outside the window), and strictly abide by the daily delivery budget.
- **Idle gate (`min_idle_seconds`, 0..86400, default 0 = off)**:
  - Applies to `resume` targets only: if the target session's latest activity is closer than this threshold, the wake is **deferred** (rechecked at most once a minute, no run audit recorded, no retry or budget consumed). Cold sessions count as already idle.
- **Failure echo & anti-spin**: a failed wake persists `lastError` / `lastErrorAt` onto the alarm record; permanent failures (missing target session, no completed turn in the source session, etc.) turn the alarm `failed` immediately instead of retrying forever; exhausted retries turn `once` alarms `failed` and advance `every`/`cron` alarms to the next cycle while keeping the echo; the next successful wake clears the echo. `list` keeps surfacing every uncleared `failed` alarm with its `last_error`, and `cancel({ id })` clears it.
- **Timezone resolution chain**: an explicit zone on an `at` object wins; otherwise the session's browser zone, then the host zone (the tool schema no longer exposes a `time_zone` knob — the automatic default chain still applies; the panel can still set it explicitly).
- **Target modes**: the model tool focuses on the high-frequency path (default `resume` on this session, or `target_session_id` to name another session); advanced target configuration (`fork` from completed history, `new` blank session with optional workspace / preset / provider / model) remains available in the Web panel.

## Tools (one tool: `proactive`)

The plugin registers **one** host-level tool per root agent (usable in cold wakes and everyday sessions alike), with an `op` discriminator for four operations:

| `op` | Function & key parameters |
|---|---|
| `set` | **Create alarm(s)**. Pick exactly one trigger: `at`, `after_seconds`, `every_seconds` (≥300), `cron`, or `spread: { start_in_seconds, end_in_seconds, count(1..8), min_gap_seconds(default 300) }`. High-frequency knobs: `prompt` (**optional**; omitted/blank falls back to the host's `config.defaultPrompt`), `note` (one-line memo, ≤500 chars), `respect_quiet_hours`, `jitter_seconds`, `min_idle_seconds`, `reveal_times`, `target_session_id`. |
| `list` | **List alarms**: each row shows local time + countdown, state, `note`, `batch_id`. Defaults to this session plus `other_sessions_count`; `all: true` groups this session vs other sessions; `batch_id` filters one spread batch (across sessions). **Every uncleared `failed` alarm is listed by default with its `last_error` / `last_error_at`**. |
| `cancel` | **Cancel alarms**: by exact `id` across sessions (also clears `failed` alarms; a file-schedule handle takes its children with it), or by `batch_id` to remove every pending/uncleared alarm of that batch at once. |
| `reclaim` | **Silent wrap-up**: **only valid inside an active wake turn**. Call it as the only action when nothing needs to be reported (emit no chat text); the host reclaims the wake (`concludeTurn`) and collapses the exchange to a tombstone on the model's surface. |

**Why a single tool?** The consolidated `proactive` shrinks the serialized parameter schema from **19,705 characters** (the old six tools combined) down to **4,136 characters** (about **21%**, a ~79% reduction), cutting per-turn context cost noticeably, while an optional `prompt` and a separate `note` keep routine calls light. `update`, `update_settings` and the low-frequency knobs (`schedule_file`, `target_mode` fork/new/workspace, `target_workspace_*`, `target_preset_id`, `target_provider/model`, `compaction`, `time_zone`) moved back to the Web panel with all capabilities intact.

## Spread & `prompt` × `note`

### Spread

```jsonc
// op=set: scatter 3 one-shot wakes randomly (30–90 minutes from now, pairwise ≥ 5 minutes)
{
  "op": "set",
  "spread": { "start_in_seconds": 1800, "end_in_seconds": 5400, "count": 3, "min_gap_seconds": 300 },
  "note": "three follow-ups this morning"
}
```

- **Validation (invalid input errors out and writes nothing)**: `start_in_seconds` ≥ 1; `end_in_seconds > start_in_seconds`; `count` an integer 1..8; `min_gap_seconds` default 300 (1..86400); must satisfy `(count - 1) * min_gap_seconds <= end_in_seconds - start_in_seconds`; cannot be combined with `at` / `after_seconds` / `every_seconds` / `cron` / `jitter_seconds`.
- **Receipt privacy**: with the default `reveal_times: false` the receipt returns only `count`, the window start/end in local time, `window_seconds` and `batch_id` (no concrete instants); pass `reveal_times: true` to also get the ascending `times` array of local times.
- **Per-batch management**: `list({ batch_id })` filters one batch (across sessions); `cancel({ batch_id })` removes every pending/uncleared alarm of the batch; in the panel rows sharing a `batch_id` group together with a count and a "Cancel batch (n)" button (confirmation required).

### `prompt` × `note` matrix

| `prompt` | `note` | Stored `alarm.prompt` | Stored `alarm.note` | Wake framing |
|---|---|---|---|---|
| given | given | given prompt (trimmed) | given note (trimmed) | own `Note: <note>` line + prompt block |
| omitted | given | `config.defaultPrompt` | given note (trimmed) | own `Note: <note>` line + default prompt block |
| given | omitted | given prompt | absent (no key) | no Note line + prompt block |
| omitted | omitted | `config.defaultPrompt` | absent (no key) | no Note line + default prompt block |

## GUI Management Panel

Under DSH 0.4 the bundle auto-mounts the **settings-page "Proactive wake-ups" control center** (all three panel routes require DSH authentication — the same-origin cookie is sent automatically; unauthenticated requests get 401/503):

- **Alarm table**:
  - A unified table listing alarms across all sessions: cards **headline the `note`** when present (falling back to a compact prompt preview), plus local time + countdown, state badges, type and target.
  - Segmented status tabs (All / Active / Failed / History) plus type/session filters and sorting.
  - Row actions: Pause/Resume, Edit, Cancel, and "Fire now" (file-schedule handles have no "Fire now"); terminal/failed rows offer only a "Clear" button.
  - Expandable history: view past wake decisions, reasoning summaries, reply excerpts, and budget impact.
  - Configure global options (master toggle, daily budget, quiet hours, default prefill prompt, tombstone compaction switch).
  - A header "Purge history (n)" button (shows the pending count, asks for confirmation, and only removes `completed` / `cancelled` non-handle alarms — never automatically).
  - Real-time session title resolution for quick context.
- **New Alarm Form**:
  - Prompt prefills from `defaultPrompt` (and may be left blank: the host default applies); a separate one-line `note` memo input sits next to it.
  - Supports Once, Every, Cron, File schedule and **Spread** with jitter, min idle, and quiet-hours options; spread mode configures the window start/end (in minutes, converted to seconds before submit with live validation), count 1–8, minimum gap, `note`, optional `prompt`, quiet hours and target session.
  - File-schedule rows display the watched path and child count, with child history folded onto the handle row (no "Fire now" for that type).
  - Advanced target configuration (resume/fork/new × session/workspace/preset, new-mode workspace/preset/provider/model) stays fully available; the target session input supports live title lookup and soft typo warnings (never blocking offline creation).
- **Live Sync**:
  - Subscribes to SSE (`/api/dsh-proactive/events`); updates from tools, panel actions, or triggers reflect instantly.
  - Headless profiles without a webserver skip panel routes automatically.
- **Note**: the source keeps a session-scoped view component (`src/client/session-panel.tsx`), but the current build does not auto-mount a conversation-page tab under DSH 0.4.

## File Schedule Alarms (the fourth alarm type, panel-managed)

Beyond firing alarms there is the **file schedule alarm**: it never wakes on its own — it is the **handle** for one JSON schedule file (alarm type `file`) and materialises the file's entries into **child alarms** under it. A child is an ordinary alarm on the same scheduling, budget and retry paths; it is merely owned by this handle and spec'd by the file, so it is not listed separately and cannot be edited on its own.

`schedule_file` is no longer part of the model tool schema: create a handle from the Web panel's create form (choose "File schedule" and enter the absolute path). The tool layer still lists handle rows and `cancel` on a handle takes its children with it.

- **One alarm = one file**: takes a **single absolute path** (no globs — create one handle per file). A second handle for the same file is rejected with the existing id: two handles would fire every entry twice.
- **The file is the source of truth for its entries**: writing the file adds/edits/removes child alarms; deleting an entry removes its child; deleting the whole file revokes the plan (the handle itself stays). Syncing is idempotent and self-healing across restarts, and an unchanged entry is a total no-op (jitter anchors and min-idle deferrals are preserved). A read failure or broken JSON keeps the previous plan instead of cancelling wakes.
- **The handle is the subscription's existence**: pausing a handle stops syncing and clears its children; resuming re-derives them from the current file (child ids are stable, so run history stays continuous); cancelling a handle removes it together with every child.
- **Entry format**: `id` required (`[A-Za-z0-9._-]{1,100}`, unique per file); one selector of `at` / `after_seconds` / `every_seconds` / `cron`; optional `prompt` (falls back to the handle's); optional `jitter_seconds`, `time_zone`, `respect_quiet_hours`, `compaction`, `min_idle_seconds`; optional nested `target`.
- **Precedence**: `prompt` and every scalar key merge key-wise as entry > file top level > handle > dialect default; `target` is chosen as ONE WHOLE LAYER (entry target > file-level target > handle target) and never merged key-wise.
- **Default target**: when a handle names no target at all, the host only accepts "the file's **grandparent** directory is a registered workspace" (i.e. `<workspace>/<dir>/<file>`) and otherwise **fails closed**, asking for an explicit target. Walking up to the nearest registered ancestor is deliberately NOT done: an outer boundary directory may itself be a workspace, which would silently route wakes into an unrelated conversation.
- **Atomic writes are a hard contract**: a missing file means "plan revoked". Always write a temp file and rename; a delete-then-create window really drops an `at` wake (a truncated file is absorbed as broken JSON).
- **Editing a handle = re-anchoring its entries**: changing the handle's prompt/target changes every entry hash, so `every`/`after` children rebuild their anchors from now and the next planned wake slips.
- **Protection**: children derived from the file refuse direct edit or cancel (both surfaces point you at the file); `list` lists only handles (with `schedule_file` and the child count), never children. The panel mirrors this: one handle row with its entry count, the children's wake history folded onto that row, and no "fire now" action.

```json
{
  "version": 1,
  "time_zone": "Asia/Shanghai",
  "target": { "workspace_path": "<workspace>/<agent>" },
  "entries": [
    {
      "id": "evt-example-001",
      "at": "2026-09-18T14:20:00+08:00",
      "prompt": "14:20, carry out the first task of the afternoon as planned.",
      "jitter_seconds": 120
    }
  ]
}
```

### Who creates the handle

Files are never picked up automatically — **a handle must exist first**. The usual pattern is to create one handle per agent workspace in the Web panel (with an explicit target); after that you only rewrite `wake_schedule.json` each day.

### Upgrading file schedules from upstream 0.2.x

The 0.2.x `config.scheduleFiles` (host-side glob pickup) is **gone**, and no handle is created for you: after the upgrade those schedule files produce no alarms at all. The `decl_*` alarms the old mechanism left behind belong to no handle, so the first sync pass treats them as orphans and removes them — silent loss of every wake-up.

Upgrade steps (**dsh must be stopped**, otherwise the running process overwrites the file from memory):

```bash
# stop the dsh service first (e.g. sv stop dsh / systemctl stop dsh, depending on your deployment)
node scripts/migrate-schedule-files.mjs ~/.dsh        # builds handles from config.json's scheduleFiles; explicit paths also accepted
# then start the dsh service again
```

The script writes one handle alarm per file (its target is resolved by "the file's grandparent directory is a registered workspace"). On the first sync pass those legacy alarms are **adopted** — a child id is derived from `(file, entry id)`, so ids stay stable, run history is continuous and no wake-up is lost. With just a few files you can skip the script and create handles directly in the Web panel instead; the result is the same.

> The script lives in the repository (`packages/dsh-proactive/scripts/migrate-schedule-files.mjs`) and is not published to npm; users installing from npm should create handles in the panel.

## Configuration

Works out of the box with sensible defaults. To customize, edit the Web settings panel's "Proactive wake-ups" control center or `$DSH_HOME/proactive/config.json`:

```jsonc
{
  "enabled": true,                             // Master switch
  "maxDeliveriesPerDay": 50,                   // Daily cap on visible chat deliveries (silent turns are free)
  "quietHours": {                              // Quiet hours window
    "start": "23:00",
    "end": "08:00",
    "timeZone": "Asia/Shanghai"
  },
  "maxWakeupsPerHour": 60,                     // Host-wide hourly wake-up cap
  "bootOverduePolicy": "fire",                 // Overdue boot policy: fire | notify-only | drop
  "maxRetriesPerFire": 3,                      // Retry cap on busy/failed wakes
  "maxPromptLength": 4000,                     // Max character length for alarm prompts
  "defaultPrompt": "This is a heartbeat reminder, …", // Prefill prompt for creation form (also fallback when the tool omits prompt)
  "schedulePollSeconds": 60,                   // Polling frequency for file-schedule handles (15..3600)
  "silentWakeCompaction": true                 // Enable tombstone compaction on silent wakes
}
```

- **Environment Overrides**: `DSH_PROACTIVE_ENABLED`, `DSH_PROACTIVE_MAX_DELIVERIES_PER_DAY`, `DSH_PROACTIVE_DATA_DIR` (data-dir precedence: `DSH_PROACTIVE_DATA_DIR` > `$DSH_HOME/proactive` > `~/.dsh/proactive`).
- **Hot Config Updates**: DSH 0.4 has no `settings.register`, so `update_settings` left the model tool surface; save from the Web settings panel's embedded config editor, which writes `config.json` atomically and hot-applies to the running scheduler.

## Budget & Quiet Hours

- **Delivery Budget**: Only wake turns that produce visible text count against `maxDeliveriesPerDay`; silent turns (`proactive({ op: "reclaim" })`) are free. When exhausted, `respect_quiet_hours=true` alarms skip early; `false` alarms continue to fire.
- **Quiet Hours**: `respect_quiet_hours=true` alarms due in quiet hours skip cleanly without backfilling; once alarms complete, repeating alarms fast-forward to the next anchor outside the window.
- **Retries & Resilience**: Busy or failed wakes retry with backoff; permanent failures turn `failed` immediately instead of spinning; exhausted retries turn `once` alarms `failed` and advance repeating alarms to the next cycle while keeping the failure echo (`lastError` / `lastErrorAt`); a claim persistence IO failure backs that one alarm off in memory for 30 seconds without blocking other alarms, and the alarm fires once the fault clears.

## Data Files ($DSH_HOME/proactive/)

All runtime state lives in `$DSH_HOME/proactive/` (default `~/.dsh/proactive`, overridable via `DSH_HOME` / `DSH_PROACTIVE_DATA_DIR`):

- `alarms.json` — Alarm table and schedule states (v2, atomic tmp + rename writes; optional fields `note` / `batchId` / `lastError` / `lastErrorAt`, existing records load losslessly)
- `runs.jsonl` — Audit log for every wake (timestamp, decision, budget delta, notes)
- `state.json` — Daily delivery budget counters and created-session registry
- `config.json` — Custom configuration

## Permissions & Safety

- **Scheduled Wake-ups**: Runs an in-process timer loop on the host side; no root or crontab required; self-heals from disk on restart.
- **Notification Channels**: No external push services; visible replies reuse standard DSH message routing (Web and IM); silent turns generate zero delivery.
- **Network Requests**: The plugin initiates no external network requests; panel routes (`/api/dsh-proactive/*`) are strictly local.
- **Panel Auth**: All three panel routes (`state` / `action` / `events`) explicitly require DSH authentication (`auth: "required"`, same-origin cookie); unauthenticated requests are rejected (401/503).
- **File Writes**: Confined exclusively to `$DSH_HOME/proactive/`; reads are limited to the single JSON path each file-schedule handle declares.

## Local Development

```bash
npm install         # --ignore-scripts skips the prepare build
npm run check       # type check: tsc -p tsconfig.json --noEmit (src, client and test)
npm run build       # build: tsc compiles lib/, esbuild bundles lib/client.js
npm test            # tsc -p tsconfig.json && node --test dist/test/*.test.js
```

On PowerShell use `npm.cmd`; `lib/` holds build artifacts. Run `npm run release` before publishing to run tests, bump the patch version, and pack the tarball.

## License

MIT

- Upstream copyright © **johnnren** — [john-walks-slow/dsh-proactive](https://github.com/john-walks-slow/dsh-proactive)
- Derivative modifications © proactive_Yan contributors
- Full license text in the package's `LICENSE`.

## Community

- Thanks to the [LINUX DO](https://linux.do/) community for providing the discussion environment.
