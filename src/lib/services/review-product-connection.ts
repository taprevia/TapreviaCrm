/**
 * Explicit product-level connection to central Review Management
 * (Phase 4D.4 for Cards, extended to Google Review Standee in 4D.6).
 *
 * Central-only writes: the connection may select central or update the one
 * product-specific Google destination. Content overrides are never written.
 * Stored legacy/hybrid values remain untouched. It never touches aliases,
 * public URLs, entitlement data or rotation history.
 */

import Card from '@/models/Card';
import Standee from '@/models/Standee';
import { getReviewProductForUser } from '@/lib/services/review-product-eligibility';
import { getSavedReviewSettings } from '@/lib/services/review-management-settings';
import { resolveReviewSettings } from '@/lib/services/review-settings-resolver';
import { resolveStandeeEffectiveReviewSettings } from '@/lib/services/review-standee-settings';
import { isSupportedGoogleReviewUrl } from '@/lib/validation/google-review-url';
import type { ReviewProductConnectionInput } from '@/lib/validation/review-settings';
import {
  TWO_PROFILE_STANDEE_SLUG,
  googleReviewSlotIndex,
  isWellFormedTwoProfileStandee,
} from '@/lib/services/two-profile-standee';

export type ReviewProductConnectionResult =
  | {
      ok: true;
      source: 'legacy' | 'central' | 'hybrid' | 'destination';
      revision: number;
      slotRevision?: number;
      effective: {
        enabled: boolean;
        googleReviewUrl: string;
        category: string;
        languages: string[];
        styleMode: 'fixed' | 'varied';
        lengthMode: 'fixed' | 'varied';
      };
    }
  | {
      ok: false;
      status: 400 | 403 | 404 | 409;
      code: 'VALIDATION_ERROR' | 'FORBIDDEN' | 'NOT_FOUND' | 'CONFLICT';
      message: string;
    };

export async function connectReviewProduct(args: {
  userId: string;
  assignmentId: string;
  input: ReviewProductConnectionInput;
}): Promise<ReviewProductConnectionResult> {
  const lookup = await getReviewProductForUser(args.userId, args.assignmentId);
  if (!lookup.ok) {
    if (lookup.reason === 'invalid') {
      return { ok: false, status: 400, code: 'VALIDATION_ERROR', message: 'Invalid assignment id' };
    }
    if (lookup.reason === 'forbidden') {
      return {
        ok: false,
        status: 403,
        code: 'FORBIDDEN',
        message: 'This product is not eligible for review management',
      };
    }
    return { ok: false, status: 404, code: 'NOT_FOUND', message: 'Product assignment not found' };
  }
  const product = lookup.product;
  if (!product.productGrantsReview) {
    return {
      ok: false,
      status: 403,
      code: 'FORBIDDEN',
      message: 'This product does not include the Review Assistant',
    };
  }
  if (!product.eligible) {
    return {
      ok: false,
      status: 400,
      code: 'VALIDATION_ERROR',
      message: 'This product is not an active review host',
    };
  }

  // Central-only: legacy/hybrid content writes are no longer accepted. Old
  // clients that used hybrid only for a Google destination are tolerated and
  // routed through the destination-only path below; any content key is a clear
  // validation error. Stored legacy/hybrid values remain untouched.
  if (args.input.source === 'legacy') {
    return {
      ok: false,
      status: 400,
      code: 'VALIDATION_ERROR',
      message:
        'Central Review Management controls review content. Product-specific legacy review settings cannot be enabled.',
    };
  }

  let destinationUrl: string | null = null;
  if (args.input.source === 'hybrid') {
    const overrides = args.input.overrides ?? {};
    const contentKeys = Object.keys(overrides).filter(
      (key) => key !== 'googleReviewUrl'
    );
    if (contentKeys.length > 0) {
      return {
        ok: false,
        status: 400,
        code: 'VALIDATION_ERROR',
        message:
          'Central Review Management controls review content. Only a product Google Review destination can be saved.',
      };
    }
    destinationUrl = (overrides.googleReviewUrl ?? '').trim() || null;
    if (!destinationUrl) {
      return {
        ok: false,
        status: 400,
        code: 'VALIDATION_ERROR',
        message: 'A Google Review destination is required.',
      };
    }
  }

  if (args.input.source === 'destination') {
    destinationUrl = (args.input.destination?.googleReviewUrl ?? '').trim() || null;
    if (!destinationUrl) {
      return {
        ok: false,
        status: 400,
        code: 'VALIDATION_ERROR',
        message: 'A Google Review destination is required.',
      };
    }
  }

  const target =
    product.instanceType === 'standee'
      ? await Standee.findById(product.standeeId)
          .select(
            '_id userId productKey maxProfiles fixedProfiles cardId panelQr reviewSettingsVersion reviewOverrides socialQrs'
          )
          .lean<{
            _id: unknown;
            userId: unknown;
            productKey?: string;
            maxProfiles?: number;
            fixedProfiles?: string[];
            cardId?: unknown;
            panelQr?: unknown;
            reviewSettingsVersion?: number;
            reviewOverrides?: unknown;
            socialQrs?: Array<{
              qrId?: string;
              platform?: string;
              destinationUrl?: string;
              revision?: number;
            }>;
          } | null>()
      : await Card.findById(product.cardId)
          .select('_id reviewAssistant reviewSettingsVersion reviewOverrides')
          .lean<{
            _id: unknown;
            reviewAssistant?: unknown;
            reviewSettingsVersion?: number;
            reviewOverrides?: unknown;
          } | null>();

  if (!target) {
    return { ok: false, status: 404, code: 'NOT_FOUND', message: 'Product host not found' };
  }

  const isTwoProfile = product.catalogProductSlug === TWO_PROFILE_STANDEE_SLUG;
  const currentRevision =
    typeof target.reviewSettingsVersion === 'number' ? target.reviewSettingsVersion : 0;

  // Existing products keep the standee-wide `revision` CAS contract unchanged.
  // TWO_PROFILE_STANDEE uses its per-slot revision so independent slots do not
  // block each other; the standee-wide version still increments and is returned.
  if (
    !isTwoProfile &&
    args.input.revision !== undefined &&
    args.input.revision !== currentRevision
  ) {
    return {
      ok: false,
      status: 409,
      code: 'CONFLICT',
      message: 'This product changed elsewhere. Refresh the product list and try again.',
    };
  }

  if (isTwoProfile && destinationUrl) {
    if (
      typeof args.input.slotRevision !== 'number' ||
      !Number.isSafeInteger(args.input.slotRevision) ||
      args.input.slotRevision < 0
    ) {
      return {
        ok: false,
        status: 400,
        code: 'VALIDATION_ERROR',
        message: 'A valid expected slot revision is required',
      };
    }
    if (
      product.instanceType !== 'standee' ||
      !isWellFormedTwoProfileStandee(target as Record<string, unknown>)
    ) {
      return {
        ok: false,
        status: 400,
        code: 'VALIDATION_ERROR',
        message: 'This assignment has invalid immutable slot configuration',
      };
    }
  }

  const isTwoProfileDestination = isTwoProfile && destinationUrl !== null;
  const nextRevision = currentRevision + 1;
  const versionFilter =
    currentRevision === 0
      ? { $or: [{ reviewSettingsVersion: 0 }, { reviewSettingsVersion: { $exists: false } }] }
      : { reviewSettingsVersion: currentRevision };

  // Destination-only write. This never changes reviewSettingsSource, never
  // writes content overrides, and never touches publication settings.
  if (destinationUrl) {
    if (!isSupportedGoogleReviewUrl(destinationUrl)) {
      return {
        ok: false,
        status: 400,
        code: 'VALIDATION_ERROR',
        message: 'Enter a supported Google review link.',
      };
    }

    const set: Record<string, unknown> = {
      ...(isTwoProfileDestination ? {} : { reviewSettingsVersion: nextRevision }),
      reviewSettingsUpdatedAt: new Date(),
      reviewSettingsUpdatedBy: args.userId,
    };

    let slotFilter: Record<string, unknown> | null = null;
    if (product.instanceType === 'standee') {
      const slots = (target as {
        socialQrs?: Array<{ qrId?: string; platform?: string; revision?: number }>;
      }).socialQrs ?? [];
      const index = googleReviewSlotIndex(slots);
      if (index < 0) {
        return {
          ok: false,
          status: 400,
          code: 'VALIDATION_ERROR',
          message: 'This standee has no Google Review profile slot.',
        };
      }
      const slot = slots[index];
      set[`socialQrs.${index}.destinationUrl`] = destinationUrl;
      if (isTwoProfile) {
        const expectedRevision = args.input.slotRevision!;
        if (
          typeof slot.revision !== 'number' ||
          !Number.isSafeInteger(slot.revision) ||
          slot.revision < 0
        ) {
          return {
            ok: false,
            status: 409,
            code: 'CONFLICT',
            message: 'Slot revision state is unavailable. Refresh and retry.',
          };
        }
        set[`socialQrs.${index}.revision`] = expectedRevision + 1;
        slotFilter = {
          [`socialQrs.${index}.qrId`]: slot.qrId,
          [`socialQrs.${index}.platform`]: slot.platform,
          [`socialQrs.${index}.revision`]: expectedRevision,
        };
      }
    } else {
      // Destination is the one product-specific field that remains writable.
      // It is stored in the existing override slot so the effective resolver
      // can keep using it without rewriting content overrides.
      set['reviewOverrides.googleReviewUrl'] = destinationUrl;
    }

    const filter = slotFilter
      ? { _id: target._id, ...slotFilter }
      : { _id: target._id, ...versionFilter };
    const conflict = {
      ok: false as const,
      status: 409 as const,
      code: 'CONFLICT' as const,
      message: 'This product changed elsewhere. Refresh the product list and try again.',
    };
    const effective = {
      enabled: product.reviewAssistantEnabled,
      googleReviewUrl: destinationUrl,
      category: '',
      languages: [],
      styleMode: 'fixed' as const,
      lengthMode: 'fixed' as const,
    };

    if (isTwoProfileDestination && slotFilter) {
      // Independent slot CAS decides the destination race, while the
      // standee-wide review version is incremented atomically (never assigned
      // from a stale pre-read) so it keeps its monotonic semantics.
      const updatedDoc = await Standee.findOneAndUpdate(
        filter,
        { $set: set, $inc: { reviewSettingsVersion: 1 } },
        { new: true, runValidators: true }
      )
        .select('reviewSettingsVersion')
        .lean<{ reviewSettingsVersion?: number } | null>();
      if (!updatedDoc) return conflict;
      const actualRevision =
        typeof updatedDoc.reviewSettingsVersion === 'number'
          ? updatedDoc.reviewSettingsVersion
          : currentRevision + 1;
      return {
        ok: true,
        source: 'destination',
        revision: actualRevision,
        slotRevision: args.input.slotRevision! + 1,
        effective,
      };
    }

    const updated =
      product.instanceType === 'standee'
        ? await Standee.updateOne(filter, { $set: set }, { runValidators: true })
        : await Card.updateOne(filter, { $set: set }, { runValidators: true });

    if (updated.modifiedCount !== 1) return conflict;

    return {
      ok: true,
      source: 'destination',
      revision: nextRevision,
      ...(slotFilter ? { slotRevision: args.input.slotRevision! + 1 } : {}),
      effective,
    };
  }

  // Central connection. Content/publication remain central; stored legacy and
  // hybrid values are preserved for rollback/audit and are never unset.
  const saved = await getSavedReviewSettings(args.userId);
  if (!saved.saved) {
    return {
      ok: false,
      status: 400,
      code: 'VALIDATION_ERROR',
      message: 'Save central Review Management settings before connecting a product.',
    };
  }
  const centralSettings = {
    schemaVersion: saved.schemaVersion,
    general: saved.settings.general,
    content: saved.settings.content,
  };

  const effective =
    product.instanceType === 'standee'
      ? resolveStandeeEffectiveReviewSettings({
          standee: {
            _id: target._id,
            userId: (target as { userId?: unknown }).userId,
            reviewSettingsSource: 'central',
            reviewOverrides: (target as { reviewOverrides?: unknown }).reviewOverrides,
          },
          googleReviewUrl: product.standeeGoogleReviewUrl ?? '',
          source: 'central',
          centralSettings,
        })
      : resolveReviewSettings({
          card: { reviewAssistant: (target as { reviewAssistant?: unknown }).reviewAssistant },
          source: 'central',
          centralSettings,
        });

  if (effective.enabled && effective.languages.length === 0) {
    return {
      ok: false,
      status: 400,
      code: 'VALIDATION_ERROR',
      message: 'At least one language is required when Review Assistant is enabled.',
    };
  }

  const update = {
    $set: {
      reviewSettingsSource: 'central',
      reviewSettingsVersion: nextRevision,
      reviewSettingsUpdatedAt: new Date(),
      reviewSettingsUpdatedBy: args.userId,
    },
  };

  const updated =
    product.instanceType === 'standee'
      ? await Standee.updateOne({ _id: target._id, ...versionFilter }, update, {
          runValidators: true,
        })
      : await Card.updateOne({ _id: target._id, ...versionFilter }, update, {
          runValidators: true,
        });

  if (updated.modifiedCount !== 1) {
    return {
      ok: false,
      status: 409,
      code: 'CONFLICT',
      message: 'This product changed elsewhere. Refresh the product list and try again.',
    };
  }

  return {
    ok: true,
    source: 'central',
    revision: nextRevision,
    effective: {
      enabled: effective.enabled,
      googleReviewUrl: effective.googleReviewUrl,
      category: effective.category ?? '',
      languages: effective.languages,
      styleMode: effective.styleMode,
      lengthMode: effective.lengthMode,
    },
  };
}
