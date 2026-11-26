import mongoose, { Schema } from 'mongoose';

export type AssignmentIdempotencyStatus =
  | 'in_progress'
  | 'reconciling'
  | 'completed'
  | 'failed';

/**
 * Durable operation state for TWO_PROFILE_STANDEE assignment only.
 *
 * Exactly one explicit index is declared: the unique operation key. No other
 * collection, index or existing schema is changed by this feature.
 */
const AssignmentIdempotencySchema = new Schema(
  {
    key: { type: String, required: true, trim: true },
    operationType: {
      type: String,
      required: true,
      enum: ['ASSIGN_TWO_PROFILE_STANDEE'],
    },
    adminId: { type: String, required: true },
    userId: { type: String, default: '' },
    customerEmail: { type: String, default: '' },
    customerName: { type: String, default: '' },
    catalogProductId: { type: String, required: true },
    productSlug: { type: String, required: true },
    payloadHash: { type: String, required: true },
    confirmedPlatforms: { type: [String], default: [] },
    status: {
      type: String,
      required: true,
      enum: ['in_progress', 'reconciling', 'completed', 'failed'],
      default: 'in_progress',
    },
    leaseExpiresAt: { type: Date, default: null },
    leaseOwner: { type: String, default: '' },
    attempts: { type: Number, default: 0, min: 0 },
    lastError: { type: String, default: '' },
    // Provisioning identities are persisted BEFORE any record is created so a
    // crash can be reconciled without generating duplicate identities.
    provisioning: {
      standeeId: { type: String, default: '' },
      userProductId: { type: String, default: '' },
      routeSlug: { type: String, default: '' },
      panelQrId: { type: String, default: '' },
      socialQrIds: { type: [String], default: [] },
      publicSlug: { type: String, default: '' },
    },
    result: {
      standeeId: { type: String, default: '' },
      userProductId: { type: String, default: '' },
      publicSlug: { type: String, default: '' },
    },
    completedAt: { type: Date, default: null },
  }
);

AssignmentIdempotencySchema.index({ key: 1 }, { unique: true });

export default mongoose.models.AssignmentIdempotency ||
  mongoose.model('AssignmentIdempotency', AssignmentIdempotencySchema);
