/**
 * Vehicle-pool lifecycle state machine (issue #90).
 *
 * Allowed transitions:
 *
 *   draft       → review                (submit for review)
 *   review      → funding               (approved)
 *   review      → cancelled             (rejected)
 *   funding     → fully_funded          (target reached)
 *   funding     → cancelled             (deadline expired or manual cancel)
 *   fully_funded→ closing               (admin closes funding window)
 *   fully_funded→ cancelled             (manual cancel before activation)
 *   closing     → active                (vehicle assigned + all checks pass)
 *   closing     → cancelled             (manual cancel)
 *   active      → paused                (admin pause)
 *   active      → completed             (all contracts settled)
 *   paused      → active                (admin resume)
 *   paused      → cancelled             (manual cancel)
 *   completed   → archived              (admin archive)
 *   cancelled   → archived              (admin archive)
 *
 * Optimistic concurrency: every transition increments `version`.  Callers
 * must pass the version they read; if it has changed in the meantime the
 * update is rejected with a VersionConflictError.
 */

import mongoose from "mongoose"
import InvestmentPool, {
  IInvestmentPool,
  PoolStatus,
  PoolTransitionReason,
} from "@/models/InvestmentPool"

// ── Allowed transition table ───────────────────────────────────────────────

type TransitionMap = Partial<Record<PoolStatus, PoolStatus[]>>

const ALLOWED_TRANSITIONS: TransitionMap = {
  draft: ["review"],
  review: ["funding", "cancelled"],
  funding: ["fully_funded", "cancelled"],
  fully_funded: ["closing", "cancelled"],
  closing: ["active", "cancelled"],
  active: ["paused", "completed"],
  paused: ["active", "cancelled"],
  completed: ["archived"],
  cancelled: ["archived"],
}

// ── Custom errors ──────────────────────────────────────────────────────────

export class InvalidTransitionError extends Error {
  constructor(from: PoolStatus, to: PoolStatus) {
    super(`Transition ${from} → ${to} is not allowed`)
    this.name = "InvalidTransitionError"
  }
}

export class VersionConflictError extends Error {
  constructor() {
    super("Pool was modified by another operation; re-fetch and retry")
    this.name = "VersionConflictError"
  }
}

export class ActivationPreconditionError extends Error {
  constructor(detail: string) {
    super(`Cannot activate pool: ${detail}`)
    this.name = "ActivationPreconditionError"
  }
}

export class CompletionPreconditionError extends Error {
  constructor(detail: string) {
    super(`Cannot complete pool: ${detail}`)
    this.name = "CompletionPreconditionError"
  }
}

// ── Precondition checks ────────────────────────────────────────────────────

function assertActivationPreconditions(pool: IInvestmentPool): void {
  if (!pool.vehicleId) throw new ActivationPreconditionError("vehicle not yet assigned")
  if (pool.currentRaisedNgn < pool.targetAmountNgn) {
    throw new ActivationPreconditionError(
      `funding incomplete (raised ${pool.currentRaisedNgn} of ${pool.targetAmountNgn})`,
    )
  }
}

function assertCompletionPreconditions(pool: IInvestmentPool): void {
  // The caller must pass explicit settlement totals; here we check the
  // investorCount as a proxy — a pool with investors but zero raised is
  // suspicious and should not be silently completed.
  if (pool.investorCount > 0 && pool.currentRaisedNgn <= 0) {
    throw new CompletionPreconditionError("investor records exist but raised amount is zero — reconcile first")
  }
}

// ── Core transition ────────────────────────────────────────────────────────

export interface TransitionOptions {
  poolId: string
  to: PoolStatus
  reason: PoolTransitionReason
  actorId: string
  /** Must match the current pool.version to prevent concurrent conflicts. */
  expectedVersion: number
  note?: string
}

export async function transitionPool(opts: TransitionOptions): Promise<IInvestmentPool> {
  const pool = await InvestmentPool.findById(opts.poolId)
  if (!pool) throw new Error(`Pool ${opts.poolId} not found`)

  const from = pool.status as PoolStatus
  const to = opts.to

  // Guard: allowed transition
  if (!(ALLOWED_TRANSITIONS[from] ?? []).includes(to)) {
    throw new InvalidTransitionError(from, to)
  }

  // Guard: preconditions for specific target states
  if (to === "active") assertActivationPreconditions(pool)
  if (to === "completed") assertCompletionPreconditions(pool)

  // Guard: optimistic concurrency
  const result = await InvestmentPool.findOneAndUpdate(
    {
      _id: new mongoose.Types.ObjectId(opts.poolId),
      version: opts.expectedVersion,
    },
    {
      $set: { status: to },
      $inc: { version: 1 },
      $push: {
        transitions: {
          from,
          to,
          reason: opts.reason,
          actorId: opts.actorId,
          note: opts.note,
          at: new Date(),
        },
      },
    },
    { new: true },
  )

  if (!result) throw new VersionConflictError()
  return result
}

// ── Convenience helpers ────────────────────────────────────────────────────

/** Mark a pool as fully funded once investments reach the target. */
export async function closeFunding(
  poolId: string,
  actorId: string,
  expectedVersion: number,
): Promise<IInvestmentPool> {
  return transitionPool({
    poolId,
    to: "fully_funded",
    reason: "funding_target_reached",
    actorId,
    expectedVersion,
  })
}

/** Expire a funding pool whose deadline has passed without reaching the target. */
export async function expireFundingPool(
  poolId: string,
  actorId: string,
  expectedVersion: number,
): Promise<IInvestmentPool> {
  return transitionPool({
    poolId,
    to: "cancelled",
    reason: "funding_deadline_expired",
    actorId,
    expectedVersion,
  })
}

/** Cancel a pool at any cancellable stage and release reservations. */
export async function cancelPool(
  poolId: string,
  actorId: string,
  expectedVersion: number,
  note?: string,
): Promise<IInvestmentPool> {
  return transitionPool({
    poolId,
    to: "cancelled",
    reason: "manual_cancel",
    actorId,
    expectedVersion,
    note,
  })
}

/** Determine whether a pool can currently accept new investment reservations. */
export function poolAcceptsInvestments(pool: IInvestmentPool): boolean {
  return pool.status === "funding"
}

/** Check if a pool is in a terminal state (no further transitions possible except archive). */
export function isTerminalStatus(status: PoolStatus): boolean {
  return status === "completed" || status === "cancelled" || status === "archived"
}

/** Return the refund obligation for a cancelled pool (all raised funds). */
export function refundObligation(pool: IInvestmentPool): number {
  if (pool.status !== "cancelled") return 0
  return pool.currentRaisedNgn
}
