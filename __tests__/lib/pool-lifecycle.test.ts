// @vitest-environment node
import { describe, it, expect } from "vitest"
import {
  InvalidTransitionError,
  poolAcceptsInvestments,
  isTerminalStatus,
  refundObligation,
} from "@/lib/services/pool-lifecycle.service"
import type { IInvestmentPool, PoolStatus } from "@/models/InvestmentPool"

// Pure-logic tests — no DB required

function makePool(overrides: Partial<IInvestmentPool> = {}): IInvestmentPool {
  return {
    _id: "pool-id",
    assetType: "SHUTTLE",
    assetPriceNgn: 1_000_000,
    targetAmountNgn: 1_000_000,
    minContributionNgn: 5_000,
    status: "funding" as PoolStatus,
    currentRaisedNgn: 0,
    investorCount: 0,
    createdBy: "actor" as unknown,
    version: 0,
    transitions: [],
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  } as unknown as IInvestmentPool
}

describe("poolAcceptsInvestments", () => {
  it("returns true only for funding status", () => {
    expect(poolAcceptsInvestments(makePool({ status: "funding" }))).toBe(true)
    for (const s of ["draft", "review", "fully_funded", "active", "paused", "completed", "cancelled", "archived"] as PoolStatus[]) {
      expect(poolAcceptsInvestments(makePool({ status: s }))).toBe(false)
    }
  })
})

describe("isTerminalStatus", () => {
  it("identifies terminal statuses", () => {
    expect(isTerminalStatus("completed")).toBe(true)
    expect(isTerminalStatus("cancelled")).toBe(true)
    expect(isTerminalStatus("archived")).toBe(true)
    expect(isTerminalStatus("active")).toBe(false)
    expect(isTerminalStatus("funding")).toBe(false)
  })
})

describe("refundObligation", () => {
  it("returns raised amount only for cancelled pools", () => {
    expect(refundObligation(makePool({ status: "cancelled", currentRaisedNgn: 50_000 }))).toBe(50_000)
    expect(refundObligation(makePool({ status: "active", currentRaisedNgn: 50_000 }))).toBe(0)
  })

  it("returns 0 for a cancelled pool with nothing raised", () => {
    expect(refundObligation(makePool({ status: "cancelled", currentRaisedNgn: 0 }))).toBe(0)
  })
})

describe("InvalidTransitionError", () => {
  it("carries readable message", () => {
    const e = new InvalidTransitionError("active", "draft")
    expect(e.message).toContain("active")
    expect(e.message).toContain("draft")
    expect(e.name).toBe("InvalidTransitionError")
  })
})
