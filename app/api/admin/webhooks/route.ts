import { NextResponse } from "next/server"

import dbConnect from "@/lib/dbConnect"
import { getAuthenticatedUser } from "@/lib/auth/current-user"
import {
  getWebhookMetrics,
  getPendingForRetry,
  replayEvent,
} from "@/lib/services/webhook-inbox.service"
import WebhookEvent from "@/models/WebhookEvent"

/** GET /api/admin/webhooks — list dead-letter events and metrics */
export async function GET(request: Request) {
  const { user } = await getAuthenticatedUser(request)
  if (!user) return NextResponse.json({ message: "Unauthorized" }, { status: 401 })
  if (user.role !== "admin") return NextResponse.json({ message: "Forbidden" }, { status: 403 })

  await dbConnect()
  const { searchParams } = new URL(request.url)
  const status = searchParams.get("status") ?? "dead_letter"
  const limit = Math.min(Number(searchParams.get("limit") ?? "50"), 200)

  const [events, metrics] = await Promise.all([
    WebhookEvent.find({ status })
      .sort({ createdAt: -1 })
      .limit(limit)
      .select("-payload")
      .lean(),
    getWebhookMetrics(),
  ])

  return NextResponse.json({ events, metrics })
}

/** POST /api/admin/webhooks — replay a dead-letter event */
export async function POST(request: Request) {
  const { user } = await getAuthenticatedUser(request)
  if (!user) return NextResponse.json({ message: "Unauthorized" }, { status: 401 })
  if (user.role !== "admin") return NextResponse.json({ message: "Forbidden" }, { status: 403 })

  await dbConnect()
  const body = await request.json() as { eventId?: string; reason?: string }
  const { eventId, reason } = body
  if (!eventId) return NextResponse.json({ message: "eventId is required." }, { status: 400 })
  if (!reason) return NextResponse.json({ message: "reason is required for audit trail." }, { status: 400 })

  const replay = await replayEvent(eventId, String(user._id), reason)
  return NextResponse.json({ replay }, { status: 201 })
}
