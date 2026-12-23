# AI webinar voice caller kit

This repository is a self-serve setup kit. It deploys an AI voice agent that phones people who registered for your webinar, plus a password-protected dashboard that tracks the whole run.

The agent can:

- Place a reminder call before the session
- Place a “we’re live now” call if the registrant has not joined
- Leave a voicemail and text the join link when the call reaches voicemail
- Optionally place a short welcome call after registration

Calls go only to people who gave phone-call consent. The greeting identifies the caller as an AI assistant.

## Hand this repo to your coding agent

Send this repository to your AI coding agent and tell it:

> Follow `AGENT_SETUP.md` from top to bottom. Do not skip the test-call lock. Do not set `GO_LIVE=true` until I confirm the test call worked.

`AGENT_SETUP.md` is the main file. It lists the accounts, exact commands, secrets, tenant config, registrant intake, consent rules, deploy steps, test-call procedure, go-live, dashboard use, and troubleshooting.

## What you need

- A Cloudflare account (Worker + D1 database)
- A Twilio account with a voice-capable phone number
- An OpenAI API key with Realtime access
- Your webinar name, session times, time zone, registration page, and join link

No production secrets belong in this repository. Configure them with Wrangler secrets and `config/webinar.json`.

## Safety defaults

Until you explicitly go live:

- `VOICE_CALLER_LIVE` is `false` (no real outbound calls)
- `AUTO_CALLS_TEST_MODE` is `true`
- `GO_LIVE` is `false` (only `TEST_PHONE_NUMBER` can be called)
- The scheduler stops if the Twilio balance drops below the configured minimum
- Quiet hours are about 9:00 AM–8:30 PM in the lead’s local time
- Each registrant is called at most once per stage for a given session
- Opt-outs go on a do-not-call list and are honored immediately

This kit is a technical tool, not legal advice. If you call people in the United States, review TCPA consent, calling-hour, and opt-out rules with your own counsel before going live.
