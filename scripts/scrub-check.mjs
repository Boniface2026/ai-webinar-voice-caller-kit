import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const root = new URL("..", import.meta.url).pathname;
const skipDirs = new Set([".git", "node_modules", "dist", ".wrangler"]);
const skipFiles = new Set(["worker-configuration.d.ts", "package-lock.json", "scrub-check.mjs"]);

const forbidden = [
  new RegExp(["circle", "of", "success"].join(""), "i"),
  new RegExp(["cos", "webinar"].join(""), "i"),
  new RegExp(["the", "med", "ford", "method"].join(""), "i"),
  new RegExp(["ai ", "venture ", "studio"].join(""), "i"),
  new RegExp("\\b" + ["Boni", "face"].join("") + "\\b", "i"),
  new RegExp("\\b" + ["Bran", "don"].join("") + "\\b", "i"),
  new RegExp("\\b" + ["Max", "ie"].join("") + "\\b", "i"),
  new RegExp("\\b" + ["Cy", "rus"].join("") + "\\b", "i"),
  new RegExp("\\b" + ["Med", "ford"].join("") + "\\b", "i"),
  new RegExp(["0e7b4c45", "aac2", "458e", "9def", "88ffffa8b08c"].join("-"), "i"),
  new RegExp("\\+1" + ["612", "702", "95", "85"].join("")),
  /sk-[A-Za-z0-9]{10,}/,
  /AC[a-f0-9]{32}/i,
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
