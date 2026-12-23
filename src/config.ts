import webinarConfig from "../config/webinar.json" with { type: "json" };
import type { WorkerEnv } from "./env";

export interface SessionConfig {
  id: string;
  label: string;
  recurrence?: "daily" | "once";
  hour?: number;
  minute?: number;
  startIso?: string;
}

export interface WebinarConfig {
  businessName: string;
  hostName: string;
  assistantName: string;
  webinarName: string;
  timezone: string;
  joinUrl: string;
  registrationUrl: string;
  vipUrl: string;
  bookingUrl: string;
  welcomeCallEnabled: boolean;
  sessions: SessionConfig[];
}

export function getWebinarConfig(_env?: WorkerEnv): WebinarConfig {
  const raw = webinarConfig as WebinarConfig;
  return {
    businessName: raw.businessName || "YOUR_BUSINESS_NAME",
    hostName: raw.hostName || "YOUR_HOST_NAME",
    assistantName: raw.assistantName || "Alex",
    webinarName: raw.webinarName || "YOUR_WEBINAR_NAME",
    timezone: raw.timezone || "America/New_York",
    joinUrl: raw.joinUrl || "",
    registrationUrl: raw.registrationUrl || "",
    vipUrl: raw.vipUrl || "",
    bookingUrl: raw.bookingUrl || "",
    welcomeCallEnabled: raw.welcomeCallEnabled !== false,
    sessions: Array.isArray(raw.sessions) ? raw.sessions : [],
  };
}

export function getSession(config: WebinarConfig, sessionId: string | undefined): SessionConfig {
  const id = (sessionId || "").trim();
  const found = config.sessions.find((s) => s.id === id);
  if (found) return found;
  return config.sessions[0] || { id: "default", label: "Scheduled session", recurrence: "daily", hour: 20, minute: 0 };
}

function tzOffsetMinutes(date: Date, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    timeZoneName: "shortOffset",
    hour: "2-digit",
  }).formatToParts(date);
  const tz = parts.find((p) => p.type === "timeZoneName")?.value || "GMT-5";
  const m = /GMT([+-]\d{1,2})(?::?(\d{2}))?/.exec(tz);
  if (!m) return -300;
  const sign = m[1].startsWith("-") ? -1 : 1;
  const hh = Math.abs(Number(m[1]));
  const mm = m[2] ? Number(m[2]) : 0;
  return sign * (hh * 60 + mm);
}

export function zonedYmd(now: Date, timeZone: string): { year: number; month: number; day: number; hour: number; minute: number; second: number } {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    })
      .formatToParts(now)
      .map((p) => [p.type, p.value])
  );
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour: Number(parts.hour === "24" ? "0" : parts.hour),
    minute: Number(parts.minute),
    second: Number(parts.second),
  };
}

export function zonedLocalToUtcIso(
  timeZone: string,
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number
): string {
  const ymd = `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  const hh = String(hour).padStart(2, "0");
  const mm = String(minute).padStart(2, "0");
  const probe = new Date(`${ymd}T12:00:00Z`);
  const offsetMin = tzOffsetMinutes(probe, timeZone);
  const utcMs = Date.parse(`${ymd}T${hh}:${mm}:00Z`) - offsetMin * 60_000;
  return new Date(utcMs).toISOString();
}

export function computeNextShowStartIso(session: SessionConfig, timeZone: string, now: Date = new Date()): string {
  if (session.recurrence === "once" && session.startIso && !Number.isNaN(Date.parse(session.startIso))) {
    return new Date(session.startIso).toISOString();
  }
  const hour = Number.isFinite(session.hour) ? Number(session.hour) : 20;
  const minute = Number.isFinite(session.minute) ? Number(session.minute) : 0;
  const local = zonedYmd(now, timeZone);
  const curSec = local.hour * 3600 + local.minute * 60 + local.second;
  const targetSec = hour * 3600 + minute * 60;
  const addDays = curSec >= targetSec ? 1 : 0;
  const base = new Date(Date.UTC(local.year, local.month - 1, local.day + addDays, 12, 0, 0));
  return zonedLocalToUtcIso(timeZone, base.getUTCFullYear(), base.getUTCMonth() + 1, base.getUTCDate(), hour, minute);
}

export function formatShowTime(showStartIso: string, timeZone: string): string {
  const d = new Date(showStartIso);
  if (Number.isNaN(d.getTime())) return "the scheduled time";
  return new Intl.DateTimeFormat("en-US", {
    timeZone,
    weekday: "short",
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
    timeZoneName: "short",
  }).format(d);
}

export function todayStartUtcIso(now: Date, timeZone: string): string {
  const local = zonedYmd(now, timeZone);
  return zonedLocalToUtcIso(timeZone, local.year, local.month, local.day, 0, 0);
}
