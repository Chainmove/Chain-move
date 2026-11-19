import crypto from "crypto"
import { NextResponse } from "next/server"

import dbConnect from "@/lib/dbConnect"
import { timingSafeEqualHex } from "@/lib/security/constant-time-compare"
import { confirmDriverPayment, createAndConfirmDriverTransferPayment } from "@/lib/services/driver-contracts.service"
import { getInvestorVirtualAccountByAccountNumber } from "@/lib/services/paystack-investor-dva.service"
import { getDriverVirtualAccountByAccountNumber } from "@/lib/services/paystack-dva.service"
import { processGatewayCharge } from "@/lib/services/paystack-processing.service"
import {
  claimForProcessing,
  ingestWebhook,
  markCompleted,
  markFailed,
} from "@/lib/services/webhook-inbox.service"

function resolvePaymentType(metadata: Record<string, unknown>) {
  const rawType = typeof metadata.paymentType === "string" ? metadata.paymentType.toLowerCase() : "wallet_funding"
  if (rawType === "down_payment") return "down_payment"
  if (rawType === "driver_repayment") return "driver_repayment"
  return "wallet_funding"
}

function resolveReceiverAccountNumber(charge: Record<string, any>) {
  const authorization = charge.authorization
  if (!authorization || typeof authorization !== "object") return null

  const accountNumber = authorization.receiver_bank_account_number
  return typeof accountNumber === "string" && accountNumber.trim() ? accountNumber.trim() : null
}

function isDedicatedVirtualAccountCharge(charge: Record<string, any>) {
  const authorization = charge.authorization
  if (!authorization || typeof authorization !== "object") return false
  return authorization.channel === "dedicated_nuban"
}

export async function POST(request: Request) {
  const secretKey = process.env.PAYSTACK_SECRET_KEY
  if (!secretKey) {
    return NextResponse.json({ message: "Server configuration error." }, { status: 500 })
  }

  const body = await request.text()
  const hash = crypto.createHmac("sha512", secretKey).update(body).digest("hex")
  const signature = request.headers.get("x-paystack-signature")

  if (!timingSafeEqualHex(signature, hash)) {
    return NextResponse.json({ message: "Invalid signature." }, { status: 401 })
  }

  let event: Record<string, unknown>
  try {
    event = JSON.parse(body)
  } catch {
    return NextResponse.json({ message: "Malformed JSON payload." }, { status: 400 })
  }

  const eventName = event.event as string
  const supportedEvents = [
    "charge.success",
    "charge.failed",
    "refund.processed",
    "transfer.reversed",
    "charge.dispute.create",
    "charge.dispute.resolve",
  ]

  if (!supportedEvents.includes(eventName)) {
    return NextResponse.json({ status: "ignored" }, { status: 200 })
  }

  await dbConnect()

  // ── Durable inbox: persist before any domain work ──────────────────────
  const providerEventId: string = event.data?.id ?? event.data?.reference ?? body.slice(0, 64)
  const { event: inboxEvent, duplicate, conflicting } = await ingestWebhook(
    "paystack",
    String(providerEventId),
    eventName,
    body,
    event as Record<string, unknown>,
  )

  if (conflicting) {
    console.error("PAYSTACK_WEBHOOK_CONFLICT", { providerEventId, correlationId: inboxEvent.correlationId })
    return NextResponse.json({ status: "quarantined" }, { status: 200 })
  }
  if (duplicate && inboxEvent.status === "completed") {
    return NextResponse.json({ status: "duplicate", alreadyProcessed: true }, { status: 200 })
  }

  const inboxId = String(inboxEvent._id)
  const claimed = await claimForProcessing(inboxId)
  if (!claimed) {
    // Another worker is handling this event right now
    return NextResponse.json({ status: "accepted" }, { status: 200 })
  }

  try {

    // --- Durable webhook inbox: persist before processing (issue #89) ---
    const charge = (event.data ?? {}) as Record<string, unknown>
    const providerEventId =
      typeof (charge as any).reference === "string"
        ? (charge as any).reference
        : `${eventName}:${Date.now()}`
    const payloadHash = hashPayload(body)
    const correlationId = crypto.randomUUID()

    let inboxEvent = await WebhookInboxEvent.findOne({
      provider: "paystack",
      providerEventId,
      payloadHash,
    })

    if (inboxEvent && inboxEvent.status === "completed") {
      // Exact duplicate of an already-processed delivery — safe to ack
      return NextResponse.json({ status: "already_processed", correlationId: inboxEvent.correlationId }, { status: 200 })
    }

    if (!inboxEvent) {
      // Check for conflicting payload (same reference, different hash)
      const conflict = await WebhookInboxEvent.findOne({
        provider: "paystack",
        providerEventId,
        payloadHash: { $ne: payloadHash },
      })
      if (conflict) {
        // Quarantine: move conflict to dead_letter and continue to store new event for inspection
        await WebhookInboxEvent.updateOne(
          { _id: conflict._id },
          { $set: { status: "dead_letter", lastError: "Conflicting payload received for the same reference." } },
        )
      }

      inboxEvent = await WebhookInboxEvent.create({
        provider: "paystack",
        providerEventId,
        eventType: eventName,
        payloadHash,
        rawPayload: event,
        status: "processing",
        correlationId,
        receivedAt: new Date(),
      })
    } else {
      // Retry of a previously failed event
      inboxEvent.status = "processing"
      inboxEvent.attempts += 1
      await inboxEvent.save()
    }
    // --- End inbox persist ---

    const charge = (event.data ?? {}) as Record<string, any>
    const reference = charge.reference as string
    if (!reference) {
      return NextResponse.json({ message: "Missing transaction reference." }, { status: 400 })
    }

    const domainResult = await processDomain(event, charge, reference)
    await markCompleted(inboxId)
    return NextResponse.json({ status: "success", ...domainResult }, { status: 200 })
  } catch (error) {
    console.error("PAYSTACK_WEBHOOK_ERROR", { error, correlationId: inboxEvent.correlationId })
    await markFailed(inboxId, error instanceof Error ? error : new Error(String(error)))
    return NextResponse.json({ message: "Error processing webhook." }, { status: 500 })
  }
}

async function processDomain(
  event: Record<string, unknown>,
  charge: Record<string, unknown>,
  reference: string,
): Promise<Record<string, unknown>> {
  if (isDedicatedVirtualAccountCharge(charge)) {
    const amountNgn = Number(charge.amount) / 100
    const email = (charge as { customer?: { email?: string } }).customer?.email
    const receiverAccountNumber = resolveReceiverAccountNumber(charge)
    if (!receiverAccountNumber) throw new Error("Missing dedicated account number on webhook payload.")
    if (!Number.isFinite(amountNgn) || amountNgn <= 0) throw new Error("Invalid payment amount.")

    const authorization = (charge.authorization as Record<string, unknown>) || {}
    const virtualAccount = await getDriverVirtualAccountByAccountNumber(receiverAccountNumber)
    if (virtualAccount) {
      const result = await createAndConfirmDriverTransferPayment({
        contractId: virtualAccount.contractId,
        driverUserId: virtualAccount.driverUserId,
        amountNgn,
        payerEmail: email,
        paystackRef: reference,
        channel: typeof authorization.channel === "string" ? authorization.channel : null,
        metadata: {
          ...((charge.metadata as object) || {}),
          source: "driver_repayment_dedicated_account",
          receiverBankAccountNumber: receiverAccountNumber,
          receiverBank: authorization.receiver_bank || null,
          senderBank: authorization.sender_bank || null,
          senderBankAccountNumber: authorization.sender_bank_account_number || null,
          senderName: authorization.sender_name || null,
        },
      })
      return { type: "driver_repayment", alreadyProcessed: result.alreadyProcessed }
    }

    const investorVirtualAccount = await getInvestorVirtualAccountByAccountNumber(receiverAccountNumber)
    if (!investorVirtualAccount) return { status: "ignored", reason: "No matching dedicated virtual account." }

    const result = await processGatewayCharge({
      reference,
      paymentType: "wallet_funding",
      amountNgn,
      metadata: {
        ...((charge.metadata as object) || {}),
        paymentType: "wallet_funding",
        userId: investorVirtualAccount.investorUserId,
        source: "investor_wallet_dedicated_account",
        investorVirtualAccountId: investorVirtualAccount.id,
        receiverBankAccountNumber: receiverAccountNumber,
        receiverBank: authorization.receiver_bank || null,
        senderBank: authorization.sender_bank || null,
        senderBankAccountNumber: authorization.sender_bank_account_number || null,
        senderName: authorization.sender_name || null,
      },
      email,
      fallbackUserId: investorVirtualAccount.investorUserId,
      channel: typeof authorization.channel === "string" ? authorization.channel : null,
      processedVia: "webhook",
    })
    return { type: result.type, alreadyProcessed: result.alreadyProcessed }
  }

  const metadata = (charge.metadata as Record<string, unknown>) || {}
  const paymentType = resolvePaymentType(metadata)
  const amountNgn = Number(charge.amount) / 100
  const email = (charge as { customer?: { email?: string } }).customer?.email
  if (!Number.isFinite(amountNgn) || amountNgn <= 0) throw new Error("Invalid payment amount.")

  if (paymentType === "driver_repayment") {
    await confirmDriverPayment(reference, {
      verifiedAmountNgn: amountNgn,
      channel: typeof charge.channel === "string" ? charge.channel : null,
      metadata,
    })
    return { type: "driver_repayment" }
  }

  const result = await processGatewayCharge({
    reference,
    paymentType: paymentType === "down_payment" ? "down_payment" : "wallet_funding",
    amountNgn,
    metadata,
    email,
    channel: typeof charge.channel === "string" ? charge.channel : null,
    processedVia: "webhook",
  })
  return { type: result.type, alreadyProcessed: result.alreadyProcessed }
}
