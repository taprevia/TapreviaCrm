import mongoose from 'mongoose';
import Card from '@/models/Card';
import Profile from '@/models/Profile';
import PublicUrlReservation from '@/models/PublicUrlReservation';
import Standee from '@/models/Standee';
import User from '@/models/User';
import UserProduct from '@/models/UserProduct';
import CatalogProduct from '@/models/CatalogProduct';
import { deriveCardKind } from '@/lib/services/product-experience';
import { provisionCardForAssignment, allocateCardRouteSlug, allocateDigitalCardUid, findCardByUid } from '@/lib/services/card-identity';
import { ensureCardPublicSlug, ensureStandeePublicSlug, getPublicProductSlug } from '@/lib/services/human-url';
import { reservationIdentityMatches } from '@/lib/services/public-url-reservation';
import { STANDEE_PLATFORMS, getStandeePlatformById } from '@/lib/constants';
import { generateQrId } from '@/lib/utils';
import { generateUniqueTimestampUid } from '@/lib/uid';
import { isProductId, getProductDef, getProductCapabilities, getStandeeProfileConfig } from '@/config/products';
import { resolveCanonicalProductId } from '@/lib/services/product-identity';
import {
  TWO_PROFILE_STANDEE_PRODUCT_ID,
  hasGoogleReviewSlot,
  parseTwoProfilePlatforms,
} from '@/lib/services/two-profile-standee';

type UserDoc = ReturnType<typeof User.hydrate>;
type CatalogProductDoc = ReturnType<typeof CatalogProduct.hydrate>;
type UserProductDoc = ReturnType<typeof UserProduct.hydrate>;
type CardDoc = ReturnType<typeof Card.hydrate>;
type StandeeDoc = ReturnType<typeof Standee.hydrate>;

export interface AssignedProductData {
  userProduct: UserProductDoc;
  card?: CardDoc;
  standee?: StandeeDoc;
  /** True when the physical Card record was created during this call. */
  cardCreated?: boolean;
}

/**
 * Allocate a permanent standee route identifier for a NEW assignment.
 *
 * Mirrors `allocateCardRouteSlug`: timestamp UID checked against BOTH the
 * `routeSlug` and the new `uid` field so it can never collide with a legacy
 * routeSlug or a previously issued timestamp UID.
 */
export async function allocateStandeeRouteSlug(): Promise<string> {
  return generateUniqueTimestampUid(async (candidate) =>
    Boolean(
      await Standee.exists({ $or: [{ routeSlug: candidate }, { uid: candidate }] })
    )
  );
}

export type AssignUserProductResult =
  | { ok: true; status: 201; data: AssignedProductData }
  | { ok: false; status: number; error: string };

export interface TwoProfileProvisioningIdentities {
  standeeId: string;
  userProductId: string;
  routeSlug: string;
  panelQrId: string;
  socialQrIds: string[];
  publicSlug?: string;
}

export interface TwoProfileAssignmentInput {
  platforms: [string, string];
  provisioning: TwoProfileProvisioningIdentities;
  /** Reconciliation reuses identities persisted by a previous attempt. */
  reuseExisting?: boolean;
}

interface StandeePublicSlugRecord {
  _id?: unknown;
  userId?: unknown;
  publicSlug?: string | null;
}

async function verifyStandeeReservation(
  publicSlug: string,
  standeeId: unknown,
  ownerId: unknown
): Promise<void> {
  const reservation = await PublicUrlReservation.findOne({ path: publicSlug }).lean<{
    kind?: string;
    instanceId?: unknown;
    ownerId?: unknown;
    status?: string;
  } | null>();
  if (
    !reservationIdentityMatches(reservation, 'standee', standeeId) ||
    String(reservation?.ownerId ?? '') !== String(ownerId) ||
    reservation?.status === 'retired'
  ) {
    throw new Error(`Public path reservation does not match this standee: ${publicSlug}`);
  }
}

/**
 * Read-only identity check shared with the durable replay path. Never writes a
 * URL and never accepts a slug whose permanent reservation belongs elsewhere.
 */
export async function verifyTwoProfileStandeePublicSlug(input: {
  standeeId: unknown;
  publicSlug: string;
  ownerId?: unknown;
}): Promise<void> {
  const standee = (await Standee.findById(input.standeeId).lean()) as
    | StandeePublicSlugRecord
    | null;
  if (!standee) throw new Error('Standee not found for public URL verification');
  const persisted = String(standee.publicSlug ?? '');
  if (!persisted || persisted !== input.publicSlug) {
    throw new Error('Standee public URL does not match the operation');
  }
  if (input.ownerId && String(standee.userId ?? '') !== String(input.ownerId)) {
    throw new Error('Standee public URL owner does not match the operation');
  }
  await verifyStandeeReservation(persisted, standee._id, standee.userId);
}

/**
 * TWO_PROFILE_STANDEE-only URL reconciliation. An identity claimed by a prior
 * attempt is completed in place; a persisted slug is never regenerated or
 * renamed. Allocation only happens when no authoritative path exists yet.
 */
export async function reconcileTwoProfilePublicSlug(input: {
  standeeId: unknown;
  ownerId: unknown;
  expectedPublicSlug?: string;
}): Promise<string> {
  const standee = await Standee.findById(input.standeeId);
  if (!standee) throw new Error('Standee not found for public URL allocation');
  if (String(standee.userId ?? '') !== String(input.ownerId)) {
    throw new Error('Standee owner does not match this operation');
  }

  const persisted = String(standee.publicSlug ?? '');
  const expected = String(input.expectedPublicSlug ?? '');
  if (expected && persisted && expected !== persisted) {
    throw new Error('Stored standee public URL conflicts with this operation');
  }
  if (!persisted && expected) {
    // A crash after reservation but before the Standee update is recoverable
    // using the exact path already claimed by the operation.
    await verifyStandeeReservation(expected, standee._id, standee.userId);
    const filled = await Standee.updateOne(
      {
        _id: standee._id,
        $or: [{ publicSlug: { $exists: false } }, { publicSlug: '' }, { publicSlug: null }],
      },
      { $set: { publicSlug: expected } }
    );
    if (filled.modifiedCount !== 1) {
      const fresh = (await Standee.findById(standee._id).lean()) as StandeePublicSlugRecord | null;
      if (!fresh || String(fresh.publicSlug ?? '') !== expected) {
        throw new Error('Standee public URL changed during recovery');
      }
    }
  }

  const allocation = await ensureStandeePublicSlug(standee._id, standee.userId.toString());
  if (!allocation.assigned || !allocation.publicSlug) {
    throw new Error('Could not allocate a branded public URL for this standee');
  }
  await verifyTwoProfileStandeePublicSlug({
    standeeId: standee._id,
    ownerId: standee.userId,
    publicSlug: allocation.publicSlug,
  });
  return allocation.publicSlug;
}

interface AssignUserProductArgs {
  user: UserDoc;
  catalogItem: CatalogProductDoc;
  quantity: number;
  /**
   * Admin-supplied physical NFC card UID. When omitted the assignment is
   * DIGITAL-FIRST: a synthetic `DIGITAL-…` UID is minted so a real Card is
   * still provisioned and bound (see the `case 'card'` branch below).
   */
  cardUid?: string;
  platforms?: string[];
  notes?: string;
  assignedBy: string;
  material?: 'pvc' | 'metal' | 'wooden';
  twoProfile?: TwoProfileAssignmentInput;
}

/**
 * Fulfil a catalog purchase for a user. Creates side-effect records per category:
 * cards are atomically claimed and linked to the profile (physical UID, or a
 * synthetic digital-first UID when no hardware is supplied yet), standees generate panel +
 * social QRs, everything else only records the assignment.
 */
function productGrantsReview(catalogItem: { slug?: string }): boolean {
  const productId = resolveCanonicalProductId(catalogItem.slug);
  return productId ? getProductCapabilities(productId).includes('review_ai_suggestions') : false;
}

export async function assignUserProduct({
  user,
  catalogItem,
  quantity,
  cardUid,
  platforms,
  notes,
  assignedBy,
  material,
  twoProfile,
}: AssignUserProductArgs): Promise<AssignUserProductResult> {
  if (material === 'pvc') {
    return {
      ok: false,
      status: 400,
      error: 'PVC is no longer available for new assignments',
    };
  }
  switch (catalogItem.category) {
    case 'card': {
      const derivedKind = deriveCardKind(catalogItem.kind);
      if (!derivedKind) {
        return {
          ok: false,
          status: 400,
          error: `Product kind '${catalogItem.kind}' cannot be allocated to a Card`,
        };
      }

      // DIGITAL-FIRST ASSIGNMENT (no physical NFC card yet):
      //
      // A Card document is the only routable/previewable card — the vCards
      // dashboard reads the Card collection, and `unboundCardNeedsSetup` drives
      // "Setup Required" off `instance === null`. Leaving the assignment as a
      // bare `pendingConfig` row (cardId null) therefore produced a product the
      // customer could never configure into existence, preview, or find on the
      // portal. A card product sold WITHOUT a hardware UID now still gets a
      // real Card record: a synthetic `DIGITAL-…` UID is minted and the card is
      // provisioned/bound exactly like a physical one (timestamp route UID,
      // active + owned, human public URL, purchased name as its label).
      //
      // The initial config the old `pendingConfig` path carried (kind +
      // cardLabel) lands on the Card itself via `provisionCardForAssignment`,
      // so the assignment is a single source of truth from day one. When the
      // physical card is bound later the admin replaces ONLY `cardUid` in place
      // (see replaceCardForAssignment) — the permanent routeSlug/uid and public
      // URL are preserved, so nothing already shared or printed breaks.
      // Validate duplicate assignment BEFORE provisioning/mutating any card.
      // provisionCardForAssignment can change an existing Card.kind; a request
      // that ultimately returns 409 must not leave that mutation behind.
      if (cardUid) {
        const existingCard = await findCardByUid(cardUid);
        if (existingCard) {
          const duplicate = await UserProduct.findOne({
            userId: user._id,
            cardId: existingCard._id,
            status: 'active',
          })
            .select('_id')
            .lean<{ _id: unknown } | null>();
          if (duplicate) {
            return {
              ok: false,
              status: 409,
              error: 'This card is already assigned to this customer',
            };
          }
        }
      }

      const bindingUid = cardUid ?? (await allocateDigitalCardUid());

      // Snapshot a pre-existing Card before provisioning. If this operation
      // later fails (for example URL allocation), an already-owned card must
      // be restored rather than unbound/deactivated.
      const existingForUid = cardUid ? await findCardByUid(cardUid) : null;
      const existingSnapshot = existingForUid
        ? {
            name: existingForUid.name,
            cardLabel: existingForUid.cardLabel,
            kind: existingForUid.kind,
            setupComplete: existingForUid.setupComplete,
            reviewSettingsSource: existingForUid.reviewSettingsSource,
            reviewSettingsVersion: existingForUid.reviewSettingsVersion,
            userId: existingForUid.userId,
            assignedUserId: existingForUid.assignedUserId,
            status: existingForUid.status,
            isActive: existingForUid.isActive,
          }
        : null;

      // Provision + bind the card. A physical UID claims/binds directly (no
      // pre-registered inventory required); the synthetic digital UID does the
      // same for hardware-less sales.
      const provisioned = await provisionCardForAssignment({
        uid: bindingUid,
        userId: user._id.toString(),
        userName: user.name,
        productName: catalogItem.name,
        kind: derivedKind,
      });
      if (!provisioned.ok) {
        return { ok: false, status: provisioned.status, error: provisioned.error };
      }

      const assigned = provisioned.card;

      // Phase 4D.8 activation safety: the same physical Card must not create a
      // second active product assignment for the same customer. A card sold as
      // multiple units is represented by the assignment quantity, not duplicate
      // records. Removed assignments may be re-added intentionally.
      const existingAssignment = await UserProduct.findOne({
        userId: user._id,
        cardId: assigned._id,
        status: 'active',
      })
        .select('_id')
        .lean<{ _id: unknown } | null>();
      if (existingAssignment) {
        return {
          ok: false,
          status: 409,
          error: 'This card is already assigned to this customer',
        };
      }

      let createdUserProduct: { _id: unknown } | null = null;
      try {
        // Generate routeSlug if not set (permanent dynamic route identifier).
        if (!assigned.routeSlug) {
          assigned.routeSlug = await allocateCardRouteSlug();
          if (!assigned.uid) assigned.uid = assigned.routeSlug;
          await assigned.save();
        }

        await Profile.findOneAndUpdate(
          { userId: user._id },
          { $setOnInsert: { userId: user._id }, $set: { cardId: assigned._id } },
          { new: true, upsert: true }
        );

        // New review-capable products start on the central settings source.
        // Existing Cards are never modified; no central document is required
        // yet, and the resolver still falls back to legacy until one exists.
        if (provisioned.created && productGrantsReview(catalogItem)) {
          assigned.reviewSettingsSource = 'central';
          await assigned.save();
        }

        const userProduct = await UserProduct.create({
          userId: user._id,
          catalogProductId: catalogItem._id,
          cardId: assigned._id,
          quantity,
          unitPriceMinor: catalogItem.priceMinor,
          notes,
          assignedBy,
          material,
        });
        createdUserProduct = userProduct;

        // Phase 4D.9 concurrency reconciliation: the pre-insert guard above is
        // a read-then-write check, so two simultaneous requests can both pass
        // it before either record exists. Re-read after insert and keep only
        // the oldest active record. The losing request deletes only the record
        // it just created; historical records are never touched.
        const competingAssignment = await UserProduct.findOne({
          userId: user._id,
          cardId: assigned._id,
          status: 'active',
          _id: { $lt: userProduct._id },
        })
          .select('_id')
          .lean<{ _id: unknown } | null>();
        if (competingAssignment) {
          await UserProduct.deleteOne({ _id: userProduct._id });
          return {
            ok: false,
            status: 409,
            error: 'This card is already assigned to this customer',
          };
        }

        // Branded public URL allocation is required for canonical card
        // products. Never leave a new assignment without its public identity.
        const allocation = await ensureCardPublicSlug(assigned._id, user._id.toString());
        if (getPublicProductSlug(catalogItem.slug) && !allocation.assigned) {
          throw new Error('Could not allocate a branded public URL for this card');
        }

        return { ok: true, status: 201, data: { userProduct, card: assigned, cardCreated: provisioned.created } };
      } catch (error) {
        if (createdUserProduct) {
          await UserProduct.deleteOne({ _id: createdUserProduct._id }).catch(() => undefined);
        }
        // Roll back a card we provisioned fresh in this call; a card we only
        // claimed (idempotent path) is released back to the unbound pool.
        if (provisioned.created) {
          await Card.deleteOne({ _id: assigned._id }).catch(() => undefined);
        } else if (provisioned.wasOwned && existingSnapshot) {
          // Do not unbind/deactivate a pre-existing customer-owned card.
          // Restore only the fields this operation may have changed.
          await Card.updateOne(
            { _id: assigned._id },
            {
              $set: {
                name: existingSnapshot.name,
                cardLabel: existingSnapshot.cardLabel,
                kind: existingSnapshot.kind,
                setupComplete: existingSnapshot.setupComplete,
                reviewSettingsSource: existingSnapshot.reviewSettingsSource,
                reviewSettingsVersion: existingSnapshot.reviewSettingsVersion,
                userId: existingSnapshot.userId,
                assignedUserId: existingSnapshot.assignedUserId,
                status: existingSnapshot.status,
                isActive: existingSnapshot.isActive,
              },
            }
          ).catch(() => undefined);
        } else {
          await Card.updateOne(
            { _id: assigned._id, assignedUserId: user._id },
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
        throw error;
      }
    }
    case 'standee': {
      // Resolve the product's fixed slot configuration from the hard-coded
      // catalog. Multi-profile standees (ALL_IN_ONE_STANDEE_3/4) declare a
      // fixed set of profile types and slot counts. The customer may change a
      // slot's destination but never its profile type.
      const productId = catalogItem.slug.toUpperCase().replace(/-/g, '_');
      const def = isProductId(productId) ? getProductDef(productId) : null;
      const profileConfig = def ? getStandeeProfileConfig(productId) : null;
      const isBusinessProfileStandee = productId === 'BUSINESS_PROFILE_STANDEE';
      const isTwoProfileStandee = productId === TWO_PROFILE_STANDEE_PRODUCT_ID;

      let validPlatforms: string[];
      let maxProfiles: number;
      if (isTwoProfileStandee) {
        // Narrow bypass of the legacy all-four fallback. Exact order is
        // preserved and already validated by the idempotency layer.
        if (!twoProfile) {
          return {
            ok: false,
            status: 400,
            error: 'A confirmed two-profile assignment payload is required',
          };
        }
        const parsedPlatforms = parseTwoProfilePlatforms(twoProfile.platforms);
        if (!parsedPlatforms.ok) {
          return { ok: false, status: 400, error: parsedPlatforms.error };
        }
        validPlatforms = [...parsedPlatforms.platforms];
        maxProfiles = 2;
      } else {
        const fixedProfiles: string[] = profileConfig?.fixedProfiles?.length
          ? profileConfig.fixedProfiles
          : (Array.isArray(platforms) && platforms.length
              ? platforms
              : STANDEE_PLATFORMS.map((p) => p.id));
        validPlatforms = isBusinessProfileStandee
          ? []
          : Array.from(new Set(fixedProfiles.filter((p) => getStandeePlatformById(p))));
        maxProfiles = isBusinessProfileStandee
          ? 0
          : (profileConfig?.maxProfiles ?? fixedProfiles.length);
      }

      const routeSlug =
        (isTwoProfileStandee ? twoProfile!.provisioning.routeSlug : '') ||
        (await allocateStandeeRouteSlug());

      // Business Profile Standee is the QR-only physical format of the Premium
      // business profile. Provision one linked digital profile Card up-front so
      // the Standee can reference it and the assignment records both physical
      // identities on the single UserProduct row. The synthetic UID is always
      // freshly minted, so no existing customer Card is ever reused or claimed.
      let linkedCard: CardDoc | null = null;
      let linkedCardCreated = false;
      if (isBusinessProfileStandee) {
        const bindingUid = await allocateDigitalCardUid();
        const provisioned = await provisionCardForAssignment({
          uid: bindingUid,
          userId: user._id.toString(),
          userName: user.name,
          productName: catalogItem.name,
          kind: 'profile',
        });
        if (!provisioned.ok) {
          return { ok: false, status: provisioned.status, error: provisioned.error };
        }
        linkedCard = provisioned.card;
        linkedCardCreated = provisioned.created;
      }

      const reviewBySlots = isTwoProfileStandee
        ? hasGoogleReviewSlot(validPlatforms.map((platform) => ({ platform })))
        : productGrantsReview(catalogItem);

      const provisioning = isTwoProfileStandee ? twoProfile!.provisioning : null;
      const standeeId = provisioning?.standeeId || new mongoose.Types.ObjectId().toString();
      const panelQrId = provisioning?.panelQrId || generateQrId();
      const socialQrIds = provisioning?.socialQrIds ?? [];

      let standee = isTwoProfileStandee && twoProfile?.reuseExisting
        ? await Standee.findById(standeeId)
        : null;
      if (standee && isTwoProfileStandee && twoProfile?.reuseExisting) {
        const existing = standee as unknown as {
          userId?: unknown;
          productKey?: unknown;
          maxProfiles?: unknown;
          cardId?: unknown;
          routeSlug?: unknown;
          fixedProfiles?: unknown;
          panelQr?: { qrId?: unknown };
          socialQrs?: Array<{ qrId?: unknown; platform?: unknown }>;
        };
        const slots: Array<{ qrId?: unknown; platform?: unknown }> = Array.isArray(existing.socialQrs)
          ? existing.socialQrs
          : [];
        const fixed: unknown[] = Array.isArray(existing.fixedProfiles)
          ? existing.fixedProfiles
          : [];
        const matchesIdentity =
          String(existing.userId) === String(user._id) &&
          existing.productKey === TWO_PROFILE_STANDEE_PRODUCT_ID &&
          existing.maxProfiles === 2 &&
          !existing.cardId &&
          String(existing.routeSlug ?? '') === provisioning!.routeSlug &&
          String(existing.panelQr?.qrId ?? '') === provisioning!.panelQrId &&
          Array.isArray(existing.fixedProfiles) &&
          fixed.length === 2 &&
          fixed.every((platform, index) => platform === twoProfile.platforms[index]) &&
          Array.isArray(existing.socialQrs) &&
          slots.length === 2 &&
          slots.every(
            (slot, index) =>
              String(slot.qrId ?? '') === provisioning!.socialQrIds[index] &&
              String(slot.platform ?? '') === twoProfile.platforms[index]
          );
        if (!matchesIdentity) {
          return {
            ok: false,
            status: 409,
            error: 'The stored standee identity does not match this operation.',
          };
        }
      }
      if (!standee) {
        standee = await Standee.create({
          ...(isTwoProfileStandee ? { _id: standeeId } : {}),
          userId: user._id,
          // The purchased product name becomes the standee's public/title label
          // (Standy.displayName) so the CRM and the panel picker agree on its
          // name from day one. `name` remains the schema fallback.
          displayName: catalogItem.name,
          routeSlug,
          // Mirror the timestamp UID onto the dedicated `uid` field so resolvers
          // can dual-track legacy `routeSlug` and new timestamp identifiers.
          uid: routeSlug,
          productKey: isProductId(productId) ? productId : '',
          ...(isBusinessProfileStandee && linkedCard
            ? { cardId: linkedCard._id }
            : {}),
          maxProfiles,
          fixedProfiles: validPlatforms,
          panelQr: { qrId: panelQrId, qrColor: '#000000' },
          socialQrs: validPlatforms.map((platform, index) => ({
            qrId: socialQrIds[index] || generateQrId(),
            platform,
            qrColor: '#000000',
            label: getStandeePlatformById(platform)?.name ?? platform,
            ...(isTwoProfileStandee ? { revision: 0 } : {}),
          })),
          ...(reviewBySlots
            ? { reviewSettingsSource: 'central' as const }
            : {}),
        });
      }

      if (!standee) {
        return { ok: false, status: 500, error: 'Standee provisioning failed' };
      }

      const previousStandy = user.hasStandy;
      user.hasStandy = true;
      let createdUserProduct: { _id: unknown } | null = null;
      try {
        await user.save();

        const userProductId =
          provisioning?.userProductId || new mongoose.Types.ObjectId().toString();
        let userProduct = isTwoProfileStandee && twoProfile?.reuseExisting
          ? await UserProduct.findById(userProductId)
          : null;
        if (userProduct && isTwoProfileStandee && twoProfile?.reuseExisting) {
          const existing = userProduct as unknown as {
            userId?: unknown;
            catalogProductId?: unknown;
            standeeId?: unknown;
          };
          if (
            String(existing.userId) !== String(user._id) ||
            String(existing.catalogProductId) !== String(catalogItem._id) ||
            String(existing.standeeId) !== String(standee._id)
          ) {
            return {
              ok: false,
              status: 409,
              error: 'The stored assignment identity does not match this operation.',
            };
          }
        }
        if (!userProduct) {
          userProduct = await UserProduct.create({
            ...(isTwoProfileStandee ? { _id: userProductId } : {}),
            userId: user._id,
            catalogProductId: catalogItem._id,
            standeeId: standee._id,
            // Business Profile Standee also links its profile Card on the same
            // assignment so the Card is editable, review-entitled and surfaced
            // in My Products through the existing card path.
            ...(isBusinessProfileStandee && linkedCard
              ? { cardId: linkedCard._id }
              : {}),
            quantity,
            unitPriceMinor: catalogItem.priceMinor,
            notes,
            assignedBy,
          });
          createdUserProduct = userProduct;
        }

        // Branded public URL allocation is required for new standees. For
        // TWO_PROFILE_STANDEE the durable identity wins: the returned document
        // is refreshed after allocation so the immediate response carries the
        // same persisted slug as the idempotency result and the reservation.
        if (isTwoProfileStandee) {
          const publicSlug = await reconcileTwoProfilePublicSlug({
            standeeId: standee._id,
            ownerId: user._id,
            expectedPublicSlug: provisioning?.publicSlug ?? '',
          });
          const refreshed = await Standee.findById(standee._id);
          if (!refreshed) throw new Error('Standee disappeared during public URL allocation');
          standee = refreshed;
          if (provisioning) provisioning.publicSlug = publicSlug;
        } else {
          const allocation = await ensureStandeePublicSlug(standee._id, user._id.toString());
          if (!allocation.assigned) {
            throw new Error('Could not allocate a branded public URL for this standee');
          }
        }

        // Branded public URL for the linked business-profile Card (BPS only).
        // Mirrors the Premium card allocation so the profile has a human URL.
        if (isBusinessProfileStandee && linkedCard) {
          const cardAllocation = await ensureCardPublicSlug(
            linkedCard._id,
            user._id.toString()
          );
          if (getPublicProductSlug(catalogItem.slug) && !cardAllocation.assigned) {
            throw new Error('Could not allocate a branded public URL for the linked card');
          }
        }

        return { ok: true, status: 201, data: { userProduct, standee } };
      } catch (error) {
        // Reconciliation attempts must never delete identities created by a
        // previous attempt; the idempotency record remains authoritative.
        const mayRollback = !isTwoProfileStandee || !twoProfile?.reuseExisting;
        if (mayRollback && createdUserProduct) {
          await UserProduct.deleteOne({ _id: createdUserProduct._id }).catch(() => undefined);
        }
        // A standee with no linked UserProduct is an incorrectly claimed item —
        // remove it and restore the legacy hasStandy flag.
        if (mayRollback) {
          user.hasStandy = previousStandy;
          await user.save().catch(() => undefined);
          await Standee.deleteOne({ _id: standee._id });
        }
        // Clean up only the Card provisioned by THIS failed attempt. A card we
        // did not create is never deleted (linkedCardCreated guards this).
        if (isBusinessProfileStandee && linkedCard && linkedCardCreated) {
          await Card.deleteOne({ _id: linkedCard._id }).catch(() => undefined);
        }
        throw error;
      }
    }
    default: {
      const userProduct = await UserProduct.create({
        userId: user._id,
        catalogProductId: catalogItem._id,
        quantity,
        unitPriceMinor: catalogItem.priceMinor,
        notes,
        assignedBy,
      });

      return { ok: true, status: 201, data: { userProduct } };
    }
  }
}
