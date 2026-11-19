import crypto from "crypto"
import mongoose, { Document, Schema } from "mongoose"

export type WebhookStatus =
  | "pending"
  | "processing"
  | "completed"
  | "failed"
  | "dead_letter"
  | "quarantined"
  | "replaying"

export interface IWebhookEvent extends Document {
  provider: string
  providerEventId: string
  eventType: string
  payloadHash: string
  /** Redacted/sanitised copy of the original payload */
  payload: Record<string, unknown>
  status: WebhookStatus
  attempts: number
  maxAttempts: number
  nextRetryAt?: Date
  lastError?: string
  correlationId: string
  replayOf?: Schema.Types.ObjectId
  replayReason?: string
  replayedBy?: Schema.Types.ObjectId
  replayedAt?: Date
  processedAt?: Date
  receivedAt: Date
  expiresAt: Date
}

const WebhookEventSchema = new Schema<IWebhookEvent>(
  {
    provider: { type: String, required: true, index: true },
    providerEventId: { type: String, required: true },
    eventType: { type: String, required: true, index: true },
    payloadHash: { type: String, required: true },
    payload: { type: Schema.Types.Mixed, required: true },
    status: {
      type: String,
      enum: ["pending", "processing", "completed", "failed", "dead_letter", "quarantined", "replaying"],
      default: "pending",
      index: true,
    },
    attempts: { type: Number, default: 0, min: 0 },
    maxAttempts: { type: Number, default: 5 },
    nextRetryAt: { type: Date, index: true },
    lastError: { type: String },
    correlationId: { type: String, required: true, index: true },
    replayOf: { type: Schema.Types.ObjectId, ref: "WebhookEvent" },
    replayReason: { type: String },
    replayedBy: { type: Schema.Types.ObjectId, ref: "User" },
    replayedAt: { type: Date },
    processedAt: { type: Date },
    receivedAt: { type: Date, required: true, default: () => new Date() },
    // TTL index — events are removed after retention period
    expiresAt: { type: Date, required: true, index: { expireAfterSeconds: 0 } },
  },
  { timestamps: true },
)

// compound index for deduplication lookups
WebhookEventSchema.index({ provider: 1, providerEventId: 1 }, { unique: true })

// index for retry queue
WebhookEventSchema.index({ status: 1, nextRetryAt: 1 })

export function hashPayload(raw: string): string {
  return crypto.createHash("sha256").update(raw).digest("hex")
}

/** Redact sensitive fields before storage. */
export function redactPayload(payload: Record<string, unknown>): Record<string, unknown> {
  const REDACT_KEYS = new Set([
    "account_number",
    "bank_account_number",
    "sender_bank_account_number",
    "receiver_bank_account_number",
    "card_number",
    "cvv",
    "pin",
  ])

  function walk(obj: unknown): unknown {
    if (Array.isArray(obj)) return obj.map(walk)
    if (obj !== null && typeof obj === "object") {
      return Object.fromEntries(
        Object.entries(obj as Record<string, unknown>).map(([k, v]) => [
          k,
          REDACT_KEYS.has(k) ? "[REDACTED]" : walk(v),
        ]),
      )
    }
    return obj
  }
  return walk(payload) as Record<string, unknown>
}

/** Compute next retry delay in ms using exponential backoff with jitter. */
export function nextRetryDelay(attempt: number): number {
  const base = 30_000 // 30 s
  const cap = 3_600_000 // 1 h
  const exp = Math.min(base * 2 ** attempt, cap)
  return exp + Math.floor(Math.random() * 10_000)
}

/** Retention: keep webhook bodies for 30 days. */
export const WEBHOOK_RETENTION_MS = 30 * 24 * 60 * 60 * 1000

export default (mongoose.models.WebhookEvent ||
  mongoose.model<IWebhookEvent>("WebhookEvent", WebhookEventSchema)) as mongoose.Model<IWebhookEvent>
