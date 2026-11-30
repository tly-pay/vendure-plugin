import { createHmac } from "node:crypto"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { SignedRequest } from "./signed-webhook"

/**
 * TLY Pay sends one signed `endpoint.ping` to this server's Webhook when a connection is established.
 * The plugin answers with its facts and an acknowledgment signed with the Secret that verified the
 * request, which proves that this plugin, not a cache or a security page, answered. Nothing is stored.
 */
export const PLATFORM = "vendure"
export const ACK_HEADER = "X-TLY-Webhook-Ack"

/** The facts of the answer; `gatewayEnabled` is the native payment method switch. */
export type ConnectionFacts = { pluginVersion: string; platformVersion: string; gatewayEnabled: boolean }

/** An HTTP answer the Webhook route writes as is: status, headers and the exact body bytes. */
export type WebhookAnswer = { status: number; headers?: Record<string, string>; body?: Buffer }

/** `{"event_id","platform","plugin_version","platform_version","gateway_enabled"}`, in this order. */
export function answerBody(eventId: string, facts: ConnectionFacts): string {
  return JSON.stringify({ event_id: eventId, platform: PLATFORM, plugin_version: facts.pluginVersion,
    platform_version: facts.platformVersion, gateway_enabled: facts.gatewayEnabled })
}

/** `v1=` and the lowercase hex HMAC-SHA256 over `<request timestamp>.<event id>.<exact body>`. */
export function ackHeader(secret: string, timestamp: string, eventId: string, body: string): string {
  return "v1=" + createHmac("sha256", secret).update(`${timestamp}.${eventId}.`).update(body, "utf8").digest("hex")
}

/** The `200` answer of a verified connection check. */
export function connectionCheckAnswer(request: SignedRequest, facts: ConnectionFacts): WebhookAnswer {
  const answer = answerBody(request.eventId, facts)
  const body = Buffer.from(answer, "utf8")
  return {
    status: 200,
    headers: {
      "Content-Type": "application/json", "Content-Length": String(body.byteLength), "Cache-Control": "no-store",
      [ACK_HEADER]: ackHeader(request.secret, request.timestamp, request.eventId, answer),
    },
    body,
  }
}

/** This plugin's version from its package manifest, one directory above `src/` and `dist/`. */
export function pluginVersion(): string {
  try {
    const version: unknown = JSON.parse(readFileSync(join(__dirname, "..", "package.json"), "utf8")).version
    return typeof version === "string" ? version : ""
  } catch {
    return ""
  }
}
