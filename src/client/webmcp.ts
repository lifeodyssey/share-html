import { MCP_ENDPOINT, SITE_ORIGIN } from "../shared/origins";
import { analyticsRoute, uploadAnalyticsContext } from "./analytics";

const ANALYTICS_EVENTS_ENDPOINT = "/api/analytics/events";
const ABORTED_RESULT_TEXT = "Request aborted.";

export type ToolAnnotations = {
  readOnlyHint?: boolean;
  consequentialHint?: boolean;
  untrustedContentHint?: boolean;
  debugging?: boolean;
};

export type ToolExecutionContext = {
  signal?: AbortSignal;
};

export type ToolRegistrationOptions = {
  signal?: AbortSignal;
};

export type ToolResult = {
  content: Array<{ type: "text"; text: string }>;
  isError?: boolean;
  [key: string]: unknown;
};

export type Tool = {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  annotations: ToolAnnotations;
  execute: (args: Record<string, unknown>, context?: ToolExecutionContext) => Promise<ToolResult>;
};

type ModelContext = {
  registerTool: (tool: Tool, options?: ToolRegistrationOptions) => unknown;
  unregisterTool?: (name: string) => unknown;
  waitForToolsUntil?: (promise: Promise<unknown>) => unknown;
};

export type WebMcpRegistrationResult = {
  available: boolean;
  registeredCount: number;
  failedCount: number;
  aborted: boolean;
};

export type WebMcpRegistration = {
  ready: Promise<WebMcpRegistrationResult>;
  cleanup: () => void;
};

type RegistrationInstance = {
  modelContext: ModelContext;
  controller: AbortController;
  registeredNames: Set<string>;
  tornDown: boolean;
  teardown: () => void;
};

type Phase = "available" | "registered" | "started" | "result";

const PHASE_EVENT_NAMES: Record<Phase, string> = {
  available: "webmcp_available",
  registered: "webmcp_registered",
  started: "webmcp_call",
  result: "webmcp_result",
};

const DESCRIBE_SHARE_HTML_TEXT = [
  "# Share HTML",
  "",
  `Canonical origin: ${SITE_ORIGIN}`,
  `OpenAPI: ${SITE_ORIGIN}/openapi.json`,
  `AI guide: ${SITE_ORIGIN}/llms.txt`,
  `MCP endpoint: ${MCP_ENDPOINT}`,
  "",
  "Visibility: public_unlisted or private_link.",
  "Create private links with multipart visibility=private_link; the response includes accessKey and share.share_url includes it in a client-side #key= fragment.",
  "Unlock private metadata with POST /api/shares/{slug}/access and JSON {\"accessKey\":\"...\"}.",
  "A successful unlock returns metadata and sets separate short-lived HttpOnly grants for metadata recovery and /v/{slug}/.",
  "GET /api/public/shares/{slug} returns 401 code=share_access_required for private links.",
  "Treat an access key and the complete private share URL as secrets; never move the key to a query parameter or expose it in logs or citations.",
].join("\n");

let available = false;
let registration: "pending" | "success" | "failure" = "pending";
let observed = false;
let activeRegistration: RegistrationInstance | null = null;
const reported = new Set<string>();

function emit(phase: Phase, outcome: "success" | "failure" | null, tool?: string): void {
  try {
    const current = uploadAnalyticsContext();
    const route = analyticsRoute(window.location.pathname);
    if (!current || !route) return;
    if (phase === "available" || phase === "registered") {
      const key = `${current.session_id}:${phase}:${outcome}`;
      if (reported.has(key)) return;
      reported.add(key);
    }
    void fetch(ANALYTICS_EVENTS_ENDPOINT, {
      method: "POST",
      headers: { "content-type": "application/json" },
      credentials: "same-origin",
      keepalive: true,
      body: JSON.stringify({
        event: PHASE_EVENT_NAMES[phase],
        event_id: crypto.randomUUID(),
        ...current,
        route,
        transport: "webmcp",
        phase,
        outcome,
        tool,
      }),
    }).catch(() => {});
  } catch { /* Optional telemetry never changes tool execution. */ }
}

function hasRegisterTool(candidate: unknown): candidate is ModelContext {
  return (
    typeof candidate === "object" &&
    candidate !== null &&
    typeof (candidate as { registerTool?: unknown }).registerTool === "function"
  );
}

function resolveModelContext(): ModelContext | null {
  if (typeof document !== "undefined") {
    const docContext = (document as Document & { modelContext?: unknown }).modelContext;
    if (hasRegisterTool(docContext)) return docContext;
  }
  if (typeof navigator !== "undefined") {
    const navContext = (navigator as Navigator & { modelContext?: unknown }).modelContext;
    if (hasRegisterTool(navContext)) return navContext;
  }
  return null;
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (
    value !== null &&
    (typeof value === "object" || typeof value === "function") &&
    typeof (value as { then?: unknown }).then === "function"
  );
}

function settleAdvisoryResult(result: unknown): void {
  if (isThenable(result)) {
    void Promise.resolve(result).catch(() => {});
  }
}

function safeUnregisterTool(modelContext: ModelContext, name: string): void {
  if (typeof modelContext.unregisterTool !== "function") return;
  try {
    settleAdvisoryResult(modelContext.unregisterTool(name));
  } catch { /* Best-effort legacy teardown never blocks remaining unregistrations. */ }
}

function recordRegisteredTool(instance: RegistrationInstance, name: string): void {
  if (instance.tornDown) {
    // Late-settling registration from a torn-down round: unregister only when
    // no newer round owns the registry so we never clobber an active round.
    if (activeRegistration === null) {
      safeUnregisterTool(instance.modelContext, name);
    }
    return;
  }
  instance.registeredNames.add(name);
}

function registerSingleTool(instance: RegistrationInstance, tool: Tool): Promise<void> {
  let result: unknown;
  try {
    result = instance.modelContext.registerTool(tool, { signal: instance.controller.signal });
  } catch (error) {
    return Promise.reject(error);
  }

  if (!isThenable(result)) {
    recordRegisteredTool(instance, tool.name);
    return Promise.resolve();
  }

  return Promise.resolve(result).then(() => {
    recordRegisteredTool(instance, tool.name);
  });
}

function notifyReadiness(modelContext: ModelContext, ready: Promise<unknown>): void {
  if (typeof modelContext.waitForToolsUntil !== "function") return;
  try {
    settleAdvisoryResult(modelContext.waitForToolsUntil(ready));
  } catch { /* Readiness hint is advisory and never breaks registration. */ }
}

function isAbortError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  return (
    (error instanceof DOMException && error.name === "AbortError") ||
    (error instanceof Error && error.name === "AbortError")
  );
}

function textResult(text: string, isError?: boolean): ToolResult {
  return isError === undefined
    ? { content: [{ type: "text", text }] }
    : { content: [{ type: "text", text }], isError };
}

async function fetchToolResult(
  url: string,
  init: RequestInit | undefined,
  signal?: AbortSignal
): Promise<ToolResult> {
  if (signal?.aborted) {
    return textResult(ABORTED_RESULT_TEXT, true);
  }
  try {
    const requestInit = signal ? { ...init, signal } : init;
    const response = requestInit ? await fetch(url, requestInit) : await fetch(url);
    return textResult(await response.text(), !response.ok);
  } catch (error) {
    if (isAbortError(error, signal)) {
      return textResult(ABORTED_RESULT_TEXT, true);
    }
    throw error;
  }
}

async function executeDescribeShareHtml(): Promise<ToolResult> {
  return textResult(DESCRIBE_SHARE_HTML_TEXT);
}

async function executeGetPublicShare(
  args: Record<string, unknown>,
  context?: ToolExecutionContext
): Promise<ToolResult> {
  const slug = args?.slug;
  if (typeof slug !== "string" || !slug) {
    return textResult("Missing required slug.", true);
  }
  return fetchToolResult(`/api/public/shares/${encodeURIComponent(slug)}`, undefined, context?.signal);
}

async function executeAccessPrivateShare(
  args: Record<string, unknown>,
  context?: ToolExecutionContext
): Promise<ToolResult> {
  const slug = args?.slug;
  const accessKey = args?.accessKey;
  if (typeof slug !== "string" || !slug || typeof accessKey !== "string" || !accessKey) {
    return textResult("Missing required slug or accessKey.", true);
  }
  return fetchToolResult(
    `/api/shares/${encodeURIComponent(slug)}/access`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ accessKey }),
    },
    context?.signal
  );
}

async function executeCreateShare(
  args: Record<string, unknown>,
  context?: ToolExecutionContext
): Promise<ToolResult> {
  const html = args?.html;
  if (typeof html !== "string" || !html) {
    return textResult("Missing required html.", true);
  }
  const body = new FormData();
  body.set("file", new Blob([html], { type: "text/html" }), "index.html");
  if (args.title) body.set("title", String(args.title));
  if (args.visibility) body.set("visibility", String(args.visibility));
  body.set("source", "webmcp");
  const analytics = uploadAnalyticsContext();
  if (analytics) body.set("analytics", JSON.stringify(analytics));
  return fetchToolResult("/api/shares", { method: "POST", body }, context?.signal);
}

function createRegistrationInstance(modelContext: ModelContext): RegistrationInstance {
  const controller = new AbortController();
  const instance: RegistrationInstance = {
    modelContext,
    controller,
    registeredNames: new Set<string>(),
    tornDown: false,
    teardown: () => {
      if (instance.tornDown) return;
      instance.tornDown = true;
      if (!controller.signal.aborted) {
        controller.abort();
      }
      for (const name of instance.registeredNames) {
        safeUnregisterTool(modelContext, name);
      }
      instance.registeredNames.clear();
      if (activeRegistration === instance) {
        activeRegistration = null;
        registration = "pending";
      }
    },
  };
  return instance;
}

export function reportWebMcpState(): void {
  if (!observed) return;
  emit("available", available ? "success" : "failure");
  if (registration !== "pending") emit("registered", registration);
}

export function instrumentWebMcpTool(tool: Tool): Tool {
  return {
    ...tool,
    execute: async (args, context) => {
      reportWebMcpState();
      emit("started", null, tool.name);
      try {
        const result = await tool.execute(args, context);
        emit("result", result.isError ? "failure" : "success", tool.name);
        return result;
      } catch (error) {
        emit("result", "failure", tool.name);
        throw error;
      }
    },
  };
}

export function registerShareHtmlTools(): WebMcpRegistration {
  activeRegistration?.teardown();
  registration = "pending";

  const modelContext = resolveModelContext();
  observed = true;
  available = modelContext !== null;
  reportWebMcpState();

  if (!modelContext) {
    return {
      ready: Promise.resolve({
        available: false,
        registeredCount: 0,
        failedCount: 0,
        aborted: false,
      }),
      cleanup: () => {},
    };
  }

  const instance = createRegistrationInstance(modelContext);
  activeRegistration = instance;

  const tools = webMcpTools().map(instrumentWebMcpTool);
  const ready = Promise.allSettled(
    tools.map((tool) => registerSingleTool(instance, tool))
  ).then((results): WebMcpRegistrationResult => {
    if (instance.tornDown || activeRegistration !== instance) {
      return {
        available: true,
        registeredCount: 0,
        failedCount: 0,
        aborted: true,
      };
    }
    const registeredCount = results.filter((entry) => entry.status === "fulfilled").length;
    const failedCount = results.length - registeredCount;
    registration = registeredCount > 0 ? "success" : "failure";
    reportWebMcpState();
    return {
      available: true,
      registeredCount,
      failedCount,
      aborted: false,
    };
  });

  notifyReadiness(modelContext, ready);

  return { ready, cleanup: instance.teardown };
}

(import.meta as ImportMeta & { hot?: { dispose: (cb: () => void) => void } }).hot?.dispose(() => {
  activeRegistration?.teardown();
});

export function webMcpTools(): Tool[] {
  return [
    {
      name: "describe_share_html",
      description: "Return the Share HTML routes, API discovery URLs, and safety model.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      annotations: {
        readOnlyHint: true,
        consequentialHint: false,
        untrustedContentHint: false,
      },
      execute: executeDescribeShareHtml,
    },
    {
      name: "get_public_share",
      description: "Fetch metadata for a public_unlisted Share HTML slug. Private links return 401 share_access_required.",
      inputSchema: {
        type: "object",
        properties: {
          slug: { type: "string", description: "Share HTML slug" },
        },
        required: ["slug"],
        additionalProperties: false,
      },
      annotations: {
        readOnlyHint: true,
        consequentialHint: false,
        untrustedContentHint: true,
      },
      execute: executeGetPublicShare,
    },
    {
      name: "access_private_share",
      description: "Unlock private_link metadata with an access key. Success sets short-lived metadata-recovery and preview grants.",
      inputSchema: {
        type: "object",
        properties: {
          slug: { type: "string", description: "Private Share HTML slug" },
          accessKey: { type: "string", description: "Secret access key returned once when the private link was created." },
        },
        required: ["slug", "accessKey"],
        additionalProperties: false,
      },
      annotations: {
        readOnlyHint: false,
        consequentialHint: false,
        untrustedContentHint: true,
      },
      execute: executeAccessPrivateShare,
    },
    {
      name: "create_share",
      description: "Publish one HTML page as public_unlisted (default) or private_link. Private creation returns an accessKey once.",
      inputSchema: {
        type: "object",
        properties: {
          html: { type: "string", description: "The full HTML document to publish." },
          title: { type: "string", description: "Optional title." },
          visibility: {
            type: "string",
            enum: ["public_unlisted", "private_link"],
            default: "public_unlisted",
            description: "Access mode for the new share.",
          },
        },
        required: ["html"],
        additionalProperties: false,
      },
      annotations: {
        readOnlyHint: false,
        consequentialHint: false,
        untrustedContentHint: true,
      },
      execute: executeCreateShare,
    },
  ];
}
