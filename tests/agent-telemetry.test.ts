import assert from "node:assert/strict";
import { afterEach, test, vi } from "vitest";

import worker from "../src/worker/index.ts";
import { logEdgeAgentSignal } from "../src/worker/telemetry.ts";
import { robotsTxt } from "../src/worker/discovery.ts";

const INDEX_HTML = `<!doctype html>
<html lang="en">
  <head>
    <!-- share-html:seo:start -->
    <title>Share HTML</title>
    <!-- share-html:seo:end -->
  </head>
  <body>
    <div id="root">
      <!-- share-html:fallback:start -->
      <main><h1>Share HTML</h1></main>
      <!-- share-html:fallback:end -->
    </div>
  </body>
</html>`;

const CHROME_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";
const CLAUDE_UAS = [
  "ClaudeBot/1.0 (+https://www.anthropic.com/claudebot)",
  "Claude-SearchBot/1.0",
  "Claude-User/1.0",
  "anthropic-ai/1.0",
  "Claude-Web/1.0",
];

function makeEnv(assetsFetch = vi.fn(async () => new Response(INDEX_HTML, {
  headers: { "content-type": "text/html; charset=utf-8" },
}))): Parameters<typeof worker.fetch>[1] {
  // Test stub omits unused bindings (R2, email, secrets) that these routes never reach.
  return {
    SUPABASE_URL: "https://proj.supabase.co",
    SUPABASE_PUBLISHABLE_KEY: "publishable-key",
    SUPABASE_REST_KEY: "rest-key",
    WORKER_API_SECRET: "worker-secret",
    ASSETS: { fetch: assetsFetch },
  } as unknown as Parameters<typeof worker.fetch>[1];
}

function makeCtx(): ExecutionContext {
  return { waitUntil: vi.fn() } as unknown as ExecutionContext;
}

function captureEdgeLogs() {
  const entries: unknown[] = [];
  vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => { entries.push(args[0]); });
  return {
    entries,
    edgeLogs: () => entries
      .map((entry) => {
        try { return JSON.parse(String(entry)); } catch { return null; }
      })
      .filter((entry) => entry && entry.ev === "edge_agent_signal"),
  };
}

const blockedRoutes = ["/", "/html-preview", "/api/config", "/api/shares", "/s/secret-slug", "/v/secret-slug/"];

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

test("edge blocks all five Claude/Anthropic user agents with 403 on all domains before any asset or network work", async () => {
  captureEdgeLogs();
  for (const origin of ["https://sharehtml.dev", "https://sharehtml.zhenjia.dev", "https://v.sharehtml.dev"]) {
    for (const ua of [...CLAUDE_UAS, "claudebot/2.0"]) {
      for (const route of blockedRoutes) {
        const assetsFetch = vi.fn();
        const fetchSpy = vi.spyOn(globalThis, "fetch");
        const response = await worker.fetch(
          new Request(origin + route, { headers: { "user-agent": ua } }),
          makeEnv(assetsFetch),
          makeCtx()
        );
        assert.equal(response.status, 403, `${ua} on ${origin}${route}`);
        assert.equal(await response.text(), "Forbidden");
        assert.equal(response.headers.get("content-type"), "text/plain; charset=utf-8");
        assert.equal(response.headers.get("x-robots-tag"), "noindex, nofollow");
        assert.equal(response.headers.get("cache-control"), "no-store");
        assert.equal(assetsFetch.mock.calls.length, 0, `${ua} on ${origin}${route} must not hit assets`);
        assert.equal(fetchSpy.mock.calls.length, 0, `${ua} on ${origin}${route} must not hit the network`);
        fetchSpy.mockRestore();
      }
    }
  }
});

test("Claude crawlers still receive robots.txt with all five disallow groups on canonical, legacy, and preview hosts", async () => {
  captureEdgeLogs();
  for (const origin of ["https://sharehtml.dev", "https://sharehtml.zhenjia.dev", "https://v.sharehtml.dev"]) {
    for (const ua of CLAUDE_UAS) {
      const response = await worker.fetch(
        new Request(`${origin}/robots.txt`, { headers: { "user-agent": ua } }),
        makeEnv(),
        makeCtx()
      );
      assert.equal(response.status, 200, `${origin} ${ua}`);
      const body = await response.text();
      assert.equal(body, robotsTxt());
      for (const agent of ["ClaudeBot", "Claude-SearchBot", "Claude-User", "anthropic-ai", "Claude-Web"]) {
        assert.match(body, new RegExp(`User-agent: ${agent}\\nDisallow: /`));
      }
      assert.ok(body.includes("Sitemap: https://sharehtml.dev/sitemap.xml"));
    }
  }
});

test.each([
  CHROME_UA,
  "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)",
  "Mozilla/5.0 (compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm)",
  "ChatGPT-User/1.0",
  "OAI-SearchBot/1.0",
])("allowed user agent still passes through: %s", async (ua) => {
  captureEdgeLogs();
  const assetsFetch = vi.fn(async () => new Response(INDEX_HTML, {
    headers: { "content-type": "text/html; charset=utf-8" },
  }));
  const response = await worker.fetch(
    new Request("https://sharehtml.dev/", { headers: { "user-agent": ua } }),
    makeEnv(assetsFetch),
    makeCtx()
  );
  assert.equal(response.status, 200);
  assert.notEqual(await response.text(), "Forbidden");
});

test("edge structured log fires for Accept: text/markdown and discovery files", async () => {
  const logs = captureEdgeLogs();
  await worker.fetch(
    new Request("https://sharehtml.dev/", { headers: { "user-agent": CHROME_UA, accept: "text/markdown" } }),
    makeEnv(),
    makeCtx()
  );
  assert.deepEqual(logs.edgeLogs(), [{
    ev: "edge_agent_signal",
    kind: "accept_markdown",
    bot_bucket: "none",
    blocked: false,
    accept_md: true,
    path: "/",
  }]);

  logs.entries.length = 0;
  for (const [route, expectedStatus] of [["/llms.txt", 200], ["/llms-full.txt", 404], ["/robots.txt", 200], ["/sitemap.xml", 200]] as const) {
    const response = await worker.fetch(
      new Request("https://sharehtml.dev" + route, { headers: { "user-agent": CHROME_UA } }),
      makeEnv(),
      makeCtx()
    );
    assert.equal(response.status, expectedStatus, route);
  }
  assert.deepEqual(logs.edgeLogs().map((entry) => entry.path), ["/llms.txt", "/llms-full.txt", "/robots.txt", "/sitemap.xml"]);
  assert.ok(logs.edgeLogs().every((entry) => entry.kind === "discovery_path" && entry.bot_bucket === "none" && entry.blocked === false && entry.accept_md === false));
});

test("edge structured log marks blocked Claude crawlers and redacts share/preview paths without secrets", async () => {
  const logs = captureEdgeLogs();
  const response = await worker.fetch(
    new Request("https://sharehtml.zhenjia.dev/s/private-slug?accessKey=querysecret", {
      headers: {
        "user-agent": "Claude-SearchBot/1.0",
        cookie: "session=cookiesecret",
        authorization: "Bearer bearersecret",
        "cf-connecting-ip": "1.2.3.4",
      },
    }),
    makeEnv(),
    makeCtx()
  );
  assert.equal(response.status, 403);
  const serialized = JSON.stringify(logs.edgeLogs());
  assert.deepEqual(logs.edgeLogs(), [{
    ev: "edge_agent_signal",
    kind: "ai_ua",
    bot_bucket: "claude",
    blocked: true,
    accept_md: false,
    path: "/s/[redacted]",
  }]);
  assert.doesNotMatch(serialized, /private-slug|querysecret|cookiesecret|bearersecret|1\.2\.3\.4|Claude-SearchBot/);

  const preview = await worker.fetch(
    new Request("https://sharehtml.zhenjia.dev/v/preview-slug/?token=querysecret", {
      headers: { "user-agent": "ClaudeBot/1.0" },
    }),
    makeEnv(),
    makeCtx()
  );
  assert.equal(preview.status, 403);
  assert.equal(logs.edgeLogs()[1].path, "/v/[redacted]");
  assert.doesNotMatch(JSON.stringify(logs.edgeLogs()), /preview-slug|querysecret/);
});

test("Claude crawler reading robots.txt is logged as unblocked AI traffic", async () => {
  const logs = captureEdgeLogs();
  const response = await worker.fetch(
    new Request("https://sharehtml.zhenjia.dev/robots.txt", { headers: { "user-agent": "ClaudeBot/1.0" } }),
    makeEnv(),
    makeCtx()
  );
  assert.equal(response.status, 200);
  assert.match(JSON.stringify(logs.edgeLogs()[0]), /"blocked":false/);
  assert.deepEqual(logs.edgeLogs(), [{
    ev: "edge_agent_signal",
    kind: "ai_ua",
    bot_bucket: "claude",
    blocked: false,
    accept_md: false,
    path: "/robots.txt",
  }]);
});

test.each([
  ["ChatGPT-User/1.0", "chatgpt_user"],
  ["GPTBot/1.0", "gptbot"],
  ["OAI-SearchBot/1.0", "oai_searchbot"],
  ["PerplexityBot/1.0", "perplexitybot"],
  ["Mozilla/5.0 HeadlessChrome/126.0.0.0 Safari/537.36", "headless_chrome"],
  ["Reflectionbot/1.0", "reflectionbot"],
])("edge structured log buckets AI/automation UA %s", (ua, bucket) => {
  const logs = captureEdgeLogs();
  logEdgeAgentSignal(new Request("https://sharehtml.zhenjia.dev/examples", { headers: { "user-agent": ua } }));
  assert.deepEqual(logs.edgeLogs(), [{
    ev: "edge_agent_signal",
    kind: "ai_ua",
    bot_bucket: bucket,
    blocked: false,
    accept_md: false,
    path: "/examples",
  }]);
});

test("ordinary Chrome traffic stays silent in edge logs", async () => {
  const logs = captureEdgeLogs();
  const response = await worker.fetch(
    new Request("https://sharehtml.dev/", { headers: { "user-agent": CHROME_UA, accept: "text/html" } }),
    makeEnv(),
    makeCtx()
  );
  assert.equal(response.status, 200);
  assert.deepEqual(logs.entries, []);
});
