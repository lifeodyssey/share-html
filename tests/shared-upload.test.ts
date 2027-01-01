import assert from "node:assert/strict";
import { test } from "vitest";

import {
  DEFAULT_ANON_MAX_BYTES,
  DEFAULT_USER_MAX_BYTES,
  validateUploadFile,
} from "../src/shared/upload.ts";
import { ApiRequestError, uploadErrorCode } from "../src/client/api.ts";

const LIMITS = { anonMaxBytes: 1048576, userMaxBytes: 5242880 };

// ---------------------------------------------------------------------------
// validateUploadFile (client pre-check, mirrors worker enforcement)
// ---------------------------------------------------------------------------

test("validateUploadFile: accepts a small .html file for anonymous users", () => {
  assert.equal(validateUploadFile({ name: "index.html", size: 5000 }, LIMITS, false), null);
});

test("validateUploadFile: accepts .htm extension case-insensitively", () => {
  assert.equal(validateUploadFile({ name: "PAGE.HTM", size: 10 }, LIMITS, false), null);
});

test("validateUploadFile: rejects non-html files before any upload", () => {
  const message = validateUploadFile({ name: "notes.txt", size: 10 }, LIMITS, false);
  assert.equal(message, "Only .html files are supported in this version.");
});

test("validateUploadFile: anonymous oversized file mentions both limits and sign-in", () => {
  const message = validateUploadFile({ name: "big.html", size: 1048577 }, LIMITS, false);
  assert.equal(message, "File is too large. Anonymous uploads are limited to 1 MB — sign in for 5 MB.");
});

test("validateUploadFile: authenticated oversized file mentions the user limit only", () => {
  const message = validateUploadFile({ name: "big.html", size: 5242881 }, LIMITS, true);
  assert.equal(message, "File is too large. Uploads are limited to 5 MB.");
});

test("validateUploadFile: file within anonymous limit is accepted, exactly at limit passes", () => {
  assert.equal(validateUploadFile({ name: "x.html", size: 1048576 }, LIMITS, false), null);
});

test("validateUploadFile: size between anon and user limits passes when signed in", () => {
  assert.equal(validateUploadFile({ name: "x.html", size: 2 * 1024 * 1024 }, LIMITS, true), null);
});

test("validateUploadFile: custom limits are honored", () => {
  const message = validateUploadFile(
    { name: "x.html", size: 600000 },
    { anonMaxBytes: 512000, userMaxBytes: 8388608 },
    false
  );
  assert.equal(message, "File is too large. Anonymous uploads are limited to 0.5 MB — sign in for 8 MB.");
});

test("validateUploadFile: shared defaults match wrangler anon/user limits", () => {
  assert.equal(DEFAULT_ANON_MAX_BYTES, 1048576);
  assert.equal(DEFAULT_USER_MAX_BYTES, 5242880);
});

// ---------------------------------------------------------------------------
// uploadErrorCode (error classification for upload_failed analytics)
// ---------------------------------------------------------------------------

test("uploadErrorCode: 413, 422 and 429 keep their exact status", () => {
  for (const status of [413, 422, 429]) {
    assert.equal(uploadErrorCode(new ApiRequestError("x", status)), String(status));
  }
});

test("uploadErrorCode: any 5xx maps to 500", () => {
  assert.equal(uploadErrorCode(new ApiRequestError("x", 500)), "500");
  assert.equal(uploadErrorCode(new ApiRequestError("x", 503)), "500");
});

test("uploadErrorCode: other 4xx statuses map to 4xx_other", () => {
  assert.equal(uploadErrorCode(new ApiRequestError("x", 400)), "4xx_other");
  assert.equal(uploadErrorCode(new ApiRequestError("x", 403)), "4xx_other");
});

test("uploadErrorCode: non-HTTP errors are network failures", () => {
  assert.equal(uploadErrorCode(new TypeError("Failed to fetch")), "network");
  assert.equal(uploadErrorCode(new Error("boom")), "network");
});
