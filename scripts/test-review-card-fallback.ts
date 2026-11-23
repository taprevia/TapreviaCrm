/**
 * Focused regression tests for the disabled Review Card Google fallback.
 *
 * Pure/local: no MongoDB connection, no HTTP server, no env changes. The
 * helper is exercised with already-resolved effective settings so the only
 * behavior under test is URL resolution, validation and loop rejection.
 */

import assert from 'node:assert/strict';
import { resolveDisabledReviewCardFallbackUrl } from '@/lib/services/review-card-fallback';
import { applyCardProductDestination } from '@/lib/services/review-effective-settings';
import type { ResolvedReviewSettings } from '@/lib/services/review-settings-resolver';
import type { ICard } from '@/types';

const ORIGIN = 'https://shop.example.test';
const GOOGLE_URL = 'https://www.google.com/maps/reviews/data=test';

const settings = (
  googleReviewUrl: string,
  enabled = false
): ResolvedReviewSettings => ({
  enabled,
  googleReviewUrl,
  writingStyle: 'friendly',
  preferredLength: 'medium',
  languages: ['English'],
  feedbackTopics: [],
  welcomeMessage: '',
  styleMode: 'fixed',
  lengthMode: 'fixed',
  source: 'legacy',
  schemaVersion: 0,
});

const card = (overrides: Partial<ICard> = {}): ICard =>
  ({
    _id: 'card-1',
    userId: 'tenant-1',
    urlAlias: 'p35-premium',
    slug: 'p35-premium',
    kind: 'review',
    reviewOverrides: { googleReviewUrl: GOOGLE_URL },
    ...overrides,
  }) as ICard;

let failed = 0;
async function check(name: string, fn: () => Promise<void> | void) {
  try {
    await fn();
    console.log(`PASS ${name}`);
  } catch (error) {
    failed += 1;
    console.error(`FAIL ${name}`);
    console.error(error);
  }
}

async function main() {
  await check('disabled review settings with a safe URL return the fallback', async () => {
    const url = await resolveDisabledReviewCardFallbackUrl({
      card: card(),
      currentPath: '/p35/premium',
      origin: ORIGIN,
      effective: settings(GOOGLE_URL),
    });
    assert.equal(url, GOOGLE_URL);
  });

  await check('fallback resolver does not depend on the enabled flag', async () => {
    const url = await resolveDisabledReviewCardFallbackUrl({
      card: card(),
      currentPath: '/p35/premium',
      origin: ORIGIN,
      effective: settings(GOOGLE_URL, true),
    });
    assert.equal(url, GOOGLE_URL);
  });

  await check('missing Google URL preserves the unavailable behavior', async () => {
    const url = await resolveDisabledReviewCardFallbackUrl({
      card: card(),
      currentPath: '/p35/premium',
      origin: ORIGIN,
      effective: settings(''),
    });
    assert.equal(url, null);
  });

  await check('unsafe or non-http URLs are rejected', async () => {
    for (const unsafe of ['javascript:alert(1)', 'ftp://example.test/review', '//evil.test/review']) {
      const url = await resolveDisabledReviewCardFallbackUrl({
        card: card(),
        currentPath: '/p35/premium',
        origin: ORIGIN,
        effective: settings(unsafe),
      });
      assert.equal(url, null, unsafe);
    }
  });

  await check('an unowned card cannot become a redirect source', async () => {
    const url = await resolveDisabledReviewCardFallbackUrl({
      card: card({ userId: '', assignedUserId: undefined }),
      currentPath: '/p35/premium',
      origin: ORIGIN,
      effective: settings(GOOGLE_URL),
    });
    assert.equal(url, null);
  });

  await check('an internal redirect loop is rejected', async () => {
    const selfUrl = `${ORIGIN}/p35/premium`;
    const url = await resolveDisabledReviewCardFallbackUrl({
      card: card(),
      currentPath: '/p35/premium',
      origin: ORIGIN,
      effective: settings(selfUrl),
    });
    assert.equal(url, null);
  });

  await check('product-specific override URL is preserved for disabled fallback', async () => {
    const resolved = applyCardProductDestination(settings(''), card());
    assert.equal(resolved.googleReviewUrl, GOOGLE_URL);
    const url = await resolveDisabledReviewCardFallbackUrl({
      card: card(),
      currentPath: '/p35/premium',
      origin: ORIGIN,
      effective: resolved,
    });
    assert.equal(url, GOOGLE_URL);
  });

  if (failed > 0) process.exitCode = 1;
}

void main();
