/**
 * Durable idempotency for TWO_PROFILE_STANDEE assignment only.
 *
 * The operation record is the authority for a retry: identities are claimed
 * before provisioning, and reconciliation reuses those identities instead of
 * generating new records. The unique `key` index arbitrates concurrent claims.
 *
 * Readiness is checked once per process (never per request) and fails closed:
 * without a genuinely unique key index there is no safe arbitration primitive.
 * Legacy products never touch this module.
 */

import { createHash } from 'crypto';
import mongoose from 'mongoose';
import AssignmentIdempotency from '@/models/AssignmentIdempotency';
import CatalogProduct from '@/models/CatalogProduct';
import Standee from '@/models/Standee';
import User from '@/models/User';
import UserProduct from '@/models/UserProduct';
import type { TwoProfileConfirmationInput } from '@/lib/validation/catalog';
import {
  TWO_PROFILE_STANDEE_PRODUCT_ID,
  TWO_PROFILE_STANDEE_SLUG,
  isWellFormedTwoProfileStandee,
  parseTwoProfilePlatforms,
} from '@/lib/services/two-profile-standee';
import {
  allocateStandeeRouteSlug,
  assignUserProduct,
  verifyTwoProfileStandeePublicSlug,
  type TwoProfileProvisioningIdentities,
} from '@/lib/services/user-product-assignment';
import { generateQrId } from '@/lib/utils';

const LEASE_MS = 2 * 60 * 1000;

type UserDoc = ReturnType<typeof User.hydrate>;
type CatalogDoc = ReturnType<typeof CatalogProduct.hydrate>;
type OperationDoc = InstanceType<typeof AssignmentIdempotency>;

/** No fields beyond the approved provisioning identity container. */
export type TwoProfileOperationProvisioning = TwoProfileProvisioningIdentities;

export interface TwoProfileIdempotentAssignArgs {
  user: UserDoc;
  catalogItem: CatalogDoc;
  quantity: number;
  notes?: string;
  assignedBy: string;
  operationKey: string;
  confirmation: TwoProfileConfirmationInput | undefined;
  platforms: unknown;
  /** Customer identity from the surrounding admin operation. */
  customerNameForBinding: string;
  customerEmailForBinding?: string;
  /** Included in the payload binding only by customer creation (never a password). */
  urlSlugForBinding?: string;
  /**
   * Internal: customer creation already claimed the operation lease and owns
   * the heartbeat. The assignment reuses that lease and does not finalize it.
   */
  lease?: { workerId: string; recordId: string };
}

export type TwoProfileIdempotentResult =
  | {
      ok: true;
      status: 200 | 201;
      data: Record<string, unknown> & {
        userProduct: unknown;
        standee?: unknown;
        replayed?: boolean;
      };
    }
  | { ok: false; status: 400 | 409 | 500 | 503; error: string };

interface OperationPayload {
  adminId: string;
  userId: string;
  customerName: string;
  customerEmail: string;
  catalogProductId: string;
  productSlug: string;
  quantity: number;
  platforms: string[];
  confirmation: TwoProfileConfirmationInput;
  urlSlug?: string;
}

interface BuildPayloadArgs {
  adminId: string;
  userId: string;
  customerName: string;
  customerEmail?: string;
  catalogProductId: string;
  productSlug: string;
  quantity: number;
  platforms: unknown;
  confirmation: TwoProfileConfirmationInput | undefined;
  urlSlug?: string;
}

type BuildPayloadResult =
  | { ok: true; payload: OperationPayload; platforms: [string, string] }
  | { ok: false; error: string };

interface ClaimArgs extends Omit<BuildPayloadArgs, 'userId'> {
  operationKey: string;
}

export type TwoProfileCustomerClaimResult =
  | {
      ok: true;
      status: 'created' | 'claimed' | 'completed';
      record: OperationDoc;
      provisioning: TwoProfileOperationProvisioning;
      workerId: string;
      payload: OperationPayload;
    }
  | { ok: false; status: 400 | 409 | 503; error: string };

interface LeaseHeartbeat {
  wasLost(): boolean;
  stop(): void;
}

let readinessPromise: Promise<boolean> | null = null;

function failure(status: 400 | 409 | 500 | 503, error: string): TwoProfileIdempotentResult {
  return { ok: false, status, error };
}

function safeError(error: unknown): string {
  if (error instanceof Error) return error.message.slice(0, 300);
  return 'Provisioning failed';
}

function canonicalPayloadHash(payload: OperationPayload): string {
  return createHash('sha256')
    .update(JSON.stringify({ version: 1, ...payload }))
    .digest('hex');
}

/**
 * One cached index inspection per process. Deployed runtimes use autoIndex:false,
 * so the unique key index must be created by the documented maintenance step.
 * A missing/broken index disables TWO_PROFILE_STANDEE writes (fail closed) but
 * leaves all legacy assignment paths untouched.
 */
async function inspectTwoProfileReadiness(): Promise<boolean> {
  try {
    const indexes = (await AssignmentIdempotency.collection.indexes()) as Array<{
      key?: Record<string, unknown>;
      unique?: boolean;
    }>;
    return indexes.some(
      (index) =>
        index.unique === true &&
        index.key !== undefined &&
        Object.keys(index.key).length === 1 &&
        index.key.key === 1
    );
  } catch {
    return false;
  }
}

export function isTwoProfileAssignmentReady(): Promise<boolean> {
  if (!readinessPromise) readinessPromise = inspectTwoProfileReadiness();
  return readinessPromise;
}

function buildPayload(input: BuildPayloadArgs): BuildPayloadResult {
  if (!input.confirmation) return { ok: false, error: 'A confirmed assignment payload is required' };
  if (input.confirmation.productName !== '2 Profile Standee') {
    return { ok: false, error: 'Confirmed product does not match the submitted product' };
  }
  if (input.confirmation.customerName.trim() !== input.customerName.trim()) {
    return { ok: false, error: 'Confirmed customer does not match the submitted customer' };
  }
  const submittedEmail = input.customerEmail?.trim().toLowerCase() ?? '';
  const confirmedEmail = input.confirmation.customerEmail?.trim().toLowerCase() ?? '';
  if (confirmedEmail && confirmedEmail !== submittedEmail) {
    return { ok: false, error: 'Confirmed customer does not match the submitted customer' };
  }
  const parsed = parseTwoProfilePlatforms(input.platforms);
  if (!parsed.ok) return { ok: false, error: parsed.error };
  if (
    input.confirmation.platforms.length !== parsed.platforms.length ||
    input.confirmation.platforms.some((platform, index) => platform !== parsed.platforms[index])
  ) {
    return { ok: false, error: 'Confirmed platforms and order do not match the submitted selection' };
  }
  if (input.productSlug !== TWO_PROFILE_STANDEE_SLUG) {
    return { ok: false, error: 'This operation is only valid for TWO_PROFILE_STANDEE' };
  }
  if (input.quantity !== 1) {
    return { ok: false, error: 'Each two-profile standee assignment must use its own operation' };
  }

  const payload: OperationPayload = {
    adminId: input.adminId,
    userId: input.userId,
    customerName: input.customerName.trim(),
    customerEmail: submittedEmail,
    catalogProductId: input.catalogProductId,
    productSlug: TWO_PROFILE_STANDEE_SLUG,
    quantity: input.quantity,
    platforms: [...parsed.platforms],
    confirmation: input.confirmation,
  };
  if (input.urlSlug !== undefined) payload.urlSlug = input.urlSlug;
  return { ok: true, payload, platforms: [parsed.platforms[0], parsed.platforms[1]] };
}

function rawProvisioning(record: OperationDoc): Record<string, unknown> | null {
  const doc = (record as unknown as { _doc?: { provisioning?: Record<string, unknown> } })._doc;
  const provisioning = doc?.provisioning ?? (record.provisioning as unknown as Record<string, unknown>);
  return provisioning && typeof provisioning === 'object' ? provisioning : null;
}

function readProvisioning(record: OperationDoc): TwoProfileOperationProvisioning | null {
  const raw = rawProvisioning(record);
  if (!raw) return null;
  const standeeId = String(raw.standeeId ?? '');
  const userProductId = String(raw.userProductId ?? '');
  const routeSlug = String(raw.routeSlug ?? '');
  const panelQrId = String(raw.panelQrId ?? '');
  const socialQrIds = Array.isArray(raw.socialQrIds) ? raw.socialQrIds.map(String) : [];
  if (
    !mongoose.isValidObjectId(standeeId) ||
    !mongoose.isValidObjectId(userProductId) ||
    !routeSlug ||
    !panelQrId ||
    socialQrIds.length !== 2 ||
    socialQrIds.some((id) => !id)
  ) {
    return null;
  }
  return {
    standeeId,
    userProductId,
    routeSlug,
    panelQrId,
    socialQrIds,
    publicSlug: String(raw.publicSlug ?? ''),
  };
}

async function findOperation(key: string): Promise<OperationDoc | null> {
  try {
    return await AssignmentIdempotency.findOne({ key });
  } catch {
    return null;
  }
}

async function claimOperationLease(
  record: OperationDoc,
  workerId: string
): Promise<{ ok: true; record: OperationDoc } | { ok: false; status: 409 | 503; error: string }> {
  const now = new Date();
  try {
    const claimed = await AssignmentIdempotency.findOneAndUpdate(
      {
        _id: record._id,
        status: { $in: ['in_progress', 'reconciling', 'failed'] },
        $or: [{ leaseExpiresAt: null }, { leaseExpiresAt: { $lte: now } }],
      },
      {
        $set: {
          status: 'reconciling',
          leaseExpiresAt: new Date(now.getTime() + LEASE_MS),
          leaseOwner: workerId,
          lastError: '',
        },
        $inc: { attempts: 1 },
      },
      { new: true }
    );
    if (!claimed) {
      return {
        ok: false,
        status: 409,
        error: 'This assignment is already in progress. Retry after it completes.',
      };
    }
    return { ok: true, record: claimed };
  } catch {
    return { ok: false, status: 503, error: 'Assignment service is temporarily unavailable' };
  }
}

export function startTwoProfileLeaseHeartbeat(
  recordId: unknown,
  workerId: string
): LeaseHeartbeat {
  let lost = false;
  const heartbeat = setInterval(async () => {
    try {
      const renewed = await AssignmentIdempotency.updateOne(
        { _id: recordId, status: 'reconciling', leaseOwner: workerId },
        { $set: { leaseExpiresAt: new Date(Date.now() + LEASE_MS) } }
      );
      if (renewed.modifiedCount !== 1) lost = true;
    } catch {
      lost = true;
    }
  }, Math.max(1000, Math.floor(LEASE_MS / 3)));
  if (typeof heartbeat.unref === 'function') heartbeat.unref();
  return {
    wasLost: () => lost,
    stop: () => clearInterval(heartbeat),
  };
}

async function createOperation(
  key: string,
  payload: OperationPayload,
  provisioning: TwoProfileOperationProvisioning
): Promise<OperationDoc | null> {
  try {
    return await AssignmentIdempotency.findOneAndUpdate(
      { key },
      {
        $setOnInsert: {
          key,
          operationType: 'ASSIGN_TWO_PROFILE_STANDEE',
          adminId: payload.adminId,
          userId: payload.userId,
          customerName: payload.customerName,
          customerEmail: payload.customerEmail,
          catalogProductId: payload.catalogProductId,
          productSlug: payload.productSlug,
          payloadHash: canonicalPayloadHash(payload),
          confirmedPlatforms: payload.platforms,
          status: 'in_progress',
          leaseExpiresAt: null,
          leaseOwner: '',
          attempts: 0,
          provisioning,
        },
      },
      { upsert: true, new: true, runValidators: true }
    );
  } catch (error) {
    if ((error as { code?: number }).code !== 11000) return null;
    return findOperation(key);
  }
}

/**
 * Customer creation claims the operation (and its stable customer identities)
 * BEFORE creating any User/Profile document. Payload validation happens first;
 * the unique key index arbitrates concurrent claims.
 */
export async function claimTwoProfileCustomerOperation(
  input: ClaimArgs
): Promise<TwoProfileCustomerClaimResult> {
  if (!isTwoProfileOperationKey(input.operationKey)) {
    return { ok: false, status: 400, error: 'A valid operation key is required' };
  }
  const key = input.operationKey.trim();

  // Validate all caller-provided data before any durable write. The userId is
  // a freshly claimed ObjectId; when a record already exists its persisted
  // identity is used for the binding instead.
  const provisional = buildPayload({ ...input, userId: new mongoose.Types.ObjectId().toString() });
  if (!provisional.ok) return { ok: false, status: 400, error: provisional.error };
  if (!(await isTwoProfileAssignmentReady())) {
    return { ok: false, status: 503, error: 'Assignment service is temporarily unavailable' };
  }

  let record = await findOperation(key);
  const userIdForBinding = record?.userId || provisional.payload.userId;
  const built = buildPayload({ ...input, userId: userIdForBinding });
  if (!built.ok) return { ok: false, status: 400, error: built.error };

  if (!record) {
    const provisioning: TwoProfileOperationProvisioning = {
      standeeId: new mongoose.Types.ObjectId().toString(),
      userProductId: new mongoose.Types.ObjectId().toString(),
      routeSlug: await allocateStandeeRouteSlug(),
      panelQrId: generateQrId(),
      socialQrIds: [generateQrId(), generateQrId()],
      publicSlug: '',
    };
    record = await createOperation(key, built.payload, provisioning);
    if (!record) {
      return { ok: false, status: 503, error: 'Assignment service is temporarily unavailable' };
    }
  }

  if (record.operationType !== 'ASSIGN_TWO_PROFILE_STANDEE') {
    return { ok: false, status: 409, error: 'This operation key belongs to a different operation.' };
  }
  if (record.payloadHash !== canonicalPayloadHash(built.payload)) {
    return { ok: false, status: 409, error: 'This operation key was already used with a different payload.' };
  }
  const provisioning = readProvisioning(record);
  if (!provisioning) {
    return { ok: false, status: 409, error: 'The stored operation has invalid provisioning identities.' };
  }
  if (record.status === 'completed') {
    return { ok: true, status: 'completed', record, provisioning, workerId: '', payload: built.payload };
  }

  const workerId = new mongoose.Types.ObjectId().toString();
  const claimed = await claimOperationLease(record, workerId);
  if (!claimed.ok) return { ok: false, status: claimed.status, error: claimed.error };
  return {
    ok: true,
    status: record.status === 'in_progress' ? 'created' : 'claimed',
    record: claimed.record,
    provisioning,
    workerId,
    payload: built.payload,
  };
}

async function hydrateCompleted(
  record: OperationDoc,
  expected: OperationPayload
): Promise<TwoProfileIdempotentResult> {
  const [userProductRaw, standeeRaw] = await Promise.all([
    UserProduct.findById(record.result.userProductId).lean(),
    Standee.findById(record.result.standeeId).lean(),
  ]);
  const userProduct = userProductRaw as unknown as {
    _id?: unknown;
    userId?: unknown;
    catalogProductId?: unknown;
    standeeId?: unknown;
    status?: string;
  } | null;
  const standee = standeeRaw as unknown as {
    _id?: unknown;
    userId?: unknown;
    productKey?: unknown;
    maxProfiles?: unknown;
    fixedProfiles?: unknown;
    socialQrs?: unknown;
    panelQr?: unknown;
    publicSlug?: unknown;
  } | null;
  if (!userProduct || !standee) {
    return failure(409, 'The original assignment is incomplete. Retry with the same operation key.');
  }
  if (
    String(userProduct.userId) !== expected.userId ||
    String(userProduct.catalogProductId) !== expected.catalogProductId ||
    String(userProduct.standeeId) !== String(standee._id) ||
    userProduct.status !== 'active'
  ) {
    return failure(409, 'The original assignment does not match this operation.');
  }
  if (
    !isWellFormedTwoProfileStandee(standee as Record<string, unknown>) ||
    String(standee.productKey) !== TWO_PROFILE_STANDEE_PRODUCT_ID ||
    String(standee.userId) !== String(userProduct.userId)
  ) {
    return failure(409, 'The original assignment has invalid immutable slot data.');
  }
  const platforms = (standee.fixedProfiles ?? []) as string[];
  if (platforms.some((platform, index) => platform !== expected.platforms[index])) {
    return failure(409, 'The original assignment platforms do not match this operation.');
  }
  const expectedQrIds = record.provisioning.socialQrIds ?? [];
  const slots = standee.socialQrs as Array<{ qrId?: string }>;
  if (
    (standee.panelQr as { qrId?: string } | undefined)?.qrId !==
      record.provisioning.panelQrId ||
    slots.some((slot, index) => slot.qrId !== expectedQrIds[index])
  ) {
    return failure(409, 'The original QR identities do not match this operation.');
  }

  // Replay uses the authoritative persisted URL. Metadata written by this
  // feature must agree; empty legacy metadata is not backfilled.
  const publicSlug = String(standee.publicSlug ?? '');
  const persistedMetadata = String(record.provisioning.publicSlug ?? '');
  const resultMetadata = String(record.result.publicSlug ?? '');
  if (
    !publicSlug ||
    (persistedMetadata && persistedMetadata !== publicSlug) ||
    (resultMetadata && resultMetadata !== publicSlug)
  ) {
    return failure(409, 'The original assignment has an inconsistent public URL identity.');
  }
  try {
    await verifyTwoProfileStandeePublicSlug({
      standeeId: standee._id,
      ownerId: standee.userId,
      publicSlug,
    });
  } catch {
    return failure(409, 'The original assignment has an inconsistent public URL reservation.');
  }

  return {
    ok: true,
    status: 200,
    data: { userProduct, standee, replayed: true, twoProfile: true },
  };
}

export function isTwoProfileOperationKey(key: unknown): key is string {
  return typeof key === 'string' && /^[A-Za-z0-9_-]{8,120}$/.test(key.trim());
}

export async function assignTwoProfileStandee(
  input: TwoProfileIdempotentAssignArgs
): Promise<TwoProfileIdempotentResult> {
  if (!isTwoProfileOperationKey(input.operationKey)) {
    return failure(400, 'A valid operation key is required');
  }
  const key = input.operationKey.trim();
  const built = buildPayload({
    adminId: String(input.assignedBy),
    userId: String(input.user._id),
    customerName: input.customerNameForBinding,
    customerEmail: input.customerEmailForBinding,
    catalogProductId: String(input.catalogItem._id),
    productSlug: input.catalogItem.slug,
    quantity: input.quantity,
    platforms: input.platforms,
    confirmation: input.confirmation,
    urlSlug: input.urlSlugForBinding,
  });
  if (!built.ok) return failure(400, built.error);
  if (!(await isTwoProfileAssignmentReady())) {
    return failure(503, 'Assignment service is temporarily unavailable');
  }

  let record: OperationDoc | null = null;
  const workerId = input.lease?.workerId ?? new mongoose.Types.ObjectId().toString();

  if (input.lease) {
    try {
      record = await AssignmentIdempotency.findById(input.lease.recordId);
    } catch {
      return failure(503, 'Assignment service is temporarily unavailable');
    }
    const leaseExpiry = record?.leaseExpiresAt ? new Date(record.leaseExpiresAt).getTime() : 0;
    if (
      !record ||
      String(record.key) !== key ||
      record.operationType !== 'ASSIGN_TWO_PROFILE_STANDEE' ||
      String(record.leaseOwner) !== input.lease.workerId ||
      leaseExpiry <= Date.now()
    ) {
      return failure(409, 'Assignment lease was lost during provisioning. Retry with the same operation key.');
    }
  } else {
    record = await findOperation(key);
    if (!record) {
      const provisioning: TwoProfileOperationProvisioning = {
        standeeId: new mongoose.Types.ObjectId().toString(),
        userProductId: new mongoose.Types.ObjectId().toString(),
        routeSlug: await allocateStandeeRouteSlug(),
        panelQrId: generateQrId(),
        socialQrIds: [generateQrId(), generateQrId()],
        publicSlug: '',
      };
      record = await createOperation(key, built.payload, provisioning);
      if (!record) {
        return failure(503, 'Assignment service is temporarily unavailable');
      }
    }
  }

  if (!record) return failure(503, 'Assignment service is temporarily unavailable');
  if (record.operationType !== 'ASSIGN_TWO_PROFILE_STANDEE') {
    return failure(409, 'This operation key belongs to a different operation.');
  }
  if (record.payloadHash !== canonicalPayloadHash(built.payload)) {
    return failure(409, 'This operation key was already used with a different payload.');
  }

  if (record.status === 'completed') {
    try {
      return await hydrateCompleted(record, built.payload);
    } catch {
      return failure(503, 'Assignment service is temporarily unavailable');
    }
  }

  if (!input.lease) {
    const claimed = await claimOperationLease(record, workerId);
    if (!claimed.ok) return failure(claimed.status, claimed.error);
    record = claimed.record;
  }

  const provisioning = readProvisioning(record);
  if (!provisioning) {
    return failure(409, 'The stored operation has invalid provisioning identities.');
  }

  // External lessors (customer creation) keep their own heartbeat; an expired
  // lease only enables takeover after a crash, never during active work.
  const heartbeat = input.lease
    ? { wasLost: () => false, stop: () => undefined }
    : startTwoProfileLeaseHeartbeat(record._id, workerId);

  try {
    const result = await assignUserProduct({
      user: input.user,
      catalogItem: input.catalogItem,
      quantity: 1,
      notes: input.notes,
      assignedBy: input.assignedBy,
      platforms: built.payload.platforms,
      twoProfile: {
        platforms: [built.platforms[0], built.platforms[1]],
        provisioning,
        reuseExisting: true,
      },
    });
    if (!result.ok) {
      const reconciliationError = new Error(result.error) as Error & { status?: number };
      reconciliationError.status = result.status;
      throw reconciliationError;
    }
    if (heartbeat.wasLost()) {
      throw new Error('Assignment lease was lost during provisioning');
    }

    const standee = result.data.standee;
    const publicSlug = String((standee as { publicSlug?: string } | undefined)?.publicSlug ?? '');
    if (!publicSlug) {
      throw new Error('Could not verify a durable public URL for this assignment');
    }

    if (input.lease) {
      // The customer-creation lessor finalizes the whole operation later, but
      // the authoritative URL must be persisted under this worker's lease now.
      // matchedCount is used rather than modifiedCount: a replay after a crash
      // may re-write the identical slug, which is not a lost lease.
      const metadata = await AssignmentIdempotency.updateOne(
        {
          _id: record._id,
          status: 'reconciling',
          leaseOwner: workerId,
          leaseExpiresAt: { $gt: new Date() },
        },
        { $set: { 'provisioning.publicSlug': publicSlug } }
      );
      if (metadata.matchedCount !== 1 || heartbeat.wasLost()) {
        throw new Error('Assignment lease was lost while recording the public URL');
      }
      const fresh = await AssignmentIdempotency.findById(record._id).lean<{
        status?: string;
        leaseOwner?: string;
        leaseExpiresAt?: Date | null;
        provisioning?: { publicSlug?: string };
      } | null>();
      if (
        !fresh ||
        String(fresh.status ?? '') !== 'reconciling' ||
        String(fresh.leaseOwner ?? '') !== workerId ||
        !fresh.leaseExpiresAt ||
        new Date(fresh.leaseExpiresAt).getTime() <= Date.now() ||
        String(fresh.provisioning?.publicSlug ?? '') !== publicSlug
      ) {
        throw new Error('Assignment lease was lost while recording the public URL');
      }
    } else {
      const completed = await AssignmentIdempotency.updateOne(
        { _id: record._id, status: 'reconciling', leaseOwner: workerId },
        {
          $set: {
            status: 'completed',
            leaseExpiresAt: null,
            leaseOwner: '',
            completedAt: new Date(),
            'provisioning.publicSlug': publicSlug,
            result: {
              standeeId: String((standee as { _id?: unknown })?._id ?? provisioning.standeeId),
              userProductId: String(result.data.userProduct._id),
              publicSlug,
            },
          },
        }
      );
      if (completed.modifiedCount !== 1) {
        const fresh = await AssignmentIdempotency.findById(record._id);
        if (fresh?.status === 'completed') return await hydrateCompleted(fresh, built.payload);
        return failure(409, 'The operation state changed during assignment. Retry safely.');
      }
    }

    return {
      ok: true,
      status: 201,
      data: { ...result.data, replayed: false, twoProfile: true },
    };
  } catch (error) {
    if (input.lease) {
      // A lost lease must never overwrite a result finalized by the new owner.
      await AssignmentIdempotency.updateOne(
        { _id: record._id, status: 'reconciling', leaseOwner: workerId },
        { $set: { lastError: safeError(error) } }
      ).catch(() => undefined);
    } else {
      try {
        await AssignmentIdempotency.updateOne(
          { _id: record._id, status: 'reconciling', leaseOwner: workerId },
          {
            $set: {
              status: 'failed',
              leaseExpiresAt: null,
              leaseOwner: '',
              lastError: safeError(error),
            },
          }
        );
      } catch {
        return failure(503, 'Assignment service is temporarily unavailable');
      }
    }
    const upstreamStatus = (error as { status?: unknown }).status;
    const status: 400 | 409 | 500 =
      upstreamStatus === 400 || upstreamStatus === 409 ? upstreamStatus : 500;
    return failure(status, 'Assignment could not be completed. Retry with the same operation key.');
  } finally {
    heartbeat.stop();
  }
}

/** Customer creation finalizes the operation after every product is provisioned. */
export async function finalizeTwoProfileCustomerOperation(input: {
  recordId: unknown;
  workerId: string;
}): Promise<{ ok: boolean; status?: 409 | 503; error?: string }> {
  let record: OperationDoc | null;
  try {
    record = await AssignmentIdempotency.findById(input.recordId);
  } catch {
    return { ok: false, status: 503, error: 'Assignment service is temporarily unavailable' };
  }
  if (!record || record.status === 'completed') return { ok: true };
  const provisioning = readProvisioning(record);
  if (!provisioning) {
    return { ok: false, status: 409, error: 'The stored operation has invalid provisioning identities.' };
  }
  const publicSlug = provisioning.publicSlug;
  if (!publicSlug) {
    return { ok: false, status: 409, error: 'The stored operation has no public URL identity.' };
  }
  try {
    const finalized = await AssignmentIdempotency.updateOne(
      { _id: input.recordId, status: 'reconciling', leaseOwner: input.workerId },
      {
        $set: {
          status: 'completed',
          leaseExpiresAt: null,
          leaseOwner: '',
          completedAt: new Date(),
          'provisioning.publicSlug': publicSlug,
          result: {
            standeeId: provisioning.standeeId,
            userProductId: provisioning.userProductId,
            publicSlug,
          },
        },
      }
    );
    if (finalized.modifiedCount === 1) return { ok: true };
    const fresh = await AssignmentIdempotency.findById(input.recordId);
    if (fresh?.status === 'completed') return { ok: true };
    return { ok: false, status: 409, error: 'The operation state changed during creation. Retry safely.' };
  } catch {
    return { ok: false, status: 503, error: 'Assignment service is temporarily unavailable' };
  }
}

/** Releases a claimed operation only while this worker still owns the lease. */
export async function failTwoProfileCustomerOperation(
  recordId: unknown,
  workerId: string,
  error: unknown
): Promise<void> {
  await AssignmentIdempotency.updateOne(
    { _id: recordId, status: 'reconciling', leaseOwner: workerId },
    {
      $set: {
        status: 'failed',
        leaseExpiresAt: null,
        leaseOwner: '',
        lastError: safeError(error),
      },
    }
  ).catch(() => undefined);
}

/** Used by customer creation to detect a retry of an already-claimed operation. */
export async function findTwoProfileOperation(key: unknown): Promise<{
  ok: boolean;
  status?: number;
  record?: InstanceType<typeof AssignmentIdempotency>;
}> {
  if (!isTwoProfileOperationKey(key)) return { ok: false };
  try {
    const record = await AssignmentIdempotency.findOne({ key: key.trim() });
    return { ok: true, record: record ?? undefined };
  } catch {
    return { ok: false, status: 503 };
  }
}
