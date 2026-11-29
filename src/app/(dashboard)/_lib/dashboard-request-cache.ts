import { cache } from 'react';
import type { AuthUser } from '@/lib/auth';
import { getAuthUserForPage } from '@/lib/auth/capability-guard';
import type { CustomerEntitlement } from '@/lib/services/capability-access';
import { resolveEntitlement } from '@/lib/services/capability-access';

/**
 * Request-scoped dashboard SSR lookups. This module is server-only by usage:
 * both importers are dashboard server components.
 *
 * `React.cache()` is scoped to the current RSC render task (one request), so
 * the dashboard layout and overview page share one auth lookup and one
 * entitlement lookup per request. Nothing is stored outside that scope.
 *
 * The cached raw results are cloned before being returned so callers keep the
 * original fresh-object semantics and cannot mutate another caller's view.
 */
const loadDashboardAuthUser = cache(async () => getAuthUserForPage());

const loadDashboardEntitlement = cache(async (userId: string) =>
  resolveEntitlement(userId)
);

function cloneAuthUser(user: AuthUser): AuthUser {
  return { ...user };
}

function cloneCustomerEntitlement(
  entitlement: CustomerEntitlement
): CustomerEntitlement {
  return {
    capabilities: new Set(entitlement.capabilities),
    productIds: [...entitlement.productIds],
    standeeLimits: entitlement.standeeLimits
      ? {
          ...entitlement.standeeLimits,
          fixedProfiles: [...entitlement.standeeLimits.fixedProfiles],
        }
      : null,
  };
}

export async function getDashboardAuthUser(): Promise<AuthUser | null> {
  const user = await loadDashboardAuthUser();
  return user ? cloneAuthUser(user) : null;
}

export async function getDashboardEntitlement(
  userId: string
): Promise<CustomerEntitlement> {
  const entitlement = await loadDashboardEntitlement(userId);
  return cloneCustomerEntitlement(entitlement);
}
