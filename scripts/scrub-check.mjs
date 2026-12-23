import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const root = new URL("..", import.meta.url).pathname;
const skipDirs = new Set([".git", "node_modules", "dist", ".wrangler"]);
const skipFiles = new Set(["worker-configuration.d.ts", "package-lock.json", "scrub-check.mjs"]);

const forbidden = [
  /sk-[A-Za-z0-9_-]{20,}/, // OpenAI-style keys
  /AC[a-f0-9]{32}/i, // Twilio Account SIDs
  /SK[a-f0-9]{32}/i, // Twilio API key SIDs
  /whsec_[A-Za-z0-9]{10,}/, // webhook secrets
  /(?!00000000-0000-4000-8000-000000000000)[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i, // real D1 or account UUIDs (placeholder allowed)
];

const emailOk = /@(example\.com|example\.org)$/i;
const findings = [];

function walk(dir) {
  for (const name of readdirSync(dir)) {
    if (skipDirs.has(name)) continue;
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) {
      walk(full);
      continue;
    }
    if (skipFiles.has(name)) continue;
    const rel = relative(root, full);
    const text = readFileSync(full, "utf8");
    for (const re of forbidden) {
      if (re.test(text)) findings.push(`${rel}: matched ${re}`);
    }
    const emails = text.match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi) || [];
    for (const email of emails) {
      if (!emailOk.test(email) && !email.endsWith("@2x") && !email.includes("users.noreply")) {
        findings.push(`${rel}: unexpected email ${email}`);
      }
    }
    const phones = text.match(/\+1\d{10}/g) || [];
    for (const phone of phones) {
      if (!/^\+1555\d{7}$/.test(phone)) findings.push(`${rel}: unexpected phone ${phone}`);
    }
  }
}

walk(root);
if (findings.length) {
  console.error("scrub-check failed:\n" + findings.join("\n"));
  process.exit(1);
}
console.log("scrub-check: ok");
