/**
 * Server-only fallback URL resolver for unavailable Review Cards.
 *
 * Callers invoke this only AFTER the normal public-card visibility, ownership,
 * entitlement and Review Assistant publication gates have decided not to render
 * the review experience. It never accepts a destination from the request; the
 * only source is the already-resolved Card's effective review settings, which
 * retain the product-specific Google Review URL even when publication is off.
 *
 * An unsafe URL, an internal redirect cycle, or a missing tenant owner returns
 * null so callers keep their existing 404/unavailable response.
 */

import { canonicalPublicBase } from '@/lib/public-base';
import { wouldRedirectLoop } from '@/lib/services/redirect-loop';
import { resolveEffectiveReviewSettings } from '@/lib/services/review-effective-settings';
import { isSafeExternalUrl } from '@/lib/safe-url';
import type { ICard } from '@/types';

type EffectiveReviewSettings = Awaited<ReturnType<typeof resolveEffectiveReviewSettings>>;

export async function resolveDisabledReviewCardFallbackUrl(input: {
  card: ICard;
  currentPath: string;
  origin?: string;
  effective?: EffectiveReviewSettings;
}): Promise<string | null> {
  // Defense in depth: route resolvers already enforce public visibility and
  // suspension. An unowned snapshot must never become a redirect source.
  if (!(input.card.userId ?? input.card.assignedUserId)) return null;

  const effective =
    input.effective ?? (await resolveEffectiveReviewSettings(input.card));
  const url = (effective.googleReviewUrl ?? '').trim();
  if (!isSafeExternalUrl(url)) return null;

  const origin = (input.origin ?? '').trim() || canonicalPublicBase();
  if (await wouldRedirectLoop(input.currentPath, url, origin)) return null;

  return url;
}
