# Bolna Call Agent

An Agent that places phone calls through [Bolna](https://bolna.ai) and receives each call's transcript, summary, extracted data and recording by webhook.

Bolna runs the whole voice conversation: telephony, speech-to-text, the LLM and text-to-speech. The Agent only decides who to call and what to do with the result, so no audio passes through the Worker.

## How it works

```
BolnaCallAgent.placeCall() → POST /call (user_data.cf_agent_name = instance name)
        ↓
Bolna places the call and posts the execution payload as the call progresses
        ↓
Worker /bolna/webhook → routes by context_details.recipient_data.cf_agent_name
        ↓
BolnaCallAgent stores the result → onCallCompleted() on "completed"
```

If a webhook is missed, the Agent polls `GET /executions/{id}` every minute until the call reaches a final status.

## Prerequisites

1. A [Bolna](https://platform.bolna.ai) account with an agent that can make outbound calls
2. A Bolna API key from **Developers → API Keys**

## Setup

From the repository root:

```bash
pnpm install
pnpm run build
cd examples/bolna-call-agent
cp .env.example .env
```

Fill in `.env`:

| Variable         | Value                                                 |
| ---------------- | ----------------------------------------------------- |
| `BOLNA_API_KEY`  | Your Bolna API key                                    |
| `BOLNA_AGENT_ID` | The Bolna agent that runs the call                    |
| `APP_TOKEN`      | Any long random string, protects `/calls` and webhook |

Run locally with `pnpm run dev`, or deploy with `pnpm run deploy` after adding the same values with `wrangler secret put`.

In your Bolna agent, set **Webhook URL** (in the Extractions tab) to:

```
https://<your-worker>/bolna/webhook?token=<APP_TOKEN>
```

## Try it

```bash
curl -X POST "https://<your-worker>/calls?agent=sales" \
  -H "Authorization: Bearer <APP_TOKEN>" \
  -H "Content-Type: application/json" \
  -d '{"to": "+919876543210", "user_data": {"customer_name": "Asha"}}'

curl "https://<your-worker>/calls?agent=sales" -H "Authorization: Bearer <APP_TOKEN>"
```

`user_data` fills the variables in your Bolna agent's prompt. Each `agent` name is its own Durable Object with its own call history. Clients can also connect to `/agents/bolna-call-agent/<name>` with `useAgent` to receive call updates as state.

## Key pattern

```ts
export class BolnaCallAgent extends Agent<Env, CallsState> {
  async placeCall(to: string, userData: Record<string, unknown> = {}) {
    // POST /call with user_data.cf_agent_name = this.name
    // then this.schedule(60, "pollCall", { executionId, attempt: 1 })
  }

  handleBolnaEvent(execution: BolnaExecution) {
    // Save status, summary, transcript, extracted data and recording URL.
    // Call onCallCompleted() when the status is "completed".
  }
}
```

Put your follow-up logic in `onCallCompleted()`. Act on `completed`, not `call-disconnected`: Bolna sends `call-disconnected` as soon as the line drops, before the transcript and extracted data are ready.

## Related

- [`github-webhook`](../github-webhook) — another Agent driven by incoming webhooks
- [`plivo-voice-agent`](../plivo-voice-agent) — a phone agent where the Agent runs the voice pipeline itself
- [Bolna API: make a call](https://www.bolna.ai/docs/api-reference/calls/make)
- [Bolna execution payload](https://www.bolna.ai/docs/post-call/execution-payload)
