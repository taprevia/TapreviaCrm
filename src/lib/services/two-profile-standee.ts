/**
 * Narrow helpers for TWO_PROFILE_STANDEE only.
 *
 * The product has two admin-selected, permanently ordered profile slots. All
 * platform-derived capabilities must come from the immutable socialQrs platform
 * values, never from account-wide merged capabilities or shared profile links.
 */

import type { CapabilityId } from '@/config/capabilities';
import { STANDEE_PLATFORMS } from '@/lib/constants';

export const TWO_PROFILE_STANDEE_PRODUCT_ID = 'TWO_PROFILE_STANDEE';
export const TWO_PROFILE_STANDEE_SLUG = 'two-profile-standee';

export const TWO_PROFILE_PLATFORMS = [
  'instagram',
  'facebook',
  'whatsapp',
  'google_review',
] as const;

export type TwoProfilePlatform = (typeof TWO_PROFILE_PLATFORMS)[number];

const TWO_PROFILE_PLATFORM_SET: ReadonlySet<string> = new Set(TWO_PROFILE_PLATFORMS);

const BASE_CAPABILITIES: readonly CapabilityId[] = [
  'qr',
  'standee',
  'standee_multi_profile',
  'standee_analytics',
  'standee_dynamic_link',
  'dynamic_link',
  'multi_language',
];

const PLATFORM_CAPABILITIES: Readonly<Record<TwoProfilePlatform, readonly CapabilityId[]>> = {
  instagram: ['instagram'],
  facebook: ['facebook'],
  whatsapp: ['whatsapp'],
  google_review: [
    'google_review',
    'review_gate',
    'review_ai_suggestions',
    'review_analytics',
  ],
};

export interface SlotLike {
  qrId?: unknown;
  platform?: unknown;
  destinationUrl?: unknown;
  label?: unknown;
  revision?: unknown;
}

export interface TwoProfileStandeeLike {
  productKey?: unknown;
  maxProfiles?: unknown;
  fixedProfiles?: unknown;
  socialQrs?: unknown;
  cardId?: unknown;
  panelQr?: unknown;
}

export type PlatformParseResult =
  | { ok: true; platforms: [TwoProfilePlatform, TwoProfilePlatform] }
  | { ok: false; error: string };

export function isTwoProfilePlatform(value: unknown): value is TwoProfilePlatform {
  return typeof value === 'string' && TWO_PROFILE_PLATFORM_SET.has(value);
}

/** Strict parser: exact values, exact count, no dedupe, no normalization. */
export function parseTwoProfilePlatforms(value: unknown): PlatformParseResult {
  if (!Array.isArray(value)) {
    return { ok: false, error: 'Exactly two platforms are required' };
  }
  if (value.length !== 2) {
    return { ok: false, error: 'Exactly two platforms are required' };
  }
  if (!value.every(isTwoProfilePlatform)) {
    return { ok: false, error: 'Unsupported platform selected' };
  }
  if (value[0] === value[1]) {
    return { ok: false, error: 'Duplicate platforms are not allowed' };
  }
  return { ok: true, platforms: [value[0], value[1]] };
}

export function areTwoProfilePlatforms(value: unknown): boolean {
  return parseTwoProfilePlatforms(value).ok;
}

export function hasGoogleReviewSlot(slots: readonly SlotLike[] | null | undefined): boolean {
  return (slots ?? []).some(
    (slot) => String(slot?.platform ?? '').trim().toLowerCase() === 'google_review'
  );
}

export function googleReviewSlotIndex(
  slots: readonly SlotLike[] | null | undefined
): number {
  return (slots ?? []).findIndex(
    (slot) => String(slot?.platform ?? '').trim().toLowerCase() === 'google_review'
  );
}

/** Capabilities derived exclusively from immutable assigned slots. */
export function getTwoProfileStandeeCapabilities(
  slots: readonly SlotLike[] | null | undefined
): CapabilityId[] {
  const capabilities = new Set<CapabilityId>(BASE_CAPABILITIES);
  const parsed = parseTwoProfilePlatforms(
    (slots ?? []).map((slot) => String(slot?.platform ?? '').trim().toLowerCase())
  );
  if (!parsed.ok) return [...capabilities];
  for (const platform of parsed.platforms) {
    for (const capability of PLATFORM_CAPABILITIES[platform]) {
      capabilities.add(capability);
    }
  }
  return [...capabilities];
}

/** Fails closed for TWO_PROFILE_STANDEE unless the whole slot shape is valid. */
export function standeeGrantsReview(
  slug: string | undefined,
  standee: TwoProfileStandeeLike | null | undefined
): boolean {
  if (String(slug ?? '').trim().toLowerCase() !== TWO_PROFILE_STANDEE_SLUG) return false;
  const slots = standee?.socialQrs;
  if (!isWellFormedTwoProfileStandee(standee) || !Array.isArray(slots)) return false;
  const parsed = parseTwoProfilePlatforms(
    (slots as readonly SlotLike[]).map((slot) => String(slot?.platform ?? '').trim().toLowerCase())
  );
  return parsed.ok && parsed.platforms.includes('google_review');
}

/** Shape check used by all new-product write paths. */
export function isWellFormedTwoProfileStandee(standee: TwoProfileStandeeLike | null | undefined): boolean {
  if (!standee) return false;
  if (standee.productKey !== TWO_PROFILE_STANDEE_PRODUCT_ID) return false;
  if (standee.maxProfiles !== 2 || standee.cardId) return false;
  if (!Array.isArray(standee.socialQrs) || standee.socialQrs.length !== 2) return false;
  if (!Array.isArray(standee.fixedProfiles) || standee.fixedProfiles.length !== 2) return false;
  if (!standee.panelQr || typeof (standee.panelQr as { qrId?: unknown }).qrId !== 'string') {
    return false;
  }

  const parsed = parseTwoProfilePlatforms(standee.fixedProfiles);
  if (!parsed.ok) return false;

  return standee.socialQrs.every((slot, index) => {
    const entry = slot as SlotLike;
    return (
      typeof entry.qrId === 'string' &&
      entry.qrId.length > 0 &&
      entry.platform === parsed.platforms[index] &&
      (entry.revision === undefined ||
        (typeof entry.revision === 'number' &&
          Number.isSafeInteger(entry.revision) &&
          entry.revision >= 0))
    );
  });
}

export function platformLabel(platform: TwoProfilePlatform): string {
  return STANDEE_PLATFORMS.find((entry) => entry.id === platform)?.name ?? platform;
}
