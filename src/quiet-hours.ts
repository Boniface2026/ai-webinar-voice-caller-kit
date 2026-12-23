// US/Canada NANP area code -> IANA timezone lookup for quiet-hours enforcement.
// Default window: 9:00 AM – 8:30 PM in the lead's local time.

const PACIFIC = new Set([
  "206", "209", "213", "250", "253", "279", "310", "323", "341", "360", "408", "415", "424", "425", "442", "458",
  "503", "509", "510", "530", "559", "562", "564", "604", "619", "626", "628", "650", "657", "661", "669", "672",
  "702", "707", "714", "725", "747", "760", "775", "778", "805", "818", "820", "831", "858", "909", "916", "925",
  "949", "951", "971",
]);

const MOUNTAIN = new Set([
  "208", "303", "307", "385", "403", "406", "435", "505", "575", "587", "605", "719", "720", "780", "801", "825",
  "867", "915", "970", "983", "986",
]);

const ARIZONA = new Set(["480", "520", "602", "623", "928"]);
const ALASKA = new Set(["907"]);
const HAWAII = new Set(["808"]);
const ATLANTIC = new Set(["506", "709", "782", "902"]);

const CENTRAL = new Set([
  "204", "205", "210", "214", "217", "218", "224", "225", "228", "251", "254", "256", "262", "270", "281", "306",
  "308", "309", "312", "314", "316", "318", "319", "320", "325", "331", "334", "337", "346", "361", "364", "402",
  "405", "409", "414", "417", "430", "431", "432", "469", "479", "501", "504", "507", "512", "515", "531", "534",
  "539", "563", "573", "580", "601", "608", "612", "615", "618", "620", "629", "630", "636", "639", "641", "651",
  "659", "660", "662", "682", "701", "708", "712", "713", "715", "726", "731", "737", "763", "769", "773", "779",
  "785", "806", "815", "816", "817", "830", "832", "847", "850", "870", "872", "901", "903", "913", "918", "920",
  "931", "936", "938", "940", "945", "952", "956", "972", "979", "985",
]);

export function timezoneForPhone(phoneE164: string, fallbackTz = "America/New_York"): string {
  const digits = phoneE164.replace(/\D/g, "");
  let area = "";
  if (digits.length === 11 && digits.startsWith("1")) area = digits.slice(1, 4);
  else if (digits.length === 10) area = digits.slice(0, 3);
  if (!area) return fallbackTz;
  if (PACIFIC.has(area)) return "America/Los_Angeles";
  if (ARIZONA.has(area)) return "America/Phoenix";
  if (MOUNTAIN.has(area)) return "America/Denver";
  if (CENTRAL.has(area)) return "America/Chicago";
  if (ALASKA.has(area)) return "America/Anchorage";
  if (HAWAII.has(area)) return "Pacific/Honolulu";
  if (ATLANTIC.has(area)) return "America/Halifax";
  return "America/New_York";
}

function parseHm(value: string | undefined, fallback: string): number {
  const raw = (value || fallback).trim();
  const m = /^(\d{1,2}):(\d{2})$/.exec(raw);
  if (!m) {
    const fb = /^(\d{1,2}):(\d{2})$/.exec(fallback);
    return fb ? Number(fb[1]) * 60 + Number(fb[2]) : 0;
  }
  return Number(m[1]) * 60 + Number(m[2]);
}

function getLocalHourMin(now: Date, timeZone: string): { totalMinutes: number; label: string } {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(now);
  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  const rawHour = Number(map.hour || "0");
  const hour = rawHour === 24 ? 0 : rawHour;
  const minute = Number(map.minute || "0");
  return {
    totalMinutes: hour * 60 + minute,
    label: `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`,
  };
}

export interface QuietHoursResult {
  allowed: boolean;
  timezone: string;
  localTime: string;
  reason?: string;
}

export function checkQuietHours(
  phoneE164: string,
  now: Date,
  opts?: { start?: string; end?: string; fallbackTz?: string }
): QuietHoursResult {
  const tz = timezoneForPhone(phoneE164, opts?.fallbackTz || "America/New_York");
  const local = getLocalHourMin(now, tz);
  const start = parseHm(opts?.start, "09:00");
  const end = parseHm(opts?.end, "20:30");
  if (local.totalMinutes >= start && local.totalMinutes <= end) {
    return { allowed: true, timezone: tz, localTime: local.label };
  }
  return {
    allowed: false,
    timezone: tz,
    localTime: local.label,
    reason: `outside_quiet_hours_${local.label}_${tz}`,
  };
}
