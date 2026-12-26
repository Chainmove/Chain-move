import type { SnapshotEntry } from "@/lib/payouts/types"
import {
  type PositionRecord,
  TransferError,
  type TransferHistoryRecord,
} from "./types"

/**
 * Reconstructs an investor ownership snapshot for a pool at an arbitrary point
 * in time `asOfDate` by starting from current confirmed positions and rolling
 * back any transfer/reversal history events that occurred strictly after `asOfDate`.
 *
 * This guarantees historical payout snapshots remain 100% reproducible while
 * future distributions automatically reflect the new owner.
 */
export function buildOwnershipSnapshotAt(
  positions: PositionRecord[],
  transferHistory: TransferHistoryRecord[],
  asOfDate: Date,
): SnapshotEntry[] {
  const cutoffMs = asOfDate.getTime()
  const unitsByInvestor = new Map<string, number>()

  for (const pos of positions) {
    if (pos.status !== "CONFIRMED") continue
    unitsByInvestor.set(pos.investorId, (unitsByInvestor.get(pos.investorId) ?? 0) + pos.units)
  }

  // Roll back events strictly after asOfDate in reverse chronological order.
  const afterEvents = transferHistory
    .filter((h) => h.effectiveAt.getTime() > cutoffMs)
    .sort((a, b) => b.effectiveAt.getTime() - a.effectiveAt.getTime())

  for (const event of afterEvents) {
    if (event.type === "TRANSFER") {
      unitsByInvestor.set(event.toUserId, (unitsByInvestor.get(event.toUserId) ?? 0) - event.units)
      unitsByInvestor.set(event.fromUserId, (unitsByInvestor.get(event.fromUserId) ?? 0) + event.units)
    } else if (event.type === "REVERSAL") {
      unitsByInvestor.set(event.fromUserId, (unitsByInvestor.get(event.fromUserId) ?? 0) - event.units)
      unitsByInvestor.set(event.toUserId, (unitsByInvestor.get(event.toUserId) ?? 0) + event.units)
    }
  }

  const snapshot: SnapshotEntry[] = []
  for (const [investorId, units] of unitsByInvestor.entries()) {
    if (units > 0) {
      snapshot.push({ investorId, units })
    }
  }

  snapshot.sort((a, b) => a.investorId.localeCompare(b.investorId))
  return snapshot
}

/**
 * Verifies pool-wide ownership invariants:
 * 1. Every position has non-negative integer units and reservedUnits <= units.
 * 2. Total pool units equal `expectedTotalUnits` (conservation of ownership).
 */
export function verifyPoolOwnershipInvariant(
  positions: PositionRecord[],
  expectedTotalUnits: number,
): void {
  let totalUnits = 0

  for (const pos of positions) {
    if (pos.status !== "CONFIRMED") continue
    if (!Number.isInteger(pos.units) || pos.units < 0) {
      throw new TransferError(
        "INVARIANT_VIOLATION",
        `Position ${pos.id} has invalid units: ${pos.units}.`,
      )
    }
    if (!Number.isInteger(pos.reservedUnits) || pos.reservedUnits < 0 || pos.reservedUnits > pos.units) {
      throw new TransferError(
        "INVARIANT_VIOLATION",
        `Position ${pos.id} has invalid reservedUnits: ${pos.reservedUnits} / ${pos.units}.`,
      )
    }
    totalUnits += pos.units
  }

  if (totalUnits !== expectedTotalUnits) {
    throw new TransferError(
      "INVARIANT_VIOLATION",
      `Pool ownership conservation violated: expected ${expectedTotalUnits}, got ${totalUnits}.`,
    )
  }
}
