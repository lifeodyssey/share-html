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

test("Chrome 152+/160 document.modelContext.registerTool happy path with annotations, signal, waitForToolsUntil, and telemetry", async () => {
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
  }

  expect(Object.fromEntries(registered.map((entry) => [entry.tool.name, entry.tool.annotations]))).toEqual({
    describe_share_html: { readOnlyHint: true, consequentialHint: false, untrustedContentHint: false },
    get_public_share: { readOnlyHint: true, consequentialHint: false, untrustedContentHint: true },
    access_private_share: { readOnlyHint: false, consequentialHint: false, untrustedContentHint: true },
    create_share: { readOnlyHint: false, consequentialHint: false, untrustedContentHint: false },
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

test("cleanup() aborts signal idempotently and double-init aborts prior registration first", async () => {
  await enable();
  const signals: AbortSignal[] = [];
  const registerTool = vi.fn((_tool: Tool, options?: { signal?: AbortSignal }) => {
    if (options?.signal && !signals.includes(options.signal)) {
      signals.push(options.signal);
    }
    return Promise.resolve();
  });
  Object.defineProperty(document, "modelContext", {
    configurable: true,
    value: { registerTool },
  });

  const { registerShareHtmlTools } = await import("../../src/client/webmcp");
  const first = registerShareHtmlTools();
  await first.ready;
  expect(signals).toHaveLength(1);
  expect(signals[0].aborted).toBe(false);

  const second = registerShareHtmlTools();
  await second.ready;
  expect(signals).toHaveLength(2);
  expect(signals[0].aborted).toBe(true);
  expect(signals[1].aborted).toBe(false);

  // Calling stale first.cleanup() must not disturb the active second registration.
  first.cleanup();
  expect(signals[1].aborted).toBe(false);

  // Cleanup is idempotent.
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

test("partial registerTool rejections via Promise.allSettled still report success without leaking errors", async () => {
  await enable();
  let callIndex = 0;
  const registerTool = vi.fn(() => {
    callIndex += 1;
    if (callIndex === 1) throw new Error("private sync failure");
    if (callIndex === 2) return Promise.reject(new Error("private async failure"));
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
    registeredCount: 2,
    failedCount: 2,
    aborted: false,
  });
  expect(events().map((event) => [event.event, event.outcome])).toEqual([
    ["webmcp_available", "success"],
    ["webmcp_registered", "success"],
  ]);
  expect(JSON.stringify(events())).not.toMatch(/private sync|private async|advisory/);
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

  expect(await getPublic.execute({})).toEqual({
    content: [{ type: "text", text: "Missing required slug." }],
    isError: true,
  });
  expect(await accessPrivate.execute({ slug: "demo" })).toEqual({
    content: [{ type: "text", text: "Missing required slug or accessKey." }],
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

  // 2. Mid-flight AbortError is returned cleanly as an isError result without throwing.
  const midFlightController = new AbortController();
  vi.mocked(fetch).mockImplementation(async (url, init) => {
    if (url === "/api/analytics/events") return new Response(null, { status: 204 });
    expect(init?.signal).toBe(midFlightController.signal);
    midFlightController.abort();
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
