/**
 * DSH 0.4 adaptation tests: panel routes auth + late binding, settings
 * degradation, and index.ts root-agent registration via agents.list() (the
 * 0.4 registry dropped agents.roots()).
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Context } from "@deepseek-ai/cordis";
import type { ToolDefinition } from "@deepseek-ai/dsh-tools";
import type { Agent } from "@deepseek-ai/dsh-agent";
import { installPanelRoutes, type WebServerLike } from "../src/panel/routes.js";
import { wireSettings } from "../src/settings.js";
import { apply } from "../src/index.js";
import { resolveConfig } from "../src/config.js";
import type { ProactivePanelService } from "../src/panel/service.js";

interface FakeRoute {
  kind: string;
  path: string;
  auth?: unknown;
  handler: (req: unknown, res: unknown, peer?: unknown) => void | Promise<void>;
}

function fakeWebServer() {
  const routes: FakeRoute[] = [];
  const disposed: string[] = [];
  return {
    routes,
    disposed,
    register(route: FakeRoute): () => void {
      routes.push(route);
      return () => {
        disposed.push(route.path);
        const i = routes.indexOf(route);
        if (i >= 0) routes.splice(i, 1);
      };
    }
  };
}

function fakeRes() {
  const out = { status: 0, headers: undefined as unknown, body: "" };
  return {
    out,
    writeHead(status: number, headers?: unknown) { out.status = status; out.headers = headers; },
    end(body?: string) { out.body = body ?? ""; },
    write(chunk: string) { out.body += chunk; },
    writableEnded: false,
    on() { /* no-op */ }
  };
}

function fakeService() {
  const snapshotCalls: unknown[] = [];
  const actionCalls: unknown[] = [];
  const service = {
    async snapshot(session?: string) {
      snapshotCalls.push(session);
      return { now: "2026-09-01T09:00:00.000Z", session, alarms: [] };
    },
    async action(body: unknown, session?: string) {
      actionCalls.push({ body, session });
      return { ok: true, snapshot: { done: body } };
    }
  } as unknown as ProactivePanelService;
  return { service, snapshotCalls, actionCalls };
}

test("panel routes: all three register with auth: 'required' and dispose cleanly (dsh 0.4)", async () => {
  const web = fakeWebServer();
  const { service } = fakeService();
  let subscribed = 0;
  let unsubscribed = 0;
  const ctx = {
    get: (name: string) => (name === "webServer" ? web : undefined),
    logger: { info: () => undefined, warn: () => undefined, error: () => undefined }
  } as unknown as Context;
  const dispose = installPanelRoutes(ctx, service, () => {
    subscribed += 1;
    return () => { unsubscribed += 1; };
  });
  assert.equal(typeof dispose, "function");
  assert.deepEqual(web.routes.map((r) => r.path), [
    "/api/dsh-proactive/state",
    "/api/dsh-proactive/action",
    "/api/dsh-proactive/events"
  ]);
  for (const route of web.routes) {
    assert.equal(route.kind, "exact");
    assert.equal(route.auth, "required", route.path + " must carry auth: 'required' on dsh 0.4");
  }

  // Handler smoke: state returns the snapshot JSON; action rejects non-POST.
  const state = web.routes.find((r) => r.path === "/api/dsh-proactive/state")!;
  const res = fakeRes();
  state.handler({ url: "/api/dsh-proactive/state?session=s1", method: "GET" }, res);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(res.out.status, 200);
  assert.equal(JSON.parse(res.out.body).session, "s1");

  const action = web.routes.find((r) => r.path === "/api/dsh-proactive/action")!;
  const res405 = fakeRes();
  await action.handler({ url: "/api/dsh-proactive/action", method: "GET" }, res405);
  assert.equal(res405.out.status, 405);
  assert.equal(JSON.parse(res405.out.body).code, "bad_action");

  dispose!();
  assert.equal(web.routes.length, 0, "dispose unregisters every route");
  assert.equal(web.disposed.length, 3);
  assert.equal(subscribed, 0, "SSE subscription only happens per request");
  assert.equal(unsubscribed, 0);
});

test("panel routes: late-bind through ctx.inject when the webserver appears after plugin boot", () => {
  const logs: string[] = [];
  const web = fakeWebServer();
  const { service } = fakeService();
  const injects: Array<{ deps: string[]; cb: (c: Context) => void }> = [];
  let fiberDisposed = 0;
  const ctx = {
    get: () => undefined,
    logger: { info: (m: string) => logs.push(m), warn: () => undefined, error: () => undefined },
    inject: (deps: string[], cb: (c: Context) => void) => {
      injects.push({ deps, cb });
      return { dispose: () => { fiberDisposed += 1; } };
    }
  } as unknown as Context;
  const dispose = installPanelRoutes(ctx, service, () => () => undefined);
  assert.equal(typeof dispose, "function");
  assert.equal(injects.length, 1);
  assert.deepEqual(injects[0]!.deps, ["webServer"]);
  assert.ok(logs.some((line) => line.includes("panel routes will bind when it appears")), "late-bind info line expected");
  assert.equal(web.routes.length, 0, "nothing registered before the webserver shows up");

  // The webserver arrives: late-bound callback registers the three routes.
  const webCtx = { get: (name: string) => (name === "webServer" ? web : undefined) } as unknown as Context;
  injects[0]!.cb(webCtx);
  assert.deepEqual(web.routes.map((r) => r.path), [
    "/api/dsh-proactive/state",
    "/api/dsh-proactive/action",
    "/api/dsh-proactive/events"
  ]);
  assert.ok(web.routes.every((r) => r.auth === "required"));

  // Disposal unregisters the bound routes and tears the inject fiber down.
  dispose!();
  assert.equal(web.routes.length, 0);
  assert.equal(fiberDisposed, 1);
});

test("panel routes: headless host (no webserver, no inject) degrades to undefined with one info line", () => {
  const logs: string[] = [];
  const { service } = fakeService();
  const ctx = {
    get: () => undefined,
    logger: { info: (m: string) => logs.push(m), warn: () => undefined, error: () => undefined }
  } as unknown as Context;
  assert.equal(installPanelRoutes(ctx, service, () => () => undefined), undefined);
  assert.ok(logs.some((line) => line.includes("no webserver composed")));
});

test("late-bound route registration skipped when the injected service is still missing", () => {
  const web = fakeWebServer();
  const { service } = fakeService();
  const injects: Array<{ cb: (c: Context) => void }> = [];
  const ctx = {
    get: () => undefined,
    logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
    inject: (_deps: string[], cb: (c: Context) => void) => {
      injects.push({ cb });
      return { dispose: () => undefined };
    }
  } as unknown as Context;
  const dispose = installPanelRoutes(ctx, service, () => () => undefined);
  injects[0]!.cb({ get: () => undefined } as unknown as Context);
  assert.equal(web.routes.length, 0);
  dispose!();
});

test("settings: dsh 0.4 degradation declares no auto page, logs one info line, never registers a namespace", () => {
  const logs: string[] = [];
  const configureCalls: unknown[] = [];
  let registerCalls = 0;
  const dir = mkdtempSync(join(tmpdir(), "dsh-proactive-settings-"));
  const settings = {
    configure(options?: unknown) { configureCalls.push(options); },
    register() { registerCalls += 1; return () => undefined; }
  };
  const ctx = {
    get: (name: string) => (name === "settings" ? settings : undefined),
    logger: { info: (m: string) => logs.push(m), warn: () => undefined, error: () => undefined }
  } as unknown as Context;
  try {
    const wire = wireSettings(ctx, resolveConfig(dir));
    assert.deepEqual(wire, { installed: false });
    assert.deepEqual(configureCalls, [{ auto: false }], "declares no auto page");
    assert.equal(registerCalls, 0, "settings.register must not be called on dsh 0.4");
    assert.ok(logs.some((line) => line.includes("settings.register unavailable on dsh 0.4")));
    assert.ok(logs.some((line) => line.includes("settings.section slot still works")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("settings: missing service and a throwing configure() both degrade safely", () => {
  const logs: string[] = [];
  const dir = mkdtempSync(join(tmpdir(), "dsh-proactive-settings-"));
  const missing = {
    get: () => undefined,
    logger: { info: (m: string) => logs.push(m), warn: () => undefined, error: () => undefined }
  } as unknown as Context;
  try {
    assert.deepEqual(wireSettings(missing, resolveConfig(dir)), { installed: false });
    assert.ok(logs.some((line) => line.includes("settings.register unavailable on dsh 0.4")));

    const logs2: string[] = [];
    const throwing = {
      get: (name: string) => (name === "settings" ? { configure: () => { throw new Error("no auto page support"); } } : undefined),
      logger: { info: (m: string) => logs2.push(m), warn: () => undefined, error: () => undefined }
    } as unknown as Context;
    assert.deepEqual(wireSettings(throwing, resolveConfig(dir)), { installed: false });
    assert.ok(logs2.some((line) => line.includes("settings.register unavailable on dsh 0.4")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/* --------------------------------------------------------- index.ts apply ---- */

interface FakeAgentHandle {
  agent: Agent;
  definitions: ToolDefinition[];
}

function fakeAgent(id: string, origin?: string): FakeAgentHandle {
  const definitions: ToolDefinition[] = [];
  const agentCtx = {
    effect(cb: () => () => void): () => void {
      const cleanup = cb();
      return () => { cleanup(); };
    },
    tools: {
      register(def: ToolDefinition): () => void {
        definitions.push(def);
        return () => {
          const i = definitions.indexOf(def);
          if (i >= 0) definitions.splice(i, 1);
        };
      }
    }
  };
  const agent = {
    session: { id, header: origin === undefined ? { version: 4, id, createdAt: 0 } : { version: 4, id, createdAt: 0, origin } },
    ctx: agentCtx
  } as unknown as Agent;
  return { agent, definitions };
}

async function withTempDataDir<T>(run: (dir: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "dsh-proactive-apply-"));
  const previous = process.env["DSH_PROACTIVE_DATA_DIR"];
  process.env["DSH_PROACTIVE_DATA_DIR"] = dir;
  try {
    return await run(dir);
  } finally {
    if (previous === undefined) delete process.env["DSH_PROACTIVE_DATA_DIR"];
    else process.env["DSH_PROACTIVE_DATA_DIR"] = previous;
    rmSync(dir, { recursive: true, force: true });
  }
}

test("apply (dsh 0.4): registers the single proactive tool on agents.list() roots only and skips subagents", async () => {
  await withTempDataDir(async () => {
    const root = fakeAgent("s-root");
    const sub = fakeAgent("s-sub", "subagent");
    const lateRoot = fakeAgent("s-late");
    const lateSub = fakeAgent("s-late-sub", "subagent");
    const logs: string[] = [];
    const createdListeners: Array<(payload: { agent: Agent }) => unknown> = [];
    const web = fakeWebServer();
    const liveAgents: Agent[] = [root.agent, sub.agent];
    const agentRegistry = { list: () => liveAgents }; // 0.4 shape: list, no roots
    assert.equal("roots" in agentRegistry, false);
    const services: Record<string, unknown> = { webServer: web };
    const ctx = {
      logger: {
        info: (m: string) => logs.push("info:" + m),
        warn: (m: string) => logs.push("warn:" + m),
        error: (m: string) => logs.push("error:" + m)
      },
      get: (name: string) => services[name],
      agents: agentRegistry,
      on: (name: string, cb: (payload: { agent: Agent }) => unknown) => {
        if (name === "agent/created") createdListeners.push(cb);
        return () => {
          const i = createdListeners.indexOf(cb);
          if (i >= 0) createdListeners.splice(i, 1);
        };
      },
      inject: () => ({ dispose: () => undefined })
    } as unknown as Context;
    const dispose = await apply(ctx);
    assert.equal(root.definitions.length, 1, "root agent gets exactly one tool");
    assert.equal(root.definitions[0]!.name, "proactive");
    assert.equal(sub.definitions.length, 0, "subagent-origin agent must not get the tool");
    // Immediate webServer: all routes are registered with auth required.
    assert.deepEqual(web.routes.map((r) => r.path), [
      "/api/dsh-proactive/state",
      "/api/dsh-proactive/action",
      "/api/dsh-proactive/events"
    ]);
    assert.ok(web.routes.every((r) => r.auth === "required"));
    // Settings degradation logged (no settings service here).
    assert.ok(logs.some((line) => line.includes("settings.register unavailable on dsh 0.4")));
    // agent/created covers agents created/resumed after plugin load.
    assert.equal(createdListeners.length, 1);
    liveAgents.push(lateRoot.agent, lateSub.agent);
    createdListeners[0]!({ agent: lateRoot.agent });
    createdListeners[0]!({ agent: lateSub.agent });
    assert.equal(lateRoot.definitions.length, 1);
    assert.equal(lateRoot.definitions[0]!.name, "proactive");
    assert.equal(lateSub.definitions.length, 0);

    const stop = await dispose();
    void stop;
    assert.equal(createdListeners.length, 0, "disposer unsubscribes agent/created");
    assert.equal(web.routes.length, 0, "disposer unregisters panel routes");
    const persisted = JSON.parse(readFileSync(join(process.env["DSH_PROACTIVE_DATA_DIR"]!, "alarms.json"), "utf8")) as { version: number };
    assert.equal(persisted.version, 2);
  });
});

test("apply: legacy hosts exposing only agents.roots() keep working, and a missing webserver late-binds via inject", async () => {
  await withTempDataDir(async () => {
    const root = fakeAgent("s-legacy-root");
    const sub = fakeAgent("s-legacy-sub", "subagent");
    const injects: Array<{ deps: string[]; cb: (c: Context) => void }> = [];
    const logs: string[] = [];
    const legacyRegistry = { roots: () => [root.agent, sub.agent] }; // pre-0.4 shape only
    const services: Record<string, unknown> = {};
    const ctx = {
      logger: {
        info: (m: string) => logs.push("info:" + m),
        warn: (m: string) => logs.push("warn:" + m),
        error: (m: string) => logs.push("error:" + m)
      },
      get: (name: string) => services[name],
      agents: legacyRegistry,
      on: () => () => undefined,
      inject: (deps: string[], cb: (c: Context) => void) => {
        injects.push({ deps, cb });
        return { dispose: () => undefined };
      }
    } as unknown as Context;
    const dispose = await apply(ctx);
    try {
      assert.equal(root.definitions.length, 1, "roots() fallback registers the root agent");
      assert.equal(root.definitions[0]!.name, "proactive");
      assert.equal(sub.definitions.length, 0, "subagent filter still applies on the roots() path");
      assert.deepEqual(injects.map((i) => i.deps), [["webServer"]], "panel routes late-bind when webServer is absent at boot");
      assert.ok(logs.some((line) => line.includes("panel routes will bind when it appears")));
    } finally {
      await dispose();
    }
  });
});
