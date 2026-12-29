import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { Tool } from "../../src/client/webmcp";

beforeEach(() => {
  vi.resetModules();
  localStorage.clear();
  sessionStorage.clear();
  window.history.replaceState({}, "", "/");
  Object.defineProperty(document, "referrer", { configurable: true, value: "" });
  Object.defineProperty(document, "modelContext", { configurable: true, value: undefined });
  Object.defineProperty(navigator, "modelContext", { configurable: true, value: undefined });
  Object.defineProperty(navigator, "doNotTrack", { configurable: true, value: "0" });
  Object.defineProperty(navigator, "globalPrivacyControl", { configurable: true, value: false });
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status: 204 })));
});

afterEach(() => vi.unstubAllGlobals());

async function enable() {
  const analytics = await import("../../src/client/analytics");
  analytics.configureAnalytics({ analyticsEnabled: true, ga4MeasurementId: "G-TEST1234" });
  analytics.setAnalyticsConsent("granted");
  return analytics;
}

function events() {
  return vi.mocked(fetch).mock.calls
    .filter(([url]) => url === "/api/analytics/events")
    .map(([, init]) => JSON.parse(String(init?.body)));
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createChrome147Registry(initialNames: string[] = []) {
  const registry = new Map<string, Tool | null>(initialNames.map((name) => [name, null]));
  // Chrome 147 registerTool ignores the 2nd { signal } option and throws InvalidStateError on duplicate names.
  const registerTool = vi.fn((tool: Tool) => {
    if (registry.has(tool.name)) {
      throw new DOMException(`Duplicate tool name: ${tool.name}`, "InvalidStateError");
    }
    registry.set(tool.name, tool);
  });
  const unregisterTool = vi.fn((name: string) => {
    registry.delete(name);
  });
  return { registry, registerTool, unregisterTool };
}

test("Chrome 152+/160 document.modelContext.registerTool happy path with annotations, schema, signal, waitForToolsUntil, and telemetry", async () => {
  await enable();
  const registered: Array<{ tool: Tool; signal?: AbortSignal }> = [];
  const registerTool = vi.fn((tool: Tool, options?: { signal?: AbortSignal }) => {
    registered.push({ tool, signal: options?.signal });
    return Promise.resolve();
  });
  const waitForToolsUntil = vi.fn();
  const staleNavRegisterTool = vi.fn();

  Object.defineProperty(document, "modelContext", {
    configurable: true,
    value: { registerTool, waitForToolsUntil },
  });
  // When both document and navigator expose registerTool (Chrome 150-151), prefer document.modelContext.
  Object.defineProperty(navigator, "modelContext", {
    configurable: true,
    value: { registerTool: staleNavRegisterTool },
  });

  const { registerShareHtmlTools } = await import("../../src/client/webmcp");
  const handle = registerShareHtmlTools();

  expect(waitForToolsUntil).toHaveBeenCalledTimes(1);
  expect(waitForToolsUntil).toHaveBeenCalledWith(handle.ready);
  expect(staleNavRegisterTool).not.toHaveBeenCalled();

  const summary = await handle.ready;
  expect(summary).toEqual({
    available: true,
    registeredCount: 4,
    failedCount: 0,
    aborted: false,
  });

  expect(registerTool).toHaveBeenCalledTimes(4);
  expect(registered.map((entry) => entry.tool.name)).toEqual([
    "describe_share_html",
    "get_public_share",
    "access_private_share",
    "create_share",
  ]);

  const sharedSignal = registered[0].signal;
  expect(sharedSignal).toBeInstanceOf(AbortSignal);
  expect(sharedSignal?.aborted).toBe(false);
  for (const entry of registered) {
    expect(entry.signal).toBe(sharedSignal);
    expect(entry.tool.inputSchema.additionalProperties).toBe(false);
  }

  expect(Object.fromEntries(registered.map((entry) => [entry.tool.name, entry.tool.annotations]))).toEqual({
    describe_share_html: { readOnlyHint: true, consequentialHint: false, untrustedContentHint: false },
    get_public_share: { readOnlyHint: true, consequentialHint: false, untrustedContentHint: true },
    access_private_share: { readOnlyHint: false, consequentialHint: false, untrustedContentHint: true },
    create_share: { readOnlyHint: false, consequentialHint: false, untrustedContentHint: true },
  });

  expect(events().map((event) => [event.event, event.outcome, event.transport])).toEqual([
    ["webmcp_available", "success", "webmcp"],
    ["webmcp_registered", "success", "webmcp"],
  ]);
});

test("Chrome 149-151 navigator.modelContext.registerTool fallback works for sync returns", async () => {
  const registerTool = vi.fn(() => undefined);
  Object.defineProperty(navigator, "modelContext", {
    configurable: true,
    value: { registerTool },
  });

  const { registerShareHtmlTools } = await import("../../src/client/webmcp");
  const handle = registerShareHtmlTools();
  const summary = await handle.ready;

  expect(summary).toEqual({
    available: true,
    registeredCount: 4,
    failedCount: 0,
    aborted: false,
  });
  expect(registerTool).toHaveBeenCalledTimes(4);
  const tools = registerTool.mock.calls.map(([tool]) => tool as Tool);
  const result = await tools[0].execute({});
  expect(result.content[0].text).toContain("Share HTML");
  expect(fetch).not.toHaveBeenCalled();
});

test("Chrome 147 stateful registry: cleanup removes tools so BFCache re-init registers 4/4 without duplicate errors", async () => {
  await enable();
  const { registry, registerTool, unregisterTool } = createChrome147Registry();
  Object.defineProperty(navigator, "modelContext", {
    configurable: true,
    value: { registerTool, unregisterTool },
  });

  const { registerShareHtmlTools } = await import("../../src/client/webmcp");

  // Initial mount registers 4/4 tools.
  const first = registerShareHtmlTools();
  expect(await first.ready).toEqual({
    available: true,
    registeredCount: 4,
    failedCount: 0,
    aborted: false,
  });
  expect(registry.size).toBe(4);

  // Simulate pagehide cleanup: all 4 tools are actually removed from the registry.
  first.cleanup();
  expect(registry.size).toBe(0);
  expect(unregisterTool).toHaveBeenCalledTimes(4);

  // Double cleanup is strictly idempotent.
  first.cleanup();
  expect(unregisterTool).toHaveBeenCalledTimes(4);

  // Simulate pageshow (persisted: true) re-init: registers 4/4 cleanly with 0 duplicate errors.
  const second = registerShareHtmlTools();
  expect(await second.ready).toEqual({
    available: true,
    registeredCount: 4,
    failedCount: 0,
    aborted: false,
  });
  expect(registry.size).toBe(4);
  expect(events().map((event) => [event.event, event.outcome])).toEqual([
    ["webmcp_available", "success"],
    ["webmcp_registered", "success"],
  ]);
});

test("Chrome 147 stateful registry: synchronous double-init drains old tools first and old cleanup never touches new tools", async () => {
  const { registry, registerTool, unregisterTool } = createChrome147Registry();
  Object.defineProperty(navigator, "modelContext", {
    configurable: true,
    value: { registerTool, unregisterTool },
  });

  const { registerShareHtmlTools } = await import("../../src/client/webmcp");

  // Synchronous double-init without awaiting first.ready in between.
  const first = registerShareHtmlTools();
  expect(registry.size).toBe(4);

  const second = registerShareHtmlTools();
  expect(await second.ready).toEqual({
    available: true,
    registeredCount: 4,
    failedCount: 0,
    aborted: false,
  });
  expect(registry.size).toBe(4);
  expect(unregisterTool).toHaveBeenCalledTimes(4);

  // Calling stale first.cleanup() must not unregister second's active tools.
  first.cleanup();
  expect(registry.size).toBe(4);
  expect(unregisterTool).toHaveBeenCalledTimes(4);

  second.cleanup();
  second.cleanup();
  expect(registry.size).toBe(0);
  expect(unregisterTool).toHaveBeenCalledTimes(8);
});

test("Chrome 147 stateful registry: cleanup only unregisters tools we succeeded in registering and survives unregisterTool errors", async () => {
  const externalToolName = "describe_share_html";
  const { registry, registerTool } = createChrome147Registry([externalToolName]);
  let unregisterAttempts = 0;
  const unregisterTool = vi.fn((name: string) => {
    unregisterAttempts += 1;
    if (unregisterAttempts === 1) {
      throw new Error("transient unregister failure");
    }
    registry.delete(name);
    return Promise.reject(new Error("ignored async rejection"));
  });

  Object.defineProperty(navigator, "modelContext", {
    configurable: true,
    value: { registerTool, unregisterTool },
  });

  const { registerShareHtmlTools } = await import("../../src/client/webmcp");
  const handle = registerShareHtmlTools();
  expect(await handle.ready).toEqual({
    available: true,
    registeredCount: 3,
    failedCount: 1,
    aborted: false,
  });
  expect(registry.size).toBe(4);

  handle.cleanup();
  // Never touched the pre-existing external tool, only attempted our 3 succeeded tools.
  expect(unregisterTool).toHaveBeenCalledTimes(3);
  expect(unregisterTool).not.toHaveBeenCalledWith(externalToolName);
  expect(registry.has(externalToolName)).toBe(true);
  // First owned tool threw before delete; the remaining 2 were still unregistered.
  expect(registry.size).toBe(2);
});

test("legacy unregisterTool surface: late-settling async registration cleans up only when no newer round is active", async () => {
  const registry = new Map<string, Tool>();
  const gates: Array<ReturnType<typeof deferred<void>>> = [];
  let round = 0;

  const registerTool = vi.fn((tool: Tool) => {
    if (round === 1) {
      const gate = deferred<void>();
      gates.push(gate);
      return gate.promise.then(() => {
        registry.set(tool.name, tool);
      });
    }
    registry.set(tool.name, tool);
    return Promise.resolve();
  });
  const unregisterTool = vi.fn((name: string) => {
    registry.delete(name);
  });

  Object.defineProperty(navigator, "modelContext", {
    configurable: true,
    value: { registerTool, unregisterTool },
  });

  const { registerShareHtmlTools } = await import("../../src/client/webmcp");

  // Case 1: torn down with no replacement -> late resolution unregisters leaked tools.
  round = 1;
  const abortedSolo = registerShareHtmlTools();
  abortedSolo.cleanup();
  for (const gate of gates.splice(0)) gate.resolve();
  expect(await abortedSolo.ready).toEqual({
    available: true,
    registeredCount: 0,
    failedCount: 0,
    aborted: true,
  });
  expect(registry.size).toBe(0);
  expect(unregisterTool).toHaveBeenCalledTimes(4);

  // Case 2: superseded by round 2 -> late resolution from round 1 must NOT unregister round 2's tools.
  unregisterTool.mockClear();
  round = 1;
  const superseded = registerShareHtmlTools();
  round = 2;
  const active = registerShareHtmlTools();
  await active.ready;
  expect(registry.size).toBe(4);

  for (const gate of gates.splice(0)) gate.resolve();
  expect(await superseded.ready).toEqual({
    available: true,
    registeredCount: 0,
    failedCount: 0,
    aborted: true,
  });
  expect(unregisterTool).not.toHaveBeenCalled();
  expect(registry.size).toBe(4);
});

test("unavailable browser and legacy-only provideContext report unavailable without throwing", async () => {
  await enable();
  const legacyProvideContext = vi.fn();
  Object.defineProperty(navigator, "modelContext", {
    configurable: true,
    value: { provideContext: legacyProvideContext },
  });

  const { registerShareHtmlTools } = await import("../../src/client/webmcp");
  const handle = registerShareHtmlTools();
  const summary = await handle.ready;

  expect(summary).toEqual({
    available: false,
    registeredCount: 0,
    failedCount: 0,
    aborted: false,
  });
  expect(legacyProvideContext).not.toHaveBeenCalled();
  expect(() => handle.cleanup()).not.toThrow();
  expect(events().map((event) => [event.event, event.outcome])).toEqual([
    ["webmcp_available", "failure"],
  ]);
});

test("consent granted after registration reports availability and registration once", async () => {
  Object.defineProperty(document, "modelContext", {
    configurable: true,
    value: { registerTool: vi.fn().mockResolvedValue(undefined) },
  });
  const { registerShareHtmlTools, reportWebMcpState } = await import("../../src/client/webmcp");
  await registerShareHtmlTools().ready;
  expect(events()).toEqual([]);

  await enable();
  reportWebMcpState();
  reportWebMcpState();

  expect(events().map((event) => [event.event, event.outcome, event.transport])).toEqual([
    ["webmcp_available", "success", "webmcp"],
    ["webmcp_registered", "success", "webmcp"],
  ]);
  expect(document.querySelector('script[src*="googletagmanager"]')).toBeNull();
});

test("concurrent overlapping inits protect active registration state and emit webmcp_registered once", async () => {
  const firstGates: Array<ReturnType<typeof deferred<void>>> = [];
  const signals: AbortSignal[] = [];
  let invocation = 0;

  const registerTool = vi.fn((_tool: Tool, options?: { signal?: AbortSignal }) => {
    if (options?.signal && !signals.includes(options.signal)) {
      signals.push(options.signal);
    }
    invocation += 1;
    if (invocation <= 4) {
      const gate = deferred<void>();
      firstGates.push(gate);
      return gate.promise;
    }
    return Promise.resolve();
  });
  Object.defineProperty(document, "modelContext", {
    configurable: true,
    value: { registerTool },
  });

  const { registerShareHtmlTools, reportWebMcpState } = await import("../../src/client/webmcp");

  // Init #1 stays pending while init #2 starts and completes.
  const first = registerShareHtmlTools();
  const second = registerShareHtmlTools();
  expect(await second.ready).toEqual({
    available: true,
    registeredCount: 4,
    failedCount: 0,
    aborted: false,
  });
  expect(signals).toHaveLength(2);
  expect(signals[0].aborted).toBe(true);
  expect(signals[1].aborted).toBe(false);

  // Init #1 settles afterwards and its stale cleanup() is called.
  for (const gate of firstGates) gate.resolve();
  expect(await first.ready).toEqual({
    available: true,
    registeredCount: 0,
    failedCount: 0,
    aborted: true,
  });
  first.cleanup();
  expect(signals[1].aborted).toBe(false);

  // Enabling analytics now proves init #1 cleanup did NOT reset init #2's active registration state.
  await enable();
  reportWebMcpState();
  expect(events().map((event) => [event.event, event.outcome])).toEqual([
    ["webmcp_available", "success"],
    ["webmcp_registered", "success"],
  ]);

  // Cleanup of active handle is idempotent.
  second.cleanup();
  second.cleanup();
  expect(signals[1].aborted).toBe(true);
});

test("mid-flight abort suppresses stale webmcp_registered events", async () => {
  await enable();
  const gate = deferred<void>();
  const registerTool = vi.fn(() => gate.promise);
  Object.defineProperty(document, "modelContext", {
    configurable: true,
    value: { registerTool },
  });

  const { registerShareHtmlTools, reportWebMcpState } = await import("../../src/client/webmcp");
  const handle = registerShareHtmlTools();
  handle.cleanup();
  gate.resolve();

  const summary = await handle.ready;
  expect(summary).toEqual({
    available: true,
    registeredCount: 0,
    failedCount: 0,
    aborted: true,
  });

  reportWebMcpState();
  expect(events().map((event) => [event.event, event.outcome])).toEqual([
    ["webmcp_available", "success"],
  ]);
});

test("partial registerTool rejections (1 succeeded, 3 failed) still report success without leaking errors", async () => {
  await enable();
  let callIndex = 0;
  const registerTool = vi.fn(() => {
    callIndex += 1;
    if (callIndex === 1) throw new Error("private sync failure");
    if (callIndex === 2) return Promise.reject(new Error("private async failure"));
    if (callIndex === 3) return Promise.reject(new Error("private third failure"));
    return Promise.resolve();
  });
  const waitForToolsUntil = vi.fn(() => Promise.reject(new Error("advisory wait error")));
  Object.defineProperty(document, "modelContext", {
    configurable: true,
    value: { registerTool, waitForToolsUntil },
  });

  const { registerShareHtmlTools } = await import("../../src/client/webmcp");
  const summary = await registerShareHtmlTools().ready;

  expect(summary).toEqual({
    available: true,
    registeredCount: 1,
    failedCount: 3,
    aborted: false,
  });
  expect(events().map((event) => [event.event, event.outcome])).toEqual([
    ["webmcp_available", "success"],
    ["webmcp_registered", "success"],
  ]);
  expect(JSON.stringify(events())).not.toMatch(/private sync|private async|private third|advisory/);
});

test("all-rejected registerTool reports webmcp_registered failure without throwing or leaking details", async () => {
  await enable();
  const registerTool = vi.fn(() => Promise.reject(new Error("private registration details")));
  const waitForToolsUntil = vi.fn(() => {
    throw new Error("sync wait error");
  });
  Object.defineProperty(document, "modelContext", {
    configurable: true,
    value: { registerTool, waitForToolsUntil },
  });

  const { registerShareHtmlTools } = await import("../../src/client/webmcp");
  const summary = await registerShareHtmlTools().ready;

  expect(summary).toEqual({
    available: true,
    registeredCount: 0,
    failedCount: 4,
    aborted: false,
  });
  expect(events().map((event) => [event.event, event.outcome])).toEqual([
    ["webmcp_available", "success"],
    ["webmcp_registered", "failure"],
  ]);
  expect(JSON.stringify(events())).not.toMatch(/private registration details|sync wait error/);
});

test("get_public_share and access_private_share validate inputs and fetch without signal", async () => {
  vi.mocked(fetch).mockResolvedValue(new Response('{"share":{"slug":"demo"}}', { status: 200 }));
  const { webMcpTools } = await import("../../src/client/webmcp");
  const getPublic = webMcpTools().find((tool) => tool.name === "get_public_share")!;
  const accessPrivate = webMcpTools().find((tool) => tool.name === "access_private_share")!;
  const createShare = webMcpTools().find((tool) => tool.name === "create_share")!;

  expect(await getPublic.execute({})).toEqual({
    content: [{ type: "text", text: "Missing required slug." }],
    isError: true,
  });
  expect(await getPublic.execute({ slug: "" })).toEqual({
    content: [{ type: "text", text: "Missing required slug." }],
    isError: true,
  });
  expect(await accessPrivate.execute({ slug: "demo" })).toEqual({
    content: [{ type: "text", text: "Missing required slug or accessKey." }],
    isError: true,
  });
  expect(await accessPrivate.execute({ slug: "", accessKey: "secret" })).toEqual({
    content: [{ type: "text", text: "Missing required slug or accessKey." }],
    isError: true,
  });
  expect(await accessPrivate.execute({ slug: "demo", accessKey: "" })).toEqual({
    content: [{ type: "text", text: "Missing required slug or accessKey." }],
    isError: true,
  });
  expect(await createShare.execute({ html: "" })).toEqual({
    content: [{ type: "text", text: "Missing required html." }],
    isError: true,
  });
  expect(await getPublic.execute({ slug: "demo" })).toEqual({
    content: [{ type: "text", text: '{"share":{"slug":"demo"}}' }],
    isError: false,
  });
  expect(fetch).toHaveBeenCalledWith("/api/public/shares/demo");
});

test("execute(input, { signal }) forwards AbortSignal to fetch and handles AbortError cleanly", async () => {
  await enable();
  const { webMcpTools, instrumentWebMcpTool } = await import("../../src/client/webmcp");
  const tools = Object.fromEntries(webMcpTools().map((tool) => [tool.name, instrumentWebMcpTool(tool)]));

  // 1. Active signal forwarded to fetch for get_public_share, access_private_share, and create_share.
  const activeController = new AbortController();
  vi.mocked(fetch).mockImplementation(async (url) => {
    if (url === "/api/analytics/events") return new Response(null, { status: 204 });
    return new Response('{"ok":true}', { status: 200 });
  });

  await tools.get_public_share.execute({ slug: "demo" }, { signal: activeController.signal });
  await tools.access_private_share.execute({ slug: "demo", accessKey: "secret-key" }, { signal: activeController.signal });
  await tools.create_share.execute({ html: "<html>hi</html>" }, { signal: activeController.signal });

  const toolFetchCalls = vi.mocked(fetch).mock.calls.filter(([url]) => url !== "/api/analytics/events");
  expect(toolFetchCalls).toHaveLength(3);
  for (const [, init] of toolFetchCalls) {
    expect(init?.signal).toBe(activeController.signal);
  }

  // 2. Mid-flight AbortError is returned cleanly as an isError result without throwing
  // (both DOMException AbortError and Error-shaped AbortError even without signal.aborted).
  const midFlightController = new AbortController();
  vi.mocked(fetch).mockImplementation(async (url, init) => {
    if (url === "/api/analytics/events") return new Response(null, { status: 204 });
    expect(init?.signal).toBe(midFlightController.signal);
    throw new DOMException("The operation was aborted.", "AbortError");
  });

  const abortedResult = await tools.get_public_share.execute(
    { slug: "cancelled-slug" },
    { signal: midFlightController.signal }
  );
  expect(abortedResult).toEqual({
    content: [{ type: "text", text: "Request aborted." }],
    isError: true,
  });
  expect(events().at(-1)).toMatchObject({
    event: "webmcp_result",
    outcome: "failure",
    tool: "get_public_share",
  });

  vi.mocked(fetch).mockImplementation(async (url) => {
    if (url === "/api/analytics/events") return new Response(null, { status: 204 });
    const err = new Error("aborted");
    err.name = "AbortError";
    throw err;
  });
  expect(await tools.get_public_share.execute({ slug: "cancelled-slug" })).toEqual({
    content: [{ type: "text", text: "Request aborted." }],
    isError: true,
  });

  // 3. Pre-aborted signal returns immediately without invoking fetch.
  const preAbortedController = new AbortController();
  preAbortedController.abort();
  const fetchSpy = vi.fn(async (url: string | URL | Request) => {
    if (url === "/api/analytics/events") return new Response(null, { status: 204 });
    throw new Error("should not call tool fetch when already aborted");
  });
  vi.stubGlobal("fetch", fetchSpy);

  const preAbortedResult = await tools.create_share.execute(
    { html: "<html>never-sent</html>" },
    { signal: preAbortedController.signal }
  );
  expect(preAbortedResult).toEqual({
    content: [{ type: "text", text: "Request aborted." }],
    isError: true,
  });
  expect(fetchSpy.mock.calls.filter(([url]) => url !== "/api/analytics/events")).toHaveLength(0);
  expect(JSON.stringify(events())).not.toMatch(/cancelled-slug|never-sent|secret-key/);
});

test("tool validation, successful result and network failure are observed without arguments or errors", async () => {
  await enable();
  const { webMcpTools, instrumentWebMcpTool } = await import("../../src/client/webmcp");
  const create = instrumentWebMcpTool(webMcpTools().find((tool) => tool.name === "create_share")!);
  expect((await create.execute({})).isError).toBe(true);
  vi.mocked(fetch).mockImplementation(async (url) => {
    if (url === "/api/shares") throw new Error("secret-key-and-content");
    return new Response(null, { status: 204 });
  });
  await expect(create.execute({ html: "<html>private content</html>", title: "private title" }))
    .rejects.toThrow("secret-key-and-content");
  const describe = instrumentWebMcpTool(webMcpTools()[0]);
  await describe.execute({});
  expect(events().map((event) => [event.event, event.outcome])).toEqual([
    ["webmcp_call", null], ["webmcp_result", "failure"],
    ["webmcp_call", null], ["webmcp_result", "failure"],
    ["webmcp_call", null], ["webmcp_result", "success"],
  ]);
  expect(JSON.stringify(events())).not.toMatch(/private|secret-key|html>|title/);
});

test.each(["denied", "dnt", "gpc"])("%s suppresses optional WebMCP telemetry on every invocation", async (signal) => {
  const analytics = await enable();
  const { webMcpTools, instrumentWebMcpTool } = await import("../../src/client/webmcp");
  if (signal === "denied") analytics.setAnalyticsConsent("denied");
  if (signal === "dnt") Object.defineProperty(navigator, "doNotTrack", { value: "1" });
  if (signal === "gpc") Object.defineProperty(navigator, "globalPrivacyControl", { value: true });
  await instrumentWebMcpTool(webMcpTools()[0]).execute({});
  expect(events()).toEqual([]);
});

test("private access tool returns original response while telemetry contains only normalized route and tool name", async () => {
  await enable();
  window.history.replaceState({}, "", "/s/private-slug#key=private-key");
  vi.mocked(fetch).mockImplementation(async (url) =>
    url === "/api/analytics/events"
      ? new Response(null, { status: 204 })
      : new Response('{"private":"metadata"}', { status: 403 })
  );
  const { webMcpTools, instrumentWebMcpTool } = await import("../../src/client/webmcp");
  const result = await instrumentWebMcpTool(webMcpTools()[2]).execute({
    slug: "private-slug",
    accessKey: "private-key",
  });
  expect(result.isError).toBe(true);
  expect(events()[0]).toMatchObject({ route: "/s/:slug", tool: "access_private_share" });
  expect(JSON.stringify(events())).not.toMatch(/private-slug|private-key|metadata/);
});

test("create_share keeps multipart source and returned content unchanged while emitting success", async () => {
  await enable();
  vi.mocked(fetch).mockImplementation(async (url) =>
    url === "/api/analytics/events"
      ? new Response(null, { status: 204 })
      : new Response('{"share":"original-result"}', { status: 201 })
  );
  const { webMcpTools, instrumentWebMcpTool } = await import("../../src/client/webmcp");
  const result = await instrumentWebMcpTool(webMcpTools()[3]).execute({
    html: "<html>hello</html>",
    title: "private title",
    visibility: "private_link",
  });
  const upload = vi.mocked(fetch).mock.calls.find(([url]) => url === "/api/shares");
  const form = upload?.[1]?.body as FormData;
  expect(form.get("source")).toBe("webmcp");
  expect(form.get("title")).toBe("private title");
  expect(form.get("visibility")).toBe("private_link");
  expect(result).toEqual({ content: [{ type: "text", text: '{"share":"original-result"}' }], isError: false });
  expect(events().at(-1)).toMatchObject({ event: "webmcp_result", outcome: "success", tool: "create_share" });
});

test("consented WebMCP creation joins only sanitized tab context to the server upload", async () => {
  window.history.replaceState({}, "", "/?utm_source=claude&utm_medium=agent&utm_campaign=launch&accessKey=secret#private-fragment");
  Object.defineProperty(document, "referrer", {
    configurable: true,
    value: "https://claude.ai/chat/private-conversation?token=secret",
  });
  await enable();
  vi.mocked(fetch).mockResolvedValue(new Response('{"ok":true}', { status: 201 }));
  const { webMcpTools, instrumentWebMcpTool } = await import("../../src/client/webmcp");
  const result = await instrumentWebMcpTool(webMcpTools()[3]).execute({
    html: "<html>private document</html>",
    title: "private title",
    accessKey: "secret-key",
  });
  const upload = vi.mocked(fetch).mock.calls.find(([url]) => url === "/api/shares");
  const context = JSON.parse(String((upload?.[1]?.body as FormData).get("analytics")));
  expect(Object.keys(context).sort()).toEqual(["acquisition", "session_id"]);
  expect(context.acquisition).toEqual({
    source: "claude",
    medium: "agent",
    campaign: "launch",
    referrer_domain: "claude.ai",
  });
  expect(context.session_id).toBe(events()[0].session_id);
  expect(JSON.stringify(context)).not.toMatch(/secret|private|document|title|fragment|conversation/);
  expect(result).toEqual({ content: [{ type: "text", text: '{"ok":true}' }], isError: false });
});

test.each(["denied", "dnt", "gpc"])("%s WebMCP creation omits analytics form context", async (signal) => {
  const analytics = await enable();
  if (signal === "denied") analytics.setAnalyticsConsent("denied");
  if (signal === "dnt") Object.defineProperty(navigator, "doNotTrack", { value: "1" });
  if (signal === "gpc") Object.defineProperty(navigator, "globalPrivacyControl", { value: true });
  vi.mocked(fetch).mockResolvedValue(new Response("{}", { status: 201 }));
  const { webMcpTools } = await import("../../src/client/webmcp");
  await webMcpTools()[3].execute({ html: "<html>hello</html>" });
  const upload = vi.mocked(fetch).mock.calls.find(([url]) => url === "/api/shares");
  expect((upload?.[1]?.body as FormData).has("analytics")).toBe(false);
});

test("default-on WebMCP creation attaches sanitized context without a saved preference", async () => {
  const analytics = await import("../../src/client/analytics");
  analytics.configureAnalytics({ analyticsEnabled: true });
  vi.mocked(fetch).mockResolvedValue(new Response("{}", { status: 201 }));
  const { webMcpTools } = await import("../../src/client/webmcp");
  await webMcpTools()[3].execute({ html: "<html>hello</html>" });
  const upload = vi.mocked(fetch).mock.calls.find(([url]) => url === "/api/shares");
  const context = JSON.parse(String((upload?.[1]?.body as FormData).get("analytics")));
  expect(context).toEqual({ session_id: expect.any(String), acquisition: {} });
  expect(localStorage.getItem("sharehtml.analytics.consent")).toBeNull();
});

test("index.html declares a single valid Chrome WebMCP Origin Trial meta tag in <head> before WebMCP registration", () => {
  const indexHtmlPath = resolve(dirname(fileURLToPath(import.meta.url)), "../../index.html");
  const html = readFileSync(indexHtmlPath, "utf8");
  const doc = new DOMParser().parseFromString(html, "text/html");

  const allOriginTrialMetas = doc.querySelectorAll('meta[http-equiv="origin-trial" i]');
  const headOriginTrialMetas = doc.head.querySelectorAll('meta[http-equiv="origin-trial" i]');
  expect(allOriginTrialMetas).toHaveLength(1);
  expect(headOriginTrialMetas).toHaveLength(1);

  const originTrialMeta = headOriginTrialMetas[0];
  const webMcpScript = Array.from(doc.querySelectorAll('script[type="module"]')).find((script) =>
    script.textContent?.includes("/src/client/webmcp.ts")
  );
  expect(webMcpScript).toBeDefined();
  expect(
    originTrialMeta.compareDocumentPosition(webMcpScript!) & Node.DOCUMENT_POSITION_FOLLOWING
  ).toBeTruthy();

  // Keep the origin-trial meta outside the server-replaceable SEO block so worker route rewrites preserve it.
  const metaIndex = html.indexOf('http-equiv="origin-trial"');
  const seoStart = html.indexOf("<!-- share-html:seo:start -->");
  const seoEnd = html.indexOf("<!-- share-html:seo:end -->");
  expect(metaIndex).toBeGreaterThan(-1);
  expect(metaIndex < seoStart || metaIndex > seoEnd).toBe(true);

  const token = originTrialMeta.getAttribute("content") ?? "";
  expect(token.length).toBeGreaterThan(0);

  // Chrome Origin Trial v2 binary format: 1-byte version + 64-byte signature + 4-byte BE payload length + UTF-8 JSON.
  const bytes = Buffer.from(token, "base64");
  expect(bytes.toString("base64")).toBe(token);
  const HEADER_BYTES = 1 + 64 + 4;
  expect(bytes.length).toBeGreaterThan(HEADER_BYTES);

  const version = bytes.readUInt8(0);
  expect(version).toBe(2);

  const payloadLength = bytes.readUInt32BE(65);
  expect(bytes.length).toBe(HEADER_BYTES + payloadLength);

  const payload = JSON.parse(bytes.subarray(HEADER_BYTES, HEADER_BYTES + payloadLength).toString("utf8")) as {
    origin?: unknown;
    feature?: unknown;
    isSubdomain?: unknown;
    isThirdParty?: unknown;
    expiry?: unknown;
  };
  expect(payload.origin).toBe("https://sharehtml.dev:443");
  expect(payload.feature).toBe("WebMCP");
  expect(payload.isSubdomain === undefined || payload.isSubdomain === false).toBe(true);
  expect(payload.isThirdParty === undefined || payload.isThirdParty === false).toBe(true);
  expect(payload.expiry).toBe(1811203200);
});
