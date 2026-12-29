import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test, vi } from "vitest";

import worker from "../src/worker/index.ts";
import { INDEXABLE_PATHS } from "../src/shared/marketing.ts";
import {
  INDEXNOW_PATHS,
  buildIndexNowPayload,
  redactIndexNowPayload,
  waitForIndexNowKey,
} from "../scripts/submit-indexnow.mjs";

const INDEXNOW_KEY = "3c83b82ef780d38aa4ac0c43116d705c";

test("public IndexNow key file is exact and passes through the Worker without SPA fallback", async () => {
  const body = readFileSync(new URL(`../public/${INDEXNOW_KEY}.txt`, import.meta.url), "utf8");
  assert.equal(body, INDEXNOW_KEY);

  const assetsFetch = vi.fn(async () => new Response(body, {
    headers: { "content-type": "text/plain; charset=utf-8" },
  }));
  const env = { ASSETS: { fetch: assetsFetch } } as never;
  for (const origin of ["https://sharehtml.dev", "https://sharehtml.zhenjia.dev"]) {
    const response = await worker.fetch(
      new Request(`${origin}/${INDEXNOW_KEY}.txt`),
      env,
      { waitUntil: vi.fn() } as never
    );

    assert.equal(response.status, 200, origin);
    assert.equal(response.headers.get("content-type"), "text/plain; charset=utf-8", origin);
    assert.equal(await response.text(), INDEXNOW_KEY, origin);
  }
  assert.equal(assetsFetch.mock.calls.length, 2);
});

test("IndexNow allowlist stays identical to the first-party sitemap", () => {
  assert.deepEqual(INDEXNOW_PATHS, INDEXABLE_PATHS);
});

test("IndexNow payload cannot include share, preview, API, or cross-origin URLs", () => {
  const payload = buildIndexNowPayload("https://sharehtml.dev", "test-key-1234");
  assert.equal(payload.host, "sharehtml.dev");
  assert.equal(payload.keyLocation, "https://sharehtml.dev/test-key-1234.txt");
  assert.ok(payload.urlList.every((url) => url.startsWith("https://sharehtml.dev/")));
  assert.ok(payload.urlList.every((url) => !/\/(?:s|v|api)\//.test(new URL(url).pathname)));
});

test("IndexNow dry-run output redacts the key from every field", () => {
  const secret = "indexnow-secret-12345678";
  const printable = redactIndexNowPayload(
    buildIndexNowPayload("https://sharehtml.dev", secret),
    true
  );
  const serialized = JSON.stringify(printable);
  assert.ok(!serialized.includes(secret));
  assert.equal(printable.key, "[configured]");
  assert.equal(printable.keyLocation, "https://sharehtml.dev/[redacted].txt");
});

test("IndexNow verification waits for edge secret propagation without exposing the key", async () => {
  const secret = "indexnow-secret-12345678";
  const statuses = [404, 404, 200];
  const requested: string[] = [];
  const result = await waitForIndexNowKey({
    keyLocation: `https://sharehtml.dev/${secret}.txt`,
    key: secret,
    attempts: 3,
    delayMs: 0,
    fetchImpl: async (url) => {
      requested.push(String(url));
      const status = statuses.shift() ?? 500;
      return new Response(status === 200 ? secret : "Not found", { status });
    },
  });

  assert.deepEqual(result, { ok: true, status: 200 });
  assert.equal(requested.length, 3);
});
