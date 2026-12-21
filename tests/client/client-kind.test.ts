import { afterEach, beforeEach, expect, test, vi } from "vitest";

import { clientKind } from "../../src/client/analytics";

const ORIGINAL_UA = navigator.userAgent;

function setWebdriver(value: unknown) {
  Object.defineProperty(navigator, "webdriver", { configurable: true, value });
}

function setUserAgent(value: string) {
  Object.defineProperty(navigator, "userAgent", { configurable: true, value });
}

beforeEach(() => {
  vi.resetModules();
  localStorage.clear();
  sessionStorage.clear();
  delete (window as Window & { dataLayer?: unknown }).dataLayer;
  delete (window as Window & { gtag?: unknown }).gtag;
  Object.defineProperty(navigator, "doNotTrack", { configurable: true, value: "0" });
  Object.defineProperty(navigator, "globalPrivacyControl", { configurable: true, value: false });
  window.history.replaceState({}, "", "/");
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status: 204 })));
  setUserAgent(ORIGINAL_UA);
  setWebdriver(undefined);
});

afterEach(() => {
  vi.unstubAllGlobals();
  setUserAgent(ORIGINAL_UA);
  setWebdriver(undefined);
  vi.restoreAllMocks();
  document.querySelectorAll('script[src*="googletagmanager"]').forEach((script) => script.remove());
});

test("clientKind reports browser for an ordinary user agent", () => {
  setUserAgent("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/126.0.0.0 Safari/537.36");
  expect(clientKind()).toEqual({ client_kind: "browser", is_webdriver: false });
});

test("clientKind reports webdriver when navigator.webdriver is true", () => {
  setWebdriver(true);
  expect(clientKind()).toEqual({ client_kind: "webdriver", is_webdriver: true });
});

test.each([
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 HeadlessChrome/126.0.0.0 Safari/537.36",
  "Mozilla/5.0 Playwright/1.45.0",
  "Mozilla/5.0 Puppeteer/22.0.0",
])("clientKind reports headless_ua for %s", (ua) => {
  setUserAgent(ua);
  expect(clientKind()).toEqual({ client_kind: "headless_ua", is_webdriver: false });
});

test("webdriver takes precedence over a headless user agent", () => {
  setWebdriver(true);
  setUserAgent("Mozilla/5.0 HeadlessChrome/126.0.0.0 Safari/537.36");
  expect(clientKind()).toEqual({ client_kind: "webdriver", is_webdriver: true });
});

test("clientKind is safe when navigator is undefined", () => {
  vi.stubGlobal("navigator", undefined);
  expect(clientKind()).toEqual({ client_kind: "browser", is_webdriver: false });
});

test("GA4 events include client_kind and is_webdriver without breaking browser telemetry", async () => {
  setWebdriver(true);
  setUserAgent("Mozilla/5.0 HeadlessChrome/126.0.0.0 Safari/537.36");
  // Dynamic import after resetModules gives this test fresh module-level analytics state.
  const a = await import("../../src/client/analytics");
  a.configureAnalytics({ analyticsEnabled: true, ga4MeasurementId: "G-TEST12345" });
  a.setAnalyticsConsent("granted");
  a.trackPage("/");
  expect(fetch).toHaveBeenCalledTimes(1);
  const layer = (window as unknown as { dataLayer: unknown[] }).dataLayer;
  const events = layer.map((entry) => Array.from(entry as ArrayLike<unknown>))
    .filter((entry) => entry[0] === "event");
  expect(events).toContainEqual(["event", "page_view", expect.objectContaining({
    client_kind: "webdriver",
    is_webdriver: true,
  })]);
});
