import { timingSafeEqualStr } from "./twilio";

async function hmacSha256Hex(message: string, secret: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sigBuf = await crypto.subtle.sign("HMAC", key, enc.encode(message));
  return Array.from(new Uint8Array(sigBuf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export async function computeZoomValidationToken(plainToken: string, secret: string): Promise<string> {
  return hmacSha256Hex(plainToken, secret);
}

export async function verifyZoomWebhookSignature(
  rawBody: string,
  timestamp: string,
  signature: string,
  secret: string
): Promise<boolean> {
  if (!timestamp || !signature || !secret) return false;
  const hash = await hmacSha256Hex(`v0:${timestamp}:${rawBody}`, secret);
  return timingSafeEqualStr(`v0=${hash}`, signature);
}
