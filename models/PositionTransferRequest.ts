import mongoose, { type Document, Schema } from "mongoose"

export type PositionTransferStatus =
  | "PENDING"
  | "PENDING_APPROVAL"
  | "APPROVED"
  | "EXECUTED"
  | "REJECTED"
  | "CANCELLED"
  | "EXPIRED"
  | "REVERSED"

export interface IPositionTransferHistoryEvent {
  event: string
  actorId?: string
  at: Date
  reason?: string
}

export interface IPositionTransferRequest extends Document {
  sourcePositionId: Schema.Types.ObjectId
  poolId: Schema.Types.ObjectId
  fromUserId: Schema.Types.ObjectId
  toUserId: Schema.Types.ObjectId
  units: number
  reason: string
  status: PositionTransferStatus
  restricted: boolean
  makerId: string
  checkerId?: string
  expiresAt: Date
  version: number
  executedAt?: Date
  reversedAt?: Date
  decisionReason?: string
  auditMetadata: {
    createdBy: string
    approvedBy?: string
    rejectedBy?: string
    cancelledBy?: string
    reversedBy?: string
    reversalReason?: string
    sourceVersionAtReservation: number
  }
  history: IPositionTransferHistoryEvent[]
  createdAt: Date
  updatedAt: Date
}

const HistoryEventSchema = new Schema<IPositionTransferHistoryEvent>(
  {
    event: { type: String, required: true, trim: true },
    actorId: { type: String, trim: true },
    at: { type: Date, required: true, default: Date.now },
    reason: { type: String, trim: true },
  },
  { _id: false },
)

const PositionTransferRequestSchema = new Schema<IPositionTransferRequest>(
  {
    sourcePositionId: {
      type: Schema.Types.ObjectId,
      ref: "PoolInvestment",
      required: true,
      index: true,
    },
    poolId: {
      type: Schema.Types.ObjectId,
      ref: "InvestmentPool",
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
        message: "Transfer units must be a positive integer.",
      },
    },
    reason: {
      type: String,
      required: true,
      trim: true,
      maxlength: 500,
    },
    status: {
      type: String,
      enum: [
        "PENDING",
        "PENDING_APPROVAL",
        "APPROVED",
        "EXECUTED",
        "REJECTED",
        "CANCELLED",
        "EXPIRED",
        "REVERSED",
      ],
      default: "PENDING",
      index: true,
    },
    restricted: {
      type: Boolean,
      required: true,
      default: false,
    },
    makerId: {
      type: String,
      required: true,
      trim: true,
      index: true,
    },
    checkerId: {
      type: String,
      trim: true,
      index: true,
    },
    expiresAt: {
      type: Date,
      required: true,
      index: true,
    },
    version: {
      type: Number,
      required: true,
      default: 0,
      min: 0,
    },
    executedAt: { type: Date },
    reversedAt: { type: Date },
    decisionReason: { type: String, trim: true, maxlength: 500 },
    auditMetadata: {
      createdBy: { type: String, required: true, trim: true },
      approvedBy: { type: String, trim: true },
      rejectedBy: { type: String, trim: true },
      cancelledBy: { type: String, trim: true },
      reversedBy: { type: String, trim: true },
      reversalReason: { type: String, trim: true },
      sourceVersionAtReservation: { type: Number, required: true, min: 0 },
    },
    history: { type: [HistoryEventSchema], default: [] },
  },
  { timestamps: true },
)

PositionTransferRequestSchema.index({ poolId: 1, status: 1, createdAt: -1 })
PositionTransferRequestSchema.index({ sourcePositionId: 1, status: 1 })
PositionTransferRequestSchema.index({ status: 1, expiresAt: 1 })

export default (mongoose.models.PositionTransferRequest ||
  mongoose.model<IPositionTransferRequest>(
    "PositionTransferRequest",
    PositionTransferRequestSchema,
  )) as mongoose.Model<IPositionTransferRequest>
