import mongoose, { Document, Schema } from "mongoose"

export type PoolAssetType = "SHUTTLE" | "KEKE"

export type PoolStatus =
  | "draft"
  | "review"
  | "funding"
  | "fully_funded"
  | "closing"
  | "active"
  | "paused"
  | "completed"
  | "cancelled"
  | "archived"

export type PoolTransitionReason =
  | "admin_action"
  | "funding_target_reached"
  | "funding_deadline_expired"
  | "vehicle_assigned"
  | "settlement_complete"
  | "manual_cancel"
  | "migration"

export interface PoolTransitionRecord {
  from: PoolStatus
  to: PoolStatus
  reason: PoolTransitionReason
  actorId: string
  note?: string
  at: Date
}

export interface IInvestmentPool extends Document {
  assetType: PoolAssetType
  assetPriceNgn: number
  targetAmountNgn: number
  minContributionNgn: number
  status: PoolStatus
  currentRaisedNgn: number
  investorCount: number
  createdBy: Schema.Types.ObjectId
  description?: string
  fundingDeadline?: Date
  vehicleId?: Schema.Types.ObjectId
  /** Optimistic concurrency version; increment on every status change. */
  version: number
  transitions: PoolTransitionRecord[]
  createdAt: Date
  updatedAt: Date
}

const TransitionRecordSchema = new Schema<PoolTransitionRecord>(
  {
    from: { type: String, required: true },
    to: { type: String, required: true },
    reason: { type: String, required: true },
    actorId: { type: String, required: true },
    note: { type: String },
    at: { type: Date, required: true, default: () => new Date() },
  },
  { _id: false },
)

const POOL_STATUSES: PoolStatus[] = [
  "draft",
  "review",
  "funding",
  "fully_funded",
  "closing",
  "active",
  "paused",
  "completed",
  "cancelled",
  "archived",
]

const InvestmentPoolSchema = new Schema<IInvestmentPool>(
  {
    assetType: { type: String, enum: ["SHUTTLE", "KEKE"], required: true },
    assetPriceNgn: { type: Number, required: true, min: 0 },
    targetAmountNgn: { type: Number, required: true, min: 0 },
    minContributionNgn: { type: Number, required: true, min: 0, default: 5000 },
    status: {
      type: String,
      enum: POOL_STATUSES,
      default: "draft" as PoolStatus,
      index: true,
    },
    currentRaisedNgn: { type: Number, default: 0, min: 0 },
    investorCount: { type: Number, default: 0, min: 0 },
    createdBy: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
    description: { type: String, trim: true, maxlength: 600 },
    fundingDeadline: { type: Date, index: true },
    vehicleId: { type: Schema.Types.ObjectId, ref: "Vehicle" },
    version: { type: Number, default: 0 },
    transitions: { type: [TransitionRecordSchema], default: [] },
  },
  { timestamps: true },
)

export default (mongoose.models.InvestmentPool ||
  mongoose.model<IInvestmentPool>("InvestmentPool", InvestmentPoolSchema)) as mongoose.Model<IInvestmentPool>
