import type { TransferStatus } from "./types"

export const TRANSFER_VALID_TRANSITIONS: Record<TransferStatus, TransferStatus[]> = {
  PENDING: ["PENDING_APPROVAL", "APPROVED", "EXECUTED", "CANCELLED", "EXPIRED"],
  PENDING_APPROVAL: ["APPROVED", "REJECTED", "CANCELLED", "EXPIRED"],
  APPROVED: ["EXECUTED", "CANCELLED", "EXPIRED"],
  EXECUTED: ["REVERSED"],
  REJECTED: [],
  CANCELLED: [],
  EXPIRED: [],
  REVERSED: [],
}

export const TERMINAL_TRANSFER_STATES = new Set<TransferStatus>([
  "REJECTED",
  "CANCELLED",
  "EXPIRED",
  "REVERSED",
])

export const RESERVATION_ACTIVE_STATES = new Set<TransferStatus>([
  "PENDING",
  "PENDING_APPROVAL",
  "APPROVED",
])

export function isValidTransferTransition(from: TransferStatus, to: TransferStatus): boolean {
  return (TRANSFER_VALID_TRANSITIONS[from] || []).includes(to)
}

export function isTerminalTransferState(status: TransferStatus): boolean {
  return TERMINAL_TRANSFER_STATES.has(status)
}
