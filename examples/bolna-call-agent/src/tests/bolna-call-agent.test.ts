import { env, exports } from "cloudflare:workers";
import { getAgentByName } from "agents";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

const BOLNA = "https://api.bolna.test";
const AUTH = { Authorization: "Bearer test-app-token" };

type CallRequest = {
  agent_id: string;
  recipient_phone_number: string;
  user_data: Record<string, unknown>;
};

const placedCalls: CallRequest[] = [];
const executions = new Map<string, Record<string, unknown>>();

const server = setupServer(
  http.post(`${BOLNA}/call`, async ({ request }) => {
    if (request.headers.get("Authorization") !== "Bearer test-bolna-key") {
      return HttpResponse.json({ message: "Access denied" }, { status: 401 });
    }
    placedCalls.push((await request.json()) as CallRequest);
    return HttpResponse.json({
      message: "done",
      status: "queued",
      execution_id: `exec-${placedCalls.length}`
    });
  }),
  http.get(`${BOLNA}/executions/:id`, ({ params }) => {
    const execution = executions.get(params.id as string);
    return execution
      ? HttpResponse.json(execution)
      : HttpResponse.json({ message: "not found" }, { status: 404 });
  })
);

beforeAll(() => server.listen({ onUnhandledRequest: "error" }));
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

function worker(path: string, init?: RequestInit) {
  return exports.default.fetch(`http://example.com${path}`, init);
}

async function placeCall(agent: string, to = "+919876543210") {
  const response = await worker(`/calls?agent=${agent}`, {
    method: "POST",
    headers: { ...AUTH, "Content-Type": "application/json" },
    body: JSON.stringify({ to, user_data: { customer_name: "Asha" } })
  });
  expect(response.status).toBe(200);
  return (await response.json()) as { executionId: string; status: string };
}

function sendWebhook(body: Record<string, unknown>, token = "test-app-token") {
  return worker(`/bolna/webhook?token=${token}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body)
  });
}

async function listCalls(agent: string) {
  const response = await worker(`/calls?agent=${agent}`, { headers: AUTH });
  return (await response.json()) as Array<Record<string, unknown>>;
}

describe("BolnaCallAgent", () => {
  it("rejects /calls without the app token", async () => {
    const response = await worker("/calls?agent=a", { method: "POST" });
    expect(response.status).toBe(401);
  });

  it("places a call and tags it with the agent instance name", async () => {
    const { executionId, status } = await placeCall("sales");
    expect(status).toBe("queued");

    const request = placedCalls.at(-1);
    expect(request?.agent_id).toBe("test-agent-id");
    expect(request?.recipient_phone_number).toBe("+919876543210");
    expect(request?.user_data).toEqual({
      customer_name: "Asha",
      cf_agent_name: "sales"
    });

    const calls = await listCalls("sales");
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ executionId, status: "queued" });
  });

  it("returns Bolna's error when the call can't be placed", async () => {
    server.use(
      http.post(`${BOLNA}/call`, () =>
        HttpResponse.json(
          {
            message:
              "Trial accounts can only make calls to verified phone numbers."
          },
          { status: 400 }
        )
      )
    );
    const response = await worker("/calls?agent=errors", {
      method: "POST",
      headers: { ...AUTH, "Content-Type": "application/json" },
      body: JSON.stringify({ to: "+919876543210" })
    });
    expect(response.status).toBe(502);
    const { error } = (await response.json()) as { error: string };
    expect(error).toContain("verified phone numbers");
  });

  it("rejects webhooks with the wrong token", async () => {
    const response = await sendWebhook({ id: "x", status: "completed" }, "no");
    expect(response.status).toBe(401);
  });

  it("ignores payloads without an agent name, such as Bolna's test payload", async () => {
    const response = await sendWebhook({ id: "x", status: "completed" });
    expect(response.status).toBe(202);
  });

  it("stores the result from the webhook and keeps the final status", async () => {
    const { executionId } = await placeCall("support");
    const context = { recipient_data: { cf_agent_name: "support" } };

    await sendWebhook({
      id: executionId,
      status: "in-progress",
      context_details: context
    });
    const response = await sendWebhook({
      id: executionId,
      status: "completed",
      summary: "Asha confirmed Friday",
      transcript: "assistant: Hi Asha",
      extracted_data: { confirmed: true },
      conversation_duration: 28,
      telephony_data: { recording_url: "https://example.com/rec.mp3" },
      context_details: context
    });
    expect(await response.json()).toEqual({ ok: true });

    // A late event must not overwrite the final result.
    await sendWebhook({
      id: executionId,
      status: "call-disconnected",
      context_details: context
    });

    const [call] = await listCalls("support");
    expect(call).toMatchObject({
      status: "completed",
      summary: "Asha confirmed Friday",
      transcript: "assistant: Hi Asha",
      extractedData: { confirmed: true },
      recordingUrl: "https://example.com/rec.mp3",
      durationSeconds: 28
    });
  });

  it("stores results for a call whose POST /call response was lost", async () => {
    const response = await sendWebhook({
      id: "exec-lost-response",
      status: "completed",
      summary: "Confirmed for Friday.",
      telephony_data: { to_number: "+919876543210" },
      context_details: { recipient_data: { cf_agent_name: "lost-response" } }
    });
    expect(response.status).toBe(200);
    expect(await listCalls("lost-response")).toMatchObject([
      {
        executionId: "exec-lost-response",
        to: "+919876543210",
        status: "completed",
        summary: "Confirmed for Friday."
      }
    ]);
  });

  it("does not leak results to other agent instances", async () => {
    await placeCall("team-a");
    expect(await listCalls("team-b")).toEqual([]);
  });

  it("polls the execution when no webhook arrives", async () => {
    const { executionId } = await placeCall("polling");
    executions.set(executionId, {
      id: executionId,
      status: "no-answer",
      context_details: { recipient_data: { cf_agent_name: "polling" } }
    });

    const agent = await getAgentByName(env.BolnaCallAgent, "polling");
    await agent.pollCall({ executionId, attempt: 1 });

    const [call] = await listCalls("polling");
    expect(call.status).toBe("no-answer");
  });
});
