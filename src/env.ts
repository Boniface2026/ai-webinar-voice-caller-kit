export interface SecretEnv {
  DB?: D1Database;
  OPENAI_API_KEY?: string;
  TWILIO_ACCOUNT_SID?: string;
  TWILIO_AUTH_TOKEN?: string;
  TWILIO_VOICE_FROM?: string;
  TWILIO_MESSAGING_SERVICE_SID?: string;
  ADMIN_TOKEN?: string;
  REGISTRATION_WEBHOOK_SECRET?: string;
  TEST_PHONE_NUMBER?: string;
  ZOOM_WEBHOOK_SECRET_TOKEN?: string;
  VOICE_CALLER_LIVE?: string;
  AUTO_CALLS_ENABLED?: string;
  AUTO_CALLS_TEST_MODE?: string;
  GO_LIVE?: string;
  MIN_TWILIO_BALANCE_USD?: string;
  OPENAI_REALTIME_MODEL?: string;
  OPENAI_VOICE?: string;
  PUBLIC_BASE_URL?: string;
  QUIET_HOURS_START?: string;
  QUIET_HOURS_END?: string;
  ESTIMATED_AI_USD_PER_MINUTE?: string;
  ESTIMATED_TWILIO_USD_PER_MINUTE?: string;
}

export type WorkerEnv = Env & SecretEnv;

export function truthy(value: string | undefined): boolean {
  const v = (value || "").trim().toLowerCase();
  return v === "true" || v === "1" || v === "yes";
}
