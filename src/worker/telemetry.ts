// Claude/Anthropic crawler user agents blocked at the edge without touching
// R2, Supabase, or the database. /robots.txt stays reachable so they can read
// the Disallow: / rules.
export const CLAUDE_CRAWLER_UA = /ClaudeBot|Claude-SearchBot|Claude-User|anthropic-ai|Claude-Web/i;

const BOT_UA_BUCKETS: ReadonlyArray<readonly [RegExp, string]> = [
  [/Claude|anthropic-ai/i, "claude"],
  [/ChatGPT-User/i, "chatgpt_user"],
  [/GPTBot/i, "gptbot"],
  [/OAI-SearchBot/i, "oai_searchbot"],
  [/PerplexityBot/i, "perplexitybot"],
  [/HeadlessChrome/i, "headless_chrome"],
  [/Reflectionbot/i, "reflectionbot"],
];

const DISCOVERY_TELEMETRY_PATH = /^\/(?:robots\.txt|sitemap\.xml|llms[^/]*\.txt)$/;

export type EdgeAgentSignalKind = "ai_ua" | "accept_markdown" | "discovery_path";

export function isClaudeCrawler(request: Request): boolean {
  return CLAUDE_CRAWLER_UA.test(request.headers.get("user-agent") ?? "");
}

export function blocksClaudeCrawler(request: Request, pathname: string): boolean {
  return pathname !== "/robots.txt" && isClaudeCrawler(request);
}

export function claudeForbiddenResponse(): Response {
  return new Response("Forbidden", {
    status: 403,
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "x-robots-tag": "noindex, nofollow",
      "cache-control": "no-store",
    },
  });
}

export function botBucketForUserAgent(userAgent: string): string {
  for (const [pattern, bucket] of BOT_UA_BUCKETS) {
    if (pattern.test(userAgent)) return bucket;
  }
  return "none";
}

export function redactTelemetryPath(pathname: string): string {
  const path = pathname.split(/[?#]/, 1)[0] ?? "";
  if (/^\/s\/[^/]+/.test(path)) return "/s/[redacted]";
  if (/^\/v\/[^/]+/.test(path)) return "/v/[redacted]";
  return path;
}

export function logEdgeAgentSignal(request: Request): void {
  const pathname = new URL(request.url).pathname;
  const userAgent = request.headers.get("user-agent") ?? "";
  const bot_bucket = botBucketForUserAgent(userAgent);
  const accept_md = (request.headers.get("accept") ?? "").toLowerCase().includes("text/markdown");
  const blocked = blocksClaudeCrawler(request, pathname);
  const discovery = DISCOVERY_TELEMETRY_PATH.test(pathname);

  let kind: EdgeAgentSignalKind | null = null;
  if (bot_bucket !== "none") kind = "ai_ua";
  else if (accept_md) kind = "accept_markdown";
  else if (discovery) kind = "discovery_path";
  if (!kind) return;

  console.log(JSON.stringify({
    ev: "edge_agent_signal",
    kind,
    bot_bucket,
    blocked,
    accept_md,
    path: redactTelemetryPath(pathname),
  }));
}
