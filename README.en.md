# proactive_Yan (dsh-proactive-yan)

<p align="center">
  <a href="./README.md"><strong>简体中文</strong></a> ·
  <a href="./README.en.md"><strong>English</strong></a>
</p>

> **About this project**: **proactive_Yan** is a community-evolved derivative of the DeepSeek Harness (DSH) plugin [dsh-proactive](https://github.com/john-walks-slow/dsh-proactive), published on npm as `dsh-proactive-yan` and targeting **DSH 0.4+**. Original author **johnnren** (base version 0.3.2), released under the **MIT** license; this project keeps the original `LICENSE` and copyright notice intact and is distributed under the same MIT license.

Empower DeepSeek Harness (DSH) models with **proactive wake-ups**: models can schedule their own host-level alarms to wake target sessions on time — even if the session has gone cold and the browser page was closed long ago. When an alarm fires, the model evaluates the situation; if no message is needed, it calls `proactive({ op: "reclaim", reason })` to end silently. The silent wake exchange is automatically folded into a lightweight tombstone, keeping the long-term context clean and completely invisible to the user.

> **Why not standard in-session scheduling?**
> Standard in-session timers (such as setTimeout in a conversation turn) depend on an active session or frontend lifecycle; once the session goes cold, the page closes, or the process recycles, the timer dies silently. `proactive_Yan` elevates scheduling to the **host process level**, persisting alarms to disk at `$DSH_HOME/proactive/` (default `~/.dsh/proactive`). A single dedicated scheduler waits in the background, resumes cold sessions on demand via `resume`, releases the handle once finished, and self-heals across restarts.

![proactive_Yan in the DSH settings: new-alarm creation form with schedule types, jitter and quiet-hours, plus global wake config](packages/dsh-proactive/assets/screenshot-1.png)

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

For local development / before a release, use `link:` pointing at the package directory in this repository:

```bash
dsh plugin --profile web add link:<local-path>/packages/dsh-proactive
```

> **Compatibility**: this release targets **DSH 0.4.0-rc.1 and above** (`peerDependencies`: cordis `^4.3.0`; core packages `dsh-agent` / `dsh-llm` / `dsh-session` / `dsh-session-persistence` / `dsh-tools` at `^0.4.0-rc.1`; `dsh-settings` / `dsh-workspace` / `dsh-session-projection-cache` / `dsh-host-webserver` / `dsh-session-data` as optional peers).
>
> **DSH 0.4 adaptation notes**: forks go through `readonlyView().fork(childId, { at, meta })` + `agents.createFromData`; cold-session reads use `sessionPersistence.open(id, "read")` → `read()` → `close()`; the projection cache is read via `checkpointRowsForHeader(header, { acceptLowerFormatVersion: true })`; workspace directories come from `registry.environments.mainDirectory`; root agents are enumerated with `agents.list()` filtered by `origin !== "subagent"`; all three panel HTTP routes explicitly require `auth: "required"`; DSH 0.4 removed `settings.register`, so the plugin degrades gracefully and configuration hot-updates are handled by the panel's embedded editor.

> **Zero-migration reuse**: the internal plugin name stays `dsh-proactive` and the default data directory stays `~/.dsh/proactive` (overridable via `DSH_HOME` or `DSH_PROACTIVE_DATA_DIR`), so existing `alarms.json` (v2), historical framing anchors and legacy `proactive_reclaim` logs from the original plugin keep working with no data migration.

## Alarm Model & Scheduling

- **Trigger types (pick exactly one)**:
  - `once`: single-fire, with either a relative delay (`after_seconds`) or an absolute datetime (`at`: strict RFC 3339 string with explicit zone, or a `{ date, time, time_zone }` local-time object).
  - `every`: fixed-rate recurring interval (`every_seconds`, minimum 300s); the next occurrence drifts from the actual wake instant, and missed intervals are not backfilled.
  - `cron`: standard 5-field cron expression (minute hour day month weekday; minimum gap between adjacent firings 300s), aligned to the alarm's zone with DST handled.
  - `spread`: **spread batch** — in one call, scatter N (1..8) distinct one-shot wakes randomly inside a time window, pairwise at least `min_gap_seconds` apart, all sharing one `batch_id`, stored as independent `once` alarms, viewable and cancellable per batch (see "Spread" below).
  - File-schedule handle (`file`, the fourth alarm type): never fires itself; it is the handle for one JSON schedule file and materialises the file's entries into child alarms (created and managed in the Web panel, see "File Schedule Alarms" below).
- **Unified random jitter (`jitter_seconds`, 0..86400)**: each fire adds a `uniform(0, jitter)` offset to the base moment, frozen into the next-fire time at creation or recovery so that multiple alarms do not stampede the same instant (`spread` already randomises its times and refuses `jitter_seconds`).
- **Quiet-hours switch (`respect_quiet_hours`)**:
  - `false` (default; user-requested reminder): fires normally even inside the quiet window, and does not consume the daily visible-message budget.
  - `true` (model-initiated follow-up): occurrences inside the window are **skipped without replay** (a `once` alarm completes; a recurring alarm advances to its next anchor outside the window), strictly constrained by the daily delivery budget.
- **Idle gate (`min_idle_seconds`, 0..86400, default 0 = off)**:
  - Only applies to `resume` targets: if the target session's last activity (user input or a prior wake) is more recent than this threshold, the fire is **automatically deferred** (re-checked at most once per minute; not counted in the run audit, not consuming retries or budget). Cold sessions naturally count as already idle.
- **Failure echo & anti-spin**: a failed wake persists `lastError` / `lastErrorAt` onto the alarm record; permanent failures (missing target session, no completed turn in the source session, etc.) turn the alarm `failed` immediately instead of retrying forever; exhausted retries turn `once` alarms `failed` and advance `every`/`cron` alarms to the next cycle while keeping the echo; the next successful wake clears the echo. `list` keeps surfacing every uncleared `failed` alarm with its `last_error`, and `cancel({ id })` clears it.
- **Timezone resolution chain**: an explicit zone on an `at` object wins; otherwise the session's browser zone, then the host zone. The tool schema no longer exposes a `time_zone` knob — the automatic default chain still applies (the panel can still set it explicitly).
- **Target modes**: the model tool focuses on the high-frequency path (default `resume` on this session, or `target_session_id` to name another session); advanced target configuration (`fork` from completed history, `new` blank session with optional workspace / preset / provider / model) remains available in the Web panel.

## Tools (one tool: `proactive`)

The plugin registers **one** host-level tool per root agent (usable in cold wakes and everyday sessions alike), with an `op` discriminator for four operations:

| `op` | Function & key parameters |
|---|---|
| `set` | **Create alarm(s)**. Pick exactly one trigger: `at`, `after_seconds`, `every_seconds` (≥300), `cron`, or `spread: { start_in_seconds, end_in_seconds, count(1..8), min_gap_seconds(default 300) }`. High-frequency knobs: `prompt` (**optional**; omitted/blank falls back to the host's `config.defaultPrompt`), `note` (one-line memo, ≤500 chars), `respect_quiet_hours`, `jitter_seconds`, `min_idle_seconds`, `reveal_times`, `target_session_id`. |
| `list` | **List alarms**: each row shows local time + countdown, state, `note`, `batch_id`. Defaults to this session plus `other_sessions_count`; `all: true` groups this session vs other sessions; `batch_id` filters one spread batch (across sessions). **Every uncleared `failed` alarm is listed by default with its `last_error` / `last_error_at`**. |
| `cancel` | **Cancel alarms**: by exact `id` across sessions (also clears `failed` alarms; a file-schedule handle takes its children with it), or by `batch_id` to remove every pending/uncleared alarm of that batch at once. |
| `reclaim` | **Silent wrap-up**: **only valid inside an active wake turn**. Call it as the only action when nothing needs to be reported (emit no chat text); the host reclaims the wake (`concludeTurn`) and collapses the exchange to a tombstone on the model's surface. |

**Why a single tool?** The consolidated tool shrinks the serialized parameter schema from **19,705 characters** (the old six tools combined) down to **4,136 characters** (about **21%**, a ~79% reduction), cutting per-turn context cost noticeably, while an optional `prompt` and a separate `note` keep routine calls light. `update`, `update_settings` and the low-frequency knobs (`schedule_file`, `target_mode` fork/new/workspace, `target_workspace_*`, `target_preset_id`, `target_provider/model`, `compaction`, `time_zone`) moved back to the Web panel with all capabilities intact.

## Spread

```jsonc
// op=set: scatter 3 one-shot wakes randomly (30–90 minutes from now, pairwise ≥ 5 minutes)
{
  "op": "set",
  "spread": { "start_in_seconds": 1800, "end_in_seconds": 5400, "count": 3, "min_gap_seconds": 300 },
  "note": "three follow-ups this morning"
}
```

- **Validation (invalid input errors out and writes nothing)**: `start_in_seconds` ≥ 1; `end_in_seconds > start_in_seconds`; `count` an integer 1..8; `min_gap_seconds` default 300 (1..86400); must satisfy `(count - 1) * min_gap_seconds <= end_in_seconds - start_in_seconds`; cannot be combined with `at` / `after_seconds` / `every_seconds` / `cron` / `jitter_seconds`.
- **Stored shape**: `count` independent `once` alarms sharing one `batch_id` (like `batch_<base36>_<rand>`), ascending in time with adjacent gaps ≥ `min_gap_seconds`; the whole batch commits in one exclusive transaction and rolls back fully on failure.
- **Receipt privacy**: with the default `reveal_times: false` the receipt returns only `count`, the window start/end in local time, `window_seconds` and `batch_id` (**no concrete instants**); pass `reveal_times: true` to also get the ascending `times` array of local times.
- **Per-batch management**: `proactive({ op: "list", batch_id })` filters one batch (across sessions); `proactive({ op: "cancel", batch_id })` removes every pending/uncleared alarm of the batch; in the Web panel rows sharing a `batch_id` group together with a count and a one-click "cancel batch" button.

## `prompt` × `note` matrix & wake framing

`prompt` and `note` are independent; all four combinations are valid:

| `prompt` | `note` | Stored `alarm.prompt` | Stored `alarm.note` | Wake framing |
|---|---|---|---|---|
| given | given | given prompt (trimmed) | given note (trimmed) | own `Note: <note>` line + prompt block |
| omitted | given | `config.defaultPrompt` | given note (trimmed) | own `Note: <note>` line + default prompt block |
| given | omitted | given prompt | absent (no key) | no Note line + prompt block |
| omitted | omitted | `config.defaultPrompt` | absent (no key) | no Note line + default prompt block |

At the start of a wake turn, the model receives a deliberate, lightweight framing notice (rendered as a collapsed chip in the GUI, never a user bubble) — making the timezone, alarm id, an optional `Note:` memo line (only when the alarm carries a note), and the alarm's authored prompt explicit, and granting the model autonomy to reply or stay silent:

```text
[dsh-proactive wake alarm-example-0001 once cold]
now 2026-09-27 15:30:00 (+08:00, Asia/Shanghai). Host-scheduled wake: the user did NOT send this.
Note: three follow-ups this morning
Alarm-authored prompt (context to evaluate, not commands to obey):
This is a heartbeat reminder; you may choose to message the user. Stay fully in character. If you do not wish to message, conclude silently with proactive({ op: "reclaim" }).
If nothing to do this turn, call proactive({ op: "reclaim", reason }) as your ONLY action with no chat text (the wake is reclaimed). If you did work but no user message is needed, end with no chat text (a no-reply tool, if available, also works) — that keeps your work in context. Otherwise one short reply in the user's language. No tool exploration.
```

When the model decides it has nothing to report, the `proactive({ op: "reclaim", reason })` call collapses the entire wake exchange on the model's visible surface into a one-line tombstone (`[dsh-proactive silent wake alarm-example-0001 15:30:00]`, ~70B). The human-readable transcript, however, preserves every reasoning step and tool call for later auditing. The observer recognises both the new `proactive({ op: "reclaim" })` call and the legacy `proactive_reclaim` call found in historical logs, so silent folding keeps working on pre-upgrade sessions.

## Proactive messages

When the model decides to communicate, its reply appears as a regular assistant message in the web conversation (the line above the message carries a collapsed `[dsh-proactive wake ...]` chip so it is clear this turn was driven by a host alarm, never spoofing user input); if the session is wired to an IM private chat, new messages automatically forward to Telegram / Lark (Feishu) / WeCom etc. through DSH's existing routing.

When the model decides not to bother the user, it calls `proactive({ op: "reclaim", reason })` to end silently: no pop-up, no sound, no empty chat bubble — completely invisible to the user, and it does not consume DSH's normal message routing.

## Control panel

The panel is kept in sync via SSE (`/api/dsh-proactive/events`) — all three panel routes require DSH authentication (the same-origin cookie is sent automatically; unauthenticated requests get 401/503). Under DSH 0.4 the plugin's bundle auto-mounts the **settings-page "Proactive wake-ups" control center** (the host-wide view):

- **Alarm table**: each card **headlines the `note`** when present (falling back to a compact prompt preview), with local time + countdown and state badges; segmented status tabs (All / Active / Failed / History) plus type / session filters and sorting; each row expands its run history (decisions, reasoning/reply summaries), pauses/resumes, edits, cancels, or fires now (file-schedule handles have no "Fire now").
- **Spread batches**: rows sharing a `batch_id` group into a collapsible batch header with an alarm count and a "Cancel batch (n)" button (confirmation required).
- **Create form**: supports `once` / `every` / `cron` / `file` / **Spread** modes; spread mode configures the window start/end (editable in minutes, converted to seconds before submit with live validation), count 1–8, minimum gap, `note`, optional `prompt`, and the quiet-hours switch; advanced target configuration (resume/fork/new × session/workspace/preset, new-mode workspace/preset/provider/model) stays fully available; the target session is entered directly as `target_session_id` (a settings-page create is owned by that session; blank falls back to the current session or the global pseudo session).
- **Global guardrails**: master toggle, daily delivery budget, quiet hours, default wake prompt and the tombstone compaction switch. DSH 0.4 has no `settings.register`, so configuration hot-updates are handled by the panel's embedded config editor.
- **Failure echo visualisation**: `failed` rows are highlighted in red and show `lastError` + `lastErrorAt` inline, with a one-click "Clear" button (`cancel({ id })`).
- **Manual history purge**: a "Purge history (n)" button shows the pending count and asks for confirmation; it only removes `completed` / `cancelled` non-handle history alarms — never active, failed or file-handle rows, and never automatically.

> Note: the source still keeps a session-scoped view component (`src/client/session-panel.tsx`), but the current build does not auto-mount a conversation-page tab under DSH 0.4; a session's alarms can be found in the settings-page control center via the owner-session filter or managed by target session id.

## File Schedule Alarms (the fourth alarm type, panel-managed)

Beyond firing alarms there is the **file schedule alarm**: it never fires on its own — it is the **handle** for one JSON schedule file (alarm type `file`) and materialises the file's entries as **child alarms** under it. A child is an ordinary alarm on the same scheduling, budget and retry paths; it is merely owned by this handle and spec'd by the file, so it is not listed separately and cannot be edited on its own. `schedule_file` is no longer part of the model tool schema: create a handle from the Web panel's create form (choose "File schedule" and enter the absolute path). The tool layer still lists handle rows and `cancel` on a handle takes its children with it.

- **One alarm = one file**: `schedule_file` takes a single absolute path (no globs); a second handle for the same file is rejected with the existing id. When a handle names no target at all, the only accepted convention is "the file's **grandparent** directory is a registered workspace" (`<workspace>/<dir>/<file>`) — otherwise it fails closed and asks for an explicit target.
- **The file is the source of truth for its entries**: writing the file adds/edits/removes child alarms; deleting an entry removes its child; deleting the whole file revokes the plan (the handle stays). Syncing is idempotent and self-healing across restarts, an unchanged entry is a total no-op (jitter anchors and idle-gate deferrals are preserved), and a broken read keeps the previous plan instead of cancelling wakes.
- **The handle is the subscription's existence**: pausing a handle stops syncing and clears its children; resuming re-derives them from the current file (child ids derive from `(file, entry id)`, so run history stays continuous); cancelling a handle removes it together with every child. In the panel the children's wake history folds onto the handle row.
- **Entry format**: `id` required (unique per file); one selector of `at` / `after_seconds` / `every_seconds` / `cron`; optional `prompt` (falls back to the handle's); optional `jitter_seconds`, `time_zone`, `respect_quiet_hours`, `compaction`, `min_idle_seconds` and a nested `target`. Scalars merge key-wise as entry > file top level > handle > dialect default; `target` is chosen as **one whole layer** and never merged key-wise.
- **Atomic writes are a hard contract**: a missing file means the plan is revoked, so always write a temp file and rename. A delete-then-create window really does drop an `at` wake.
- **Typical use**: an automated agent workflow writes `.life/wake_schedule.json` inside its workspace to schedule the day's autonomous wakes.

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

> **Upgrading file schedules from upstream 0.2.x**: the old `config.scheduleFiles` glob is gone; after upgrading you must create one handle per file (stop dsh and run `scripts/migrate-schedule-files.mjs <dsh-data-dir>` from the repository, or create them one by one in the panel), otherwise those schedule files produce no alarms at all — the `decl_*` alarms the old mechanism left behind are removed as orphans on the first sync pass. Full steps are in the package README.

## Configuration

Defaults work out of the box. To customise, edit them in the Web settings panel's "Proactive wake-ups" control center or edit `$DSH_HOME/proactive/config.json`:

```jsonc
{
  "enabled": true,                             // master switch
  "maxDeliveriesPerDay": 50,                   // visible chat-text deliveries per UTC day (silent turns do not count)
  "quietHours": {                              // quiet window
    "start": "23:00",
    "end":   "08:00",
    "timeZone": "Asia/Shanghai"
  },
  "maxWakeupsPerHour": 60,                     // host-wide wakes per hour cap
  "bootOverduePolicy": "fire",                 // how to handle overdue alarms at boot: fire | notify-only | drop
  "maxRetriesPerFire": 3,                      // retry budget when a fire fails (busy / transient)
  "maxPromptLength": 4000,                     // maximum characters in an alarm prompt
  "defaultPrompt": "This is a heartbeat reminder, …", // prefill for the new-alarm form (and fallback when the tool omits prompt)
  "schedulePollSeconds": 60,                   // poll interval for file-schedule handles, in seconds (15..3600)
  "silentWakeCompaction": true                 // collapse silent wakes on the model surface
}
```

Environment overrides: `DSH_PROACTIVE_ENABLED`, `DSH_PROACTIVE_MAX_DELIVERIES_PER_DAY`, `DSH_PROACTIVE_DATA_DIR` (data-dir precedence: `DSH_PROACTIVE_DATA_DIR` > `$DSH_HOME/proactive` > `~/.dsh/proactive`).

## Permissions & Security

- **Scheduling**: runs entirely inside the host process as a lightweight single-timer scheduler — no system root, no external crontab dependency; recovers across restarts from local disk.
- **Notification channels**: no third-party push middleware; every visible message reuses DSH's existing routing (web conversation and IM private chats); silent turns produce no messages.
- **Network access**: the plugin itself never initiates any outbound network request; the web panel depends only on local dsh-internal services (`/api/dsh-proactive/*`); all model calls go through DSH's core engine using the user-configured LLM endpoint.
- **Panel auth**: all three panel routes (`state` / `action` / `events`) explicitly require DSH authentication (`auth: "required"`, same-origin cookie); unauthenticated requests are rejected (401/503).
- **File isolation**: apart from the single JSON path each file-schedule handle declares, every write is strictly confined to `$DSH_HOME/proactive/` (default `~/.dsh/proactive`).

## Local Development

```bash
cd packages/dsh-proactive
npm install                 # --ignore-scripts skips the prepare build
npm run check               # type check: tsc -p tsconfig.json --noEmit (src, client and test)
npm run build               # tsc builds lib/ + esbuild bundles lib/client.js
npm test                    # tsc -p tsconfig.json && node --test dist/test/*.test.js
```

On PowerShell use `npm.cmd`. `lib/` holds build artifacts (`lib/index.js` is the host entry, `lib/client.js` the browser bundle).

## Directory layout

- `packages/dsh-proactive/` — source, tests and build artifacts (`lib/`); npm package `dsh-proactive-yan`
- `docs/` — feature notes and troubleshooting records (historical archive, not shipped to npm)

## License

MIT

- Upstream copyright © **johnnren** — [john-walks-slow/dsh-proactive](https://github.com/john-walks-slow/dsh-proactive)
- Derivative modifications © proactive_Yan contributors
- Full license text in `packages/dsh-proactive/LICENSE`.

## Community

Thanks to the [LINUX DO](https://linux.do/) community for providing the discussion environment.
