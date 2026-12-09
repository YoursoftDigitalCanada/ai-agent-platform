# CRM provisioning API (one-click AI calling)

Server-to-server routes the Sales CRM calls to set a business up on the platform without anyone opening the platform.
All routes are under `/api/v1/provisioning/crm`, send `Authorization: Bearer <CRM_PROVISIONING_SECRET>`, and are off (404)
until that variable is set to 32 or more characters. Limit: 60 requests a minute per client address
(`CRM_PROVISIONING_RATE_LIMIT_PER_MINUTE` changes it).

Environment: `CRM_PROVISIONING_SECRET`, `CRM_PROVISIONING_NUMBER_ALLOWLIST` (comma-separated E.164 numbers from the
platform Twilio account), optional `CRM_PROVISIONING_RATE_LIMIT_PER_MINUTE`. Read at request time; no restart is needed to change them.

| Route | Purpose |
|---|---|
| `PUT /tenants/:externalTenantId` | Find or create the organisation, one active agent and one active "Sales CRM" client. Idempotent. Body: `businessName`, `timezone` (IANA), `country?` (CA or IN), `language?` (en, fr, hi), `webhookUrl`, `ownerEmail?`, `agent: { name?, voice?, language?, greetingBusinessName }`, `rotate?`. Returns `{ organizationId, agentId, apiKey, webhookSecret, readiness }`; the two secrets are non-null only when the client was just created or `rotate` is true. |
| `GET /tenants/:externalTenantId` | Readiness only. |
| `PUT /tenants/:externalTenantId/phone-number` | Gives the organisation one outbound number from the allow-list. Body: `{ phoneNumber? }`. |
| `DELETE /tenants/:externalTenantId/connection` | Revokes the client. Organisation, agent, number and data stay. |

Errors carry a stable `code`: `UNAUTHORIZED` 401, `RATE_LIMITED` 429, `TENANT_NOT_FOUND` 404, `ORGANIZATION_DELETED` 409,
`AGENT_MISSING` 409, `PLAN_LIMIT` 402, `NO_PHONE_NUMBERS_CONFIGURED` 409, `NO_PHONE_NUMBER_AVAILABLE` 409,
`PHONE_NUMBER_NOT_ALLOWED` 403, `PHONE_NUMBER_UNAVAILABLE` 409, `PHONE_NUMBER_NOT_ON_ACCOUNT` 422,
`PHONE_NUMBER_NOT_VOICE_CAPABLE` 422, `PHONE_NUMBER_ALREADY_ASSIGNED` 409, `TELEPHONY_UNAVAILABLE` 503. Body validation errors are plain 400s.

Isolation: an organisation is reachable only through `Organization.externalTenantId` (nullable, unique, null for every sign-up
organisation). No route accepts a platform organisation id. Numbers already owned by any organisation are never taken.

New organisations get the platform's normal sign-up defaults: plan STARTER on a 14-day trial (500 voice minutes, 1 agent,
1 phone number, 100 campaign targets); after the trial ends the usage gate answers 402 USAGE_LIMIT until a subscription exists.

## Caller numbers: what the platform does today

There is one global Twilio account (`TWILIO_ACCOUNT_SID` and `TWILIO_AUTH_TOKEN` or API key, from the environment). An
organisation gets a caller number through `POST /phone-numbers/sync` (imports every number on that account), the number marketplace
(buys one), a port request, or a verified external number. Each becomes a `PhoneNumber` row (`status ACTIVE`, optional `agentId`).
The CRM call endpoint uses an ACTIVE number of the organisation that is the agent's or unassigned.
The provisioning API therefore implements option (b): an allow-listed number from the platform account.

### What per-organisation Twilio credentials (option a) would need

Not built: the global account is assumed in every Twilio path. It would take

1. Schema: encrypted auth token (and API key pair) on `TwilioConnection`, a link from `PhoneNumber` to its connection.
2. `TwilioService` and `TwilioProvider` (`modules/twilio`, `modules/telephony/providers`) become per-call: resolve credentials from the organisation or the
   number being used, for `startOutboundCall`, `cancel/complete`, `getCall`, `getRecording` (recording download), numbers, SMS (`modules/communication/twilio-sms.provider.ts`) and verification calls.
3. Webhook signature validation (`modules/voice/twilio-webhook.guard.ts`, `TwilioSignatureService`, `modules/communication/delivery-webhook.service.ts`, `modules/outbound-call/outbound-call.controller.ts`):
   find the organisation from the called number or the `AccountSid` form field first, then validate with that account's token (never choose the token from unsigned data without checking the signature against it).
4. Media stream (`modules/media-stream/media-stream.gateway.ts`): the websocket start event must carry or resolve the account for recording and call control.
5. Verification at connect time: fetch the account and the number from Twilio with the supplied credentials, check the number belongs to it and is voice capable, and
   set the number's voice and status webhooks to the platform URLs on the customer's account.
6. Tests with mocked HTTP for every path above, plus a migration path so existing numbers keep using the global account.

## Fresh installation: migration finding

`20260624170000_lead_management_imports` adds a foreign key to `campaigns`, which is created later by
`20260624203000_outbound_campaign_foundation`, so `prisma migrate deploy` failed on an empty database (confirmed:
`relation "campaigns" does not exist`). Nothing in the repository explains how production got past it; the later migration uses
`CREATE TABLE IF NOT EXISTS` throughout, which suggests the table already existed there (created by hand or by a schema push)
when the older migration ran. Fix, safe for existing databases: the foreign key in the older migration is wrapped in a check
that the table exists, and `20261209140000_lead_import_campaign_fk` adds the key afterwards if it is missing. Verified on a
simulated production database (all migrations marked applied with their original checksums, then the fix deployed: only the new migration ran)
and on an empty database (all migrations apply, `migrate status` clean). `migrate deploy` does not re-check edited applied files;
`migrate dev` on a database that has the old checksum will report the edited migration, so developers with local copies should reset them.
