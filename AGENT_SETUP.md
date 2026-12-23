# Agent setup: AI webinar voice caller + dashboard

You are the coding agent. Follow this file **top to bottom**. Use the exact commands. Do not invent account IDs, phone numbers, or secrets. Do not commit `.dev.vars`, API keys, or real registrant data.

The finished system is a Cloudflare Worker with:

- D1 storage
- a cron that runs every minute
- Twilio outbound voice
- OpenAI Realtime (default voice `marin`)
- a dashboard at `/dashboard`

Default safety state after first deploy:

| Flag | Default | Meaning |
| --- | --- | --- |
| `VOICE_CALLER_LIVE` | `false` | Kill switch. No real Twilio calls or SMS. |
| `AUTO_CALLS_ENABLED` | `false` | Cron will not place scheduled calls. |
| `AUTO_CALLS_TEST_MODE` | `true` | Extra test lock. |
| `GO_LIVE` | `false` | Only `TEST_PHONE_NUMBER` may be called. |

Do **not** set `GO_LIVE=true` until the owner confirms a successful test call.

---

## 0. Confirm the workspace

```bash
pwd
ls
```

You should see `AGENT_SETUP.md`, `README.md`, `schema.sql`, `wrangler.jsonc`, `config/`, and `src/`.

Install dependencies:

```bash
npm install
```

---

## 1. Prerequisites and accounts

Ask the owner to create or confirm these accounts. Do not ask them to paste secrets into chat if they can type them into a terminal prompt instead.

1. **Cloudflare** account with Workers and D1 enabled.  
   Login locally:

   ```bash
   npx wrangler login
   npx wrangler whoami
   ```

2. **Twilio** account with:
   - Account SID
   - Auth token
   - A **voice-capable** phone number that can place outbound calls
   - Optional: a Messaging Service SID if they want SMS from a pool
   - Enough balance for test calls (the worker stops calling below `MIN_TWILIO_BALANCE_USD`, default `$10`)

3. **OpenAI** API key with access to the Realtime API. Default model: `gpt-realtime-2.1-mini`. Default voice: `marin`.

4. **Owner details** (not secrets, but required):
   - Business name
   - Host name
   - Webinar name
   - Session times and IANA time zone (example: `America/New_York`)
   - Registration page URL
   - Join link URL
   - One test phone number the owner controls
   - Dashboard password (`ADMIN_TOKEN`) — generate a long random value
   - Webhook secret (`REGISTRATION_WEBHOOK_SECRET`) — generate a long random value

Generate secrets locally if needed:

```bash
openssl rand -hex 32
```

---

## 2. Configure the tenant

Edit `config/webinar.json`. Replace every `YOUR_*` placeholder.

```json
{
  "businessName": "YOUR_BUSINESS_NAME",
  "hostName": "YOUR_HOST_NAME",
  "assistantName": "Alex",
  "webinarName": "YOUR_WEBINAR_NAME",
  "timezone": "America/New_York",
  "joinUrl": "https://example.com/YOUR_WEBINAR_JOIN_LINK",
  "registrationUrl": "https://example.com/YOUR_REGISTRATION_PAGE",
  "vipUrl": "",
  "bookingUrl": "",
  "welcomeCallEnabled": true,
  "sessions": [
    {
      "id": "evening",
      "label": "8:00 PM",
      "recurrence": "daily",
      "hour": 20,
      "minute": 0
    }
  ]
}
```

Rules:

- `sessions[].id` is what registrants and the dashboard use (`session_id`).
- For a one-time webinar, set `"recurrence": "once"` and `"startIso": "2026-12-30T01:00:00.000Z"` (UTC).
- For a daily session, keep `"recurrence": "daily"` with `hour` and `minute` in the webinar time zone.
- Leave `vipUrl` and `bookingUrl` empty unless the owner wants those mid-call SMS tools.

Edit the spoken scripts in `config/call-flows.json` if the owner wants different wording. Keep the **AI assistant** disclosure in every opening line and voicemail.

---

## 3. Create the D1 database and apply the schema

```bash
npx wrangler d1 create ai-webinar-voice-caller-db
```

Copy the `database_id` from the command output into `wrangler.jsonc`, replacing `00000000-0000-4000-8000-000000000000`. Keep:

```jsonc
"binding": "DB",
"database_name": "ai-webinar-voice-caller-db"
```

Apply the schema locally and remotely:

```bash
npx wrangler d1 execute ai-webinar-voice-caller-db --local --file=./schema.sql
npx wrangler d1 execute ai-webinar-voice-caller-db --remote --file=./schema.sql
```

Confirm tables:

```bash
npx wrangler d1 execute ai-webinar-voice-caller-db --remote --command="SELECT name FROM sqlite_master WHERE type='table' ORDER BY name;"
```

You should see `call_dispatches`, `call_records`, `dnc_phones`, `registrants`, and `system_state`.

Regenerate types after the D1 binding is real:

```bash
npx wrangler types
```

---

## 4. Set secrets

Set each secret with Wrangler. Type the value at the prompt. Do not put secret values on the command line.

```bash
npx wrangler secret put OPENAI_API_KEY
npx wrangler secret put TWILIO_ACCOUNT_SID
npx wrangler secret put TWILIO_AUTH_TOKEN
npx wrangler secret put TWILIO_VOICE_FROM
npx wrangler secret put ADMIN_TOKEN
npx wrangler secret put REGISTRATION_WEBHOOK_SECRET
npx wrangler secret put TEST_PHONE_NUMBER
```

Optional:

```bash
npx wrangler secret put TWILIO_MESSAGING_SERVICE_SID
npx wrangler secret put ZOOM_WEBHOOK_SECRET_TOKEN
```

`TWILIO_VOICE_FROM` and `TEST_PHONE_NUMBER` must be E.164, for example `+15555550100`. Use the owner’s real Twilio caller ID and real test phone. Never commit those values.

For local `wrangler dev` only, copy `.dev.vars.example` to `.dev.vars` and fill it in. `.dev.vars` is gitignored.

---

## 5. First deploy (still locked)

Keep these vars in `wrangler.jsonc` for the first deploy:

```jsonc
"VOICE_CALLER_LIVE": "false",
"AUTO_CALLS_ENABLED": "false",
"AUTO_CALLS_TEST_MODE": "true",
"GO_LIVE": "false"
```

Deploy:

```bash
npx wrangler deploy
```

Copy the `https://<worker-name>.<subdomain>.workers.dev` URL from the deploy output. Put that URL in `wrangler.jsonc`:

```jsonc
"PUBLIC_BASE_URL": "https://YOUR_WORKER_SUBDOMAIN.workers.dev"
```

Redeploy so Twilio webhooks use the public URL:

```bash
npx wrangler deploy
```

Health check:

```bash
curl -sS "https://YOUR_WORKER_SUBDOMAIN.workers.dev/health"
```

Expect `"ok": true`, `"live": false`, `"goLive": false`, `"testMode": true`, and `"dbBound": true`. Secret flags should be `true` for the secrets you set. The health payload must not print secret values.

Open the dashboard:

```text
https://YOUR_WORKER_SUBDOMAIN.workers.dev/dashboard
```

Sign in with `ADMIN_TOKEN`.

In Twilio, set the phone number’s SMS webhook to:

```text
https://YOUR_WORKER_SUBDOMAIN.workers.dev/twilio/sms
```

HTTP POST. That records STOP / unsubscribe replies on the do-not-call list.

---

## 6. How registrants get in

Only people with **explicit phone-call consent** are called. Store the registration even if consent is false, but `voiceConsent` must be true or the scheduler skips them.

### Webhook / API

`POST /webhooks/register`

Auth: `Authorization: Bearer <REGISTRATION_WEBHOOK_SECRET>`  
or header `X-Webhook-Secret: <REGISTRATION_WEBHOOK_SECRET>`

```bash
curl -sS -X POST "https://YOUR_WORKER_SUBDOMAIN.workers.dev/webhooks/register" \
  -H "Authorization: Bearer YOUR_WEBHOOK_SECRET" \
  -H "Content-Type: application/json" \
  -d '{
    "firstName": "Alex",
    "lastName": "Example",
    "email": "alex@example.com",
    "phone": "+15555550100",
    "voiceConsent": true,
    "sessionId": "evening",
    "joinUrl": "https://example.com/YOUR_WEBINAR_JOIN_LINK"
  }'
```

Point the webinar platform or registration form at this endpoint. Map the form’s consent checkbox to `voiceConsent: true` only when the person checked a phone-call consent box.

If `showStartIso` is omitted, the worker computes the next session start from `config/webinar.json`.

### CSV import

From the dashboard, paste CSV, or:

```bash
curl -sS -X POST "https://YOUR_WORKER_SUBDOMAIN.workers.dev/api/registrants/import" \
  -H "Authorization: Bearer YOUR_ADMIN_TOKEN" \
  -H "Content-Type: text/csv" \
  --data-binary @samples/registrants.sample.csv
```

Required columns: `first_name`, `phone`, `voice_consent`. Optional: `last_name`, `email`, `session_id`, `show_start_iso`, `join_url`.

A sample file is in `samples/registrants.sample.csv`. Replace the sample row with real registrants only after go-live planning; never commit real registrant CSVs.

### Attendance

The dashboard compares registrants vs called vs attended.

Post attendance from the webinar platform:

```bash
curl -sS -X POST "https://YOUR_WORKER_SUBDOMAIN.workers.dev/webhooks/attendance" \
  -H "Authorization: Bearer YOUR_WEBHOOK_SECRET" \
  -H "Content-Type: application/json" \
  -d '{"email":"alex@example.com","phone":"+15555550100","sessionId":"evening"}'
```

Or import `samples/attendance.sample.csv` through `/api/attendance/import`.

Optional Zoom webhook: `POST /webhooks/zoom` with `ZOOM_WEBHOOK_SECRET_TOKEN`. On `webinar.participant_joined` or `meeting.participant_joined`, matching registrants are marked attended.

If a registrant is marked attended, the “we’re live now” call is skipped.

---

## 7. Consent and disclosure

- Call only people who gave phone-call consent (`voiceConsent: true`). Do not infer voice consent from email or SMS consent.
- Keep the AI assistant disclosure in the greeting. The sample opening lines already say the caller is an AI assistant.
- Honor opt-outs immediately: spoken “stop / don’t call me”, the `mark_dnc` tool, dashboard add, or SMS STOP.
- This is not legal advice. See the short US note at the end of this file.

---

## 8. Guardrails (already in the worker)

Do not remove these.

1. **Low-balance stop.** Before a call cycle, the worker checks Twilio balance. If it is below `MIN_TWILIO_BALANCE_USD` (default 10), calling halts.
2. **Quiet hours.** About 9:00 AM–8:30 PM in the lead’s local time, inferred from US/Canada area code. Override with `QUIET_HOURS_START` / `QUIET_HOURS_END` (`HH:MM`).
3. **Dedupe.** Unique `(registrant_id, stage)` and `(phone, show_start_iso, stage)` so nobody is called twice for the same slot.
4. **Do-not-call list.** `dnc_phones` is checked every cycle.
5. **Voicemail fallback.** Twilio answering-machine detection leaves the flow’s voicemail script and texts the join link.
6. **Test lock.** Until `GO_LIVE=true`, only `TEST_PHONE_NUMBER` can be called.
7. **Kill switch.** If `VOICE_CALLER_LIVE` is not true, Twilio is not used for live calls.

Call timing for each consented registrant who has not joined:

| Stage | When |
| --- | --- |
| Welcome (optional) | About 45 seconds to 30 minutes after registering, if they registered more than 20 minutes before the show |
| Reminder | About 18 to 5 minutes before start |
| Live now | About 4 to 15 minutes after start, if they have not been marked attended |

---

## 9. Test-call procedure

Stay locked to the test number.

1. Put the owner’s test registrant in D1 with `voiceConsent: true` and `phone` equal to `TEST_PHONE_NUMBER`.
2. Set vars:

   ```jsonc
   "VOICE_CALLER_LIVE": "true",
   "AUTO_CALLS_ENABLED": "true",
   "AUTO_CALLS_TEST_MODE": "true",
   "GO_LIVE": "false"
   ```

3. Redeploy:

   ```bash
   npx wrangler deploy
   ```

4. Place a manual test call to the test number only:

   ```bash
   curl -sS -X POST "https://YOUR_WORKER_SUBDOMAIN.workers.dev/api/trigger-call" \
     -H "Authorization: Bearer YOUR_WEBHOOK_SECRET" \
     -H "Content-Type: application/json" \
     -d '{
       "flow": "pre_webinar_reminder",
       "to": "+15555550100",
       "firstName": "Alex",
       "voiceConsent": true,
       "sessionId": "evening"
     }'
   ```

   Replace `+15555550100` with the real `TEST_PHONE_NUMBER`.

5. Confirm:
   - The test phone rings
   - The greeting says it is an AI assistant
   - Asking for the join link sends an SMS
   - Saying stop adds the number to DNC
   - A voicemail path texts the join link
   - The dashboard shows the call, duration, and outcome

6. Confirm a non-test number is rejected while `GO_LIVE` is false.

7. Watch logs if needed:

   ```bash
   npx wrangler tail
   ```

If the test call fails, fix it before go-live. See Troubleshooting.

---

## 10. Go-live

Only after the owner confirms the test call:

1. Remove the test number from DNC if the stop test added it.
2. Import or webhook the real consented registrants.
3. Set:

   ```jsonc
   "VOICE_CALLER_LIVE": "true",
   "AUTO_CALLS_ENABLED": "true",
   "AUTO_CALLS_TEST_MODE": "false",
   "GO_LIVE": "true"
   ```

4. Redeploy:

   ```bash
   npx wrangler deploy
   ```

5. Check:

   ```bash
   curl -sS "https://YOUR_WORKER_SUBDOMAIN.workers.dev/health"
   ```

   Expect `"goLive": true` and `"testMode": false`.

6. Open `/dashboard` and confirm upcoming calls, Twilio balance, and the DNC list.

To pause immediately, set `VOICE_CALLER_LIVE` back to `"false"` and redeploy.

---

## 11. Dashboard

URL: `https://YOUR_WORKER_SUBDOMAIN.workers.dev/dashboard`  
Password: `ADMIN_TOKEN`

The dashboard shows:

- Calls placed, answered, voicemails, failures, durations, estimated cost
- Per-lead history with outcomes, summaries, and transcripts when available
- Registrants vs called vs attended
- Upcoming scheduled calls
- Do-not-call list
- Twilio balance
- Filters by date and webinar session
- CSV export for calls, registrants, and DNC

CSV export URLs also accept `Authorization: Bearer <ADMIN_TOKEN>`.

---

## 12. Local checks

```bash
npm test
npm run typecheck
npm run build
```

`npm test` runs unit tests, a smoke test, and a scrub check for leftover secrets or production identifiers.

---

## 13. Troubleshooting

| Symptom | What to check |
| --- | --- |
| `/health` shows `dbBound: false` | `wrangler.jsonc` D1 `database_id`, then redeploy |
| Deploy fails on D1 | `database_id` still the placeholder UUID |
| Twilio 403 on webhooks | `PUBLIC_BASE_URL` must match the URL Twilio calls, including `https`. Signature check uses `TWILIO_AUTH_TOKEN`. |
| No ring | `VOICE_CALLER_LIVE`, Twilio voice capability, caller ID, destination format E.164 |
| Test lock error | Destination is not `TEST_PHONE_NUMBER`, or `GO_LIVE` is still false |
| Cron never calls | `AUTO_CALLS_ENABLED`, consent flag, quiet hours, DNC, show window, last cron time on the dashboard |
| OpenAI silent call | `OPENAI_API_KEY`, Realtime model access, Worker logs for `openai_ws_upgrade_failed` |
| SMS fallback fails | Number must be SMS-capable, or set `TWILIO_MESSAGING_SERVICE_SID` |
| Dashboard 401 | `ADMIN_TOKEN` secret missing or mistyped |
| Balance halt | Add Twilio funds or lower `MIN_TWILIO_BALANCE_USD` only if the owner asks |
| Duplicate registrants | Same phone + same `show_start_iso` updates the existing row instead of creating a second one |

Useful commands:

```bash
npx wrangler tail
npx wrangler d1 execute ai-webinar-voice-caller-db --remote --command="SELECT id, phone_e164, voice_consent, show_start_iso FROM registrants ORDER BY registered_at DESC LIMIT 20;"
npx wrangler d1 execute ai-webinar-voice-caller-db --remote --command="SELECT call_sid, status, answered_by, duration_seconds FROM call_records ORDER BY created_at DESC LIMIT 20;"
```

---

## 14. Short note on US calling rules (not legal advice)

If the owner calls people in the United States, federal TCPA rules generally require prior consent for autodialed or artificial/prerecorded marketing calls, restrict calling hours, and require honoring do-not-call requests. State laws can be stricter. This kit’s defaults (consent flag, ~9:00 AM–8:30 PM local quiet hours, DNC/opt-out, AI disclosure) are operational guardrails, not a legal opinion. Tell the owner to confirm consent language, calling hours, and opt-out handling with their own counsel before go-live.

---

## Done criteria

Stop and report to the owner only when all of these are true:

- D1 exists and `schema.sql` is applied remotely
- Secrets are set; none are in git
- `config/webinar.json` has the owner’s real webinar details
- Worker is deployed with `PUBLIC_BASE_URL` set
- `/health` is OK
- Dashboard login works
- Test call to `TEST_PHONE_NUMBER` succeeded
- `GO_LIVE` is still `false` unless the owner explicitly approved go-live
