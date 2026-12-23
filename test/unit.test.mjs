import assert from "node:assert/strict";
import test from "node:test";
import { parseConsent, parseCsv, toCsv } from "../src/csv.ts";
import { checkQuietHours, timezoneForPhone } from "../src/quiet-hours.ts";
import { computeNextShowStartIso } from "../src/config.ts";
import { isGoLive, isTestMode, normalizePhone } from "../src/twilio.ts";

test("normalizePhone accepts US and E.164 numbers", () => {
  assert.equal(normalizePhone("5555550100"), "+15555550100");
  assert.equal(normalizePhone("+15555550100"), "+15555550100");
  assert.equal(normalizePhone("not-a-phone"), "");
});

test("CSV parser handles quotes and consent flags", () => {
  const rows = parseCsv('first_name,phone,voice_consent\n"Alex, Q",+15555550100,true\n');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].first_name, "Alex, Q");
  assert.equal(parseConsent(rows[0].voice_consent), true);
  assert.equal(parseConsent("no"), false);
  const csv = toCsv(["a", "b"], [{ a: 'x,y', b: 'he said "hi"' }]);
  assert.match(csv, /"x,y"/);
});

test("quiet hours use the lead local time window", () => {
  assert.equal(timezoneForPhone("+15555550100"), "America/New_York");
  const noonEt = new Date("2026-12-23T17:00:00.000Z");
  const allowed = checkQuietHours("+15555550100", noonEt);
  assert.equal(allowed.allowed, true);
  const lateEt = new Date("2026-12-24T03:00:00.000Z");
  const blocked = checkQuietHours("+15555550100", lateEt);
  assert.equal(blocked.allowed, false);
});

test("next show start uses the configured timezone", () => {
  const iso = computeNextShowStartIso(
    { id: "evening", label: "8:00 PM", recurrence: "daily", hour: 20, minute: 0 },
    "America/New_York",
    new Date("2026-12-23T15:00:00.000Z")
  );
  assert.equal(iso, "2026-12-24T01:00:00.000Z");
});

test("calls stay locked until GO_LIVE is set", () => {
  assert.equal(isGoLive({ GO_LIVE: "false" }), false);
  assert.equal(isTestMode({ GO_LIVE: "false", AUTO_CALLS_TEST_MODE: "false" }), true);
  assert.equal(isTestMode({ GO_LIVE: "true", AUTO_CALLS_TEST_MODE: "false" }), false);
});
