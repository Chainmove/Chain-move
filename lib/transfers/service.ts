import crypto from "node:crypto"
import type { SnapshotEntry } from "@/lib/payouts/types"
import { buildOwnershipSnapshotAt, verifyPoolOwnershipInvariant } from "./snapshot"
import { isValidTransferTransition, RESERVATION_ACTIVE_STATES } from "./state-machine"
import type { TransferStore } from "./store"
import {
  type DomainEventTarget,
  TransferError,
  type TransferDomainEvent,
  type TransferDomainEventType,
  type TransferEventEmitter,
  type TransferHistoryRecord,
  type TransferRequestRecord,
} from "./types"
import {
  isRestrictedTransfer,
  validatePoolTransferPolicy,
  validateRecipientEligibility,
  validateSenderOwnership,
  validateTransferReason,
  validateTransferUnits,
} from "./validation"

const DEFAULT_TRANSFER_TTL_MS = 24 * 60 * 60 * 1000
const ALL_EVENT_TARGETS: DomainEventTarget[] = ["notifications", "reporting", "stellar_sync"]

export interface CreateTransferInput {
  sourcePositionId: string
  toUserId: string
  units: number
  reason: string
  actorId: string
  isAdmin?: boolean
  expiresInMs?: number
  autoExecute?: boolean
  now?: Date
}

export class PositionTransferService {
  private readonly emitters: TransferEventEmitter[] = []

  constructor(private readonly store: TransferStore) {}

  onDomainEvent(emitter: TransferEventEmitter): () => void {
    this.emitters.push(emitter)
    return () => {
      const idx = this.emitters.indexOf(emitter)
      if (idx >= 0) this.emitters.splice(idx, 1)
    }
  }

  private async emit(
    eventType: TransferDomainEventType,
    req: TransferRequestRecord,
    payload: Record<string, unknown>,
    now: Date,
  ): Promise<void> {
    const event: TransferDomainEvent = {
      eventId: crypto.randomUUID(),
      eventType,
      occurredAt: new Date(now),
      poolId: req.poolId,
      transferRequestId: req.id,
      fromUserId: req.fromUserId,
      toUserId: req.toUserId,
      units: req.units,
      targets: ALL_EVENT_TARGETS,
      payload,
    }
    for (const emitter of this.emitters) {
      await emitter(event)
    }
  }

  private async expireIfPastDeadline(req: TransferRequestRecord, now: Date): Promise<void> {
    if (!RESERVATION_ACTIVE_STATES.has(req.status)) return
    if (now.getTime() < req.expiresAt.getTime()) return

    try {
      const expired = await this.store.transitionRequest({
        requestId: req.id,
        expectedStatus: req.status,
        expectedVersion: req.version,
        releaseReservedUnits: req.units,
        update: {
          status: "EXPIRED",
          history: [...req.history, { event: "expired", at: new Date(now) }],
        },
        now,
      })
      await this.emit("transfer.expired", expired, { expiredAt: now.toISOString() }, now)
    } catch (err) {
      if (!(err instanceof TransferError && err.code === "CONCURRENCY_CONFLICT")) {
        throw err
      }
    }

    throw new TransferError("EXPIRED_REQUEST", "Transfer request has expired.")
  }

  async createTransferRequest(input: CreateTransferInput): Promise<TransferRequestRecord> {
    const now = input.now ?? new Date()
    validateTransferUnits(input.units)
    const reason = validateTransferReason(input.reason)

    const position = await this.store.getPosition(input.sourcePositionId)
    validateSenderOwnership(position, input.actorId, input.units, now, input.isAdmin)

    const policy = await this.store.getPoolPolicy(position.poolId)
    validatePoolTransferPolicy(policy, now)

    const recipient = await this.store.getInvestorEligibility(input.toUserId)
    validateRecipientEligibility(recipient, position.investorId)

    const restricted = isRestrictedTransfer(input.units, policy)
    const ttlMs = input.expiresInMs ?? DEFAULT_TRANSFER_TTL_MS
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
      throw new TransferError("INVALID_STATE_TRANSITION", "Expiry duration must be positive.")
    }

    const initialStatus = restricted ? "PENDING_APPROVAL" : "PENDING"
    const created = await this.store.reserveAndCreateRequest({
      sourcePositionId: position.id,
      expectedSourceVersion: position.version,
      units: input.units,
      request: {
        sourcePositionId: position.id,
        poolId: position.poolId,
        fromUserId: position.investorId,
        toUserId: recipient.userId,
        units: input.units,
        reason,
        status: initialStatus,
        restricted,
        makerId: input.actorId,
        expiresAt: new Date(now.getTime() + ttlMs),
        auditMetadata: {
          createdBy: input.actorId,
          sourceVersionAtReservation: position.version,
        },
        history: [
          {
            event: "requested",
            actorId: input.actorId,
            at: new Date(now),
            reason,
          },
        ],
      },
      now,
    })

    await this.emit(
      "transfer.requested",
      created,
      { restricted, status: created.status, expiresAt: created.expiresAt.toISOString() },
      now,
    )

    if (!restricted && input.autoExecute) {
      const executed = await this.executeTransferRequest({
        requestId: created.id,
        actorId: input.actorId,
        now,
      })
      return executed.request
    }

    return created
  }

  async approveTransferRequest(params: {
    requestId: string
    checkerId: string
    reason?: string
    now?: Date
  }): Promise<TransferRequestRecord> {
    const now = params.now ?? new Date()
    const req = await this.store.getTransferRequest(params.requestId)
    if (!req) {
      throw new TransferError("REQUEST_NOT_FOUND", "Transfer request not found.")
    }

    await this.expireIfPastDeadline(req, now)

    if (req.status === "APPROVED" || req.status === "EXECUTED") {
      throw new TransferError(
        "DUPLICATE_APPROVAL",
        `Transfer request is already in ${req.status} state.`,
      )
    }

    if (!isValidTransferTransition(req.status, "APPROVED")) {
      throw new TransferError(
        "INVALID_STATE_TRANSITION",
        `Cannot approve transfer request in ${req.status} state.`,
      )
    }

    if (params.checkerId === req.makerId) {
      throw new TransferError(
        "SELF_APPROVAL_FORBIDDEN",
        "Maker-checker policy forbids approving your own transfer request.",
      )
    }

    const policy = await this.store.getPoolPolicy(req.poolId)
    validatePoolTransferPolicy(policy, now)

    const recipient = await this.store.getInvestorEligibility(req.toUserId)
    validateRecipientEligibility(recipient, req.fromUserId)

    const approved = await this.store.transitionRequest({
      requestId: req.id,
      expectedStatus: req.status,
      expectedVersion: req.version,
      update: {
        status: "APPROVED",
        checkerId: params.checkerId,
        decisionReason: params.reason?.trim() || undefined,
        auditMetadata: {
          ...req.auditMetadata,
          approvedBy: params.checkerId,
        },
        history: [
          ...req.history,
          {
            event: "approved",
            actorId: params.checkerId,
            at: new Date(now),
            reason: params.reason?.trim() || undefined,
          },
        ],
      },
      now,
    })

    await this.emit("transfer.approved", approved, { checkerId: params.checkerId }, now)
    return approved
  }

  async rejectTransferRequest(params: {
    requestId: string
    checkerId: string
    reason: string
    now?: Date
  }): Promise<TransferRequestRecord> {
    const now = params.now ?? new Date()
    const reason = validateTransferReason(params.reason)
    const req = await this.store.getTransferRequest(params.requestId)
    if (!req) {
      throw new TransferError("REQUEST_NOT_FOUND", "Transfer request not found.")
    }

    await this.expireIfPastDeadline(req, now)

    if (!isValidTransferTransition(req.status, "REJECTED")) {
      throw new TransferError(
        "INVALID_STATE_TRANSITION",
        `Cannot reject transfer request in ${req.status} state.`,
      )
    }

    if (params.checkerId === req.makerId) {
      throw new TransferError(
        "SELF_APPROVAL_FORBIDDEN",
        "Maker-checker policy forbids rejecting your own transfer request.",
      )
    }

    const rejected = await this.store.transitionRequest({
      requestId: req.id,
      expectedStatus: req.status,
      expectedVersion: req.version,
      releaseReservedUnits: req.units,
      update: {
        status: "REJECTED",
        checkerId: params.checkerId,
        decisionReason: reason,
        auditMetadata: {
          ...req.auditMetadata,
          rejectedBy: params.checkerId,
        },
        history: [
          ...req.history,
          { event: "rejected", actorId: params.checkerId, at: new Date(now), reason },
        ],
      },
      now,
    })

    await this.emit("transfer.rejected", rejected, { checkerId: params.checkerId, reason }, now)
    return rejected
  }

  async cancelTransferRequest(params: {
    requestId: string
    actorId: string
    reason: string
    isAdmin?: boolean
    now?: Date
  }): Promise<TransferRequestRecord> {
    const now = params.now ?? new Date()
    const reason = validateTransferReason(params.reason)
    const req = await this.store.getTransferRequest(params.requestId)
    if (!req) {
      throw new TransferError("REQUEST_NOT_FOUND", "Transfer request not found.")
    }

    if (!params.isAdmin && params.actorId !== req.makerId && params.actorId !== req.fromUserId) {
      throw new TransferError(
        "UNAUTHORIZED_ACTOR",
        "Only the maker, source investor, or an admin can cancel this transfer request.",
      )
    }

    await this.expireIfPastDeadline(req, now)

    if (!isValidTransferTransition(req.status, "CANCELLED")) {
      throw new TransferError(
        "INVALID_STATE_TRANSITION",
        `Cannot cancel transfer request in ${req.status} state.`,
      )
    }

    const cancelled = await this.store.transitionRequest({
      requestId: req.id,
      expectedStatus: req.status,
      expectedVersion: req.version,
      releaseReservedUnits: req.units,
      update: {
        status: "CANCELLED",
        decisionReason: reason,
        auditMetadata: {
          ...req.auditMetadata,
          cancelledBy: params.actorId,
        },
        history: [
          ...req.history,
          { event: "cancelled", actorId: params.actorId, at: new Date(now), reason },
        ],
      },
      now,
    })

    await this.emit("transfer.cancelled", cancelled, { actorId: params.actorId, reason }, now)
    return cancelled
  }

  async executeTransferRequest(params: {
    requestId: string
    actorId: string
    now?: Date
  }): Promise<{ request: TransferRequestRecord; historyRecord: TransferHistoryRecord }> {
    const now = params.now ?? new Date()
    const req = await this.store.getTransferRequest(params.requestId)
    if (!req) {
      throw new TransferError("REQUEST_NOT_FOUND", "Transfer request not found.")
    }

    await this.expireIfPastDeadline(req, now)

    if (req.restricted && req.status !== "APPROVED") {
      throw new TransferError(
        "INVALID_STATE_TRANSITION",
        `Restricted transfer must be APPROVED before execution (current: ${req.status}).`,
      )
    }

    if (!isValidTransferTransition(req.status, "EXECUTED")) {
      throw new TransferError(
        "INVALID_STATE_TRANSITION",
        `Cannot execute transfer request in ${req.status} state.`,
      )
    }

    const policy = await this.store.getPoolPolicy(req.poolId)
    validatePoolTransferPolicy(policy, now)

    const recipient = await this.store.getInvestorEligibility(req.toUserId)
    validateRecipientEligibility(recipient, req.fromUserId)

    const beforePositions = await this.store.listPoolPositions(req.poolId)
    const expectedTotalUnits = beforePositions
      .filter((p) => p.status === "CONFIRMED")
      .reduce((sum, p) => sum + p.units, 0)

    const result = await this.store.executeTransferAtomically({
      requestId: req.id,
      expectedStatus: req.status,
      expectedVersion: req.version,
      actorId: params.actorId,
      now,
    })

    const afterPositions = await this.store.listPoolPositions(req.poolId)
    verifyPoolOwnershipInvariant(afterPositions, expectedTotalUnits)

    await this.emit(
      "transfer.executed",
      result.request,
      {
        historyId: result.historyRecord.id,
        sourcePositionId: result.sourcePosition.id,
        targetPositionId: result.targetPosition.id,
        amountNgn: result.historyRecord.amountNgn,
        ownershipBps: result.historyRecord.ownershipBps,
        executedAt: now.toISOString(),
      },
      now,
    )

    return {
      request: result.request,
      historyRecord: result.historyRecord,
    }
  }

  async reverseExecutedTransfer(params: {
    requestId: string
    actorId: string
    reason: string
    now?: Date
  }): Promise<{ request: TransferRequestRecord; historyRecord: TransferHistoryRecord }> {
    const now = params.now ?? new Date()
    const reason = validateTransferReason(params.reason)
    const req = await this.store.getTransferRequest(params.requestId)
    if (!req) {
      throw new TransferError("REQUEST_NOT_FOUND", "Transfer request not found.")
    }

    if (!isValidTransferTransition(req.status, "REVERSED")) {
      throw new TransferError(
        "INVALID_STATE_TRANSITION",
        `Cannot reverse transfer request in ${req.status} state.`,
      )
    }

    const policy = await this.store.getPoolPolicy(req.poolId)
    if (!policy) {
      throw new TransferError("POOL_NOT_FOUND", "Pool transfer policy not found.")
    }
    if (
      policy.payoutLockActive ||
      (policy.activePayoutSnapshotAt &&
        req.executedAt &&
        policy.activePayoutSnapshotAt.getTime() >= req.executedAt.getTime())
    ) {
      throw new TransferError(
        "PAYOUT_SNAPSHOT_ACTIVE",
        "Cannot reverse transfer after a payout snapshot has locked post-transfer ownership.",
      )
    }

    const beforePositions = await this.store.listPoolPositions(req.poolId)
    const expectedTotalUnits = beforePositions
      .filter((p) => p.status === "CONFIRMED")
      .reduce((sum, p) => sum + p.units, 0)

    const result = await this.store.reverseTransferAtomically({
      requestId: req.id,
      expectedVersion: req.version,
      actorId: params.actorId,
      reason,
      now,
    })

    const afterPositions = await this.store.listPoolPositions(req.poolId)
    verifyPoolOwnershipInvariant(afterPositions, expectedTotalUnits)

    await this.emit(
      "transfer.reversed",
      result.request,
      {
        historyId: result.historyRecord.id,
        actorId: params.actorId,
        reason,
        reversedAt: now.toISOString(),
      },
      now,
    )

    return result
  }

  async expirePendingRequests(now: Date = new Date()): Promise<number> {
    const candidates = await this.store.listExpiredPendingRequests(now)
    let expiredCount = 0

    for (const req of candidates) {
      try {
        const expired = await this.store.transitionRequest({
          requestId: req.id,
          expectedStatus: req.status,
          expectedVersion: req.version,
          releaseReservedUnits: req.units,
          update: {
            status: "EXPIRED",
            history: [...req.history, { event: "expired", at: new Date(now) }],
          },
          now,
        })
        await this.emit("transfer.expired", expired, { expiredAt: now.toISOString() }, now)
        expiredCount += 1
      } catch (err) {
        if (!(err instanceof TransferError && err.code === "CONCURRENCY_CONFLICT")) {
          throw err
        }
      }
    }

    return expiredCount
  }

  async getPoolOwnershipSnapshotAt(poolId: string, asOfDate: Date): Promise<SnapshotEntry[]> {
    const [positions, history] = await Promise.all([
      this.store.listPoolPositions(poolId),
      this.store.listPoolHistory(poolId),
    ])
    return buildOwnershipSnapshotAt(positions, history, asOfDate)
  }
}
