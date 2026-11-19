// @vitest-environment node
import { describe, it, expect, beforeEach, vi } from "vitest"
import {
  hashPayload,
  nextRetryDelay,
  redactPayload,
} from "@/models/WebhookEvent"

// Unit tests for pure helpers — no DB required

describe("hashPayload", () => {
  it("returns a 64-char hex string", () => {
    expect(hashPayload("hello")).toMatch(/^[0-9a-f]{64}$/)
  })

  it("is deterministic", () => {
    expect(hashPayload("abc")).toBe(hashPayload("abc"))
  })

  it("differs for different inputs", () => {
    expect(hashPayload("a")).not.toBe(hashPayload("b"))
  })
})

describe("nextRetryDelay", () => {
  it("grows with attempt count", () => {
    const d0 = nextRetryDelay(0)
    const d1 = nextRetryDelay(1)
    const d2 = nextRetryDelay(2)
    // Strip jitter (up to 10 000 ms) and verify monotonic growth
    expect(d1).toBeGreaterThan(d0 - 10_000)
    expect(d2).toBeGreaterThan(d1 - 10_000)
  })

  it("caps at 1 hour + jitter", () => {
    expect(nextRetryDelay(100)).toBeLessThanOrEqual(3_600_000 + 10_000)
  })
})

describe("redactPayload", () => {
  it("redacts known sensitive keys", () => {
    const result = redactPayload({
      account_number: "0123456789",
      bank_account_number: "9876543210",
      amount: 500,
    })
    expect(result.account_number).toBe("[REDACTED]")
    expect(result.bank_account_number).toBe("[REDACTED]")
    expect(result.amount).toBe(500)
  })

  it("redacts nested sensitive keys", () => {
    const result = redactPayload({
      authorization: {
        sender_bank_account_number: "111",
        channel: "card",
      },
    }) as { authorization: Record<string, unknown> }
    expect(result.authorization.sender_bank_account_number).toBe("[REDACTED]")
    expect(result.authorization.channel).toBe("card")
  })

  it("handles arrays", () => {
    const result = redactPayload({ items: [{ account_number: "x" }, { name: "y" }] }) as {
      items: Record<string, unknown>[]
    }
    expect(result.items[0].account_number).toBe("[REDACTED]")
    expect(result.items[1].name).toBe("y")
  })
})
