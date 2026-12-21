import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { inflateSync } from "node:zlib";
import { test, vi } from "vitest";

import worker from "../src/worker/index.ts";

type WorkerEnv = Parameters<typeof worker.fetch>[1];

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const makeCtx = () => ({ waitUntil: vi.fn() }) as unknown as ExecutionContext;

function parsePng(buffer: Buffer, label: string) {
  assert.ok(buffer.subarray(0, 8).equals(PNG_SIGNATURE), `${label}: PNG signature`);
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  const idat: Buffer[] = [];
  let sawEnd = false;
  while (offset + 12 <= buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.toString("ascii", offset + 4, offset + 8);
    const data = buffer.subarray(offset + 8, offset + 8 + length);
    assert.equal(offset + 12 + length <= buffer.length, true, `${label}: chunk ${type} fits in file`);
    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
    } else if (type === "IDAT") {
      idat.push(data);
    } else if (type === "IEND") {
      assert.equal(length, 0, `${label}: IEND is empty`);
      sawEnd = true;
    }
    offset += 12 + length;
  }
  assert.equal(sawEnd, true, `${label}: has IEND chunk`);
  assert.equal(offset, buffer.length, `${label}: no trailing bytes`);
  const channels = colorType === 2 ? 3 : colorType === 6 ? 4 : 0;
  assert.ok(channels > 0, `${label}: RGB or RGBA PNG`);
  assert.equal(bitDepth, 8, `${label}: 8-bit PNG`);
  const raw = inflateSync(Buffer.concat(idat));
  assert.equal(raw.length, height * (1 + width * channels), `${label}: decoded scanline byte length`);
  return { width, height, bitDepth, colorType };
}

test("public/favicon.ico is a valid ICO with 16x16 and 32x32 PNG frames", async () => {
  const ico = await readFile(new URL("../public/favicon.ico", import.meta.url));
  assert.equal(ico.readUInt16LE(0), 0, "reserved field");
  assert.equal(ico.readUInt16LE(2), 1, "icon resource type");
  assert.equal(ico.readUInt16LE(4), 2, "two icon frames");

  const sizes: number[] = [];
  for (let index = 0; index < 2; index += 1) {
    const entry = 6 + index * 16;
    const width = ico[entry] || 256;
    const height = ico[entry + 1] || 256;
    const planes = ico.readUInt16LE(entry + 4);
    const bitCount = ico.readUInt16LE(entry + 6);
    const bytes = ico.readUInt32LE(entry + 8);
    const offset = ico.readUInt32LE(entry + 12);
    assert.equal(width, height, `frame ${index}: square entry`);
    assert.equal(planes, 1);
    assert.equal(bitCount, 32);
    assert.ok(offset >= 6 + 2 * 16, `frame ${index}: payload starts after directory`);
    assert.ok(offset + bytes <= ico.length, `frame ${index}: payload in bounds`);
    const frame = ico.subarray(offset, offset + bytes);
    const png = parsePng(frame, `ICO frame ${width}`);
    assert.equal(png.width, width);
    assert.equal(png.height, height);
    assert.equal(png.colorType, 6, "seeded RGBA favicon frames");
    sizes.push(width);
  }
  assert.deepEqual(sizes.sort((a, b) => a - b), [16, 32]);
});

test("public/apple-touch-icon.png is a valid opaque 180x180 PNG", async () => {
  const pngBytes = await readFile(new URL("../public/apple-touch-icon.png", import.meta.url));
  const png = parsePng(pngBytes, "apple-touch-icon");
  assert.equal(png.width, 180);
  assert.equal(png.height, 180);
  assert.equal(png.bitDepth, 8);
  assert.equal(png.colorType, 2, "opaque RGB output for iOS home screen");
});

test("worker serves root favicon.ico and apple-touch-icon.png from env.ASSETS as images", async () => {
  const favicon = await readFile(new URL("../public/favicon.ico", import.meta.url));
  const appleTouch = await readFile(new URL("../public/apple-touch-icon.png", import.meta.url));
  const assets: Record<string, { body: Buffer; contentType: string }> = {
    "/favicon.ico": { body: favicon, contentType: "image/vnd.microsoft.icon" },
    "/apple-touch-icon.png": { body: appleTouch, contentType: "image/png" },
  };
  const assetFetch = vi.fn(async (request: Request) => {
    const pathname = new URL(request.url).pathname;
    const asset = assets[pathname];
    if (!asset) {
      return new Response("<!doctype html><html><body>SPA fallback</body></html>", {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    }
    return new Response(asset.body, {
      status: 200,
      headers: { "content-type": asset.contentType },
    });
  });
  const env = {
    SUPABASE_URL: "https://proj.supabase.co",
    SUPABASE_PUBLISHABLE_KEY: "publishable-key",
    SUPABASE_REST_KEY: "rest-key",
    WORKER_API_SECRET: "worker-secret",
    ASSETS: { fetch: assetFetch },
  } as unknown as WorkerEnv;

  for (const [pathname, expected, contentType] of [
    ["/favicon.ico", favicon, "image/vnd.microsoft.icon"],
    ["/apple-touch-icon.png", appleTouch, "image/png"],
  ] as const) {
    const request = new Request(`https://sharehtml.zhenjia.dev${pathname}`);
    const response = await worker.fetch(request, env, makeCtx());
    assert.equal(response.status, 200, pathname);
    assert.equal(response.headers.get("content-type"), contentType, pathname);
    assert.equal(response.headers.get("x-content-type-options"), "nosniff", pathname);
    assert.equal(Buffer.from(await response.arrayBuffer()).equals(expected), true, `${pathname}: exact asset bytes`);
    assert.equal(assetFetch.mock.calls.at(-1)?.[0], request, `${pathname}: forwarded to env.ASSETS`);
  }
  assert.equal(assetFetch.mock.calls.length, 2);
});

test("worker does not rewrite missing icon requests to the SPA HTML shell", async () => {
  const assetFetch = vi.fn(async () => new Response("<!doctype html><html><body>SPA fallback</body></html>", {
    status: 200,
    headers: { "content-type": "text/html; charset=utf-8" },
  }));
  const env = {
    SUPABASE_URL: "https://proj.supabase.co",
    SUPABASE_PUBLISHABLE_KEY: "publishable-key",
    SUPABASE_REST_KEY: "rest-key",
    WORKER_API_SECRET: "worker-secret",
    ASSETS: { fetch: assetFetch },
  } as unknown as WorkerEnv;

  const response = await worker.fetch(
    new Request("https://sharehtml.zhenjia.dev/favicon.ico"),
    env,
    makeCtx()
  );
  assert.equal(response.status, 404);
  assert.ok((response.headers.get("content-type") ?? "").includes("text/html"));
  assert.ok(!(await response.text()).includes("SPA fallback"));
});
