# CRM provisioning API (one-click AI calling)

Server-to-server routes the Sales CRM calls to set a business up on the platform without anyone opening the platform.
All routes are under `/api/v1/provisioning/crm`, send `Authorization: Bearer <CRM_PROVISIONING_SECRET>`, and are off (404)
until that variable is set to 32 or more characters. Limit: 60 requests a minute per client address
(`CRM_PROVISIONING_RATE_LIMIT_PER_MINUTE` changes it). Wrong-secret attempts are also counted on their own, across all addresses, with a ceiling of 600 a minute (`CRM_PROVISIONING_FAILURE_LIMIT_PER_MINUTE`); a correct secret is never charged to that counter.

Proxy note: the limiter keys on the client address the server sees and never trusts `X-Forwarded-For`; `trustProxy` is not changed. Behind a reverse proxy that does not forward the real address, all callers share one address and therefore one 60-a-minute budget (failures included). Raise `CRM_PROVISIONING_RATE_LIMIT_PER_MINUTE`, or let the proxy preserve the client address, in that case.

Environment: `CRM_PROVISIONING_SECRET`, `CRM_PROVISIONING_NUMBER_ALLOWLIST` (comma-separated E.164 numbers from the
platform Twilio account), optional `CRM_PROVISIONING_RATE_LIMIT_PER_MINUTE`. Read at request time; no restart is needed to change them.

| Route | Purpose |
|---|---|
| `PUT /tenants/:externalTenantId` | Find or create the organisation, one active agent and one active "Sales CRM" client. Idempotent. Body: `businessName`, `timezone` (IANA), `country?` (CA or IN), `language?` (en, fr, hi), `webhookUrl`, `ownerEmail?` (accepted and ignored, never stored), `agent: { name?, voice?, language?, greetingBusinessName }`, `rotate?`. Names (`businessName`, `agent.name`, `agent.greetingBusinessName`) are flattened to one safe line (line breaks, control, bidi and zero-width characters become spaces; letters, combining marks, digits, punctuation stay); a name with a NUL byte or nothing left is a 400 and nothing is created. An omitted optional field changes nothing on a repeat call. If the agent's prompt is still exactly the generated one, a changed `greetingBusinessName` regenerates it; an edited prompt is never touched. Returns `{ organizationId, agentId, apiKey, webhookSecret, readiness }`; the two secrets are non-null only when the client was just created or `rotate` is true. |
| `GET /tenants/:externalTenantId` | Readiness only. `canPlaceCalls` is the same decision as the call endpoint (organisation ACTIVE or TRIAL_EXPIRED, the usage gate, an active agent and number, an active connection); each false has a sentence in `problems`. |
| `PUT /tenants/:externalTenantId/phone-number` | Pool route, kept as is: gives the organisation one outbound number from the platform account's allow-list (`CRM_PROVISIONING_NUMBER_ALLOWLIST`, empty by default, so the route answers `NO_PHONE_NUMBERS_CONFIGURED` until set). Body: `{ phoneNumber? }`. Refused with `OWN_TWILIO_IN_USE` 409 for an organisation that connected its own Twilio account. |
| `PUT /tenants/:externalTenantId/twilio` | Connect the business's own Twilio account and number (see below). |
| `DELETE /tenants/:externalTenantId/twilio` | Disconnect it and put the number's webhooks back (see below). |
| `POST /tenants/:externalTenantId/test-call` | One short test call from the business's own number (see below). |
| `DELETE /tenants/:externalTenantId/connection` | Revokes the client. Organisation, agent, number and data stay. |

Errors carry a stable `code`: `UNAUTHORIZED` 401, `RATE_LIMITED` 429, `TENANT_NOT_FOUND` 404, `ORGANIZATION_DELETED` 409,
`AGENT_MISSING` 409, `PLAN_LIMIT` 402, `NO_PHONE_NUMBERS_CONFIGURED` 409, `NO_PHONE_NUMBER_AVAILABLE` 409,
`PHONE_NUMBER_NOT_ALLOWED` 403, `PHONE_NUMBER_UNAVAILABLE` 409, `PHONE_NUMBER_NOT_ON_ACCOUNT` 422,
`PHONE_NUMBER_NOT_VOICE_CAPABLE` 422, `PHONE_NUMBER_ALREADY_ASSIGNED` 409, `TELEPHONY_UNAVAILABLE` 503, and for own-Twilio:
`TWILIO_CREDENTIALS_INVALID` 422, `TWILIO_ACCOUNT_PROBLEM` 422, `TWILIO_NOT_CONNECTED` 409, `OWN_TWILIO_IN_USE` 409, `NO_PHONE_NUMBER` 422,
`DO_NOT_CALL` 409, `OUTSIDE_CALLING_HOURS` 422, `BUSY` 429, `USAGE_LIMIT` 402, `TEST_CALL_LIMIT` 429. Body validation errors are plain 400s.

`externalTenantId` may be up to 128 characters (the routes are wildcard routes split in code, so the router's 100-character parameter limit does not apply). The number in answers is masked to the country code and last four digits (`+91******3210`).

Isolation: an organisation is reachable only through `Organization.externalTenantId` (nullable, unique, null for every sign-up
organisation). No route accepts a platform organisation id. Numbers already owned by any organisation are never taken.

New organisations get the platform's normal sign-up defaults: plan STARTER on a 14-day trial (500 voice minutes, 1 agent,
1 phone number, 100 campaign targets); after the trial ends the usage gate answers 402 USAGE_LIMIT until a subscription exists.

## Caller numbers: two ways

1. Platform account (unchanged): one global Twilio account (`TWILIO_ACCOUNT_SID` and `TWILIO_AUTH_TOKEN` or API key, from the environment). An
   organisation gets a caller number through the allow-listed pool route above, `POST /phone-numbers/sync`, the number marketplace, a port request, or a verified external number.
   An organisation without its own credentials behaves exactly as before (these `PhoneNumber` rows have `twilioAccountSid` null).
2. The business's own Twilio account (option a, built): the business owner enters their Account SID, Auth Token and number in the CRM settings; the CRM calls `PUT /tenants/:id/twilio`.
   From then on every Twilio voice path of that organisation uses that account and nothing falls back to the platform account.

### `PUT /tenants/:externalTenantId/twilio`

Body: `{ accountSid: "AC" + 32 hex, authToken: 16-64 letters/digits, phoneNumber: E.164 }`. Runs under the tenant lock, is idempotent, and saves nothing until every check passed:

1. Fetch the account with the supplied credentials (account must be `active`), then look up the number on that account by exact value (all result pages are followed inside that account's number list, at most 20 pages; anything unexpected fails closed).
2. The number must be on the account, voice capable and not attached to a SIP trunk, and must not belong to another organisation of this platform (checked only after the owner proved they own it).
3. Plan capacity for the net number change.
4. Remember the number's previous voice and status webhook settings (not overwritten when they already are ours, so repeating the call keeps the original values), set the voice and status webhooks to the platform URLs on the owner's account (only voice and status settings of that one number; SMS settings and other numbers are never touched), store the credentials, assign the number to the organisation and its agent.
5. Replacing the number or the credentials is allowed: the old number's webhooks are restored with the old credentials and its assignment is removed (`previousCleanup` in the answer: `restored`, `failed` or null).

Answer 200: `{ organizationId, connected: true, twilioAccountSid: "AC...1234", outboundNumber: "+1******1234", previousCleanup, readiness }`. The token is never returned.
Errors: `TWILIO_CREDENTIALS_INVALID` 422 (bad SID/token pair), `TWILIO_ACCOUNT_PROBLEM` 422 (account suspended or closed), `PHONE_NUMBER_NOT_ON_ACCOUNT` 422, `PHONE_NUMBER_NOT_VOICE_CAPABLE` 422, `PHONE_NUMBER_UNAVAILABLE` 409 (used by another organisation), `PLAN_LIMIT` 402, `TELEPHONY_UNAVAILABLE` 503 ("could not verify, try again", nothing saved), `AGENT_MISSING` 409.

### `DELETE /tenants/:externalTenantId/twilio`

Restores the number's previous voice and status webhooks on the owner's account, detaches the number (the row is soft-deleted and stays reserved to this organisation, because call history references it). When a business connects its own account, a platform-pool number it held before is released back to the pool (the old row keeps its call history under a tombstone number value) so the pool can give it to another tenant; only platform-account rows are released, deletes the credentials. Answer: `{ organizationId, disconnected, webhooksRestored, restoredNumbers, failedNumbers, readiness }` (numbers masked; `webhooksRestored` is true only when `failedNumbers` is empty). Twilio reachability is checked first: if it cannot be reached the call answers `TELEPHONY_UNAVAILABLE` 503 and changes nothing (try again). If it drops out half way, numbers already restored are pointed at the platform again, nothing is changed in the platform, and the 503 body lists `restoredNumbers` (any that could not be put back) and `notRestoredNumbers`. If the account itself no longer allows the change (credentials revoked, number released) the disconnect still completes with `webhooksRestored: false`. Without credentials it answers `disconnected: false` (idempotent). Afterwards calls stop with a readiness problem (no number) and nothing is sent to Twilio.

### `POST /tenants/:externalTenantId/test-call`

Body: `{ to: E.164 }`. Places one short call from the business's own number; the agent says it is a test call from the business's AI assistant and hangs up. Same checks as a real call: do-not-call, calling hours (08:00-20:00 in the business timezone, `OUTSIDE_CALLING_HOURS`), one live call per organisation (`BUSY` 429), usage gate (`USAGE_LIMIT`), at most 5 per hour per organisation (`TEST_CALL_LIMIT` 429, counted atomically under the start lock). Needs connected credentials (`TWILIO_NOT_CONNECTED` 409) and a healthy account (`TWILIO_ACCOUNT_PROBLEM`). Answer: `{ callId, status }`. The call is marked `metadata.testCall`, has no CRM client, so no CRM webhook and no sales outcome follow.

### Readiness fields

`GET /tenants/:id` readiness gains `usesOwnTwilio` (bool), `twilioAccountSid` (masked, `AC...1234`, or null), `twilioStatus` (`NOT_CONNECTED`, `ACTIVE`, `PROBLEM`) and `twilioLastError` (one line, no tokens or SIDs, or null). `PROBLEM` adds a sentence to `problems` and makes `canPlaceCalls` false.

### Account problems

When Twilio refuses the business's own account for an account-level reason (authentication failed 20003, account not active 20005, test credentials 20008, HTTP 401 or 402 / insufficient funds, the From number invalid, unverified or not owned: 21210, 21212, 21606; a 403 only when its text says the account is suspended or inactive) the call start answers `TWILIO_ACCOUNT_PROBLEM` (HTTP 422, cleaned one-line message) instead of a platform outage, the credential is marked `PROBLEM`, and later calls answer the same code immediately without contacting Twilio. Campaigns pause (the contact's attempt is given back), automations do not retry. Recovery: the owner fixes the account and calls `PUT /twilio` again (it re-verifies and clears the problem). Errors about one destination (21215, 21216, 21219, 21408, 21608: unverified trial 'To', geographic permission, blocked 'To') and any other 403 without an account-level code fail that one call as a 400 with a one-line message (the CRM treats it as that lead's problem); they never mark the account. Twilio outages (5xx, 429, network, timeout) stay `TELEPHONY_UNAVAILABLE`/503 and never mark the account.

### How each Twilio path picks its account

| Path | Behaviour |
|---|---|
| REST calls (`TwilioService`) | The platform instance reads the environment exactly as before. `scoped(credentials)` makes an instance fixed to one organisation's credentials that never reads the platform account. |
| Provider choice (`TelephonyProviderFactory.forOrganization`) | Own credentials: Twilio provider bound to them (any country). Otherwise the old country/provider rules. Used by outbound calls, SMS, verification, number set-up, the realtime hang-up, cancel and voicemail. |
| Outbound calls (CRM, campaign, automation, manual, test) | Refuse while the credential is `PROBLEM`; pick only numbers whose `twilioAccountSid` is the organisation's account (platform organisations only numbers with null); a from-number of another organisation is refused. |
| Webhooks (voice, outbound status, SMS status and inbound) | `TwilioWebhookAuthService`: the owner is found from the call SID (else message SID, else the number); an owner with own credentials needs `AccountSid` equal to its account and is validated with its token only; otherwise the platform token validates and any `AccountSid` that belongs to an organisation credential is rejected. The platform token never validates a request claiming an organisation's account and the reverse. The status callback only updates calls of the organisation that signed it. |
| Media stream | `<Stream url>` for an own-Twilio call ends in `/ws/twilio-media/<credentialId>` (Twilio does not allow query strings there); the handshake signature is validated with that credential's token, and on the `start` event the call's owner must match the credential (`assertStreamOwner`), a platform-signed stream is refused for an own-Twilio call and the reverse. |
| Recordings | The platform records from the media stream into its own storage; no code downloads recordings from Twilio. The only Twilio recording call (`getRecording`) is unused, and a scoped client uses only its own credentials. |
| Pool/marketplace/sync/port | Refused for organisations with own credentials (`OWN_TWILIO_IN_USE`/409), so they cannot mix accounts. |

### Timeouts and answer checks

Every Twilio request has one deadline for the whole exchange (`TWILIO_REQUEST_TIMEOUT_MS`, default 10000, 1000-120000). A timeout is a transient 503 (`TELEPHONY_UNAVAILABLE` in provisioning, never PROBLEM on the call path) and does not hold the tenant lock. For a business's own account the answer must have the expected shape; an unreadable, empty or wrong-shaped success answer is a transient 503 with no raw text, and an error object delivered with a success status is treated as the failure it describes. Nothing is saved on any of these.

### Tenant queue

At most 32 requests (running plus waiting) per tenant per process; the next answers `RATE_LIMITED` 429 "Too many requests for this tenant are already waiting."

### Environment and secrets

One new optional variable: `TWILIO_REQUEST_TIMEOUT_MS`. Auth tokens (and optional API key secrets) are encrypted at rest with the existing `PortEncryptionService` (AES-256-GCM, key from `PORTING_ENCRYPTION_KEY`, else derived from the JWT access secret), never logged, never in responses, audit events or error messages; SIDs are masked (`AC...1234`) everywhere they are shown. Set `PORTING_ENCRYPTION_KEY` in production so rotating the JWT secret does not make stored tokens unreadable.

### Known limits and what needs a real Twilio account to confirm

- A detached number stays reserved to its organisation (its row is soft-deleted); another organisation cannot claim it on this platform.
- A `PROBLEM` credential only recovers through a new `PUT /twilio`.
- The SMS webhook of the owner's number is left alone (SMS replies on that number are not routed by this feature).
- Not verified against live Twilio (all tests use a mocked Twilio): that a path-bearing `<Stream url>` is signed by Twilio over the full path; status callbacks for inbound calls on a number-level `StatusCallback`; the exact error code set for insufficient funds and released numbers (classification also keys on HTTP 401/402/403 and message text); behaviour of numbers attached to a Voice Application (the application sid is restored on disconnect); real pagination of large accounts.

## Fresh installation: migration finding

`20260624170000_lead_management_imports` adds a foreign key to `campaigns`, which is created later by
`20260624203000_outbound_campaign_foundation`, so `prisma migrate deploy` failed on an empty database (confirmed:
`relation "campaigns" does not exist`). Nothing in the repository explains how production got past it; the later migration uses
`CREATE TABLE IF NOT EXISTS` throughout, which suggests the table already existed there (created by hand or by a schema push)
when the older migration ran. Fix, safe for existing databases: the foreign key in the older migration is wrapped in a check
that the table exists, and `20261209140000_lead_import_campaign_fk` adds the key afterwards if it is missing, as `NOT VALID` (old rows are never checked, so old data can not fail a deploy; new rows are) and validates it straight away only when no row would fail (always true on a fresh installation). Verified on a
simulated production database (all migrations marked applied with their original checksums, then the fix deployed: only the new migration ran)
and on an empty database (all migrations apply, `migrate status` clean). `migrate deploy` does not re-check edited applied files;
`migrate dev` on a database that has the old checksum will report the edited migration, so developers with local copies should reset them.


## Round 2 contract changes

### Unconfirmed call starts (what the CRM must handle)
When Twilio gives no readable answer to a call start (timeout, broken connection, unreadable 2xx), the platform does not mark the call FAILED.
- The start-call request answers **503** with `code: "CALL_UNCONFIRMED"` and `details: { callId, status: "DIALING" }`. The call may still be placed.
- **Retry with the same idempotency key.** It returns that very call and never places a second one. Do not start a new call for that lead under a new key.
- A start with a **new** key to the **same destination** while the first is unconfirmed answers **409 `CALL_UNCONFIRMED_PENDING`** (`details.callId` is the unconfirmed call). Nothing is dialed. Other destinations follow the normal rules (including 429 `BUSY` while a confirmed call is live); an unconfirmed call does not hold the organisation's line.
- No `finished` webhook is sent until the call settles; then exactly one is sent.
- The call settles in one of these ways: (1) Twilio's voice webhook or status callback for it arrives. Outbound calls carry a correlation id (`?oc=<id>`) in their voice and status-callback addresses, which links exactly that call; without it the number pair is used (oldest unconfirmed start first). The call then proceeds as the same call. (2) After 2 minutes the platform looks the call up once at Twilio (the business's own account), skipping Twilio calls that already belong to another call: found means linked, nothing usable means FAILED. (3) If Twilio cannot be asked, it keeps trying and fails the call after 10 minutes at the latest. A campaign target of a failed call is released.
- The voice webhook never runs the AI for an outbound call that matches no known or unconfirmed outbound call of that organisation: it answers hang-up TwiML. A malformed `To`/`From` also answers hang-up TwiML, not 500.
- The unconfirmed state is kept in dedicated columns of the outbound call row (`unconfirmed`, `unconfirmedAt`, `unconfirmedFrom`, `unconfirmedTo`, `correlationId`), added by an additive migration.

### Other changes
- Error bodies of provisioning errors may carry a whitelisted `details` object (no secrets); disconnect 503 includes `restoredNumbers` and `notRestoredNumbers` there and at top level.
- Connect: a number-update or save failure after Twilio applied the new webhooks restores the previous configuration; the original previous configuration is kept so a retry never overwrites it with platform URLs. Twilio answers without a `sid` (call start, SMS, verification call, number update) count as unreadable.
- Media streams: one stream per connection, a streamSid cannot be taken over by another call/connection, a repeated `connected` keeps the connection state, disconnect stops all streams of the connection.
- The API process logs unhandled promise rejections (URLs, tokens, SIDs, e-mails and phone numbers redacted) and keeps running.

### Call refusal codes (CRM start call and provisioning test call)
When Twilio refuses a call start for a reason about that one call, the answer is HTTP 400 with a stable `code`, in the standard error body `{ statusCode, code, message, path, requestId, timestamp }`. Retrying the same number does not help; it never marks the account `PROBLEM`.

| code | when | message |
| --- | --- | --- |
| `DESTINATION_NOT_ALLOWED` | Twilio codes 21215, 21216, 21219, 21408, 21608 (geographic permission, blocked or unverified trial destination) | one line, e.g. "This Twilio account can only call verified numbers (trial restriction); this number is not verified." |
| `INVALID_DESTINATION` | Twilio codes 21211, 21214, 21217, 21401 (not a valid number) | "This phone number is not a valid destination." |
| `CALL_REJECTED` | any other Twilio 400 that is not an account problem | cleaned one-line Twilio text (no SIDs or tokens) |

Account problems stay `TWILIO_ACCOUNT_PROBLEM` (422); outages stay 503. Organisations on the platform account get the same three codes (their message text is unchanged).

Sweep fairness: organisations whose Twilio look-up failed in the previous settle sweep are handled after the others, so a few organisations with Twilio down cannot hold every slot.

### CRM tools during a call
The AI can look things up in the CRM during a CRM-started call (product info, free slots, booking, callback, do not call). The contract the CRM builds its tool endpoints against is in [`crm-call-tools.md`](crm-call-tools.md). New webhook event: `call.follow_up_needed`.
