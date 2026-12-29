import assert from "node:assert/strict";
import { afterEach, test, vi } from "vitest";

import { handleA2aRequest } from "../src/worker/a2a.ts";
import type { AnalyticsEnv } from "../src/worker/analytics.ts";

const disabledEnv: AnalyticsEnv = {
  SUPABASE_URL: "https://db.example",
  SUPABASE_REST_KEY: "key",
  WORKER_API_SECRET: "secret",
};

const enabledEnv: AnalyticsEnv = {
  ...disabledEnv,
  ANALYTICS_ENABLED: "true",
};

function makeCtx() {
  const jobs: Promise<unknown>[] = [];
  const ctx = {
    waitUntil(promise: Promise<unknown>) {
      jobs.push(promise);
    },
  } as ExecutionContext;
  return { ctx, jobs };
}

function post(body: unknown, headers: Record<string, string> = {}) {
  return new Request("https://sharehtml.zhenjia.dev/a2a", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

function postRaw(body: string, headers: Record<string, string> = {}) {
  return new Request("https://sharehtml.zhenjia.dev/a2a", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body,
  });
}

afterEach(() => {
  vi.restoreAllMocks();
});

test("A2A: non-POST transport requests return 405 and emit 0 analytics events", async () => {
  const fetchSpy = vi.spyOn(globalThis, "fetch");
  for (const method of ["GET", "HEAD", "OPTIONS"]) {
    const { ctx, jobs } = makeCtx();
    const response = await handleA2aRequest(
      new Request("https://sharehtml.zhenjia.dev/a2a", { method }),
      enabledEnv,
      ctx
    );
    await Promise.all(jobs);
    assert.equal(response.status, 405);
    assert.equal(response.headers.get("allow"), "POST");
    assert.equal(jobs.length, 0);
  }
  assert.equal(fetchSpy.mock.calls.length, 0);
});

test("A2A: SendMessage returns a direct agent message with the canonical guide", async () => {
  const { ctx } = makeCtx();
  const response = await handleA2aRequest(post({
    jsonrpc: "2.0",
    id: 1,
    method: "SendMessage",
    params: {
      message: {
        messageId: "message-1",
        contextId: "context-1",
        role: "ROLE_USER",
        parts: [{ text: "How do I create a private link?" }],
      },
    },
  }, { "a2a-version": "1.0" }), disabledEnv, ctx);

  assert.equal(response.status, 200);
  const body = await response.json() as Record<string, any>;
  assert.equal(body.jsonrpc, "2.0");
  assert.equal(body.id, 1);
  assert.equal(body.result.message.role, "ROLE_AGENT");
  assert.equal(body.result.message.contextId, "context-1");
  assert.match(body.result.message.parts[0].text, /private_link/);
  assert.match(body.result.message.parts[0].text, /#key=/);
});

test("A2A: task operations truthfully report an empty stateless task inventory", async () => {
  const { ctx } = makeCtx();
  const list = await handleA2aRequest(post({
    jsonrpc: "2.0",
    id: 2,
    method: "ListTasks",
    params: { pageSize: 25 },
  }), disabledEnv, ctx);
  const listBody = await list.json() as Record<string, any>;
  assert.deepEqual(listBody.result, {
    tasks: [],
    nextPageToken: "",
    pageSize: 25,
    totalSize: 0,
  });

  const get = await handleA2aRequest(post({
    jsonrpc: "2.0",
    id: 3,
    method: "GetTask",
    params: { id: "missing" },
  }), disabledEnv, ctx);
  const getBody = await get.json() as Record<string, any>;
  assert.equal(getBody.error.code, -32001);
});

test("A2A: unsupported streaming is explicit and matches the card capability", async () => {
  const { ctx } = makeCtx();
  const response = await handleA2aRequest(post({
    jsonrpc: "2.0",
    id: 4,
    method: "SendStreamingMessage",
    params: {},
  }), disabledEnv, ctx);
  const body = await response.json() as Record<string, any>;
  assert.equal(body.error.code, -32004);
});

test("A2A: rejects unsupported versions and cross-origin browser calls", async () => {
  const { ctx } = makeCtx();
  const versionResponse = await handleA2aRequest(post({
    jsonrpc: "2.0",
    id: 5,
    method: "ListTasks",
  }, { "a2a-version": "0.3" }), disabledEnv, ctx);
  assert.equal(versionResponse.status, 400);
  assert.deepEqual((await versionResponse.json() as Record<string, unknown>).supportedVersions, ["1.0"]);

  const originResponse = await handleA2aRequest(post({
    jsonrpc: "2.0",
    id: 6,
    method: "ListTasks",
  }, { origin: "https://attacker.example" }), disabledEnv, ctx);
  assert.equal(originResponse.status, 403);
});

type BranchCase = {
  label: string;
  request: () => Request;
  expectedStatus: number;
  expectedOutcome: "success" | "failure" | "blocked";
  expectedSource: string;
  expectedErrorCode?: number;
};

const a2aBranchCases: BranchCase[] = [
  {
    label: "SendMessage ok",
    request: () => post({
      jsonrpc: "2.0",
      id: 10,
      method: "SendMessage",
      params: {
        message: {
          messageId: "msg-ok",
          contextId: "ctx-secret-token",
          role: "ROLE_USER",
          parts: [{ text: "PRIVATE_MESSAGE_SECRET_98765" }],
        },
      },
    }),
    expectedStatus: 200,
    expectedOutcome: "success",
    expectedSource: "a2a_send_message",
  },
  {
    label: "SendMessage invalid params",
    request: () => post({
      jsonrpc: "2.0",
      id: 11,
      method: "SendMessage",
      params: { message: { role: "ROLE_USER", parts: [] } },
    }),
    expectedStatus: 200,
    expectedOutcome: "failure",
    expectedSource: "a2a_send_message",
    expectedErrorCode: -32602,
  },
  {
    label: "ListTasks ok",
    request: () => post({ jsonrpc: "2.0", id: 12, method: "ListTasks", params: { pageSize: 10 } }),
    expectedStatus: 200,
    expectedOutcome: "success",
    expectedSource: "a2a_list_tasks",
  },
  {
    label: "ListTasks invalid params",
    request: () => post({ jsonrpc: "2.0", id: 13, method: "ListTasks", params: { pageSize: 0 } }),
    expectedStatus: 200,
    expectedOutcome: "failure",
    expectedSource: "a2a_list_tasks",
    expectedErrorCode: -32602,
  },
  {
    label: "GetTask",
    request: () => post({ jsonrpc: "2.0", id: 14, method: "GetTask", params: { id: "t-1" } }),
    expectedStatus: 200,
    expectedOutcome: "failure",
    expectedSource: "a2a_get_task",
    expectedErrorCode: -32001,
  },
  {
    label: "CancelTask",
    request: () => post({ jsonrpc: "2.0", id: 15, method: "CancelTask", params: { id: "t-1" } }),
    expectedStatus: 200,
    expectedOutcome: "failure",
    expectedSource: "a2a_cancel_task",
    expectedErrorCode: -32001,
  },
  {
    label: "SendStreamingMessage unsupported",
    request: () => post({ jsonrpc: "2.0", id: 16, method: "SendStreamingMessage", params: {} }),
    expectedStatus: 200,
    expectedOutcome: "failure",
    expectedSource: "a2a_unsupported",
    expectedErrorCode: -32004,
  },
  {
    label: "SubscribeToTask unsupported",
    request: () => post({ jsonrpc: "2.0", id: 17, method: "SubscribeToTask", params: {} }),
    expectedStatus: 200,
    expectedOutcome: "failure",
    expectedSource: "a2a_unsupported",
    expectedErrorCode: -32004,
  },
  {
    label: "PushNotificationConfig unsupported",
    request: () => post({ jsonrpc: "2.0", id: 18, method: "SetTaskPushNotificationConfig", params: {} }),
    expectedStatus: 200,
    expectedOutcome: "failure",
    expectedSource: "a2a_unsupported",
    expectedErrorCode: -32004,
  },
  {
    label: "GetExtendedAgentCard",
    request: () => post({ jsonrpc: "2.0", id: 19, method: "GetExtendedAgentCard", params: {} }),
    expectedStatus: 200,
    expectedOutcome: "failure",
    expectedSource: "a2a_extended_card",
    expectedErrorCode: -32007,
  },
  {
    label: "Unknown method",
    request: () => post({
      jsonrpc: "2.0",
      id: 20,
      method: "SecretEvilMethod/foo",
      params: { token: "SECRET_PARAM_TOKEN_42" },
    }),
    expectedStatus: 200,
    expectedOutcome: "failure",
    expectedSource: "a2a_unknown_method",
    expectedErrorCode: -32601,
  },
  {
    label: "Notification 202",
    request: () => post({ jsonrpc: "2.0", method: "SecretEvilMethod/foo" }),
    expectedStatus: 202,
    expectedOutcome: "success",
    expectedSource: "a2a_notification",
  },
  {
    label: "Invalid JSON 400",
    request: () => postRaw("{not-json-PRIVATE_MESSAGE_SECRET_98765"),
    expectedStatus: 400,
    expectedOutcome: "failure",
    expectedSource: "a2a_invalid_json",
    expectedErrorCode: -32700,
  },
  {
    label: "Invalid JSON-RPC request 400",
    request: () => post({ jsonrpc: "1.0", id: 21, method: "ListTasks" }),
    expectedStatus: 400,
    expectedOutcome: "failure",
    expectedSource: "a2a_invalid_request",
    expectedErrorCode: -32600,
  },
  {
    label: "Unsupported a2a-version 400",
    request: () => post({ jsonrpc: "2.0", id: 22, method: "ListTasks" }, { "a2a-version": "0.3" }),
    expectedStatus: 400,
    expectedOutcome: "failure",
    expectedSource: "a2a_version_unsupported",
  },
  {
    label: "Forbidden Origin 403",
    request: () => post(
      { jsonrpc: "2.0", id: 23, method: "ListTasks" },
      { origin: "https://attacker.example" }
    ),
    expectedStatus: 403,
    expectedOutcome: "blocked",
    expectedSource: "a2a_forbidden",
  },
];

for (const tc of a2aBranchCases) {
  test(`A2A analytics: ${tc.label}`, async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("true"));
    const { ctx, jobs } = makeCtx();

    const response = await handleA2aRequest(tc.request(), enabledEnv, ctx);
    await Promise.all(jobs);

    assert.equal(response.status, tc.expectedStatus);
    if (tc.expectedErrorCode !== undefined) {
      const body = await response.json() as { error?: { code?: number } };
      assert.equal(body.error?.code, tc.expectedErrorCode);
    }

    assert.equal(fetchSpy.mock.calls.length, 1);
    const [url, init] = fetchSpy.mock.calls[0];
    assert.equal(url, "https://db.example/rest/v1/rpc/record_analytics_event");
    const rawBody = String(init?.body);
    const { payload } = JSON.parse(rawBody) as { payload: Record<string, unknown> };

    assert.equal(payload.event_name, "a2a_request");
    assert.equal(payload.transport, "a2a");
    assert.equal(payload.route, "/a2a");
    assert.equal(payload.status, tc.expectedStatus);
    assert.equal(payload.outcome, tc.expectedOutcome);
    assert.equal(payload.legacy_source, tc.expectedSource);
    assert.match(String(payload.legacy_source), /^[a-z0-9_-]{1,64}$/);
    assert.equal(payload.mcp_method, null);
    assert.equal(payload.mcp_tool, null);
    assert.equal(payload.mcp_client, null);

    // Untrusted method names, message bodies, context IDs, and params must never leak into telemetry.
    assert.doesNotMatch(
      rawBody,
      /SecretEvilMethod|PRIVATE_MESSAGE_SECRET_98765|ctx-secret-token|SECRET_PARAM_TOKEN_42/
    );
  });
}

test("A2A analytics: omits Referer so sensitive subdomains never leak into telemetry", async () => {
  const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("true"));
  const { ctx, jobs } = makeCtx();

  const response = await handleA2aRequest(post({
    jsonrpc: "2.0",
    id: 30,
    method: "SendMessage",
    params: {
      message: {
        messageId: "msg-referer",
        role: "ROLE_USER",
        parts: [{ text: "hello" }],
      },
    },
  }, {
    referer: "https://alice-secret-token-98765.example/account?private=42",
  }), enabledEnv, ctx);
  await Promise.all(jobs);

  assert.equal(response.status, 200);
  assert.equal(fetchSpy.mock.calls.length, 1);
  const rawBody = String(fetchSpy.mock.calls[0][1]?.body);
  const { payload } = JSON.parse(rawBody) as { payload: Record<string, unknown> };

  assert.deepEqual(payload.acquisition, {});
  assert.equal(payload.acquisition_category, "direct_or_unknown");
  assert.equal(payload.acquisition_evidence, "referer_self_reported");
  assert.doesNotMatch(rawBody, /alice-secret-token-98765/);
});
