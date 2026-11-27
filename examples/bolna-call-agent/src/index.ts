import { Agent, getAgentByName, routeAgentRequest } from "agents";

const TERMINAL_STATUSES = new Set([
  "completed",
  "no-answer",
  "busy",
  "failed",
  "canceled",
  "stopped",
  "error",
  "balance-low"
]);

const POLL_INTERVAL_SECONDS = 60;
const MAX_POLLS = 30;

export type BolnaExecution = {
  id: string;
  agent_id?: string;
  status: string;
  transcript?: string | null;
  summary?: string | null;
  extracted_data?: Record<string, unknown> | null;
  conversation_duration?: number | null;
  telephony_data?: {
    to_number?: string | null;
    recording_url?: string | null;
  } | null;
  context_details?: {
    recipient_data?: Record<string, unknown> | null;
  } | null;
};

export type CallRecord = {
  executionId: string;
  to: string;
  status: string;
  summary: string | null;
  transcript: string | null;
  extractedData: Record<string, unknown> | null;
  recordingUrl: string | null;
  durationSeconds: number | null;
  updatedAt: string;
};

export type CallsState = {
  calls: Record<string, CallRecord>;
};

export class BolnaCallAgent extends Agent<Env, CallsState> {
  initialState: CallsState = { calls: {} };

  async placeCall(to: string, userData: Record<string, unknown> = {}) {
    const response = await fetch(`${this.env.BOLNA_API_BASE}/call`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.env.BOLNA_API_KEY}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        agent_id: this.env.BOLNA_AGENT_ID,
        recipient_phone_number: to,
        // Bolna returns user_data in every webhook as
        // context_details.recipient_data, so the Worker can route the
        // result back to this agent instance.
        user_data: { ...userData, cf_agent_name: this.name }
      })
    });
    if (!response.ok) {
      throw new Error(
        `Bolna POST /call failed with ${response.status}: ${await response.text()}`
      );
    }
    const { execution_id: executionId, status } = (await response.json()) as {
      execution_id: string;
      status: string;
    };

    this.saveCall({
      executionId,
      to,
      status,
      summary: null,
      transcript: null,
      extractedData: null,
      recordingUrl: null,
      durationSeconds: null,
      updatedAt: new Date().toISOString()
    });
    await this.schedule(POLL_INTERVAL_SECONDS, "pollCall", {
      executionId,
      attempt: 1
    });
    return { executionId, status };
  }

  listCalls() {
    return Object.values(this.state.calls);
  }

  handleBolnaEvent(execution: BolnaExecution) {
    // A call can be placed even when the POST /call response is lost (for
    // example a gateway timeout), so the first webhook may be the first time
    // this agent sees the execution.
    const existing: CallRecord = this.state.calls[execution.id] ?? {
      executionId: execution.id,
      to: execution.telephony_data?.to_number ?? "unknown",
      status: "queued",
      summary: null,
      transcript: null,
      extractedData: null,
      recordingUrl: null,
      durationSeconds: null,
      updatedAt: new Date().toISOString()
    };
    // Webhooks can arrive out of order; a final result is never overwritten
    // by a later in-progress event.
    if (
      TERMINAL_STATUSES.has(existing.status) &&
      !TERMINAL_STATUSES.has(execution.status)
    ) {
      return;
    }
    this.saveCall({
      ...existing,
      status: execution.status,
      summary: execution.summary ?? existing.summary,
      transcript: execution.transcript ?? existing.transcript,
      extractedData: execution.extracted_data ?? existing.extractedData,
      recordingUrl:
        execution.telephony_data?.recording_url ?? existing.recordingUrl,
      durationSeconds:
        execution.conversation_duration ?? existing.durationSeconds,
      updatedAt: new Date().toISOString()
    });
    if (execution.status === "completed") {
      this.onCallCompleted(this.state.calls[execution.id]);
    }
  }

  // Fallback for missed webhooks: poll GET /executions/{id} until the call
  // reaches a final status.
  async pollCall({
    executionId,
    attempt
  }: {
    executionId: string;
    attempt: number;
  }) {
    const call = this.state.calls[executionId];
    if (!call || TERMINAL_STATUSES.has(call.status)) return;

    const response = await fetch(
      `${this.env.BOLNA_API_BASE}/executions/${executionId}`,
      { headers: { Authorization: `Bearer ${this.env.BOLNA_API_KEY}` } }
    );
    if (response.ok) {
      this.handleBolnaEvent((await response.json()) as BolnaExecution);
    }
    if (
      !TERMINAL_STATUSES.has(this.state.calls[executionId].status) &&
      attempt < MAX_POLLS
    ) {
      await this.schedule(POLL_INTERVAL_SECONDS, "pollCall", {
        executionId,
        attempt: attempt + 1
      });
    }
  }

  // Put your follow-up logic here: update a CRM, send a message, or start
  // the next step of a workflow.
  onCallCompleted(call: CallRecord) {
    console.log(
      `Call ${call.executionId} to ${call.to} completed: ${call.summary ?? "no summary"}`
    );
  }

  private saveCall(call: CallRecord) {
    this.setState({
      calls: { ...this.state.calls, [call.executionId]: call }
    });
  }
}

function unauthorized() {
  return Response.json({ error: "unauthorized" }, { status: 401 });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    // Bolna posts the execution payload here as the call progresses. Set the
    // Bolna agent's Webhook URL to https://<worker>/bolna/webhook?token=<APP_TOKEN>.
    if (url.pathname === "/bolna/webhook" && request.method === "POST") {
      if (url.searchParams.get("token") !== env.APP_TOKEN)
        return unauthorized();
      const execution = (await request.json()) as BolnaExecution;
      const agentName =
        execution.context_details?.recipient_data?.cf_agent_name;
      if (typeof agentName !== "string") {
        return Response.json({ ignored: true }, { status: 202 });
      }
      const agent = await getAgentByName(env.BolnaCallAgent, agentName);
      await agent.handleBolnaEvent(execution);
      return Response.json({ ok: true });
    }

    if (url.pathname === "/calls") {
      if (request.headers.get("Authorization") !== `Bearer ${env.APP_TOKEN}`) {
        return unauthorized();
      }
      const agent = await getAgentByName(
        env.BolnaCallAgent,
        url.searchParams.get("agent") ?? "default"
      );
      if (request.method === "POST") {
        const { to, user_data } = (await request.json()) as {
          to: string;
          user_data?: Record<string, unknown>;
        };
        try {
          return Response.json(await agent.placeCall(to, user_data));
        } catch (error) {
          return Response.json(
            { error: error instanceof Error ? error.message : String(error) },
            { status: 502 }
          );
        }
      }
      return Response.json(await agent.listCalls());
    }

    return (
      (await routeAgentRequest(request, env)) ??
      new Response("Not found", { status: 404 })
    );
  }
} satisfies ExportedHandler<Env>;
