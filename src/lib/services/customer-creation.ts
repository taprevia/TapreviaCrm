import mongoose from 'mongoose';
import Card from '@/models/Card';
import Profile from '@/models/Profile';
import Standee from '@/models/Standee';
import User from '@/models/User';
import UserProduct from '@/models/UserProduct';
import CatalogProduct from '@/models/CatalogProduct';
import { assignUserProduct } from '@/lib/services/user-product-assignment';
import {
  assignTwoProfileStandee,
  claimTwoProfileCustomerOperation,
  failTwoProfileCustomerOperation,
  finalizeTwoProfileCustomerOperation,
  findTwoProfileOperation,
  isTwoProfileOperationKey,
  startTwoProfileLeaseHeartbeat,
} from '@/lib/services/assignment-idempotency';
import { TWO_PROFILE_STANDEE_SLUG } from '@/lib/services/two-profile-standee';
import type { TwoProfileConfirmationInput } from '@/lib/validation/catalog';
import { findCardByUid, normalizeCardUidInput, uidConflictForUser } from '@/lib/services/card-identity';
import { ensureUserBizSlug } from '@/lib/services/human-url';

/**
 * Transactional admin customer creation.
 *
 * Customer + products + physical-card bindings are ONE logical operation. The
 * deployment is a standalone MongoDB (no replica set), so multi-document
 * transactions are unavailable; we instead preflight every conflict BEFORE any
 * write and compensate (roll back) every record created by this call if any
 * later step fails. A partial customer is never left behind.
 *
 *   BEGIN (preflight) → Create User → Create Profile → Create UserProducts
 *   + bind Cards → COMMIT | ROLLBACK (compensate all side effects)
 *
 * TWO_PROFILE_STANDEE is the sole exception to the write order: its durable
 * operation record (including all stable identities) is claimed first so a
 * crash can resume with the exact same User/Profile/Product ObjectIds.
 */

type CardMaterial = 'pvc' | 'metal' | 'wooden';

export interface CreateCustomerProductInput {
  catalogProductId: string;
  quantity?: number;
  cardUid?: string;
  platforms?: string[];
  notes?: string;
  material?: CardMaterial;
  operationKey?: string;
  confirmation?: TwoProfileConfirmationInput;
}

export interface CreateCustomerArgs {
  name: string;
  email: string;
  password: string;
  /** Optional explicit company public URL slug, set by the admin at creation. */
  urlSlug?: string;
  products: CreateCustomerProductInput[];
  assignedBy: string;
}

export type CreateCustomerResult =
  | { ok: true; status: 201; data: Record<string, unknown> }
  | { ok: false; status: number; error: string };

type AssignedResult =
  | Awaited<ReturnType<typeof assignUserProduct>>
  | Awaited<ReturnType<typeof assignTwoProfileStandee>>;

type UserDoc = InstanceType<typeof User>;

function userSummary(user: UserDoc): Record<string, unknown> {
  return {
    _id: user._id,
    name: user.name,
    email: user.email,
    role: user.role,
    status: user.status,
    customerId: user.customerId,
    bizSlug: user.bizSlug,
  };
}

/** Compensating rollback of every side-effect created by this call. */
async function compensateCreated(
  userId: unknown,
  products: AssignedResult[],
  reuseUser = false,
  durableOperationKey?: string
): Promise<void> {
  // Durable TWO_PROFILE_STANDEE operations are never compensated: their
  // identities and customer are the recovery source for a retry. Deleting them
  // here would strand an idempotency record, including one that failed midway.
  const isDurableTwoProfile = (entry: AssignedResult) =>
    entry.ok && (entry.data as { twoProfile?: unknown }).twoProfile === true;
  const hasDurableTwoProfile = products.some(isDurableTwoProfile);
  let durableOperationRecorded = false;
  if (durableOperationKey && isTwoProfileOperationKey(durableOperationKey)) {
    try {
      durableOperationRecorded = Boolean(
        (await findTwoProfileOperation(durableOperationKey)).record
      );
    } catch {
      durableOperationRecorded = true;
    }
  }
  const released = new Set<string>();

  for (const entry of [...products].reverse()) {
    if (!entry.ok || isDurableTwoProfile(entry)) continue;
    const { userProduct, card, standee, cardCreated } = entry.data;
    if (userProduct?.cardId) {
      await UserProduct.deleteOne({ _id: userProduct._id }).catch(() => undefined);
    }
    if (card) {
      if (cardCreated) {
        await Card.deleteOne({ _id: card._id }).catch(() => undefined);
      } else if (!released.has(card._id.toString())) {
        released.add(card._id.toString());
        await Card.updateOne(
          { _id: card._id, assignedUserId: userId },
          {
            $set: {
              assignedUserId: null,
              userId: null,
              status: 'unassigned',
              isActive: false,
              kind: 'profile',
            },
          }
        ).catch(() => undefined);
      }
    }
    if (standee) {
      await Standee.deleteOne({ _id: standee._id }).catch(() => undefined);
    }
  }

  if (!reuseUser && !hasDurableTwoProfile && !durableOperationRecorded) {
    await Profile.deleteOne({ userId }).catch(() => undefined);
    await User.deleteOne({ _id: userId }).catch(() => undefined);
  }
}

export async function createCustomerWithProducts(
  args: CreateCustomerArgs
): Promise<CreateCustomerResult> {
  const email = args.email.trim().toLowerCase();

  // Legacy customer creation keeps its original duplicate-email ordering. A
  // request carrying a possible durable operation key is resolved by that key,
  // never by email alone.
  if (
    !args.products.some((product) => isTwoProfileOperationKey(product.operationKey)) &&
    (await User.exists({ email }))
  ) {
    return { ok: false, status: 409, error: 'Email already registered' };
  }

  // ── Preflight: resolve authoritative product definitions + validate UIDs ──
  // This runs before any durable claim or customer record write.
  const results: Array<{ input: CreateCustomerProductInput; item: unknown }> = [];
  const usedUids = new Set<string>();

  for (const input of args.products) {
    const item = await CatalogProduct.findById(input.catalogProductId);
    if (!item) {
      return { ok: false, status: 400, error: 'Invalid product.' };
    }
    if (!item.active) {
      return { ok: false, status: 400, error: `Product '${item.name}' is inactive.` };
    }
    if (
      item.slug !== TWO_PROFILE_STANDEE_SLUG &&
      (input.operationKey || input.confirmation)
    ) {
      return {
        ok: false,
        status: 400,
        error: 'Operation keys and confirmations are only valid for TWO_PROFILE_STANDEE.',
      };
    }

    if (item.category === 'card') {
      const cardUid = input.cardUid?.trim();
      // A card product may be created WITHOUT a physical card UID — the
      // assignment is then DIGITAL-FIRST: assignUserProduct mints a synthetic
      // `DIGITAL-…` UID and provisions a real Card so the customer can
      // configure, preview and find it on the portal immediately (a later
      // hardware bind only swaps the cardUid in place). Only SUPPLIED UIDs
      // need conflict preflight; an absent UID has no hardware identity to
      // validate and cannot collide with anything.
      if (cardUid) {
        const normalized = normalizeCardUidInput(cardUid);
        if (!normalized) {
          return { ok: false, status: 400, error: `Invalid Card UID for '${item.name}'.` };
        }
        if (usedUids.has(normalized)) {
          return {
            ok: false,
            status: 409,
            error: 'This Card UID is already used for another selected product.',
          };
        }
        usedUids.add(normalized);

        // UID must not already be bound to another customer.
        const existingCard = await findCardByUid(normalized);
        if (existingCard) {
          const { blocked } = uidConflictForUser(existingCard, '');
          if (blocked) {
            return {
              ok: false,
              status: 409,
              error: 'This Card UID is already assigned to another customer.',
            };
          }
        }
      }
    }

    results.push({ input, item });
  }

  const twoProfileEntry = results.find(
    ({ input, item }) =>
      isTwoProfileOperationKey(input.operationKey) &&
      (item as { slug?: string }).slug === TWO_PROFILE_STANDEE_SLUG
  );
  const twoProfileInput = twoProfileEntry?.input;
  const urlSlugBinding = args.urlSlug?.trim() || '';

  // A customer-creation retry is identified ONLY by its durable operation key.
  // Never recover a customer by email alone, and never bind an operation to an
  // unrelated existing account.
  if (twoProfileInput) {
    const operation = await findTwoProfileOperation(twoProfileInput.operationKey);
    if (!operation.ok) {
      return {
        ok: false,
        status: operation.status ?? 503,
        error: 'Assignment service is temporarily unavailable',
      };
    }
    if (operation.record) {
      if (operation.record.customerEmail && operation.record.customerEmail !== email) {
        return { ok: false, status: 409, error: 'Operation key belongs to a different customer' };
      }
      const claimedUserId = String(operation.record.userId ?? '');
      if (claimedUserId) {
        const claimedUser = await User.findById(claimedUserId).select('email name').lean<{
          email?: string;
          name?: string;
        } | null>();
        if (claimedUser) {
          if (
            String(claimedUser.email ?? '').toLowerCase() !== email ||
            String(claimedUser.name ?? '') !== args.name.trim()
          ) {
            return { ok: false, status: 409, error: 'Operation key belongs to a different customer' };
          }
        }
      }
      const emailOwner = await User.findOne({ email }).select('_id').lean<{ _id: unknown } | null>();
      if (emailOwner && claimedUserId && String(emailOwner._id) !== claimedUserId) {
        return { ok: false, status: 409, error: 'Operation key belongs to a different customer' };
      }
    } else if (await User.exists({ email })) {
      return { ok: false, status: 409, error: 'Email already registered' };
    }
  } else if (await User.exists({ email })) {
    return { ok: false, status: 409, error: 'Email already registered' };
  }

  // The claim validates confirmation, product, platforms and payload binding
  // BEFORE it writes the operation record. Password is never part of the hash.
  const claim = twoProfileInput
    ? await claimTwoProfileCustomerOperation({
        operationKey: twoProfileInput.operationKey ?? '',
        adminId: String(args.assignedBy),
        customerName: args.name,
        customerEmail: email,
        urlSlug: urlSlugBinding,
        catalogProductId: twoProfileInput.catalogProductId,
        productSlug: TWO_PROFILE_STANDEE_SLUG,
        quantity:
          typeof twoProfileInput.quantity === 'number' && Number.isInteger(twoProfileInput.quantity)
            ? Math.min(Math.max(twoProfileInput.quantity, 1), 99)
            : 1,
        platforms: twoProfileInput.platforms,
        confirmation: twoProfileInput.confirmation,
      })
    : null;

  if (claim && !claim.ok) {
    return { ok: false, status: claim.status, error: claim.error };
  }

  if (claim?.ok && claim.status === 'completed') {
    // Replay the original result from the durable operation identity without
    // creating any new record or storing a second response snapshot.
    const claimedUserId = String(claim.record.userId ?? '');
    const user = mongoose.isValidObjectId(claimedUserId)
      ? await User.findById(claimedUserId)
      : null;
    if (!user || String(user.email).toLowerCase() !== email) {
      return { ok: false, status: 409, error: 'Original customer could not be recovered' };
    }
    const catalogItem = twoProfileEntry?.item as InstanceType<typeof CatalogProduct> | undefined;
    if (!catalogItem) {
      return { ok: false, status: 409, error: 'Original product could not be recovered' };
    }
    const replay = await assignTwoProfileStandee({
      user,
      catalogItem,
      quantity: 1,
      notes: twoProfileInput?.notes,
      assignedBy: args.assignedBy,
      operationKey: twoProfileInput!.operationKey ?? '',
      confirmation: twoProfileInput?.confirmation,
      platforms: twoProfileInput?.platforms,
      customerNameForBinding: user.name,
      customerEmailForBinding: user.email,
      urlSlugForBinding: urlSlugBinding,
    });
    if (!replay.ok) return { ok: false, status: replay.status, error: replay.error };
    return {
      ok: true,
      status: 201,
      data: {
        user: userSummary(user),
        products: [replay.data],
        cardCount: 0,
        standeeCount: replay.data.standee ? 1 : 0,
      },
    };
  }

  const heartbeat =
    claim?.ok && claim.workerId
      ? startTwoProfileLeaseHeartbeat(claim.record._id, claim.workerId)
      : null;
  let user: UserDoc | null = null;
  const created: AssignedResult[] = [];

  const stillOwned = () => !heartbeat || !heartbeat.wasLost();

  async function provisionCustomerIdentity(): Promise<
    { ok: true; user: UserDoc } | { ok: false; status: 409 | 503; error: string }
  > {
    const durableUserId = claim?.ok ? String(claim.record.userId ?? '') : '';
    if (claim?.ok && !mongoose.isValidObjectId(durableUserId)) {
      return { ok: false, status: 409, error: 'The stored operation has no customer identity.' };
    }
    // Durable operations own stable identities before any write. Legacy calls
    // keep their original behavior: fresh ObjectIds generated here and never
    // persisted as an idempotency operation.
    const userId = claim?.ok ? durableUserId : new mongoose.Types.ObjectId().toString();
    // Profile identity is derived from the same customer identity; no extra
    // idempotency field is introduced. User/Profile are separate collections.
    const profileId = userId;

    let found = await User.findById(userId);
    if (found) {
      if (
        String(found.email).toLowerCase() !== email ||
        String(found.name) !== args.name.trim()
      ) {
        return { ok: false, status: 409, error: 'Operation key belongs to a different customer' };
      }
    } else {
      if (await User.exists({ email })) {
        return { ok: false, status: 409, error: 'Email already registered' };
      }
      if (!stillOwned()) throw new Error('Customer lease was lost during provisioning');
      try {
        found = await User.create({
          _id: userId,
          name: args.name.trim(),
          email,
          passwordHash: args.password,
          role: 'customer',
          status: 'active',
        });
      } catch (error) {
        if ((error as { code?: number }).code === 11000) {
          found = await User.findById(userId);
          if (
            !found ||
            String(found.email).toLowerCase() !== email ||
            String(found.name) !== args.name.trim()
          ) {
            return { ok: false, status: 409, error: 'Email already registered' };
          }
        } else {
          throw error;
        }
      }
    }
    if (!found) return { ok: false, status: 503, error: 'Customer identity could not be recovered' };
    if (!stillOwned()) throw new Error('Customer lease was lost during provisioning');

    let profile = await Profile.findById(profileId);
    if (profile && String(profile.userId) !== String(found._id)) {
      return { ok: false, status: 409, error: 'The stored profile identity belongs to another customer.' };
    }
    if (!profile) {
      const byUser = await Profile.findOne({ userId: found._id });
      if (byUser) {
        profile = byUser; // Never overwrite an existing profile.
      } else {
        if (!stillOwned()) throw new Error('Customer lease was lost during provisioning');
        try {
          profile = await Profile.create({
            _id: profileId,
            userId: found._id,
            personalInfo: { fullName: args.name.trim() },
          });
        } catch (error) {
          if ((error as { code?: number }).code === 11000) {
            profile = await Profile.findById(profileId);
            if (!profile || String(profile.userId) !== String(found._id)) {
              return { ok: false, status: 409, error: 'Profile identity was claimed by another customer.' };
            }
          } else {
            throw error;
          }
        }
      }
    }
    if (!profile) return { ok: false, status: 503, error: 'Profile could not be recovered' };
    if (!stillOwned()) throw new Error('Customer lease was lost during provisioning');

    // Every customer owns a company profile slug from day one (Part B). An
    // admin-supplied URL slug is used verbatim as the allocation base; when
    // omitted the slug is derived from the creation name via the shared
    // idempotent allocator — a later company-name change never regenerates it.
    await ensureUserBizSlug(found, urlSlugBinding || found.name);
    if (!stillOwned()) throw new Error('Customer lease was lost during provisioning');
    return { ok: true, user: found };
  }

  try {
    const identity = await provisionCustomerIdentity();
    if (!identity.ok) {
      if (claim?.ok && claim.workerId) {
        await failTwoProfileCustomerOperation(claim.record._id, claim.workerId, identity.error);
      }
      return { ok: false, status: identity.status, error: identity.error };
    }
    user = identity.user;

    for (const { input, item } of results) {
      const catalogItem = item as InstanceType<typeof CatalogProduct>;
      const quantity =
        typeof input.quantity === 'number' && Number.isInteger(input.quantity)
          ? Math.min(Math.max(input.quantity, 1), 99)
          : 1;

      const result = catalogItem.slug === TWO_PROFILE_STANDEE_SLUG
        ? await assignTwoProfileStandee({
            user,
            catalogItem,
            quantity,
            notes: input.notes,
            assignedBy: args.assignedBy,
            operationKey: input.operationKey ?? '',
            confirmation: input.confirmation,
            platforms: input.platforms,
            customerNameForBinding: user.name,
            customerEmailForBinding: user.email,
            urlSlugForBinding: urlSlugBinding,
            lease:
              claim?.ok &&
              claim.workerId &&
              input === twoProfileInput &&
              catalogItem.slug === TWO_PROFILE_STANDEE_SLUG
                ? { workerId: claim.workerId, recordId: String(claim.record._id) }
                : undefined,
          })
        : await assignUserProduct({
            user,
            catalogItem,
            quantity,
            cardUid: input.cardUid?.trim() || undefined,
            platforms: Array.isArray(input.platforms) ? input.platforms : undefined,
            notes: input.notes,
            assignedBy: args.assignedBy,
            material: input.material,
          });
      if (!result.ok) {
        if (claim?.ok && claim.workerId) {
          await failTwoProfileCustomerOperation(claim.record._id, claim.workerId, result.error);
        }
        await compensateCreated(
          user._id,
          [...created, result],
          false,
          twoProfileInput?.operationKey
        );
        return { ok: false, status: result.status, error: result.error };
      }
      created.push(result);
    }

    const cardCount = created.filter((r) => r.ok && r.data.card).length;
    const standeeCount = created.filter((r) => r.ok && r.data.standee).length;

    const data: Record<string, unknown> = {
      user: userSummary(user),
      products: created.filter((r) => r.ok).map((r) => r.data),
      cardCount,
      standeeCount,
    };

    if (claim?.ok && claim.workerId) {
      if (!stillOwned()) throw new Error('Customer lease was lost during provisioning');
      const finalized = await finalizeTwoProfileCustomerOperation({
        recordId: claim.record._id,
        workerId: claim.workerId,
      });
      if (!finalized.ok) {
        await failTwoProfileCustomerOperation(claim.record._id, claim.workerId, finalized.error ?? 'finalization failed');
        return {
          ok: false,
          status: finalized.status ?? 500,
          error: finalized.error ?? 'The operation could not be completed. Retry with the same operation key.',
        };
      }
    }

    return { ok: true, status: 201, data };
  } catch (error) {
    if (claim?.ok && claim.workerId) {
      await failTwoProfileCustomerOperation(claim.record._id, claim.workerId, error);
    }
    if (user) {
      await compensateCreated(user._id, created, false, twoProfileInput?.operationKey).catch(() => undefined);
    }
    throw error;
  } finally {
    heartbeat?.stop();
  }
}
