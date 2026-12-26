import mongoose, { type Document, Schema } from "mongoose"

export type PositionTransferHistoryType = "TRANSFER" | "REVERSAL"

export interface IPositionTransferHistory extends Document {
  transferRequestId: Schema.Types.ObjectId
  poolId: Schema.Types.ObjectId
  sourcePositionId: Schema.Types.ObjectId
  targetPositionId: Schema.Types.ObjectId
  fromUserId: Schema.Types.ObjectId
  toUserId: Schema.Types.ObjectId
  units: number
  amountNgn: number
  ownershipBps: number
  type: PositionTransferHistoryType
  effectiveAt: Date
  snapshotCutoffAt?: Date
  actorId: string
  reason: string
  createdAt: Date
}

const PositionTransferHistorySchema = new Schema<IPositionTransferHistory>(
  {
    transferRequestId: {
      type: Schema.Types.ObjectId,
      ref: "PositionTransferRequest",
      required: true,
      index: true,
    },
    poolId: {
      type: Schema.Types.ObjectId,
      ref: "InvestmentPool",
      required: true,
      index: true,
    },
    sourcePositionId: {
      type: Schema.Types.ObjectId,
      ref: "PoolInvestment",
      required: true,
      index: true,
    },
    targetPositionId: {
      type: Schema.Types.ObjectId,
      ref: "PoolInvestment",
      required: true,
      index: true,
    },
    fromUserId: {
      type: Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },
    toUserId: {
      type: Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },
    units: {
      type: Number,
      required: true,
      min: 1,
      validate: {
        validator: Number.isInteger,
        message: "History units must be a positive integer.",
      },
    },
    amountNgn: {
      type: Number,
      required: true,
      min: 0,
    },
    ownershipBps: {
      type: Number,
      required: true,
      min: 0,
      max: 10000,
    },
    type: {
      type: String,
      enum: ["TRANSFER", "REVERSAL"],
      required: true,
      index: true,
    },
    effectiveAt: {
      type: Date,
      required: true,
      index: true,
    },
    snapshotCutoffAt: {
      type: Date,
    },
    actorId: {
      type: String,
      required: true,
      trim: true,
    },
    reason: {
      type: String,
      required: true,
      trim: true,
      maxlength: 500,
    },
  },
  {
    timestamps: { createdAt: true, updatedAt: false },
  },
)

PositionTransferHistorySchema.index({ poolId: 1, effectiveAt: 1 })
PositionTransferHistorySchema.index({ transferRequestId: 1, type: 1 }, { unique: true })

export default (mongoose.models.PositionTransferHistory ||
  mongoose.model<IPositionTransferHistory>(
    "PositionTransferHistory",
    PositionTransferHistorySchema,
  )) as mongoose.Model<IPositionTransferHistory>
