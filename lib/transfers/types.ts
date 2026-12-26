export type TransferStatus =
  | "PENDING"
  | "PENDING_APPROVAL"
  | "APPROVED"
  | "EXECUTED"
  | "REJECTED"
  | "CANCELLED"
  | "EXPIRED"
  | "REVERSED"

export type TransferErrorCode =
  | "INVALID_UNITS"
  | "INVALID_REASON"
  | "INSUFFICIENT_AVAILABLE_UNITS"
  | "SELF_TRANSFER"
  | "INELIGIBLE_RECIPIENT"
  | "UNAUTHORIZED_ACTOR"
  | "POOL_NOT_FOUND"
  | "POOL_LOCKED"
  | "PAYOUT_SNAPSHOT_ACTIVE"
  | "EXPIRED_REQUEST"
  | "INVALID_STATE_TRANSITION"
  | "SELF_APPROVAL_FORBIDDEN"
  | "DUPLICATE_APPROVAL"
  | "CONCURRENCY_CONFLICT"
  | "POSITION_NOT_FOUND"
  | "REQUEST_NOT_FOUND"
  | "INVARIANT_VIOLATION"

export class TransferError extends Error {
  readonly code: TransferErrorCode

  constructor(code: TransferErrorCode, message: string) {
    super(message)
    this.name = "TransferError"
    this.code = code
  }
}

export interface PositionRecord {
  id: string
  poolId: string
  investorId: string
  units: number
  reservedUnits: number
  amountNgn: number
  ownershipBps: number
  status: "PENDING" | "CONFIRMED" | "FAILED"
  version: number
  lockedUntil?: Date
  createdAt: Date
  updatedAt: Date
}

export interface InvestorEligibility {
  userId: string
  role: "driver" | "investor" | "admin"
  kycStatus?: string
  isKycVerified?: boolean
  isSuspended?: boolean
  sanctionsCleared?: boolean
  acceptedPoolTerms?: boolean
}

export interface PoolTransferPolicy {
  poolId: string
  status: "OPEN" | "FUNDED" | "CLOSED"
  targetAmountNgn: number
  transfersEnabled: boolean
  lockupUntil?: Date
  activePayoutSnapshotAt?: Date
  payoutLockActive: boolean
  requireMakerChecker?: boolean
  restrictedThresholdUnits?: number
}

export interface TransferHistoryEvent {
  event: string
  actorId?: string
  at: Date
  reason?: string
}

export interface TransferAuditMetadata {
  createdBy: string
  approvedBy?: string
  rejectedBy?: string
  cancelledBy?: string
  reversedBy?: string
  reversalReason?: string
  sourceVersionAtReservation: number
}

export interface TransferRequestRecord {
  id: string
  sourcePositionId: string
  poolId: string
  fromUserId: string
  toUserId: string
  units: number
  reason: string
  status: TransferStatus
  restricted: boolean
  makerId: string
  checkerId?: string
  expiresAt: Date
  version: number
  executedAt?: Date
  reversedAt?: Date
  decisionReason?: string
  auditMetadata: TransferAuditMetadata
  history: TransferHistoryEvent[]
  createdAt: Date
  updatedAt: Date
}

export interface TransferHistoryRecord {
  id: string
  transferRequestId: string
  poolId: string
  sourcePositionId: string
  targetPositionId: string
  fromUserId: string
  toUserId: string
  units: number
  amountNgn: number
  ownershipBps: number
  type: "TRANSFER" | "REVERSAL"
  effectiveAt: Date
  snapshotCutoffAt?: Date
  actorId: string
  reason: string
  createdAt: Date
}

export type TransferDomainEventType =
  | "transfer.requested"
  | "transfer.approved"
  | "transfer.rejected"
  | "transfer.cancelled"
  | "transfer.expired"
  | "transfer.executed"
  | "transfer.reversed"

export type DomainEventTarget = "notifications" | "reporting" | "stellar_sync"

export interface TransferDomainEvent {
  eventId: string
  eventType: TransferDomainEventType
  occurredAt: Date
  poolId: string
  transferRequestId: string
  fromUserId: string
  toUserId: string
  units: number
  targets: DomainEventTarget[]
  payload: Record<string, unknown>
}

export type TransferEventEmitter = (event: TransferDomainEvent) => void | Promise<void>
