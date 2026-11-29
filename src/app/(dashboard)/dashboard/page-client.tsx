'use client';

/**
 * Customer dashboard overview — client page.
 *
 * Receives the SERVER-resolved capability list from the page wrapper and
 * renders only the sections those capabilities allow. Disallowed sections
 * short-circuit to `disabled` in the hook, so their endpoints are never even
 * called (no flashes, no useless 403s).
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { CreditCard, Eye, Package } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { StatCard } from '@/components/ui/stat-card';
import {
  deriveVcardStats,
  greetingForHour,
} from '@/components/dashboard/overview/helpers';
import { useOverviewData } from '@/components/dashboard/overview/use-overview-data';
import { VcardStripCard } from '@/components/dashboard/overview/vcard-strip';
import { QuickActionsCard } from '@/components/dashboard/overview/quick-actions';
import { MyProductsCard } from '@/components/dashboard/overview/my-products';
import type { DashboardProduct } from '@/components/dashboard/overview/my-products';
import { resolveProductManageHref } from '@/lib/product-route';
import type { CapabilityId } from '@/config/capabilities';

interface DashboardOverviewProps {
  capabilities: CapabilityId[];
}

export default function DashboardOverview({ capabilities }: DashboardOverviewProps) {
  const router = useRouter();
  const { data, loading, allFailed, retryAll, entitled } = useOverviewData(capabilities);

  // Hydration-safe greeting — the server's clock/zone differs from the viewer's.
  const [greeting, setGreeting] = useState('Welcome');
  useEffect(() => {
    setGreeting(greetingForHour(new Date().getHours()));
  }, []);

  // Single dashboard-scoped owner for GET /api/my/products. The header and the
  // two overview cards consume this snapshot instead of issuing their own
  // equivalent requests. Only a customer with EXACTLY ONE card assignment gets
  // a precise Configure target; never the "first card".
  const [overviewProducts, setOverviewProducts] = useState<DashboardProduct[] | null>(null);
  // Card-facing snapshot: reset on (re)fetch, populated only on success. This
  // matches the old per-card remount behavior; the header retains its last
  // successful value, exactly as it did before Q2.
  const [cardsProducts, setCardsProducts] = useState<DashboardProduct[] | null>(null);
  const [productsReloadKey, setProductsReloadKey] = useState(0);
  const retryProductsRef = useRef(false);

  useEffect(() => {
    const controller = new AbortController();
    setCardsProducts(null);
    fetch('/api/my/products', { signal: controller.signal })
      .then((res) => (res.ok ? res.json() : Promise.reject(new Error('unavailable'))))
      .then((data: { products?: DashboardProduct[] }) => {
        if (!controller.signal.aborted) {
          const next = data.products || [];
          setOverviewProducts(next);
          setCardsProducts(next);
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          // Cards fall back to their previous failed-fetch state; header keeps
          // its last value (neutral wording only when there was never one).
          setCardsProducts([]);
        }
      });
    return () => controller.abort();
  }, [productsReloadKey]);

  // The global Retry button previously re-mounted the overview cards, which
  // indirectly re-fetched products only after the vCards retry succeeded.
  // Preserve that condition with one shared request instead of duplicate
  // consumers, and do not refresh products when the vCards retry fails again.
  useEffect(() => {
    if (retryProductsRef.current && data.vcards.status === 'ready') {
      retryProductsRef.current = false;
      setProductsReloadKey((key) => key + 1);
    }
  }, [data.vcards.status]);

  const handleRetryAll = useCallback(() => {
    retryProductsRef.current = true;
    retryAll();
  }, [retryAll]);

  const isCardProduct = (p: DashboardProduct): boolean =>
    p.instanceType === 'card' || p.catalogProduct?.category === 'card';

  const cardProducts = overviewProducts?.filter(isCardProduct) ?? null;
  const primaryProduct =
    cardProducts && cardProducts.length === 1 ? cardProducts[0] : null;
  const primaryName = primaryProduct?.productTitle ?? primaryProduct?.catalogProduct?.name ?? 'product';
  // Canonical manage target: exactly one card assignment → its specific editor;
  // otherwise the neutral My Products list. Never the "first card".
  const productsHref = primaryProduct
    ? resolveProductManageHref({
        assignmentId: primaryProduct.assignmentId,
        instanceType: primaryProduct.instanceType,
        instance: primaryProduct.instance,
      })
    : '/dashboard/products';

  // Aggregates derived once per vCards payload; empty while loading/erroring.
  const vcardStats = useMemo(
    () => deriveVcardStats(data.vcards.status === 'ready' ? data.vcards.data : []),
    [data.vcards]
  );

  return (
    <div className="animate-fade-in space-y-6">
      {/* Greeting row */}
      <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0">
          <h1 className="text-2xl font-bold tracking-tight text-ink">{greeting}</h1>
          <p className="mt-1 text-sm text-ink-mute">
            {overviewProducts === null
              ? 'Loading your dashboard…'
              : primaryProduct
                ? `Manage and configure your ${primaryName}.`
                : 'Your products and dashboard tools, at a glance.'}
          </p>
        </div>
        <Link href={productsHref} className="shrink-0 self-start sm:self-auto">
          <Button size="sm">
            <Package className="mr-1.5 h-4 w-4" aria-hidden="true" />
            {primaryProduct ? `Manage ${primaryName}` : 'My Products'}
          </Button>
        </Link>
      </div>

      {/* Global failure banner — every entitled endpoint failed */}
      {!loading && allFailed && (
        <div className="flex items-center justify-between gap-4 rounded-lg bg-bad/10 p-4 ring-1 ring-bad/25">
          <p className="text-sm text-bad">Could not load dashboard.</p>
          <Button variant="ghost" size="sm" onClick={handleRetryAll}>
            Retry
          </Button>
        </div>
      )}

      {/* Loading skeleton */}
      {loading && (
        <>
          <div
            className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4"
            role="status"
            aria-label="Loading dashboard"
          >
            {Array.from({ length: 4 }).map((_, i) => (
              <div key={i} className="h-24 animate-pulse rounded-xl bg-surface shadow-e2 ring-1 ring-line-subtle" />
            ))}
          </div>
          <div className="grid gap-4 lg:grid-cols-3" aria-hidden="true">
            <div className="h-64 animate-pulse rounded-xl bg-surface shadow-e2 ring-1 ring-line-subtle lg:col-span-2" />
            <div className="h-64 animate-pulse rounded-xl bg-surface shadow-e2 ring-1 ring-line-subtle" />
          </div>
        </>
      )}

      {/* Content */}
      {!loading && !allFailed && (
        <>
          {/* Stats row — only entitled stats render */}
          {entitled.vcards && (
            <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
              {entitled.vcards && (
                <>
                  <StatCard
                    icon={Eye}
                    label="Total taps"
                    value={vcardStats.totalTaps.toLocaleString()}
                    hint={data.vcards.status === 'error' ? 'Unavailable' : undefined}
                  />
                  <StatCard
                    icon={CreditCard}
                    label="Active vCards"
                    value={`${vcardStats.activeCount}/${data.vcards.status === 'ready' ? data.vcards.data.length : 0}`}
                    hint={data.vcards.status === 'error' ? 'Unavailable' : undefined}
                  />
                </>
              )}
            </div>
          )}

          {/* Bottom row */}
          {entitled.vcards ? (
            <div className="grid gap-4 lg:grid-cols-3">
              <VcardStripCard
                section={data.vcards}
                stats={vcardStats}
                onCreateClick={() => router.push('/dashboard/vcards')}
                className="lg:col-span-2"
              />
              <QuickActionsCard capabilities={capabilities} products={cardsProducts} />
            </div>
          ) : (
            <QuickActionsCard capabilities={capabilities} products={cardsProducts} />
          )}

          {/* Owned physical products — renders nothing until the customer owns some */}
          <MyProductsCard products={cardsProducts} />
        </>
      )}
    </div>
  );
}