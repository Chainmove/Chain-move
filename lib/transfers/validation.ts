import {
  type InvestorEligibility,
  type PoolTransferPolicy,
  type PositionRecord,
  TransferError,
} from "./types"

export function validateTransferUnits(units: number): void {
  if (!Number.isFinite(units) || !Number.isInteger(units) || units <= 0) {
    throw new TransferError("INVALID_UNITS", "Transfer units must be a positive integer.")
  }
}

export function validateTransferReason(reason: string): string {
  const trimmed = reason?.trim() || ""
  if (!trimmed) {
    throw new TransferError("INVALID_REASON", "Transfer reason is required.")
  }
  return trimmed
}

export function validateSenderOwnership(
  position: PositionRecord | null | undefined,
  actorUserId: string,
  units: number,
  now: Date,
  isAdmin = false,
): asserts position is PositionRecord {
  if (!position) {
    throw new TransferError("POSITION_NOT_FOUND", "Source position does not exist.")
  }

  if (position.status !== "CONFIRMED") {
    throw new TransferError("INVALID_STATE_TRANSITION", "Only CONFIRMED positions can be transferred.")
  }

  if (!isAdmin && position.investorId !== actorUserId) {
    throw new TransferError("UNAUTHORIZED_ACTOR", "Actor does not own the source position.")
  }

  if (position.lockedUntil && now < position.lockedUntil) {
    throw new TransferError("POOL_LOCKED", "Source position is currently within a lockup period.")
  }

  const availableUnits = position.units - position.reservedUnits
  if (availableUnits < units) {
    throw new TransferError(
      "INSUFFICIENT_AVAILABLE_UNITS",
      `Insufficient available units: requested ${units}, available ${availableUnits}.`,
    )
  }
}

export function validateRecipientEligibility(
  recipient: InvestorEligibility | null | undefined,
  fromUserId: string,
): asserts recipient is InvestorEligibility {
  if (!recipient) {
    throw new TransferError("INELIGIBLE_RECIPIENT", "Recipient investor record not found.")
  }

  if (recipient.userId === fromUserId) {
    throw new TransferError("SELF_TRANSFER", "Cannot transfer a position to the same investor.")
  }

  if (recipient.role !== "investor") {
    throw new TransferError("INELIGIBLE_RECIPIENT", "Recipient must have the investor role.")
  }

  const kycApproved = recipient.kycStatus === "approved_stage2" || recipient.isKycVerified === true
  if (!kycApproved) {
    throw new TransferError("INELIGIBLE_RECIPIENT", "Recipient has not completed approved_stage2 KYC.")
  }

  if (recipient.isSuspended) {
    throw new TransferError("INELIGIBLE_RECIPIENT", "Recipient account is suspended.")
  }

  if (recipient.sanctionsCleared === false) {
    throw new TransferError("INELIGIBLE_RECIPIENT", "Recipient failed sanctions/compliance screening.")
  }

  if (recipient.acceptedPoolTerms === false) {
    throw new TransferError("INELIGIBLE_RECIPIENT", "Recipient has not accepted pool investment terms.")
  }
}

export function validatePoolTransferPolicy(
  policy: PoolTransferPolicy | null | undefined,
  now: Date,
): asserts policy is PoolTransferPolicy {
  if (!policy) {
    throw new TransferError("POOL_NOT_FOUND", "Pool transfer policy not found.")
  }

  if (!policy.transfersEnabled) {
    throw new TransferError("POOL_LOCKED", "Transfers are currently disabled for this pool.")
  }

  if (policy.status === "CLOSED") {
    throw new TransferError("POOL_LOCKED", "Transfers are blocked on CLOSED pools.")
  }

  if (policy.lockupUntil && now < policy.lockupUntil) {
    throw new TransferError("POOL_LOCKED", "Pool is currently within a transfer lockup period.")
  }

  if (policy.payoutLockActive) {
    throw new TransferError(
      "PAYOUT_SNAPSHOT_ACTIVE",
      "Transfers are blocked while an active payout snapshot or distribution is locked.",
    )
  }
}

export function isRestrictedTransfer(units: number, policy: PoolTransferPolicy): boolean {
  if (policy.requireMakerChecker) return true
  if (
    typeof policy.restrictedThresholdUnits === "number" &&
    policy.restrictedThresholdUnits > 0 &&
    units >= policy.restrictedThresholdUnits
  ) {
    return true
  }
  return false
}
