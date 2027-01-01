import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { afterEach, test, vi } from "vitest";

import { createShareAccessKey, CURRENT_SHARE_ACCESS_KEY_VERSION, hashShareAccessKey } from "../src/worker/share-access.ts";
import worker from "../src/worker/index.ts";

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
      <main>
        <h1>Share HTML — upload one HTML file, get a sandboxed shareable link</h1>
      </main>
      <!-- share-html:fallback:end -->
    </div>
    <script type="module" src="/assets/index.js"></script>
  </body>
</html>`;

function makeEnv() {
  return {
    SUPABASE_URL: "https://proj.supabase.co",
    SUPABASE_PUBLISHABLE_KEY: "publishable-key",
    SUPABASE_REST_KEY: "rest-key",
    WORKER_API_SECRET: "worker-secret",
    ASSETS: {
      fetch: vi.fn(async () => new Response(INDEX_HTML, {
        headers: { "content-type": "text/html" },
      })),
    },
  } as any;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

function makeCtx() {
  return { waitUntil: vi.fn() } as any;
}

test("worker fetch: share SPA fallback does not expose homepage copy before React renders", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify([{
    id: "share-1",
    slug: "example",
    visibility: "public_unlisted",
    lifecycle_status: "active",
    deleted_at: null,
    expires_at: null,
  }]), {
    headers: { "content-type": "application/json" },
  })));
  const env = makeEnv();
  const response = await worker.fetch(
    new Request("https://sharehtml.dev/s/example"),
    env,
    makeCtx()
  );

  assert.equal(response.status, 200);
  const html = await response.text();

  assert.ok(html.includes("Loading share..."));
  assert.ok(!html.includes("Share HTML — upload one HTML file"));
  assert.ok(html.includes("window.__APP_CONFIG__"));
  assert.equal(response.headers.get("x-robots-tag"), "noindex, nofollow, noarchive, nosnippet, noimageindex");
  assert.equal(response.headers.get("content-signal"), "search=no, ai-input=no, ai-train=no, use=immediate");
});

test("worker fetch: homepage SPA fallback keeps agent-readable static copy", async () => {
  const env = makeEnv();
  const response = await worker.fetch(
    new Request("https://sharehtml.dev/"),
    env,
    makeCtx()
  );

  assert.equal(response.status, 200);
  const html = await response.text();

  assert.ok(html.includes("Share HTML — upload one HTML file"));
  assert.ok(!html.includes("Loading share..."));
  assert.ok(html.includes("window.__APP_CONFIG__"));
  assert.equal(response.headers.get("content-signal"), "search=yes, ai-input=yes, ai-train=no, use=reference");
});

test.each([
  ["/html-preview", "Turn one HTML file into a link people can open.", "Share an HTML Preview Online"],
  ["/private-html-sharing", "Share an HTML preview without making it publicly open.", "Private HTML Sharing"],
  ["/examples", "Start with a useful HTML file, not a blank page.", "Single-File HTML Examples"],
  ["/agents", "Give an agent HTML. Get back a shareable preview link.", "Share HTML for AI Agents"],
])("worker fetch: %s is crawlable with unique SSR content and metadata", async (path, heading, title) => {
  const response = await worker.fetch(
    new Request("https://sharehtml.dev" + path),
    makeEnv(),
    makeCtx()
  );

  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-signal"), "search=yes, ai-input=yes, ai-train=no, use=reference");
  assert.equal(response.headers.get("x-robots-tag"), null);
  const html = await response.text();
  assert.ok(html.includes(heading));
  assert.ok(html.includes("<title>" + title));
  assert.ok(html.includes('rel="canonical" href="https://sharehtml.dev' + path + '"'));
  assert.ok(html.includes('name="robots" content="index, follow, max-image-preview:large"'));
  assert.ok(!html.includes("Share HTML — upload one HTML file"));
});

test("worker fetch: serves downloadable example HTML without adding it to the index", async () => {
  const response = await worker.fetch(
    new Request("https://sharehtml.dev/examples/status-dashboard.html"),
    makeEnv(),
    makeCtx()
  );

  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-disposition") ?? "", /attachment/);
  assert.equal(response.headers.get("x-robots-tag"), "noindex, nofollow, noarchive");
});

test("worker fetch: exposes and conditionally caches the standard A2A agent card", async () => {
  const first = await worker.fetch(
    new Request("https://sharehtml.dev/.well-known/agent-card.json"),
    makeEnv(),
    makeCtx()
  );
  const etag = first.headers.get("etag");
  assert.equal(first.status, 200);
  assert.ok(etag && /^"share-html-a2a-1\.0\.0-[0-9a-f]{8}"$/.test(etag), `unexpected content-derived etag: ${etag}`);
  assert.notEqual(etag, '"share-html-a2a-1.0.0"', "etag must invalidate pre-migration static validator");

  // Stale pre-migration ETag must NOT get 304.
  const stale = await worker.fetch(
    new Request("https://sharehtml.dev/.well-known/agent-card.json", {
      headers: { "if-none-match": '"share-html-a2a-1.0.0"' },
    }),
    makeEnv(),
    makeCtx()
  );
  assert.equal(stale.status, 200);

  const second = await worker.fetch(
    new Request("https://sharehtml.dev/.well-known/agent-card.json", {
      headers: { "if-none-match": etag },
    }),
    makeEnv(),
    makeCtx()
  );
  assert.equal(second.status, 304);
  assert.equal(await second.text(), "");

  for (const ifNoneMatch of [
    `W/${etag}`,
    `"another-tag", W/${etag}`,
    "*",
  ]) {
    const conditional = await worker.fetch(
      new Request("https://sharehtml.dev/.well-known/agent-card.json", {
        headers: { "if-none-match": ifNoneMatch },
      }),
      makeEnv(),
      makeCtx()
    );
    assert.equal(conditional.status, 304, ifNoneMatch);
  }

  const changed = await worker.fetch(
    new Request("https://sharehtml.dev/.well-known/agent-card.json", {
      headers: { "if-none-match": 'W/"different"' },
    }),
    makeEnv(),
    makeCtx()
  );
  assert.equal(changed.status, 200);
});

test("worker fetch: serves the MCP Registry manifest, discovery endpoints, and an env-bound IndexNow key", async () => {
  const env = { ...makeEnv(), INDEXNOW_KEY: "IndexNowKey-12345678" };
  const expectedServerJson = JSON.parse(readFileSync(new URL("../server.json", import.meta.url), "utf8"));
  const manifest = await worker.fetch(
    new Request("https://sharehtml.dev/server.json"),
    env,
    makeCtx()
  );
  assert.equal(manifest.status, 200);
  const manifestJson = await manifest.json() as any;
  assert.deepEqual(manifestJson, expectedServerJson);
  assert.equal(manifestJson.name, "io.github.lifeodyssey/share-html");
  assert.equal(manifestJson.version, "0.1.2");
  assert.equal(manifestJson.remotes[0].url, "https://sharehtml.dev/mcp");
  assert.ok(Array.isArray(manifestJson.icons) && manifestJson.icons.length > 0);

  const serverCard = await worker.fetch(
    new Request("https://sharehtml.dev/.well-known/mcp/server-card.json"),
    env,
    makeCtx()
  );
  assert.equal(serverCard.status, 200);
  const serverCardJson = await serverCard.json() as any;
  assert.equal(serverCardJson.url, "https://sharehtml.dev/mcp");
  assert.equal(serverCardJson.serverInfo.version, "0.1.2");
  assert.ok(!JSON.stringify(serverCardJson).includes("workers.dev"));

  const llms = await worker.fetch(
    new Request("https://sharehtml.dev/llms.txt"),
    env,
    makeCtx()
  );
  assert.equal(llms.status, 200);
  const llmsText = await llms.text();
  assert.ok(llmsText.includes("https://sharehtml.dev/mcp"));
  assert.ok(!llmsText.includes("workers.dev"));

  const agents = await worker.fetch(
    new Request("https://sharehtml.dev/agents"),
    env,
    makeCtx()
  );
  assert.equal(agents.status, 200);
  const agentsHtml = await agents.text();
  assert.ok(agentsHtml.includes("https://sharehtml.dev/mcp"));
  assert.ok(!agentsHtml.includes("workers.dev"));

  const key = await worker.fetch(
    new Request("https://sharehtml.dev/IndexNowKey-12345678.txt"),
    env,
    makeCtx()
  );
  assert.equal(key.status, 200);
  assert.equal(await key.text(), "IndexNowKey-12345678");
  assert.equal(key.headers.get("cache-control"), "private, no-store");
  assert.equal(key.headers.get("content-signal"), "search=no, ai-input=no, ai-train=no, use=immediate");
  assert.equal(key.headers.get("x-robots-tag"), "noindex, nofollow, noarchive, nosnippet");
});

test.each([
  { lifecycle_status: "blocked", expires_at: null },
  { lifecycle_status: "uploading", expires_at: null },
  { lifecycle_status: "active", expires_at: "2020-01-01T00:00:00.000Z" },
])("worker fetch: private share shell does not leak lifecycle before key exchange", async (state) => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify([{
    id: "share-private",
    slug: "private-example",
    visibility: "private_link",
    deleted_at: null,
    ...state,
  }]), {
    headers: { "content-type": "application/json" },
  })));
  const response = await worker.fetch(
    new Request("https://sharehtml.dev/s/private-example"),
    makeEnv(),
    makeCtx()
  );

  assert.equal(response.status, 200);
  const html = await response.text();
  assert.ok(html.includes("Loading share..."));
  assert.ok(!html.includes("expired"));
  assert.ok(!html.includes("blocked by moderation"));
  assert.ok(!html.includes("not ready"));
});

test("worker fetch: preview errors remain noindex with user-content signals", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response("[]", {
    headers: { "content-type": "application/json" },
  })));
  const response = await worker.fetch(
    new Request("https://sharehtml.dev/v/missing-slug/"),
    makeEnv(),
    makeCtx()
  );

  assert.equal(response.status, 404);
  assert.equal(response.headers.get("x-robots-tag"), "noindex, nofollow, noarchive, nosnippet, noimageindex");
  assert.equal(response.headers.get("content-signal"), "search=no, ai-input=no, ai-train=no, use=immediate");
});

test("worker fetch: unknown browser route is a real noindex 404", async () => {
  const env = makeEnv();
  const response = await worker.fetch(
    new Request("https://sharehtml.dev/not-a-real-page"),
    env,
    makeCtx()
  );

  assert.equal(response.status, 404);
  assert.equal(response.headers.get("x-robots-tag"), "noindex, nofollow, noarchive, nosnippet, noimageindex");
  const html = await response.text();
  assert.ok(html.includes("<h1>Not found</h1>"));
  assert.ok(!html.includes("Share HTML — upload one HTML file"));
});

test("worker report aliases redirect once and canonical folder goes unchanged to ASSETS", async () => {
  const env = makeEnv();
  env.ASSETS.fetch = vi.fn(async (request: Request) => {
    if (new URL(request.url).pathname.endsWith("index.html")) {
      return new Response(null, { status: 307, headers: { location: "/report/0923/" } });
    }
    return new Response("<!doctype html><title>Report</title>", { headers: { "content-type": "text/html" } });
  });
  for (const path of ["/report", "/report/0923", "/report/0923/index.html"]) {
    const response = await worker.fetch(new Request("https://sharehtml.dev" + path), env, makeCtx());
    assert.equal(response.status, 302);
    assert.equal(response.headers.get("location"), "/report/0923/");
  }
  const english = await worker.fetch(new Request("https://sharehtml.dev/report?lang=en"), env, makeCtx());
  assert.equal(english.headers.get("location"), "/report/0923/?lang=en");
  assert.equal(env.ASSETS.fetch.mock.calls.length, 0);
  const request = new Request("https://sharehtml.dev/report/0923/");
  const response = await worker.fetch(request, env, makeCtx());
  assert.equal(response.status, 200);
  assert.equal(env.ASSETS.fetch.mock.calls[0][0], request);
  assert.equal(response.headers.get("x-robots-tag"), "noindex, nofollow");
  assert.equal(response.headers.get("link"), '<https://sharehtml.dev/report/0923/>; rel="canonical"');
});

test("worker report serves aggregate JSON but rejects missing-asset SPA HTML fallback", async () => {
  const env = makeEnv();
  env.ASSETS.fetch = vi.fn(async (request: Request) => new URL(request.url).pathname.endsWith("data.json")
    ? new Response('{"count":2}', { headers: { "content-type": "application/json" } })
    : new Response(INDEX_HTML, { headers: { "content-type": "text/html" } }));
  const json = await worker.fetch(new Request("https://sharehtml.dev/report/0923/data.json"), env, makeCtx());
  assert.equal(json.status, 200);
  assert.deepEqual(await json.json(), { count: 2 });
  const missing = await worker.fetch(new Request("https://sharehtml.dev/report/0923/missing.csv"), env, makeCtx());
  assert.equal(missing.status, 404);
});

test.each(["/", "/agents", "/s/private-slug"])("page_served records successful HTML GET %s with independent UA evidence", async (path) => {
  const events: Record<string, unknown>[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: unknown, init?: RequestInit) => {
    if (String(url).includes("/rpc/record_analytics_event")) {
      events.push(JSON.parse(String(init?.body)).payload);
      return new Response("true", { headers: { "content-type": "application/json" } });
    }
    return new Response(JSON.stringify([{ id: "private-id", slug: "private-slug", visibility: "private_link", lifecycle_status: "active", deleted_at: null }]), { headers: { "content-type": "application/json" } });
  }));
  const env = { ...makeEnv(), ANALYTICS_ENABLED: "true" };
  const jobs: Promise<unknown>[] = [];
  const ctx = { waitUntil: (job: Promise<unknown>) => jobs.push(job) } as ExecutionContext;
  const response = await worker.fetch(new Request("https://sharehtml.dev" + path, { headers: { "user-agent": "OAI-SearchBot" } }), env, ctx);
  await Promise.all(jobs);
  assert.equal(response.status, 200);
  assert.equal(events.length, 1);
  assert.equal(events[0].event_name, "page_served");
  assert.equal(events[0].route, path.startsWith("/s/") ? "/s/:slug" : path);
  assert.equal(events[0].actor_category, "ai_search");
  assert.equal(events[0].actor_evidence, "ua_self_reported");
  assert.equal(events[0].transport, "http_api");
  assert.equal(events[0].status, 200);
  assert.equal(events[0].outcome, "success");
  assert.equal(events[0].session_id, null);
  assert.ok(!JSON.stringify(events).includes("private-slug"));
});

test("page_served excludes HEAD, errors, unknown routes and Markdown discovery", async () => {
  const events: Record<string, unknown>[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: unknown, init?: RequestInit) => {
    if (String(url).includes("/rpc/record_analytics_event")) {
      events.push(JSON.parse(String(init?.body)).payload);
      return new Response("true", { headers: { "content-type": "application/json" } });
    }
    return new Response("[]", { headers: { "content-type": "application/json" } });
  }));
  const env = { ...makeEnv(), ANALYTICS_ENABLED: "true" };
  const jobs: Promise<unknown>[] = [];
  const ctx = { waitUntil: (job: Promise<unknown>) => jobs.push(job) } as ExecutionContext;
  for (const path of ["/", "/agents", "/s/missing"]) await worker.fetch(new Request("https://sharehtml.dev" + path, { method: "HEAD" }), env, ctx);
  for (const path of ["/s/missing", "/not-a-page"]) {
    const response = await worker.fetch(new Request("https://sharehtml.dev" + path), env, ctx);
    assert.equal(response.status, 404);
  }
  env.ASSETS.fetch = vi.fn(async () => new Response("<html>error</html>", { status: 500, headers: { "content-type": "text/html" } }));
  assert.equal((await worker.fetch(new Request("https://sharehtml.dev/"), env, ctx)).status, 500);
  await worker.fetch(new Request("https://sharehtml.dev/", { headers: { accept: "text/markdown" } }), env, ctx);
  await Promise.all(jobs);
  assert.deepEqual(events.map(event => event.event_name), ["discovery_read"]);
});

// ---------------------------------------------------------------------------
// Domain migration: sharehtml.zhenjia.dev, www.sharehtml.dev, v.sharehtml.dev, sharehtml.dev/mcp
// ---------------------------------------------------------------------------

test("legacy sharehtml.zhenjia.dev 301-redirects user and discovery GET/HEAD paths 1-to-1 to sharehtml.dev", async () => {
  const fetchSpy = vi.spyOn(globalThis, "fetch");
  const env = makeEnv();

  const cases: Array<[string, string, boolean]> = [
    ["/", "https://sharehtml.dev/", false],
    ["/html-preview", "https://sharehtml.dev/html-preview", false],
    ["/private-html-sharing", "https://sharehtml.dev/private-html-sharing", false],
    ["/examples", "https://sharehtml.dev/examples", false],
    ["/agents", "https://sharehtml.dev/agents", false],
    ["/s/abc?x=1", "https://sharehtml.dev/s/abc?x=1", true],
    ["/v/abc/", "https://sharehtml.dev/v/abc/", true],
    ["/sitemap.xml", "https://sharehtml.dev/sitemap.xml", false],
    ["/llms.txt", "https://sharehtml.dev/llms.txt", false],
    ["/openapi.json", "https://sharehtml.dev/openapi.json", false],
    ["/.well-known/agent-card.json", "https://sharehtml.dev/.well-known/agent-card.json", false],
    ["/report", "https://sharehtml.dev/report/0923/", false],
    ["/report/0923", "https://sharehtml.dev/report/0923/", false],
    ["/report/0923?lang=en", "https://sharehtml.dev/report/0923/?lang=en", false],
    ["/report/0923/", "https://sharehtml.dev/report/0923/", false],
  ];

  for (const method of ["GET", "HEAD"] as const) {
    for (const [path, expectedLocation, expectNoIndex] of cases) {
      const response = await worker.fetch(
        new Request(`https://sharehtml.zhenjia.dev${path}`, { method }),
        env,
        makeCtx()
      );
      assert.equal(response.status, 301, `${method} ${path}`);
      assert.equal(response.headers.get("location"), expectedLocation, `${method} ${path}`);
      assert.ok(!expectedLocation.includes("#"), "must not emit fragment");
      if (expectNoIndex) {
        assert.equal(
          response.headers.get("x-robots-tag"),
          "noindex, nofollow, noarchive, nosnippet, noimageindex",
          `${method} ${path}`
        );
      }
    }
  }

  // Crucially: /v/* on sharehtml.zhenjia.dev must NEVER touch R2, Supabase, or ASSETS.
  assert.equal(fetchSpy.mock.calls.length, 0);
  assert.equal(env.ASSETS.fetch.mock.calls.length, 0);
});

test("legacy sharehtml.zhenjia.dev serves /robots.txt directly with 200, Claude disallows, and sharehtml.dev sitemap", async () => {
  const response = await worker.fetch(
    new Request("https://sharehtml.zhenjia.dev/robots.txt"),
    makeEnv(),
    makeCtx()
  );
  assert.equal(response.status, 200);
  const body = await response.text();
  assert.ok(body.includes("Disallow: /s/"));
  assert.ok(!body.includes("Disallow: /v/"), "/v/ must stay crawlable so engines see noindex");
  assert.ok(body.includes("Sitemap: https://sharehtml.dev/sitemap.xml"));
  for (const bot of ["ClaudeBot", "Claude-SearchBot", "Claude-User", "anthropic-ai", "Claude-Web"]) {
    assert.match(body, new RegExp(`User-agent: ${bot}\\nDisallow: /`));
  }
});

test("legacy sharehtml.zhenjia.dev does NOT 301 machine/API endpoints (/api/*, /mcp, /a2a, auth hook)", async () => {
  const env = {
    ...makeEnv(),
    APP_ORIGIN: "https://sharehtml.dev",
    PREVIEW_ORIGIN: "https://v.sharehtml.dev",
  };

  // POST /api/shares (without multipart body -> 422/500, NOT 301)
  const form = new FormData();
  const apiCreate = await worker.fetch(
    new Request("https://sharehtml.zhenjia.dev/api/shares", { method: "POST", body: form }),
    env,
    makeCtx()
  );
  assert.notEqual(apiCreate.status, 301);
  assert.equal(apiCreate.status, 422);

  // GET /api/config -> 200 (NOT 301)
  const apiConfig = await worker.fetch(
    new Request("https://sharehtml.zhenjia.dev/api/config"),
    env,
    makeCtx()
  );
  assert.equal(apiConfig.status, 200);

  // GET static IndexNow verification key -> 200 (NOT 301)
  env.ASSETS.fetch = vi.fn(async () => new Response("3c83b82ef780d38aa4ac0c43116d705c", {
    headers: { "content-type": "text/plain; charset=utf-8" },
  }));
  const indexNowRes = await worker.fetch(
    new Request("https://sharehtml.zhenjia.dev/3c83b82ef780d38aa4ac0c43116d705c.txt"),
    env,
    makeCtx()
  );
  assert.equal(indexNowRes.status, 200);
  assert.equal(await indexNowRes.text(), "3c83b82ef780d38aa4ac0c43116d705c");

  // POST /api/auth/supabase/send-email -> 500 missing binding (NOT 301)
  const authHook = await worker.fetch(
    new Request("https://sharehtml.zhenjia.dev/api/auth/supabase/send-email", { method: "POST", body: "{}" }),
    env,
    makeCtx()
  );
  assert.notEqual(authHook.status, 301);
  assert.equal(authHook.status, 500);

  // POST /mcp -> 200 JSON-RPC (NOT 301)
  const mcpRes = await worker.fetch(
    new Request("https://sharehtml.zhenjia.dev/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", "mcp-protocol-version": "2025-11-25" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
    }),
    env,
    makeCtx()
  );
  assert.equal(mcpRes.status, 200);
  assert.equal((await mcpRes.json() as any).result.serverInfo.name, "Share HTML");

  // POST /a2a -> 200 JSON-RPC (NOT 301)
  const a2aRes = await worker.fetch(
    new Request("https://sharehtml.zhenjia.dev/a2a", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "SendMessage",
        params: { message: { role: "ROLE_USER", messageId: "m1", parts: [{ text: "hi" }] } },
      }),
    }),
    env,
    makeCtx()
  );
  assert.equal(a2aRes.status, 200);
});

test("www.sharehtml.dev 301-redirects GET/HEAD 1-to-1 to sharehtml.dev", async () => {
  const response = await worker.fetch(
    new Request("https://www.sharehtml.dev/foo?bar=1"),
    makeEnv(),
    makeCtx()
  );
  assert.equal(response.status, 301);
  assert.equal(response.headers.get("location"), "https://sharehtml.dev/foo?bar=1");
});

test("v.sharehtml.dev serves /v/* previews and /robots.txt, and 301-redirects non-preview GET routes to sharehtml.dev", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response("[]", {
    headers: { "content-type": "application/json" },
  })));
  const env = {
    ...makeEnv(),
    APP_ORIGIN: "https://sharehtml.dev",
    PREVIEW_ORIGIN: "https://v.sharehtml.dev",
  };

  const previewMissing = await worker.fetch(
    new Request("https://v.sharehtml.dev/v/missing-slug/"),
    env,
    makeCtx()
  );
  assert.equal(previewMissing.status, 404);
  assert.match(previewMissing.headers.get("content-security-policy") ?? "", /frame-ancestors 'self' https:\/\/sharehtml\.dev/);

  const robots = await worker.fetch(
    new Request("https://v.sharehtml.dev/robots.txt"),
    env,
    makeCtx()
  );
  assert.equal(robots.status, 200);

  const rootRedirect = await worker.fetch(
    new Request("https://v.sharehtml.dev/s/abc?x=1"),
    env,
    makeCtx()
  );
  assert.equal(rootRedirect.status, 301);
  assert.equal(rootRedirect.headers.get("location"), "https://sharehtml.dev/s/abc?x=1");
});

test("sharehtml.dev/mcp works and emits canonical https://sharehtml.dev share URLs", async () => {
  const shareRow = {
    id: "11111111-1111-4111-8111-111111111111",
    slug: "McP1234567",
    title: "MCP Demo",
    entry_path: "index.html",
    r2_prefix: "shares/11111111-1111-4111-8111-111111111111/",
    size_bytes: 42,
    content_hash: "abc",
    visibility: "public_unlisted",
    lifecycle_status: "active",
    moderation_status: "clean",
    risk_score: 0,
    risk_reasons: [],
    expires_at: null,
    created_at: "2026-12-29T00:00:00.000Z",
    deleted_at: null,
  };
  vi.stubGlobal("fetch", vi.fn(async (url: unknown, init?: RequestInit) => {
    const u = String(url);
    const method = init?.method ?? "GET";
    if (method === "GET" && u.includes("slug=eq.")) return new Response("[]", { headers: { "content-type": "application/json" } });
    if (method === "GET" && u.includes("creator_ip_hash")) return new Response("[]", { headers: { "content-type": "application/json" } });
    if (method === "POST" && u.includes("shares?select=*")) return new Response(JSON.stringify([shareRow]), { headers: { "content-type": "application/json" } });
    if (method === "POST" && u.includes("share_assets")) return new Response(JSON.stringify([{ id: "a1" }]), { headers: { "content-type": "application/json" } });
    if (method === "PATCH") return new Response(JSON.stringify([shareRow]), { headers: { "content-type": "application/json" } });
    if (method === "POST" && u.includes("share_events")) return new Response("[{}]", { headers: { "content-type": "application/json" } });
    return new Response("[]", { headers: { "content-type": "application/json" } });
  }));

  const env = {
    ...makeEnv(),
    APP_ORIGIN: "https://sharehtml.dev",
    PREVIEW_ORIGIN: "https://v.sharehtml.dev",
    SHARE_ACCESS_PEPPER_V1: "pepper",
    PREVIEW_GRANT_SIGNING_KEY_V1: "signing-key",
    SHARE_HTML_BUCKET: { put: vi.fn(async () => {}), delete: vi.fn(async () => {}) },
  };

  const response = await worker.fetch(
    new Request("https://sharehtml.dev/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", "mcp-protocol-version": "2025-11-25" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "create_share",
          arguments: { html: "<!doctype html><html><body>Hello MCP</body></html>", title: "MCP Demo" },
        },
      }),
    }),
    env,
    makeCtx()
  );

  assert.equal(response.status, 200);
  const rpc = await response.json() as any;
  assert.equal(rpc.result.isError, false);
  const created = JSON.parse(rpc.result.content[0].text);
  assert.equal(created.share.share_url, "https://sharehtml.dev/s/McP1234567");
  assert.equal(created.share.preview_url, "https://v.sharehtml.dev/v/McP1234567/");
});

test("legacy sharehtml.zhenjia.dev POST /api/shares/:slug/access 308-redirects so host-only preview cookie binds on sharehtml.dev", async () => {
  const env = {
    ...makeEnv(),
    APP_ORIGIN: "https://sharehtml.dev",
    PREVIEW_ORIGIN: "https://v.sharehtml.dev",
    SHARE_ACCESS_PEPPER_V1: "pepper-secret-v1",
    PREVIEW_GRANT_SIGNING_KEY_V1: "signing-secret-v1",
    SHARE_HTML_BUCKET: {
      get: vi.fn(async () => ({
        body: "<!doctype html><html><body>Private Preview OK</body></html>",
        httpMetadata: { contentType: "text/html; charset=utf-8" },
      })),
    },
  };
  const accessKey = createShareAccessKey();
  const accessKeyHash = await hashShareAccessKey(accessKey, env);
  const privateShareRow = {
    id: "22222222-2222-4222-8222-222222222222",
    slug: "privSlug99",
    title: "Private Demo",
    entry_path: "index.html",
    r2_prefix: "shares/22222222-2222-4222-8222-222222222222/",
    size_bytes: 58,
    content_hash: "deadbeef",
    visibility: "private_link",
    access_key_hash: accessKeyHash,
    access_key_version: CURRENT_SHARE_ACCESS_KEY_VERSION,
    lifecycle_status: "active",
    moderation_status: "clean",
    risk_score: 0,
    risk_reasons: [],
    expires_at: null,
    created_at: "2026-12-29T00:00:00.000Z",
    deleted_at: null,
  };

  vi.stubGlobal("fetch", vi.fn(async (url: unknown, init?: RequestInit) => {
    const u = String(url);
    const method = init?.method ?? "GET";
    if (method === "GET" && u.includes("slug=eq.privSlug99")) {
      return new Response(JSON.stringify([privateShareRow]), { headers: { "content-type": "application/json" } });
    }
    if (method === "POST" && u.includes("share_events")) {
      return new Response("[{}]", { headers: { "content-type": "application/json" } });
    }
    return new Response("[]", { headers: { "content-type": "application/json" } });
  }));

  // OPTIONS preflight on legacy access path stays 204 CORS.
  const preflight = await worker.fetch(
    new Request("https://sharehtml.zhenjia.dev/api/shares/privSlug99/access", {
      method: "OPTIONS",
      headers: { origin: "https://sharehtml.zhenjia.dev" },
    }),
    env,
    makeCtx()
  );
  assert.equal(preflight.status, 204);

  // Non-POST/OPTIONS on legacy access path stays 405.
  const getAccess = await worker.fetch(
    new Request("https://sharehtml.zhenjia.dev/api/shares/privSlug99/access", { method: "GET" }),
    env,
    makeCtx()
  );
  assert.equal(getAccess.status, 405);

  // Step 1: POST to legacy domain -> 308 Permanent Redirect preserving method/body.
  const payload = JSON.stringify({ accessKey });
  const legacyResp = await worker.fetch(
    new Request("https://sharehtml.zhenjia.dev/api/shares/privSlug99/access", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: payload,
    }),
    env,
    makeCtx()
  );
  assert.equal(legacyResp.status, 308);
  assert.equal(legacyResp.headers.get("location"), "https://sharehtml.dev/api/shares/privSlug99/access");
  assert.equal(legacyResp.headers.get("cache-control"), "no-store");
  assert.equal(legacyResp.headers.get("x-robots-tag"), "noindex, nofollow, noarchive, nosnippet, noimageindex");
  assert.equal(legacyResp.headers.get("set-cookie"), null, "must not bind host-only cookie on legacy domain");

  // Step 2: Client follows 308 with POST + same body to sharehtml.dev.
  const canonicalUrl = legacyResp.headers.get("location")!;
  const unlockResp = await worker.fetch(
    new Request(canonicalUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: payload,
    }),
    env,
    makeCtx()
  );
  assert.equal(unlockResp.status, 200);

  // Simulate browser host-only cookie jar bound to unlockResp origin (sharehtml.dev).
  const cookieJar = new Map<string, Array<{ name: string; value: string; path: string }>>();
  const unlockHost = new URL(canonicalUrl).hostname;
  const setCookies = unlockResp.headers.getSetCookie();
  assert.ok(setCookies.length >= 2, "expected preview and metadata grant cookies");
  for (const rawCookie of setCookies) {
    const parts = rawCookie.split(";").map((part) => part.trim());
    const eq = parts[0].indexOf("=");
    const name = parts[0].slice(0, eq);
    const value = parts[0].slice(eq + 1);
    const pathPart = parts.find((part) => part.toLowerCase().startsWith("path="));
    const path = pathPart ? pathPart.slice(5) : "/";
    const list = cookieJar.get(unlockHost) ?? [];
    list.push({ name, value, path });
    cookieJar.set(unlockHost, list);
  }

  const unlockBody = await unlockResp.json() as { share: { preview_url: string } };
  assert.equal(unlockBody.share.preview_url, "https://sharehtml.dev/v/privSlug99/");

  // Step 3: Open returned share.preview_url with matching host-only cookies from jar -> 200!
  const previewUrl = new URL(unlockBody.share.preview_url);
  const matchingCookies = (cookieJar.get(previewUrl.hostname) ?? [])
    .filter((c) => previewUrl.pathname.startsWith(c.path))
    .map((c) => `${c.name}=${c.value}`)
    .join("; ");
  assert.ok(matchingCookies.includes("share_access_privSlug99="), "preview grant cookie must match preview_url host");

  const previewResp = await worker.fetch(
    new Request(previewUrl.toString(), {
      method: "GET",
      headers: { cookie: matchingCookies },
    }),
    env,
    makeCtx()
  );
  assert.equal(previewResp.status, 200);
  assert.ok((await previewResp.text()).includes("Private Preview OK"));
});

test("worker fetch: POST /a2a forwards env and ctx and tracks a2a_request analytics without Referer leakage", async () => {
  const fetchSpy = vi.fn(async () => new Response("true"));
  vi.stubGlobal("fetch", fetchSpy);

  const env = { ...makeEnv(), ANALYTICS_ENABLED: "true" };
  const jobs: Promise<unknown>[] = [];
  const ctx = { waitUntil: (job: Promise<unknown>) => jobs.push(job) } as any;

  const response = await worker.fetch(
    new Request("https://sharehtml.dev/a2a", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        referer: "https://alice-secret-token-98765.example/account?private=42",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "SendMessage",
        params: {
          message: {
            role: "ROLE_USER",
            messageId: "m-worker-1",
            parts: [{ text: "hello" }],
          },
        },
      }),
    }),
    env,
    ctx
  );
  await Promise.all(jobs);

  assert.equal(response.status, 200);
  assert.equal(fetchSpy.mock.calls.length, 1);
  const [, init] = fetchSpy.mock.calls[0] as unknown as [string, RequestInit];
  const rawBody = String(init?.body);
  const { payload } = JSON.parse(rawBody) as { payload: Record<string, unknown> };
  assert.equal(payload.event_name, "a2a_request");
  assert.equal(payload.transport, "a2a");
  assert.equal(payload.route, "/a2a");
  assert.equal(payload.status, 200);
  assert.equal(payload.outcome, "success");
  assert.equal(payload.legacy_source, "a2a_send_message");
  assert.deepEqual(payload.acquisition, {});
  assert.equal(payload.acquisition_category, "direct_or_unknown");
  assert.equal(payload.acquisition_evidence, "referer_self_reported");
  assert.doesNotMatch(rawBody, /alice-secret-token-98765/);
});

test("worker fetch: POST /a2a from blocked Claude crawler returns 403 and emits 0 analytics requests", async () => {
  const fetchSpy = vi.fn(async () => new Response("true"));
  vi.stubGlobal("fetch", fetchSpy);

  const env = { ...makeEnv(), ANALYTICS_ENABLED: "true" };
  const jobs: Promise<unknown>[] = [];
  const ctx = { waitUntil: (job: Promise<unknown>) => jobs.push(job) } as any;

  const response = await worker.fetch(
    new Request("https://sharehtml.dev/a2a", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "user-agent": "ClaudeBot/1.0",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ListTasks" }),
    }),
    env,
    ctx
  );
  await Promise.all(jobs);

  assert.equal(response.status, 403);
  assert.equal(jobs.length, 0);
  assert.equal(fetchSpy.mock.calls.length, 0);
});

test("GET /api/config exposes upload size limits for client pre-checks", async () => {
  const env = makeEnv();
  const response = await worker.fetch(
    new Request("https://sharehtml.dev/api/config"),
    env,
    makeCtx()
  );
  assert.equal(response.status, 200);
  const body = await response.json() as Record<string, unknown>;
  assert.equal(body.maxAnonUploadBytes, 1048576);
  assert.equal(body.maxUserUploadBytes, 5242880);
});

test("GET /api/config reflects MAX_ANON_HTML_BYTES / MAX_USER_HTML_BYTES overrides", async () => {
  const env = { ...makeEnv(), MAX_ANON_HTML_BYTES: "2097152", MAX_USER_HTML_BYTES: "8388608" };
  const response = await worker.fetch(
    new Request("https://sharehtml.dev/api/config"),
    env,
    makeCtx()
  );
  const body = await response.json() as Record<string, unknown>;
  assert.equal(body.maxAnonUploadBytes, 2097152);
  assert.equal(body.maxUserUploadBytes, 8388608);
});

test("injected window.__APP_CONFIG__ includes upload size limits", async () => {
  const env = makeEnv();
  const response = await worker.fetch(
    new Request("https://sharehtml.dev/"),
    env,
    makeCtx()
  );
  const html = await response.text();
  assert.ok(html.includes('"maxAnonUploadBytes":1048576'));
  assert.ok(html.includes('"maxUserUploadBytes":5242880'));
});
