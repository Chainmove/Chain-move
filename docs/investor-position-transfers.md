# Investor Position Transfers

Controlled workflow for transferring all or part of an investor's vehicle-pool position (`PoolInvestment`) to another eligible investor while preserving ownership history, payout snapshot integrity, and pool-wide unit conservation.

## Transfer State Machine

```text
                    +-------------------+
                    |      PENDING      | (unrestricted)
                    +-------------------+
                       |      |       |
         auto/execute  |      |       +---> CANCELLED / EXPIRED
                       v      |
+-------------------+  |      |
| PENDING_APPROVAL  |--+------+---> REJECTED / CANCELLED / EXPIRED
+-------------------+  |
         |             |
  approve| (checker    |
  !=maker)             |
         v             |
+-------------------+  |
|     APPROVED      |--+----------> CANCELLED / EXPIRED
+-------------------+  |
         |             |
  execute|             |
         v             v
+-------------------+
|     EXECUTED      |
+-------------------+
         |
  reverse| (only if no post-transfer payout snapshot)
         v
+-------------------+
|     REVERSED      |
+-------------------+
```

- **Reservation Active States** (`PENDING`, `PENDING_APPROVAL`, `APPROVED`): `units` are reserved on the source position (`reservedUnits += units`) using optimistic concurrency (`version` check) so concurrent transfer requests cannot double-spend the same units.
- **Terminal States** (`REJECTED`, `CANCELLED`, `EXPIRED`, `REVERSED`): Reserved units are atomically released (for `REJECTED`, `CANCELLED`, `EXPIRED`), or compensated via an immutable `REVERSAL` history record (`REVERSED`).

## Eligibility & Compliance Rules

Every transfer request and execution enforces server-side:

1. **Integer Units**: `units` must be a finite positive integer (`units >= 1`).
2. **Sender Ownership & Available Balance**:
   - Source position must be `CONFIRMED` and owned by the requesting investor (or initiated by an `admin`).
   - `position.units - position.reservedUnits >= units`.
   - Source position must not be within `lockedUntil`.
3. **Recipient Eligibility**:
   - Recipient cannot be the sender (`toUserId !== fromUserId`).
   - Recipient must have `role === "investor"`.
   - Recipient must have completed KYC (`kycStatus === "approved_stage2"` or `isKycVerified === true`).
   - Recipient must not be suspended, must pass sanctions screening (`sanctionsCleared !== false`), and must have accepted pool terms (`acceptedPoolTerms !== false`).
4. **Pool & Payout Locks**:
   - `transfersEnabled` must be `true` and pool `status !== "CLOSED"`.
   - Current time must be past `pool.lockupUntil`.
   - `payoutLockActive` must be `false` (no active payout snapshot/distribution lock).
5. **Maker-Checker Approval**:
   - Restricted transfers (`policy.requireMakerChecker === true` or `units >= policy.restrictedThresholdUnits`) enter `PENDING_APPROVAL` and require a distinct `checkerId !== makerId` to approve.

## Worked Ownership & Snapshot Examples

Suppose `pool-shuttle-1` has `1,000,000` total units (`4,600,000 NGN`):
- **T0 (`2026-01-01`)**: Alice holds `600,000` units (`2,760,000 NGN`, `6,000 bps`); Charlie holds `400,000` units (`1,840,000 NGN`, `4,000 bps`).
- **T1 (`2026-01-10`)**: Alice transfers `250,000` units to Bob.
  - `pos-alice-1` atomically updates to `350,000` units (`1,610,000 NGN`, `3,500 bps`).
  - `pos-bob` is created with `250,000` units (`1,150,000 NGN`, `2,500 bps`).
  - Pool total remains `350,000 + 250,000 + 400,000 = 1,000,000` units.
  - An immutable `PositionTransferHistory` (`type: "TRANSFER"`, `effectiveAt: T1`) is recorded.
- **Historical Payout Snapshot (`asOf = 2026-01-05 < T1`)**:
  - `buildOwnershipSnapshotAt` rolls back `T1` and returns `[Alice: 600,000, Charlie: 400,000]`.
  - A `100,000` distribution pays Alice `60,000` and Charlie `40,000`.
- **Future Payout Snapshot (`asOf = 2026-01-15 > T1`)**:
  - Returns `[Alice: 350,000, Bob: 250,000, Charlie: 400,000]`.
  - A `100,000` distribution pays Alice `35,000`, Bob `25,000`, and Charlie `40,000`.

## Domain Events

All lifecycle transitions emit `TransferDomainEvent` payloads (`transfer.requested`, `transfer.approved`, `transfer.rejected`, `transfer.cancelled`, `transfer.expired`, `transfer.executed`, `transfer.reversed`) targeting `["notifications", "reporting", "stellar_sync"]`.
