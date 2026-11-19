/**
 * Durable webhook inbox: persist → deduplicate → process → retry → dead-letter.
 *
 * Usage flow:
 *   1. `ingestWebhook`  — called by the HTTP handler right after signature
 *      verification. Returns an inbox record and a boolean indicating
 *      whether this event was already seen.
 *   2. `claimForProcessing` — atomically moves a pending/retryable event to
 *      "processing" so concurrent workers do not double-claim.
 *   3. `markCompleted` / `markFailed` — called by the domain processor after
 *      its work either succeeded or threw.
 *   4. `replayEvent` — admin-only; queues a dead-letter event for re-processing.
 *   5. `getPendingForRetry` — cron / background worker polls for retryable
 *      events whose `nextRetryAt` has passed.
 */

import { v4 as uuid } from "uuid"
import mongoose from "mongoose"

import WebhookEvent, {
  IWebhookEvent,
  WebhookStatus,
  hashPayload,
  nextRetryDelay,
  redactPayload,
  WEBHOOK_RETENTION_MS,
} from "@/models/WebhookEvent"

export interface IngestResult {
  event: IWebhookEvent
  duplicate: boolean
  /** True when a prior event with the same ID had a different payload hash. */
  conflicting: boolean
}

/**
 * Persist a verified webhook event before any domain processing.
 * Deduplication is enforced on (provider, providerEventId).
 */
export async function ingestWebhook(
  provider: string,
  providerEventId: string,
  eventType: string,
  rawBody: string,
  parsedPayload: Record<string, unknown>,
): Promise<IngestResult> {
  const payloadHash = hashPayload(rawBody)
  const redacted = redactPayload(parsedPayload)
  const expiresAt = new Date(Date.now() + WEBHOOK_RETENTION_MS)
  const correlationId = uuid()

  // Try to insert; if the unique constraint fires we know it's a duplicate.
  try {
    const event = await WebhookEvent.create({
      provider,
      providerEventId,
      eventType,
      payloadHash,
      payload: redacted,
      correlationId,
      receivedAt: new Date(),
      expiresAt,
    })
    return { event, duplicate: false, conflicting: false }
  } catch (err: unknown) {
    // MongoDB duplicate key code
    if ((err as { code?: number }).code !== 11000) throw err

    const existing = await WebhookEvent.findOne({ provider, providerEventId }).lean<IWebhookEvent>()
    if (!existing) throw err // should not happen

    const conflicting = existing.payloadHash !== payloadHash
    if (conflicting) {
      await WebhookEvent.updateOne(
        { _id: existing._id },
        { $set: { status: "quarantined" as WebhookStatus } },
      )
    }
    return { event: existing as unknown as IWebhookEvent, duplicate: true, conflicting }
  }
}

/**
 * Atomically claim a pending/failed event for processing.
 * Returns null when the event cannot be claimed (already processing, completed, etc.).
 */
export async function claimForProcessing(eventId: string): Promise<IWebhookEvent | null> {
  return WebhookEvent.findOneAndUpdate(
    {
      _id: new mongoose.Types.ObjectId(eventId),
      status: { $in: ["pending", "failed"] as WebhookStatus[] },
      $or: [{ nextRetryAt: { $exists: false } }, { nextRetryAt: { $lte: new Date() } }],
    },
    { $set: { status: "processing" as WebhookStatus }, $inc: { attempts: 1 } },
    { new: true },
  )
}

/** Mark an event as successfully processed. */
export async function markCompleted(eventId: string): Promise<void> {
  await WebhookEvent.updateOne(
    { _id: new mongoose.Types.ObjectId(eventId) },
    { $set: { status: "completed" as WebhookStatus, processedAt: new Date(), lastError: undefined } },
  )
}

/**
 * Mark an event as failed and schedule a retry or promote to dead-letter.
 */
export async function markFailed(eventId: string, error: Error | string): Promise<void> {
  const event = await WebhookEvent.findById(eventId)
  if (!event) return

  const message = error instanceof Error ? error.message : String(error)

  if (event.attempts >= event.maxAttempts) {
    await WebhookEvent.updateOne(
      { _id: event._id },
      {
        $set: {
          status: "dead_letter" as WebhookStatus,
          lastError: message,
        },
      },
    )
    return
  }

  const delay = nextRetryDelay(event.attempts)
  await WebhookEvent.updateOne(
    { _id: event._id },
    {
      $set: {
        status: "failed" as WebhookStatus,
        lastError: message,
        nextRetryAt: new Date(Date.now() + delay),
      },
    },
  )
}

/**
 * Admin-only: queue a dead-letter event for re-processing.
 * Creates a replay record linked to the original; the original stays as-is.
 */
export async function replayEvent(
  eventId: string,
  adminUserId: string,
  reason: string,
): Promise<IWebhookEvent> {
  const original = await WebhookEvent.findById(eventId)
  if (!original) throw new Error(`WebhookEvent ${eventId} not found`)
  if (original.status !== "dead_letter" && original.status !== "quarantined") {
    throw new Error(`Only dead_letter or quarantined events can be replayed (status: ${original.status})`)
  }

  const replay = await WebhookEvent.create({
    provider: original.provider,
    // Use a synthetic event ID to avoid the unique constraint
    providerEventId: `replay-${uuid()}-${original.providerEventId}`,
    eventType: original.eventType,
    payloadHash: original.payloadHash,
    payload: original.payload,
    correlationId: uuid(),
    replayOf: original._id,
    replayReason: reason,
    replayedBy: new mongoose.Types.ObjectId(adminUserId),
    replayedAt: new Date(),
    receivedAt: new Date(),
    expiresAt: new Date(Date.now() + WEBHOOK_RETENTION_MS),
    // Reset attempts so the full retry budget is available
    attempts: 0,
    maxAttempts: original.maxAttempts,
  })

  return replay
}

/** Fetch events that are due for retry. Used by background workers / cron. */
export async function getPendingForRetry(limit = 50): Promise<IWebhookEvent[]> {
  return WebhookEvent.find({
    status: { $in: ["pending", "failed"] as WebhookStatus[] },
    $or: [{ nextRetryAt: { $exists: false } }, { nextRetryAt: { $lte: new Date() } }],
  })
    .sort({ nextRetryAt: 1 })
    .limit(limit)
    .lean<IWebhookEvent[]>()
}

export interface WebhookMetrics {
  pending: number
  processing: number
  completed: number
  failed: number
  dead_letter: number
  quarantined: number
}

export async function getWebhookMetrics(): Promise<WebhookMetrics> {
  const counts = await WebhookEvent.aggregate<{ _id: WebhookStatus; count: number }>([
    { $group: { _id: "$status", count: { $sum: 1 } } },
  ])
  const result: WebhookMetrics = {
    pending: 0,
    processing: 0,
    completed: 0,
    failed: 0,
    dead_letter: 0,
    quarantined: 0,
  }
  for (const { _id, count } of counts) {
    if (_id in result) result[_id as keyof WebhookMetrics] = count
  }
  return result
}
