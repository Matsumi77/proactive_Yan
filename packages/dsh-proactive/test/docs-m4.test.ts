/**
 * M4 open-source release-surface regressions: the four READMEs carry the
 * upstream attribution + single-tool facts and stay privacy-clean; the local
 * cache dir is gone and .gitignore covers tooling artifacts.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { userInfo } from "node:os";
import { fileURLToPath } from "node:url";

function read(relativeUrl: string): string {
  return readFileSync(fileURLToPath(new URL(relativeUrl, import.meta.url)), "utf8");
}

const READMES: Array<{ path: string; text: string; zh: boolean }> = [
  { path: "README.md (repo root)", text: read("../../../../README.md"), zh: true },
  { path: "README.en.md (repo root)", text: read("../../../../README.en.md"), zh: false },
  { path: "packages/dsh-proactive/README.md", text: read("../../README.md"), zh: true },
  { path: "packages/dsh-proactive/README.en.md", text: read("../../README.en.md"), zh: false }
];

test("all four READMEs carry proactive_Yan attribution, upstream author/repo, MIT, and DSH 0.4 facts at the top", () => {
  for (const { path, text, zh } of READMES) {
    assert.ok(text.length > 3000, path + " is suspiciously short (" + text.length + ")");
    // Title + attribution block sit at the top, not buried in a footer.
    const head = text.slice(0, 2500);
    assert.ok(/^# proactive_Yan/.test(text), path + " must start with the proactive_Yan title");
    for (const needle of ["proactive_Yan", "dsh-proactive-yan", "johnnren", "https://github.com/john-walks-slow/dsh-proactive", "MIT"]) {
      assert.ok(head.includes(needle), path + " attribution block must mention " + needle);
    }
    assert.ok(head.includes("0.4"), path + " attribution block must state DSH 0.4+");
    // Mutually exclusive with the original plugin + zero-migration data dir.
    assert.ok(text.includes("remove dsh-proactive"), path + " must document removing the original dsh-proactive");
    assert.ok(text.includes("~/.dsh/proactive"), path + " must document the zero-migration ~/.dsh/proactive data dir");
    // Single-tool + spread + note facts.
    assert.ok(text.includes("`proactive`"), path + " must describe the single proactive tool");
    assert.ok(text.toLowerCase().includes("spread"), path + " must describe spread alarms");
    assert.ok(text.includes("other_sessions_count"), path + " must document list's other_sessions_count");
    // No legacy tool names / stale guides.
    for (const stale of ["proactive_set", "proactive_list", "proactive_cancel", "proactive_update_settings", "0.2.0-rc.1", "pnpm install"]) {
      assert.ok(!text.includes(stale), path + " must not carry stale string: " + stale);
    }
    // zh vs en sanity via the attribution wording (the top language switcher
    // intentionally shows "简体中文" on both docs).
    if (zh) assert.ok(head.includes("上游原作者"), path + " must be the Chinese README");
    else assert.ok(head.includes("Original author"), path + " must be the English README");
  }
});

test("release surface READMEs are privacy-clean (no personal names, /root paths, Windows user dirs, or real session ids)", () => {
  // Generic path/name patterns only — never hardcode this machine's user name
  // in test sources. The runtime OS user name is read dynamically below so a
  // checkout on any developer machine still catches a leak of its own user dir.
  const privacy = /\/root\/agents|\/root\/\.dsh|\/root\/|\bluna\b|yu\/\.life|C:\\Users|AppData/;
  const osUser = (() => {
    try {
      return userInfo().username.trim();
    } catch {
      return "";
    }
  })();
  const genericUsers = new Set(["root", "user", "runner", "admin", "node", "dsh", "test", "guest", "nobody"]);
  const userPattern = osUser.length >= 4 && !genericUsers.has(osUser.toLowerCase())
    ? new RegExp(osUser.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i")
    : null;
  for (const { path, text } of READMES) {
    const match = text.match(privacy);
    assert.equal(match, null, path + " leaks a personal path/name: " + (match ? match[0] : ""));
    if (userPattern !== null) {
      const userMatch = text.match(userPattern);
      assert.equal(userMatch, null, path + " leaks the current OS user name");
    }
  }
});

test("READMEs mirror the actually mounted surface (settings.section only) and never claim a session tab", () => {
  // qa-reviewer 复审阻塞 A 防回归：只有 settings.section 被挂载；4 份 README
  // 必须声明实际挂载面 + 源码保留说明，且不得再出现「双挂载面」旧表述。
  const banned = [
    "会话页专属", "对话详情页", "两个面板", "两端面板", "双端通用", "双重视角", "会话视角",
    "两个视图", "两个视图管理界面", "Two panels", "two complementary", "both interfaces",
    "Session Tab", "Session Page", "Per-session", "conversation.view"
  ];
  for (const { path, text, zh } of READMES) {
    for (const phrase of banned) {
      assert.equal(text.includes(phrase), false, path + " must not claim the removed dual-surface wording: " + phrase);
    }
    if (zh) {
      assert.ok(text.includes("设置页「主动唤醒」控制中心"), path + " must name the real settings-page control center");
      assert.ok(text.includes("不自动挂载会话页 Tab"), path + " must state the session-page tab is not auto-mounted");
    } else {
      assert.ok(text.includes('settings-page "Proactive wake-ups" control center'), path + " must name the real settings-page control center");
      assert.ok(text.includes("does not auto-mount a conversation-page tab"), path + " must state the session-page tab is not auto-mounted");
    }
    assert.ok(text.includes("session-panel.tsx"), path + " must document the retained source-only session panel component");
  }
});

test("root READMEs point the license text at packages/dsh-proactive/LICENSE (no repo-root LICENSE claim)", () => {
  for (const { path, text, zh } of READMES) {
    // The repository root has no LICENSE file; only the package ships one.
    assert.equal(text.includes("仓库根目录 `LICENSE`"), false, path + " must not point at a repo-root LICENSE");
    assert.equal(text.includes("repository root `LICENSE`"), false, path + " must not point at a repo-root LICENSE");
    if (path.includes("repo root")) {
      assert.ok(text.includes("`packages/dsh-proactive/LICENSE`"), path + " must reference packages/dsh-proactive/LICENSE");
    } else if (zh) {
      assert.ok(text.includes("包内 `LICENSE`"), path + " package README must reference the in-package LICENSE");
    } else {
      assert.ok(text.includes("package's `LICENSE`"), path + " package README must reference the in-package LICENSE");
    }
  }
});

test("client entry and built bundle announce only the settings.section surface", () => {
  const indexSource = read("../../src/client/index.ts");
  assert.ok(indexSource.includes("settings panel surface mounted (settings.section)"), "client entry must log the real mounted surface");
  assert.equal(indexSource.includes("settings.section + conversation.view"), false, "client entry must not claim conversation.view is mounted");
  const bundlePath = fileURLToPath(new URL("../../lib/client.js", import.meta.url));
  if (existsSync(bundlePath)) {
    const bundle = readFileSync(bundlePath, "utf8");
    assert.ok(bundle.includes("settings panel surface mounted (settings.section)"), "lib/client.js must carry the settings.section log line");
    assert.equal(bundle.includes("settings.section + conversation.view"), false, "lib/client.js must not carry the stale dual-surface log line");
  }
});

test("tooling artifacts are ignored and the stray node-compile-cache directory is gone", () => {
  const gitignore = read("../../../../.gitignore");
  assert.ok(gitignore.includes("node-compile-cache/"), ".gitignore must ignore node-compile-cache/");
  assert.ok(gitignore.includes("closeout-manifest-*.json"), ".gitignore must ignore closeout-manifest-*.json");
  assert.equal(existsSync(fileURLToPath(new URL("../../node-compile-cache", import.meta.url))), false, "packages/dsh-proactive/node-compile-cache must not exist");
});
