import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(new URL("..", import.meta.url).pathname);

function read(rel) {
  return readFileSync(resolve(root, rel), "utf8");
}

const required = [
  "README.md",
  "AGENT_SETUP.md",
  "schema.sql",
  "wrangler.jsonc",
  ".dev.vars.example",
  "config/webinar.json",
  "config/call-flows.json",
  "src/index.ts",
  "src/dashboard.ts",
  "src/dashboard-page.ts",
  "samples/registrants.sample.csv",
];

for (const file of required) {
  assert.equal(existsSync(resolve(root, file)), true, `missing ${file}`);
}

const schema = read("schema.sql");
for (const table of ["registrants", "call_dispatches", "dnc_phones", "call_records", "system_state"]) {
  assert.match(schema, new RegExp(`CREATE TABLE IF NOT EXISTS ${table}`));
}

const wrangler = read("wrangler.jsonc");
assert.match(wrangler, /00000000-0000-4000-8000-000000000000/);
assert.match(wrangler, /"GO_LIVE": "false"/);
assert.match(wrangler, /"AUTO_CALLS_TEST_MODE": "true"/);
assert.match(wrangler, /"VOICE_CALLER_LIVE": "false"/);
assert.doesNotMatch(wrangler, /example-production-domain-should-not-appear/i);
assert.match(wrangler, /ai-webinar-voice-caller/);

const flows = JSON.parse(read("config/call-flows.json"));
assert.match(flows.globalRules.complianceInstructions, /AI assistant/);
for (const id of ["registration_confirm", "pre_webinar_reminder", "live_now_rescue"]) {
  assert.ok(flows.flows[id], `missing flow ${id}`);
  assert.match(flows.flows[id].openingLine, /AI assistant/);
  assert.ok(flows.flows[id].voicemailDrop);
}

const webinar = JSON.parse(read("config/webinar.json"));
assert.equal(webinar.businessName, "YOUR_BUSINESS_NAME");
assert.equal(webinar.joinUrl.includes("example.com"), true);

const setup = read("AGENT_SETUP.md");
for (const needle of ["wrangler d1 create", "GO_LIVE", "TEST_PHONE_NUMBER", "voiceConsent", "quiet hours", "TCPA"]) {
  assert.match(setup, new RegExp(needle, "i"));
}

console.log("smoke-test: ok");
