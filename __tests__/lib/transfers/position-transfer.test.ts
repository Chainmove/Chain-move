import { describe, it, expect, beforeEach } from "vitest"
import DistributionService from "@/lib/payouts/service"
import {
  InMemoryTransferStore,
  PositionTransferService,
  TransferError,
  verifyPoolOwnershipInvariant,
  type TransferDomainEvent,
} from "@/lib/transfers"

describe("Controlled investor position transfers (#71)", () => {
  const POOL_ID = "pool-shuttle-1"
  const TOTAL_POOL_UNITS = 1_000_000
  const TOTAL_POOL_NGN = 4_600_000
  const T0 = new Date("2026-01-01T10:00:00Z")

  let store: InMemoryTransferStore
  let service: PositionTransferService
  let events: TransferDomainEvent[]

  beforeEach(() => {
    store = new InMemoryTransferStore()
    service = new PositionTransferService(store)
    events = []
    service.onDomainEvent((e) => {
      events.push(e)
    })

    store.seedPolicy({
      poolId: POOL_ID,
      status: "FUNDED",
      targetAmountNgn: TOTAL_POOL_NGN,
      transfersEnabled: true,
      payoutLockActive: false,
      restrictedThresholdUnits: 500_000,
    })

    store.seedInvestor({
      userId: "inv-alice",
      role: "investor",
      kycStatus: "approved_stage2",
      isKycVerified: true,
      sanctionsCleared: true,
      acceptedPoolTerms: true,
    })
    store.seedInvestor({
      userId: "inv-bob",
      role: "investor",
      kycStatus: "approved_stage2",
      isKycVerified: true,
      sanctionsCleared: true,
      acceptedPoolTerms: true,
    })
    store.seedInvestor({
      userId: "inv-charlie",
      role: "investor",
      kycStatus: "approved_stage2",
      isKycVerified: true,
      sanctionsCleared: true,
      acceptedPoolTerms: true,
    })

    store.seedPosition({
      id: "pos-alice-1",
      poolId: POOL_ID,
      investorId: "inv-alice",
      units: 600_000,
      reservedUnits: 0,
      amountNgn: 2_760_000,
      ownershipBps: 6_000,
      status: "CONFIRMED",
      version: 0,
      createdAt: T0,
      updatedAt: T0,
    })

    store.seedPosition({
      id: "pos-charlie-1",
      poolId: POOL_ID,
      investorId: "inv-charlie",
      units: 400_000,
      reservedUnits: 0,
      amountNgn: 1_840_000,
      ownershipBps: 4_000,
      status: "CONFIRMED",
      version: 0,
      createdAt: T0,
      updatedAt: T0,
    })
  })

  it("executes a partial transfer atomically and preserves pool-wide unit totals", async () => {
    const t1 = new Date("2026-01-02T10:00:00Z")
    const req = await service.createTransferRequest({
      sourcePositionId: "pos-alice-1",
      toUserId: "inv-bob",
      units: 250_000,
      reason: "Partial secondary sale",
      actorId: "inv-alice",
      autoExecute: true,
      now: t1,
    })

    expect(req.status).toBe("EXECUTED")
    expect(req.restricted).toBe(false)

    const alicePos = await store.getPosition("pos-alice-1")
    expect(alicePos?.units).toBe(350_000)
    expect(alicePos?.reservedUnits).toBe(0)
    expect(alicePos?.amountNgn).toBe(1_610_000)
    expect(alicePos?.ownershipBps).toBe(3_500)

    const positions = await store.listPoolPositions(POOL_ID)
    const bobPos = positions.find((p) => p.investorId === "inv-bob")
    expect(bobPos?.units).toBe(250_000)
    expect(bobPos?.amountNgn).toBe(1_150_000)
    expect(bobPos?.ownershipBps).toBe(2_500)

    verifyPoolOwnershipInvariant(positions, TOTAL_POOL_UNITS)

    const history = await store.listPoolHistory(POOL_ID)
    expect(history).toHaveLength(1)
    expect(history[0].type).toBe("TRANSFER")
    expect(history[0].units).toBe(250_000)

    expect(events.map((e) => e.eventType)).toEqual(["transfer.requested", "transfer.executed"])
    expect(events[1].targets).toEqual(["notifications", "reporting", "stellar_sync"])
  })

  it("executes a full transfer leaving source position with 0 units", async () => {
    const t1 = new Date("2026-01-02T10:00:00Z")
    const req = await service.createTransferRequest({
      sourcePositionId: "pos-charlie-1",
      toUserId: "inv-bob",
      units: 400_000,
      reason: "Full exit to Bob",
      actorId: "inv-charlie",
      autoExecute: true,
      now: t1,
    })

    expect(req.status).toBe("EXECUTED")
    const charliePos = await store.getPosition("pos-charlie-1")
    expect(charliePos?.units).toBe(0)
    expect(charliePos?.amountNgn).toBe(0)
    expect(charliePos?.ownershipBps).toBe(0)

    const positions = await store.listPoolPositions(POOL_ID)
    const bobPos = positions.find((p) => p.investorId === "inv-bob")
    expect(bobPos?.units).toBe(400_000)
    expect(bobPos?.amountNgn).toBe(1_840_000)
    verifyPoolOwnershipInvariant(positions, TOTAL_POOL_UNITS)
  })

  it("rejects transfers beyond available units and non-integer/non-positive units", async () => {
    await expect(
      service.createTransferRequest({
        sourcePositionId: "pos-alice-1",
        toUserId: "inv-bob",
        units: 600_001,
        reason: "Over-transfer",
        actorId: "inv-alice",
      }),
    ).rejects.toMatchObject({ code: "INSUFFICIENT_AVAILABLE_UNITS" })

    await expect(
      service.createTransferRequest({
        sourcePositionId: "pos-alice-1",
        toUserId: "inv-bob",
        units: 10.5,
        reason: "Fractional units",
        actorId: "inv-alice",
      }),
    ).rejects.toMatchObject({ code: "INVALID_UNITS" })

    await expect(
      service.createTransferRequest({
        sourcePositionId: "pos-alice-1",
        toUserId: "inv-bob",
        units: 0,
        reason: "Zero units",
        actorId: "inv-alice",
      }),
    ).rejects.toMatchObject({ code: "INVALID_UNITS" })
  })

  it("prevents concurrent transfer requests from double-spending the same units", async () => {
    const t1 = new Date("2026-01-02T10:00:00Z")

    const results = await Promise.allSettled([
      service.createTransferRequest({
        sourcePositionId: "pos-alice-1",
        toUserId: "inv-bob",
        units: 400_000,
        reason: "Concurrent transfer A",
        actorId: "inv-alice",
        now: t1,
      }),
      service.createTransferRequest({
        sourcePositionId: "pos-alice-1",
        toUserId: "inv-charlie",
        units: 400_000,
        reason: "Concurrent transfer B",
        actorId: "inv-alice",
        now: t1,
      }),
    ])

    const fulfilled = results.filter((r) => r.status === "fulfilled")
    const rejected = results.filter((r) => r.status === "rejected")

    expect(fulfilled).toHaveLength(1)
    expect(rejected).toHaveLength(1)
    const err = (rejected[0] as PromiseRejectedResult).reason as TransferError
    expect(["INSUFFICIENT_AVAILABLE_UNITS", "CONCURRENCY_CONFLICT"]).toContain(err.code)

    const alicePos = await store.getPosition("pos-alice-1")
    expect(alicePos?.reservedUnits).toBe(400_000)
    expect(alicePos!.units - alicePos!.reservedUnits).toBe(200_000)
  })

  it("enforces recipient eligibility and server-side sender authorization", async () => {
    store.seedInvestor({
      userId: "inv-unverified",
      role: "investor",
      kycStatus: "pending",
      isKycVerified: false,
    })
    store.seedInvestor({
      userId: "driver-1",
      role: "driver",
      kycStatus: "approved_stage2",
      isKycVerified: true,
    })
    store.seedInvestor({
      userId: "inv-sanctioned",
      role: "investor",
      kycStatus: "approved_stage2",
      isKycVerified: true,
      sanctionsCleared: false,
    })

    await expect(
      service.createTransferRequest({
        sourcePositionId: "pos-alice-1",
        toUserId: "inv-unverified",
        units: 100_000,
        reason: "Unverified KYC",
        actorId: "inv-alice",
      }),
    ).rejects.toMatchObject({ code: "INELIGIBLE_RECIPIENT" })

    await expect(
      service.createTransferRequest({
        sourcePositionId: "pos-alice-1",
        toUserId: "driver-1",
        units: 100_000,
        reason: "Wrong role",
        actorId: "inv-alice",
      }),
    ).rejects.toMatchObject({ code: "INELIGIBLE_RECIPIENT" })

    await expect(
      service.createTransferRequest({
        sourcePositionId: "pos-alice-1",
        toUserId: "inv-sanctioned",
        units: 100_000,
        reason: "Sanctions fail",
        actorId: "inv-alice",
      }),
    ).rejects.toMatchObject({ code: "INELIGIBLE_RECIPIENT" })

    await expect(
      service.createTransferRequest({
        sourcePositionId: "pos-alice-1",
        toUserId: "inv-alice",
        units: 100_000,
        reason: "Self transfer",
        actorId: "inv-alice",
      }),
    ).rejects.toMatchObject({ code: "SELF_TRANSFER" })

    await expect(
      service.createTransferRequest({
        sourcePositionId: "pos-alice-1",
        toUserId: "inv-bob",
        units: 100_000,
        reason: "Unauthorized actor",
        actorId: "inv-bob",
      }),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED_ACTOR" })
  })

  it("blocks transfers during pool lockups and active payout snapshot locks", async () => {
    store.seedPolicy({
      poolId: POOL_ID,
      status: "FUNDED",
      targetAmountNgn: TOTAL_POOL_NGN,
      transfersEnabled: true,
      lockupUntil: new Date("2026-02-01T00:00:00Z"),
      payoutLockActive: false,
    })

    await expect(
      service.createTransferRequest({
        sourcePositionId: "pos-alice-1",
        toUserId: "inv-bob",
        units: 100_000,
        reason: "During lockup",
        actorId: "inv-alice",
        now: new Date("2026-01-15T00:00:00Z"),
      }),
    ).rejects.toMatchObject({ code: "POOL_LOCKED" })

    store.seedPolicy({
      poolId: POOL_ID,
      status: "FUNDED",
      targetAmountNgn: TOTAL_POOL_NGN,
      transfersEnabled: true,
      payoutLockActive: true,
    })

    await expect(
      service.createTransferRequest({
        sourcePositionId: "pos-alice-1",
        toUserId: "inv-bob",
        units: 100_000,
        reason: "During payout lock",
        actorId: "inv-alice",
        now: new Date("2026-01-15T00:00:00Z"),
      }),
    ).rejects.toMatchObject({ code: "PAYOUT_SNAPSHOT_ACTIVE" })
  })

  it("enforces maker-checker approval for restricted transfers and blocks duplicate/self approval", async () => {
    const t1 = new Date("2026-01-02T10:00:00Z")
    // 550_000 >= restrictedThresholdUnits (500_000) -> PENDING_APPROVAL
    const req = await service.createTransferRequest({
      sourcePositionId: "pos-alice-1",
      toUserId: "inv-bob",
      units: 550_000,
      reason: "Large block transfer",
      actorId: "inv-alice",
      now: t1,
    })

    expect(req.status).toBe("PENDING_APPROVAL")
    expect(req.restricted).toBe(true)

    // Cannot execute before approval
    await expect(
      service.executeTransferRequest({ requestId: req.id, actorId: "admin-1", now: t1 }),
    ).rejects.toMatchObject({ code: "INVALID_STATE_TRANSITION" })

    // Maker cannot self-approve
    await expect(
      service.approveTransferRequest({ requestId: req.id, checkerId: "inv-alice", now: t1 }),
    ).rejects.toMatchObject({ code: "SELF_APPROVAL_FORBIDDEN" })

    // Checker approves
    const approved = await service.approveTransferRequest({
      requestId: req.id,
      checkerId: "compliance-officer-1",
      reason: "Verified KYC & source of funds",
      now: t1,
    })
    expect(approved.status).toBe("APPROVED")
    expect(approved.checkerId).toBe("compliance-officer-1")

    // Duplicate approval is rejected
    await expect(
      service.approveTransferRequest({
        requestId: req.id,
        checkerId: "compliance-officer-2",
        now: t1,
      }),
    ).rejects.toMatchObject({ code: "DUPLICATE_APPROVAL" })

    // Now execute
    const { request: executed } = await service.executeTransferRequest({
      requestId: req.id,
      actorId: "compliance-officer-1",
      now: t1,
    })
    expect(executed.status).toBe("EXECUTED")
  })

  it("releases reserved units on cancellation, rejection, and expiry", async () => {
    const t1 = new Date("2026-01-02T10:00:00Z")

    // 1. Cancellation
    const req1 = await service.createTransferRequest({
      sourcePositionId: "pos-alice-1",
      toUserId: "inv-bob",
      units: 200_000,
      reason: "To be cancelled",
      actorId: "inv-alice",
      now: t1,
    })
    expect((await store.getPosition("pos-alice-1"))?.reservedUnits).toBe(200_000)

    const cancelled = await service.cancelTransferRequest({
      requestId: req1.id,
      actorId: "inv-alice",
      reason: "Changed mind",
      now: t1,
    })
    expect(cancelled.status).toBe("CANCELLED")
    expect((await store.getPosition("pos-alice-1"))?.reservedUnits).toBe(0)

    // 2. Rejection
    const req2 = await service.createTransferRequest({
      sourcePositionId: "pos-alice-1",
      toUserId: "inv-bob",
      units: 500_000,
      reason: "To be rejected",
      actorId: "inv-alice",
      now: t1,
    })
    const rejected = await service.rejectTransferRequest({
      requestId: req2.id,
      checkerId: "compliance-1",
      reason: "Missing supporting docs",
      now: t1,
    })
    expect(rejected.status).toBe("REJECTED")
    expect((await store.getPosition("pos-alice-1"))?.reservedUnits).toBe(0)

    // 3. Expiry
    const req3 = await service.createTransferRequest({
      sourcePositionId: "pos-alice-1",
      toUserId: "inv-bob",
      units: 100_000,
      reason: "Short TTL",
      actorId: "inv-alice",
      expiresInMs: 60_000,
      now: t1,
    })
    const afterExpiry = new Date(t1.getTime() + 120_000)
    await expect(
      service.executeTransferRequest({
        requestId: req3.id,
        actorId: "inv-alice",
        now: afterExpiry,
      }),
    ).rejects.toMatchObject({ code: "EXPIRED_REQUEST" })

    const expiredReq = await store.getTransferRequest(req3.id)
    expect(expiredReq?.status).toBe("EXPIRED")
    expect((await store.getPosition("pos-alice-1"))?.reservedUnits).toBe(0)
  })

  it("preserves historical payout snapshots before cutoff while future payouts use the new owner", async () => {
    const tBeforeTransfer = new Date("2026-01-05T00:00:00Z")
    const tTransfer = new Date("2026-01-10T12:00:00Z")
    const tAfterTransfer = new Date("2026-01-15T00:00:00Z")

    // Execute transfer of 300_000 units from Alice to Bob at tTransfer
    await service.createTransferRequest({
      sourcePositionId: "pos-alice-1",
      toUserId: "inv-bob",
      units: 300_000,
      reason: "Snapshot cutoff test",
      actorId: "inv-alice",
      autoExecute: true,
      now: tTransfer,
    })

    // Historical snapshot BEFORE transfer must still show Alice=600k, Charlie=400k, Bob=0
    const preTransferSnapshot = await service.getPoolOwnershipSnapshotAt(POOL_ID, tBeforeTransfer)
    expect(preTransferSnapshot).toEqual([
      { investorId: "inv-alice", units: 600_000 },
      { investorId: "inv-charlie", units: 400_000 },
    ])

    // Future snapshot AFTER transfer shows Alice=300k, Bob=300k, Charlie=400k
    const postTransferSnapshot = await service.getPoolOwnershipSnapshotAt(POOL_ID, tAfterTransfer)
    expect(postTransferSnapshot).toEqual([
      { investorId: "inv-alice", units: 300_000 },
      { investorId: "inv-bob", units: 300_000 },
      { investorId: "inv-charlie", units: 400_000 },
    ])

    // Verify DistributionService produces exact pre-transfer and post-transfer payouts
    const payouts = new DistributionService({
      postPayment: async (investorId, amount) => ({ success: true, txId: `tx-${investorId}-${amount}` }),
    })

    const distPre = payouts.createDraft({
      poolId: POOL_ID,
      snapshot: preTransferSnapshot,
      distributableAmount: 100_000,
      createdBy: "admin",
    })
    payouts.calculate(distPre.id)
    expect(distPre.allocations).toEqual([
      { investorId: "inv-alice", amount: 60_000, status: "pending" },
      { investorId: "inv-charlie", amount: 40_000, status: "pending" },
    ])

    const distPost = payouts.createDraft({
      poolId: POOL_ID,
      snapshot: postTransferSnapshot,
      distributableAmount: 100_000,
      createdBy: "admin",
    })
    payouts.calculate(distPost.id)
    expect(distPost.allocations).toEqual([
      { investorId: "inv-alice", amount: 30_000, status: "pending" },
      { investorId: "inv-bob", amount: 30_000, status: "pending" },
      { investorId: "inv-charlie", amount: 40_000, status: "pending" },
    ])
  })

  it("supports controlled reversal before payout snapshot and blocks reversal after payout snapshot", async () => {
    const tTransfer = new Date("2026-01-10T12:00:00Z")
    const tReversal = new Date("2026-01-11T12:00:00Z")

    const req = await service.createTransferRequest({
      sourcePositionId: "pos-alice-1",
      toUserId: "inv-bob",
      units: 200_000,
      reason: "Operational error transfer",
      actorId: "inv-alice",
      autoExecute: true,
      now: tTransfer,
    })

    const { request: reversed, historyRecord } = await service.reverseExecutedTransfer({
      requestId: req.id,
      actorId: "admin-1",
      reason: "Clerical error reversal",
      now: tReversal,
    })

    expect(reversed.status).toBe("REVERSED")
    expect(historyRecord.type).toBe("REVERSAL")

    // Both original TRANSFER and REVERSAL records are preserved immutably
    const history = await store.listPoolHistory(POOL_ID)
    expect(history.map((h) => h.type)).toEqual(["TRANSFER", "REVERSAL"])

    // Units restored to Alice
    const alicePos = await store.getPosition("pos-alice-1")
    expect(alicePos?.units).toBe(600_000)
    verifyPoolOwnershipInvariant(await store.listPoolPositions(POOL_ID), TOTAL_POOL_UNITS)

    // Now test blocking reversal when a payout snapshot occurred after execution
    const req2 = await service.createTransferRequest({
      sourcePositionId: "pos-alice-1",
      toUserId: "inv-bob",
      units: 100_000,
      reason: "Post-snapshot transfer",
      actorId: "inv-alice",
      autoExecute: true,
      now: new Date("2026-01-12T10:00:00Z"),
    })

    store.seedPolicy({
      poolId: POOL_ID,
      status: "FUNDED",
      targetAmountNgn: TOTAL_POOL_NGN,
      transfersEnabled: true,
      payoutLockActive: false,
      activePayoutSnapshotAt: new Date("2026-01-13T00:00:00Z"),
    })

    await expect(
      service.reverseExecutedTransfer({
        requestId: req2.id,
        actorId: "admin-1",
        reason: "Too late",
        now: new Date("2026-01-14T00:00:00Z"),
      }),
    ).rejects.toMatchObject({ code: "PAYOUT_SNAPSHOT_ACTIVE" })
  })

  it("detects pool ownership conservation invariant violations", async () => {
    const positions = await store.listPoolPositions(POOL_ID)
    expect(() => verifyPoolOwnershipInvariant(positions, TOTAL_POOL_UNITS)).not.toThrow()
    expect(() => verifyPoolOwnershipInvariant(positions, TOTAL_POOL_UNITS + 1)).toThrow(TransferError)
  })
})
