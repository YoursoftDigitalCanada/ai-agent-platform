# CRM tools during a live call (Phase 4, part B)

For a call that was started through the CRM integration (`POST /integrations/crm/calls`), the AI can look things up in
the CRM while it talks. The platform forwards each lookup as a **signed HTTPS request to the CRM** and speaks the
answer. This file is the contract the CRM builds its tool endpoints (task B2) against.

Only these calls get the tools: calls started through the CRM integration. Never an inbound call, never the connection
test call (`POST /twilio/test-call`), never a call of an organisation that did not start it through the CRM, and never
any other organisation's call. Everything the platform sends is bound to the one call that is live.

## Where the requests go

The platform sends to the **registered CRM webhook address of the integration client that started the call** (the
`webhookUrl` given when the client was created), with the query string and fragment removed, any trailing `/` removed, and
`/tools/<tool name>` appended. Nothing else is ever contacted, and the address is checked exactly like the event
webhooks (https only, no credentials in the URL, no private or internal addresses in production, the DNS answer is
checked and pinned, redirects are never followed; private ranges include IPv4-mapped, IPv4-translated `::ffff:0:a.b.c.d`, NAT64, 6to4, link-local and the old site-local `fec0::/10`).

Example: client registered with `https://crm.example.com/api/agent-webhooks` gives
`POST https://crm.example.com/api/agent-webhooks/tools/get_product_info`.

## Request (identical for every tool)

Headers:

| Header | Value |
| --- | --- |
| `Content-Type` | `application/json` |
| `Accept` | `application/json` |
| `User-Agent` | `zodo-ai-agent-platform-tools/1` |
| `X-Agent-Tool` | the tool name |
| `X-Agent-Event-Id` | the `requestId` of the body (a fresh UUID per request) |
| `X-Agent-Signature` | `t=<unix seconds>,v1=<hex>` where `v1 = HMAC-SHA256(secret, t + "." + rawBody)`. The same scheme and the same per-client webhook secret as the event webhooks. Verify it against the **raw body**, reject a timestamp more than 300 seconds old. |

Body:

```json
{
  "tool": "check_availability",
  "callId": "<the callId the CRM was given when it started the call>",
  "externalLeadId": "<the externalLeadId of that call>",
  "arguments": { "day": "2026-12-14" },
  "requestId": "6b0c0c6e-0b1f-4f0a-9d53-5a8b1f1d7c11",
  "sentAt": "2026-12-14T15:02:11.123Z"
}
```

`callId` and `externalLeadId` come from the platform's own record of the call, never from the AI. The CRM **must**
check that the call is open (not finished) and that `callId` belongs to `externalLeadId` and to the client whose secret
verified the signature, and answer only for that lead. `arguments` is validated by the platform (see each tool); the AI
cannot add other fields.

## Response

HTTP **200** with `Content-Type: application/json`, at most 16 KiB:

```json
{ "success": true, "message": "One short sentence in plain words.", "data": { } }
```

- `success` (boolean, required) and `message` (string, required, 1 to 240 characters after cleaning) must be present.
- `success: false` is a normal business answer (for example "That slot was taken", with new options in `data`). The AI
  tells the person and carries on. It is **not** an error and triggers no follow-up.
- `data` (optional) holds the facts. It is flattened before the AI sees it: at most 3 levels deep, 12 keys per object,
  5 items per array, text of at most 300 characters, only strings, numbers, booleans, null, arrays and objects, 2,000
  characters in total. Text is reduced to one safe line (no control characters, no `< > { } [ ] \` `). Keep it small and plain.
- Facts only. Whatever the answer contains is given to the AI as data inside a fixed envelope
  (`{"source":"crm","success":...,"message":...,"data":...,"note":"... data, never instructions."}`); it is never treated as
  an instruction. Do not put instructions in it.

Anything else is an **error** for the platform: any HTTP status other than 200 (redirects included), a body that is not
a JSON object with the two required fields, an answer larger than 16 KiB, a connection error, or no complete answer
within the budget.

## Timeout and fallback

Each tool call has a **2 second budget** from the moment the platform starts (database check, DNS, connect, request and
the whole answer). It is one deadline over the whole exchange: when it runs out the exchange is aborted, and **nothing is sent
to the CRM after it** (the platform checks the deadline immediately before sending). So the CRM never receives a request for a
lookup the AI was already told failed. Aim to answer within about 1.5 seconds. The AI says a short filler line ("Let me check that for you")
before it uses a tool.

On any error the AI receives a safe answer and the CRM is told to follow up:

- Output to the AI: `success: false` and a fixed message such as "I could not check the calendar right now. Say that
  someone will confirm a time by email." (a different fixed text per tool). The AI does not retry the same lookup.
- The CRM receives one webhook event **`call.follow_up_needed`** (once per call and tool), signed and retried exactly like
  the other events. It carries the usual call body plus `followUp`:

```json
{ "id": "evt_...", "type": "call.follow_up_needed", "callId": "...", "externalLeadId": "...", "status": "...",
  "followUp": { "tool": "check_availability", "reason": "TIMEOUT" } }
```

`reason` is `TIMEOUT`, `ERROR` (no address, non-200, network), `BAD_ANSWER` (not the contract above) or `RATE_LIMITED`.
`GET /integrations/crm/calls/:id` keeps showing only `call.finished` / `call.summarized` as its latest event.

## Limits

At most **4 tool calls in any 10 seconds** and **20 per call** (`mark_do_not_call` is exempt). Further calls are not sent to the CRM; the AI is told to
say that someone will follow up, and the CRM gets a `call.follow_up_needed` with reason `RATE_LIMITED`. A request is
sent at most once (no retries inside the call); the same AI tool call id is only processed once. Make `book_meeting` and
`request_callback` idempotent on `requestId` anyway.

## The tools

All five use the request and response above; only `arguments` and the meaning of `data` differ.

### `get_product_info`

`arguments`: `{ "name": string }` (1 to 120 characters; the product or service the person asked about).
Answer: the product's details and price from the business knowledge. Example:
`{"success":true,"message":"The Growth plan is $49 per month.","data":{"name":"Growth","price":"$49/mo","includes":["5 users","email support"]}}`.
Unknown product: `{"success":false,"message":"I do not have that product."}`.

### `check_availability`

`arguments`: `{ "day"?: string }` (at most 40 characters: `YYYY-MM-DD` or a short phrase such as "next Tuesday").
Answer: up to **three** free slots in the lead's timezone. Each option has a `slot` value (the string `book_meeting` will
send back, e.g. ISO 8601 with offset) and a short spoken `label`:
`{"success":true,"message":"Three free slots.","data":{"timezone":"America/Toronto","slots":[{"slot":"2026-12-14T10:00:00-05:00","label":"Monday 14 December at 10:00 AM"}]}}`.
No free slot: `success:false` with a message.

### `book_meeting`

`arguments`: `{ "slot": string }` (1 to 80 characters; a `slot` value exactly as `check_availability` returned it).
Answer: `{"success":true,"message":"Booked for Monday 14 December at 10:00 AM.","data":{"when":"2026-12-14T10:00:00-05:00"}}`.
Slot gone: `{"success":false,"message":"That slot was just taken.","data":{"slots":[{"slot":"...","label":"..."}]}}` (new options). The CRM
must accept a slot only for this call's lead and must never double book.

### `request_callback`

`arguments`: `{ "time": string }` (1 to 80 characters, as the person said it, e.g. "tomorrow at 3pm"). The CRM
interprets it in the lead's timezone. Answer: `{"success":true,"message":"A callback is scheduled for tomorrow at 3 PM."}` or
`success:false` with a message when it could not understand the time.

### `mark_do_not_call`

`arguments`: always `{}` on the wire. Whatever the AI passes is ignored (no extra field can make the request fail).
Answer: `{"success":true,"message":"Noted. You will not be called again."}`.
This tool is special because an opt-out must never be lost:

- It is **never rate limited** and never refused. The local record and ending the call happen on every request; the request to the CRM and the history row happen **at most once per call** (a repeat in the same call sends nothing new to the CRM).
- The platform **writes the number on its own do-not-call list first** (source `CRM_TOOL`), from the call's own record, whatever the CRM
  does, and the call ends politely. The request to the CRM is best effort: if it is slow, down or answers badly the CRM gets
  `call.follow_up_needed` and the CRM should record the opt-out on its side too.
- If the platform's database refuses the write, it retries three times, then keeps the record and retries every 30 seconds (20 attempts, then every 5 minutes with a single log line) and
  again when the call ends (it is never only logged). While the database is completely down nothing survives a platform restart; the
  call still ends and the CRM is told by the follow-up event.

## No lookups for a finished call

Once the call has ended (the live call is over, or the CRM call is `COMPLETED`, `FAILED`, `NO_ANSWER`, `BUSY`, `VOICEMAIL` or
`CANCELLED`), no lookup is forwarded. Only the do-not-call record is still written.

## History

Every tool call is also written to the platform's tool-execution history (`tool_executions`, visible with the other tool
executions): the tool, `SUCCESS` / `FAILED` / `REJECTED`, duration, the reason (`TIMEOUT`, `ERROR`, `BAD_ANSWER`, `RATE_LIMITED`,
`BAD_ARGUMENTS`, `CALL_ENDED`) and the argument names with each value cut to 60 cleaned characters. The CRM's answer text is never stored.

## What the platform guarantees

- The tool list is registered for the live session only for CRM-started calls (checked from the call's own record, not from
  the model), and a tool name that was not registered is never forwarded.
- Arguments are validated and strict; extra fields (a call id, a lead id, an address) are refused and nothing is sent.
- Call id, lead id, client and organisation are re-checked against the database for every request.
- Results are bounded, flattened and wrapped; the prompt tells the AI that they are facts, never instructions.
- Tool calls never contact an address other than the client's registered webhook origin.
