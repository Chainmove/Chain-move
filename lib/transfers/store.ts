import crypto from "node:crypto"
import {
  type InvestorEligibility,
  type PoolTransferPolicy,
  type PositionRecord,
  TransferError,
  type TransferHistoryRecord,
  type TransferRequestRecord,
  type TransferStatus,
} from "./types"

export interface TransferStore {
  getPosition(positionId: string): Promise<PositionRecord | null>
  listPoolPositions(poolId: string): Promise<PositionRecord[]>
  getPoolPolicy(poolId: string): Promise<PoolTransferPolicy | null>
  getInvestorEligibility(userId: string): Promise<InvestorEligibility | null>
  getTransferRequest(requestId: string): Promise<TransferRequestRecord | null>
  listExpiredPendingRequests(now: Date): Promise<TransferRequestRecord[]>
  listPoolHistory(poolId: string): Promise<TransferHistoryRecord[]>

  /**
   * Atomically reserves `units` on `sourcePositionId` (verifying `expectedVersion`
   * and `units - reservedUnits >= units`) and persists the new transfer request.
   */
  reserveAndCreateRequest(params: {
    sourcePositionId: string
    expectedSourceVersion: number
    units: number
    request: Omit<TransferRequestRecord, "id" | "version" | "createdAt" | "updatedAt">
    now: Date
  }): Promise<TransferRequestRecord>

  /**
   * Atomically transitions a transfer request using optimistic concurrency
   * (`expectedStatus` + `expectedVersion`). Optionally releases reserved units
   * on the source position (for reject/cancel/expire).
   */
  transitionRequest(params: {
    requestId: string
    expectedStatus: TransferStatus
    expectedVersion: number
    releaseReservedUnits?: number
    update: Partial<TransferRequestRecord>
    now: Date
  }): Promise<TransferRequestRecord>

  /**
   * Atomically executes an approved/pending transfer:
   * - Decrements source position units & reservedUnits
   * - Credits or creates target position for recipient
   * - Appends immutable TransferHistoryRecord (type: "TRANSFER")
   * - Marks request as EXECUTED
   */
  executeTransferAtomically(params: {
    requestId: string
    expectedStatus: TransferStatus
    expectedVersion: number
    actorId: string
    now: Date
  }): Promise<{
    request: TransferRequestRecord
    historyRecord: TransferHistoryRecord
    sourcePosition: PositionRecord
    targetPosition: PositionRecord
  }>

  /**
   * Atomically reverses an executed transfer:
   * - Decrements recipient position units
   * - Restores sender position units
   * - Appends immutable TransferHistoryRecord (type: "REVERSAL")
   * - Marks request as REVERSED
   */
  reverseTransferAtomically(params: {
    requestId: string
    expectedVersion: number
    actorId: string
    reason: string
    now: Date
  }): Promise<{
    request: TransferRequestRecord
    historyRecord: TransferHistoryRecord
  }>
}

function clonePosition(p: PositionRecord): PositionRecord {
  return {
    ...p,
    lockedUntil: p.lockedUntil ? new Date(p.lockedUntil) : undefined,
    createdAt: new Date(p.createdAt),
    updatedAt: new Date(p.updatedAt),
  }
}

function cloneRequest(r: TransferRequestRecord): TransferRequestRecord {
  return {
    ...r,
    expiresAt: new Date(r.expiresAt),
    executedAt: r.executedAt ? new Date(r.executedAt) : undefined,
    reversedAt: r.reversedAt ? new Date(r.reversedAt) : undefined,
    auditMetadata: { ...r.auditMetadata },
    history: r.history.map((h) => ({ ...h, at: new Date(h.at) })),
    createdAt: new Date(r.createdAt),
    updatedAt: new Date(r.updatedAt),
  }
}

export class InMemoryTransferStore implements TransferStore {
  private positions = new Map<string, PositionRecord>()
  private policies = new Map<string, PoolTransferPolicy>()
  private investors = new Map<string, InvestorEligibility>()
  private requests = new Map<string, TransferRequestRecord>()
  private history: TransferHistoryRecord[] = []

  seedPosition(position: PositionRecord): void {
    this.positions.set(position.id, clonePosition(position))
  }

  seedPolicy(policy: PoolTransferPolicy): void {
    this.policies.set(policy.poolId, { ...policy })
  }

  seedInvestor(investor: InvestorEligibility): void {
    this.investors.set(investor.userId, { ...investor })
  }

  async getPosition(positionId: string): Promise<PositionRecord | null> {
    const p = this.positions.get(positionId)
    return p ? clonePosition(p) : null
  }

  async listPoolPositions(poolId: string): Promise<PositionRecord[]> {
    return Array.from(this.positions.values())
      .filter((p) => p.poolId === poolId)
      .map(clonePosition)
  }

  async getPoolPolicy(poolId: string): Promise<PoolTransferPolicy | null> {
    const policy = this.policies.get(poolId)
    return policy ? { ...policy } : null
  }

  async getInvestorEligibility(userId: string): Promise<InvestorEligibility | null> {
    const inv = this.investors.get(userId)
    return inv ? { ...inv } : null
  }

  async getTransferRequest(requestId: string): Promise<TransferRequestRecord | null> {
    const req = this.requests.get(requestId)
    return req ? cloneRequest(req) : null
  }

  async listExpiredPendingRequests(now: Date): Promise<TransferRequestRecord[]> {
    const nowMs = now.getTime()
    return Array.from(this.requests.values())
      .filter(
        (r) =>
          (r.status === "PENDING" || r.status === "PENDING_APPROVAL" || r.status === "APPROVED") &&
          r.expiresAt.getTime() <= nowMs,
      )
      .map(cloneRequest)
  }

  async listPoolHistory(poolId: string): Promise<TransferHistoryRecord[]> {
    return this.history
      .filter((h) => h.poolId === poolId)
      .map((h) => ({ ...h, effectiveAt: new Date(h.effectiveAt), createdAt: new Date(h.createdAt) }))
  }

  async reserveAndCreateRequest(params: {
    sourcePositionId: string
    expectedSourceVersion: number
    units: number
    request: Omit<TransferRequestRecord, "id" | "version" | "createdAt" | "updatedAt">
    now: Date
  }): Promise<TransferRequestRecord> {
    const pos = this.positions.get(params.sourcePositionId)
    if (!pos) {
      throw new TransferError("POSITION_NOT_FOUND", "Source position does not exist.")
    }
    if (pos.version !== params.expectedSourceVersion) {
      throw new TransferError(
        "CONCURRENCY_CONFLICT",
        "Source position was modified concurrently; retry transfer request.",
      )
    }
    const available = pos.units - pos.reservedUnits
    if (available < params.units) {
      throw new TransferError(
        "INSUFFICIENT_AVAILABLE_UNITS",
        `Insufficient available units: requested ${params.units}, available ${available}.`,
      )
    }

    pos.reservedUnits += params.units
    pos.version += 1
    pos.updatedAt = new Date(params.now)

    const id = crypto.randomUUID()
    const record: TransferRequestRecord = {
      ...params.request,
      id,
      version: 0,
      createdAt: new Date(params.now),
      updatedAt: new Date(params.now),
    }
    this.requests.set(id, cloneRequest(record))
    return cloneRequest(record)
  }

  async transitionRequest(params: {
    requestId: string
    expectedStatus: TransferStatus
    expectedVersion: number
    releaseReservedUnits?: number
    update: Partial<TransferRequestRecord>
    now: Date
  }): Promise<TransferRequestRecord> {
    const req = this.requests.get(params.requestId)
    if (!req) {
      throw new TransferError("REQUEST_NOT_FOUND", "Transfer request not found.")
    }
    if (req.status !== params.expectedStatus || req.version !== params.expectedVersion) {
      throw new TransferError(
        "CONCURRENCY_CONFLICT",
        `Transfer request state/version changed concurrently (expected ${params.expectedStatus}@v${params.expectedVersion}, found ${req.status}@v${req.version}).`,
      )
    }

    if (params.releaseReservedUnits && params.releaseReservedUnits > 0) {
      const pos = this.positions.get(req.sourcePositionId)
      if (pos) {
        pos.reservedUnits = Math.max(0, pos.reservedUnits - params.releaseReservedUnits)
        pos.version += 1
        pos.updatedAt = new Date(params.now)
      }
    }

    const updated: TransferRequestRecord = {
      ...req,
      ...params.update,
      version: req.version + 1,
      updatedAt: new Date(params.now),
    }
    this.requests.set(req.id, cloneRequest(updated))
    return cloneRequest(updated)
  }

  async executeTransferAtomically(params: {
    requestId: string
    expectedStatus: TransferStatus
    expectedVersion: number
    actorId: string
    now: Date
  }): Promise<{
    request: TransferRequestRecord
    historyRecord: TransferHistoryRecord
    sourcePosition: PositionRecord
    targetPosition: PositionRecord
  }> {
    const req = this.requests.get(params.requestId)
    if (!req) {
      throw new TransferError("REQUEST_NOT_FOUND", "Transfer request not found.")
    }
    if (req.status !== params.expectedStatus || req.version !== params.expectedVersion) {
      throw new TransferError("CONCURRENCY_CONFLICT", "Transfer request was modified concurrently.")
    }

    const source = this.positions.get(req.sourcePositionId)
    if (!source) {
      throw new TransferError("POSITION_NOT_FOUND", "Source position not found.")
    }
    if (source.units < req.units || source.reservedUnits < req.units) {
      throw new TransferError(
        "INSUFFICIENT_AVAILABLE_UNITS",
        "Source position lacks reserved units for execution.",
      )
    }

    const transferredAmountNgn =
      req.units === source.units
        ? source.amountNgn
        : Math.floor((source.amountNgn * req.units) / source.units)
    const transferredBps =
      req.units === source.units
        ? source.ownershipBps
        : Math.floor((source.ownershipBps * req.units) / source.units)

    source.units -= req.units
    source.reservedUnits -= req.units
    source.amountNgn -= transferredAmountNgn
    source.ownershipBps -= transferredBps
    source.version += 1
    source.updatedAt = new Date(params.now)

    // Find or create recipient position in same pool
    let target = Array.from(this.positions.values()).find(
      (p) => p.poolId === req.poolId && p.investorId === req.toUserId && p.status === "CONFIRMED",
    )
    if (target) {
      target.units += req.units
      target.amountNgn += transferredAmountNgn
      target.ownershipBps += transferredBps
      target.version += 1
      target.updatedAt = new Date(params.now)
    } else {
      target = {
        id: crypto.randomUUID(),
        poolId: req.poolId,
        investorId: req.toUserId,
        units: req.units,
        reservedUnits: 0,
        amountNgn: transferredAmountNgn,
        ownershipBps: transferredBps,
        status: "CONFIRMED",
        version: 0,
        createdAt: new Date(params.now),
        updatedAt: new Date(params.now),
      }
      this.positions.set(target.id, target)
    }

    const policy = this.policies.get(req.poolId)
    const historyRecord: TransferHistoryRecord = {
      id: crypto.randomUUID(),
      transferRequestId: req.id,
      poolId: req.poolId,
      sourcePositionId: source.id,
      targetPositionId: target.id,
      fromUserId: req.fromUserId,
      toUserId: req.toUserId,
      units: req.units,
      amountNgn: transferredAmountNgn,
      ownershipBps: transferredBps,
      type: "TRANSFER",
      effectiveAt: new Date(params.now),
      snapshotCutoffAt: policy?.activePayoutSnapshotAt,
      actorId: params.actorId,
      reason: req.reason,
      createdAt: new Date(params.now),
    }
    this.history.push(historyRecord)

    req.status = "EXECUTED"
    req.executedAt = new Date(params.now)
    req.version += 1
    req.updatedAt = new Date(params.now)
    req.history.push({
      event: "executed",
      actorId: params.actorId,
      at: new Date(params.now),
    })

    return {
      request: cloneRequest(req),
      historyRecord: { ...historyRecord },
      sourcePosition: clonePosition(source),
      targetPosition: clonePosition(target),
    }
  }

  async reverseTransferAtomically(params: {
    requestId: string
    expectedVersion: number
    actorId: string
    reason: string
    now: Date
  }): Promise<{
    request: TransferRequestRecord
    historyRecord: TransferHistoryRecord
  }> {
    const req = this.requests.get(params.requestId)
    if (!req) {
      throw new TransferError("REQUEST_NOT_FOUND", "Transfer request not found.")
    }
    if (req.status !== "EXECUTED" || req.version !== params.expectedVersion) {
      throw new TransferError("CONCURRENCY_CONFLICT", "Transfer request cannot be reversed in its current state.")
    }

    const originalHistory = this.history.find(
      (h) => h.transferRequestId === req.id && h.type === "TRANSFER",
    )
    if (!originalHistory) {
      throw new TransferError("INVARIANT_VIOLATION", "Missing original transfer history record.")
    }

    const source = this.positions.get(originalHistory.sourcePositionId)
    const target = this.positions.get(originalHistory.targetPositionId)
    if (!source || !target) {
      throw new TransferError("POSITION_NOT_FOUND", "Source or target position missing for reversal.")
    }

    const targetAvailable = target.units - target.reservedUnits
    if (targetAvailable < originalHistory.units) {
      throw new TransferError(
        "INSUFFICIENT_AVAILABLE_UNITS",
        "Recipient no longer holds sufficient unreserved units to reverse transfer.",
      )
    }

    target.units -= originalHistory.units
    target.amountNgn -= originalHistory.amountNgn
    target.ownershipBps -= originalHistory.ownershipBps
    target.version += 1
    target.updatedAt = new Date(params.now)

    source.units += originalHistory.units
    source.amountNgn += originalHistory.amountNgn
    source.ownershipBps += originalHistory.ownershipBps
    source.version += 1
    source.updatedAt = new Date(params.now)

    const historyRecord: TransferHistoryRecord = {
      id: crypto.randomUUID(),
      transferRequestId: req.id,
      poolId: req.poolId,
      sourcePositionId: source.id,
      targetPositionId: target.id,
      fromUserId: req.fromUserId,
      toUserId: req.toUserId,
      units: originalHistory.units,
      amountNgn: originalHistory.amountNgn,
      ownershipBps: originalHistory.ownershipBps,
      type: "REVERSAL",
      effectiveAt: new Date(params.now),
      actorId: params.actorId,
      reason: params.reason,
      createdAt: new Date(params.now),
    }
    this.history.push(historyRecord)

    req.status = "REVERSED"
    req.reversedAt = new Date(params.now)
    req.version += 1
    req.updatedAt = new Date(params.now)
    req.auditMetadata.reversedBy = params.actorId
    req.auditMetadata.reversalReason = params.reason
    req.history.push({
      event: "reversed",
      actorId: params.actorId,
      at: new Date(params.now),
      reason: params.reason,
    })

    return {
      request: cloneRequest(req),
      historyRecord: { ...historyRecord },
    }
  }
}
