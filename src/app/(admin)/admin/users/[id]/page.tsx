'use client';

import { useEffect, useState, useCallback, useRef } from 'react';
import { useParams, useRouter } from 'next/navigation';
import { Card } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Input } from '@/components/ui/input';
import {
  ArrowLeft, Mail, MapPin, Building, Calendar, Fingerprint,
  TrendingUp, ShieldCheck, ShieldOff, ExternalLink,
  QrCode, Copy, Download, Plus, Trash2, Check, CheckCircle2,
  Package, ShoppingCart, CreditCard, Tag, Settings, Pencil,
} from 'lucide-react';
import QRCode from 'qrcode';
import { STANDEE_PLATFORMS, getStandeePlatformById } from '@/lib/constants';
import { getFixedStandeeProfiles } from '@/config/products';
import { CARD_TEMPLATE_META } from '@/lib/card-templates';
import { isCardCompatible } from '@/lib/services/product-experience';
import { Modal } from '@/components/ui/modal';
import { downloadQrPdf } from '@/lib/qr-pdf';
import { canonicalPublicBase } from '@/lib/public-base';
import {
  brandedCardQrIsLegacy,
  brandedCardQrUrl,
  brandedStandeePanelQrUrl,
  remainingCardCount,
  visibleAdminCards,
} from '@/lib/admin-card-view';

const PRODUCT_KIND_LABEL: Record<string, string> = {
  profile: 'Business Profile',
  social: 'Social Media Links',
  review: 'Google Review',
  standee: 'Standee',
};

const CATEGORY_LABEL: Record<string, string> = {
  card: 'NFC Card',
  standee: 'Standee',
  other: 'Other',
};

// TWO_PROFILE_STANDEE is the only product with admin-selected immutable slots.
const TWO_PROFILE_STANDEE_SLUG = 'two-profile-standee';
const TWO_PROFILE_STANDEE_NAME = '2 Profile Standee';
const TWO_PROFILE_PLATFORM_IDS = ['instagram', 'facebook', 'whatsapp', 'google_review'] as const;

function isTwoProfileCatalogItem(item?: CatalogProductLite | null): boolean {
  return item?.slug === TWO_PROFILE_STANDEE_SLUG;
}

function standeePlatformName(id: string): string {
  return STANDEE_PLATFORMS.find((p) => p.id === id)?.name ?? id;
}

function hasValidTwoProfilePlatforms(platforms: string[]): boolean {
  return (
    platforms.length === 2 &&
    new Set(platforms).size === 2 &&
    platforms.every((id) => TWO_PROFILE_PLATFORM_IDS.some((allowed) => allowed === id))
  );
}

function newTwoProfileOperationKey(): string {
  try {
    const uuid = globalThis.crypto?.randomUUID?.();
    if (uuid) return uuid;
  } catch {
    // Fall through to a non-crypto key when randomUUID is unavailable.
  }
  return `${Date.now()}-${Math.random().toString(36).slice(2, 10)}-${Math.random().toString(36).slice(2, 10)}`;
}

function isUsableCustomerEmail(email?: string): boolean {
  return Boolean(email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim()));
}

interface UserData {
  _id: string;
  name: string;
  email: string;
  customerId?: string;
  role: string;
  status: string;
  createdAt: string;
}

interface ProfileData {
  personalInfo: {
    fullName: string;
    jobTitle: string;
    bio: string;
    avatarUrl: string;
  };
  companyInfo: {
    companyName: string;
    taxId: string;
    address: string;
    website: string;
    logoUrl: string;
  };
  socialLinks: Array<{
    platform: string;
    url: string;
    label: string;
    clicks: number;
  }>;
}

interface CardData {
  _id: string;
  cardUid: string;
  slug: string;
  routeSlug?: string;
  uid?: string;
  publicSlug?: string;
  urlAlias?: string;
  kind?: string;
  templateKey?: string;
  status: string;
  canonicalPublicUrl?: string | null;
  permanentEntryUrl?: string | null;
  legacyEntryUrl?: string | null;
  configurationStatus?: string;
  routeSource?: string;
  stats?: { taps?: number };
  createdAt: string;
}

interface LeadData {
  _id: string;
  name: string;
  email: string;
  phone: string;
  company: string;
  note: string;
  createdAt: string;
}

interface SocialQrEntry {
  qrId: string;
  platform: string;
  qrColor: string;
  label: string;
}

interface StandeeData {
  _id: string;
  name: string;
  /** Canonical title (mirrors Card.cardLabel); falls back to `name`. */
  displayName?: string;
  routeSlug?: string;
  uid?: string;
  publicSlug?: string;
  productKey?: string;
  /** Canonical public URL of the linked Business Profile Card (BPS only). */
  linkedCardPublicSlug?: string | null;
  canonicalPublicUrl?: string | null;
  permanentEntryUrl?: string | null;
  legacyEntryUrl?: string | null;
  configurationStatus?: string;
  maxProfiles?: number;
  fixedProfiles?: string[];
  // Guarded defensively — legacy/malformed docs may lack these subdocs.
  panelQr?: { qrId: string; qrColor: string };
  socialQrs?: SocialQrEntry[];
  createdAt: string;
}

interface CatalogProductLite {
  _id: string;
  name: string;
  category: 'card' | 'standee' | 'other';
  kind?: string;
  slug?: string;
  priceMinor: number;
  currency: string;
  active: boolean;
}

interface UserProductRecord {
  _id: string;
  catalogProductId: CatalogProductLite;
  productTitle?: string;
  cardId: string | null;
  standeeId: string | null;
  quantity: number;
  unitPriceMinor: number;
  status: 'active' | 'removed';
  notes: string;
  createdAt: string;
}

interface AssignSuccessState {
  productName: string;
  quantity: number;
  kindLabel: string;
  card: { _id: string; cardUid: string; slug: string; kind: string } | null;
  standee: boolean;
  /** True when a card product was assigned without a physical NFC card yet. */
  unbound: boolean;
}

function catalogTypeLabel(item: CatalogProductLite): string {
  return PRODUCT_KIND_LABEL[item.kind ?? ''] ?? CATEGORY_LABEL[item.category] ?? item.category;
}

function cardQrPayload(card: CardData, publicBaseUrl: string): string {
  // An unpublished review Card has no renderable branded publicSlug yet;
  // keep its working /r or legacy review destination instead of a 404 QR.
  if (card.kind === 'review' && !card.canonicalPublicUrl) {
    const fallback = (card.permanentEntryUrl ?? card.legacyEntryUrl ?? '').trim();
    if (!fallback) return '';
    if (/^https?:\/\//i.test(fallback)) return fallback;
    return publicBaseUrl ? `${publicBaseUrl}${fallback}` : '';
  }
  return brandedCardQrUrl(card, publicBaseUrl);
}

function cardQrIsLegacy(card: CardData): boolean {
  return brandedCardQrIsLegacy(card);
}

interface AnalyticsData {  totalTaps: number;
  totalVisits: number;
  tapLogs: number;
  linkClicks: number;
  vcardDownloads: number;
  uniqueVisitors: number;
  recentActivity: Array<{
    action: string;
    metadata: string;
    ip: string;
    timestamp: string;
  }>;
}

export default function AdminUserDetailPage() {
  const params = useParams();
  const router = useRouter();
  const userId = params.id as string;

  const [user, setUser] = useState<UserData | null>(null);
  const [profile, setProfile] = useState<ProfileData | null>(null);
  const [cards, setCards] = useState<CardData[]>([]);
  const [templateNames, setTemplateNames] = useState<Record<string, string>>({});
  const [leads, setLeads] = useState<LeadData[]>([]);
  const [standees, setStandees] = useState<StandeeData[]>([]);
  const [analytics, setAnalytics] = useState<AnalyticsData | null>(null);
  const [loading, setLoading] = useState(true);
  const [showAllCards, setShowAllCards] = useState(false);
  const [pdfBusy, setPdfBusy] = useState('');
  const [pdfError, setPdfError] = useState('');
  const pdfBusyRef = useRef(false);
  const [loadError, setLoadError] = useState('');
  const [publicBaseUrl, setPublicBaseUrl] = useState('');
  const [qrDataUrls, setQrDataUrls] = useState<Record<string, string>>({});
  const [standeeQrDataUrls, setStandeeQrDataUrls] = useState<Record<string, string>>({});
  const [copiedQrId, setCopiedQrId] = useState('');

  const [purchasedProducts, setPurchasedProducts] = useState<UserProductRecord[]>([]);
  const [showAssignModal, setShowAssignModal] = useState(false);
  // When true, the Assign Product modal is scoped to standee products and used
  // as the canonical "Add Standee" flow (no bespoke creation path).
  const [assignStandeeOnly, setAssignStandeeOnly] = useState(false);
  const [catalogItems, setCatalogItems] = useState<CatalogProductLite[]>([]);
  const [assignForm, setAssignForm] = useState({
    catalogProductId: '',
    quantity: '1',
    cardUid: '',
    notes: '',
  });
  const [assignWithoutCard, setAssignWithoutCard] = useState(false);
  const [assignPlatforms, setAssignPlatforms] = useState<string[]>(
    STANDEE_PLATFORMS.map((p) => p.id as string)
  );
  const [assignError, setAssignError] = useState('');
  const [assigning, setAssigning] = useState(false);
  const [assignResult, setAssignResult] = useState<AssignSuccessState | null>(null);
  // Confirmation key is minted once per opened confirmation and reused for retries.
  const [showTwoProfileConfirm, setShowTwoProfileConfirm] = useState(false);
  const [twoProfileOperationKey, setTwoProfileOperationKey] = useState('');

  const [replaceTarget, setReplaceTarget] = useState<{ userProductId: string; currentUid: string; slug: string; routeSlug?: string } | null>(null);
  const [replaceUid, setReplaceUid] = useState('');
  const [replaceError, setReplaceError] = useState('');
  const [replacing, setReplacing] = useState(false);

  const fetchUserDetail = useCallback(async () => {
    setLoadError('');
    try {
      const [res, tplRes] = await Promise.all([
        fetch(`/api/admin/users/${userId}`),
        fetch('/api/admin/card-templates').then((r) => r.json().catch(() => null)),
      ]);
      if (!res.ok) {
        router.push('/admin/users');
        return;
      }
      const data = await res.json();
      if (!data.user) {
        setLoadError('Customer details are not available.');
        return;
      }
      const tplData: { templates?: Array<{ key: string; name: string }> } | null =
        tplRes as { templates?: Array<{ key: string; name: string }> } | null;
      setTemplateNames(
        Object.fromEntries((tplData?.templates ?? []).map((tpl) => [tpl.key, tpl.name]))
      );
      setUser(data.user);
      setProfile(data.profile);
      setCards(
        data.cards && data.cards.length ? data.cards : data.card ? [data.card] : []
      );
      setLeads(data.leads || []);
      setStandees(data.standees || []);
      setAnalytics(data.analytics);
    } catch (error) {
      console.error('Failed to fetch user detail:', error);
      setLoadError('Could not load customer details. Please try again.');
    } finally {
      setLoading(false);
    }
  }, [userId, router]);

  useEffect(() => {
    fetchUserDetail();
  }, [fetchUserDetail]);

  useEffect(() => {
    setShowAllCards(false);
    // A different customer invalidates any pending confirmed operation.
    setShowTwoProfileConfirm(false);
    setTwoProfileOperationKey('');
  }, [userId]);

  // Resolve the configured origin after mount. This keeps server/client initial
  // markup identical while still allowing the explicitly configured localhost
  // origin during local `next start` runs.
  useEffect(() => {
    setPublicBaseUrl(canonicalPublicBase());
  }, []);

  useEffect(() => {
    if (!cards.length || !publicBaseUrl) {
      setQrDataUrls({});
      return;
    }
    let cancelled = false;
    Promise.all(
      cards.map(async (c) => {
        const url = cardQrPayload(c, publicBaseUrl);
        if (!url) return [c._id, ''] as const;
        const dataUrl = await QRCode.toDataURL(url, {
          width: 128,
          margin: 1,
          color: { dark: '#1a1a2e', light: '#ffffff' },
        });
        return [c._id, dataUrl] as const;
      })
    ).then((entries) => {
      if (!cancelled) {
        setQrDataUrls(Object.fromEntries(entries.filter(([, dataUrl]) => dataUrl !== '')));
      }
    });
    return () => {
      cancelled = true;
    };
  }, [cards, publicBaseUrl]);

  const handleStatusToggle = async () => {
    if (!user) return;
    const newStatus = user.status === 'active' ? 'suspended' : 'active';
    if (!confirm(`Are you sure you want to ${newStatus === 'suspended' ? 'suspend' : 'activate'} ${user.name}?`)) return;

    try {
      const res = await fetch(`/api/admin/users/${user._id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'updateStatus', status: newStatus }),
      });
      if (res.ok) fetchUserDetail();
    } catch (error) {
      console.error('Status update failed:', error);
    }
  };

  // Permanent NFC-card QR URL comes from the module-level helper above, which
  // uses the configured public base URL and /r/{routeSlug}; it never falls back
  // to /c/{slug}.

  // Standee QR URL: canonical standees have a routeSlug (panel + slot routes);
  // legacy standees fall back to /qr/{qrId}.
  const standeeQrUrl = useCallback((s: StandeeData, kind: 'panel' | 'social', index = 0) => {
    if (!publicBaseUrl) return '';
    if (kind === 'panel') {
      // Branded publicSlug is used only when the existing Phase 2A-2 entry
      // will delegate to /r, preserving route-tap analytics and destination.
      return brandedStandeePanelQrUrl(s, publicBaseUrl, profile?.socialLinks ?? []);
    }
    const route = (s.routeSlug || s.uid || '').trim();
    if (route) {
      return `${publicBaseUrl}/r/${encodeURIComponent(route)}/${index + 1}`;
    }
    return `${publicBaseUrl}/qr/${s.socialQrs?.[index]?.qrId ?? ''}`;
  }, [publicBaseUrl, profile?.socialLinks]);

  // Standee QR images are generated locally from the exact same permanent
  // `/r/{routeSlug}` or legacy `/qr/{qrId}` payloads used by copy/download.
  useEffect(() => {
    if (!standees.length) {
      setStandeeQrDataUrls({});
      return;
    }
    let cancelled = false;
    const jobs: Array<Promise<readonly [string, string]>> = [];
    for (const standee of standees) {
      const panelUrl = standeeQrUrl(standee, 'panel');
      if (panelUrl) {
        jobs.push(
          QRCode.toDataURL(panelUrl, {
            width: 128,
            margin: 1,
            color: { dark: '#1a1a2e', light: '#ffffff' },
          })
            .then((dataUrl) => [`panel:${standee._id}`, dataUrl] as const)
            .catch(() => [`panel:${standee._id}`, ''] as const)
        );
      }
      (standee.socialQrs ?? []).forEach((qr, index) => {
        const socialUrl = standeeQrUrl(standee, 'social', index);
        if (!socialUrl) return;
        jobs.push(
          QRCode.toDataURL(socialUrl, {
            width: 128,
            margin: 1,
            color: { dark: '#1a1a2e', light: '#ffffff' },
          })
            .then((dataUrl) => [`social:${standee._id}:${index}`, dataUrl] as const)
            .catch(() => [`social:${standee._id}:${index}`, ''] as const)
        );
      });
    }
    Promise.all(jobs).then((entries) => {
      if (!cancelled) {
        setStandeeQrDataUrls(
          Object.fromEntries(entries.filter(([, dataUrl]) => dataUrl !== ''))
        );
      }
    });
    return () => {
      cancelled = true;
    };
  }, [standees, standeeQrUrl]);

  const absolutePublicUrl = (path: string | null | undefined) => {
    const value = (path ?? '').trim();
    if (!value) return '';
    if (/^https?:\/\//i.test(value)) return value;
    return publicBaseUrl ? `${publicBaseUrl}${value}` : value;
  };

  const handleCopyQr = async (url: string, key: string) => {
    if (!url) return;
    try {
      await navigator.clipboard.writeText(url);
      setCopiedQrId(key);
      setTimeout(() => setCopiedQrId(''), 1500);
    } catch (error) {
      console.error('Copy failed:', error);
    }
  };

  const handleDownloadQr = async (url: string, label: string, key: string) => {
    if (!url || pdfBusyRef.current) return;
    pdfBusyRef.current = true;
    setPdfError('');
    setPdfBusy(key);
    try {
      await downloadQrPdf([{ title: `Standee QR - ${label}`, url }], `standee-${label}-${key}.pdf`);
    } catch (error) {
      console.error('QR PDF download failed:', error);
      setPdfError('Could not generate QR PDF.');
    } finally {
      pdfBusyRef.current = false;
      setPdfBusy('');
    }
  };

  const handleDownloadCardQr = async (c: CardData) => {
    const url = cardQrPayload(c, publicBaseUrl);
    if (!url || pdfBusyRef.current) return;
    pdfBusyRef.current = true;
    setPdfError('');
    const template = (c.templateKey && templateNames[c.templateKey]) || c.templateKey;
    const legacy = cardQrIsLegacy(c);
    setPdfBusy(`card:${c.slug}`);
    try {
      await downloadQrPdf(
        [{
          title: legacy
            ? `Legacy QR - ${template || c.slug}`
            : template
              ? `NFC Card - ${template}`
              : `NFC Card - ${c.slug}`,
          url,
        }],
        `${legacy ? 'legacy-' : ''}card-${c.slug}.pdf`
      );
    } catch (error) {
      console.error('Card QR PDF download failed:', error);
      setPdfError('Could not generate QR PDF.');
    } finally {
      pdfBusyRef.current = false;
      setPdfBusy('');
    }
  };

  const handleDeleteStandee = async (standeeId: string) => {
    if (!user || !confirm('Delete this standee? Its printed QR codes will stop resolving.')) return;
    try {
      const res = await fetch(`/api/admin/users/${user._id}/standy`, {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ standeeId }),
      });
      if (res.ok) {
        fetchUserDetail();
      } else {
        alert('Failed to delete standee');
      }
    } catch (error) {
      console.error('Standee delete failed:', error);
    }
  };

  const fetchPurchasedProducts = useCallback(async () => {
    try {
      const res = await fetch(`/api/admin/users/${userId}/products`);
      if (res.ok) {
        const data = await res.json();
        setPurchasedProducts(data.products || []);
      }
    } catch (error) {
      console.error('Failed to fetch purchased products:', error);
    }
  }, [userId]);

  useEffect(() => {
    fetchPurchasedProducts();
  }, [fetchPurchasedProducts]);

  const selectedCatalogItem = catalogItems.find((item) => item._id === assignForm.catalogProductId) || null;
  const selectedKind = selectedCatalogItem?.kind ?? 'card';
  const isTwoProfileSelected = isTwoProfileCatalogItem(selectedCatalogItem);
  const twoProfileSelectionValid = hasValidTwoProfilePlatforms(assignPlatforms);

  // Single-QR standees (Google Review, Business Profile, …) and all-in-one
  // standees declare fixed slot profiles — the admin cannot pick platforms.
  const standeePreset =
    selectedCatalogItem?.category === 'standee' && selectedCatalogItem.slug
      ? getFixedStandeeProfiles(selectedCatalogItem.slug)
      : null;

  const openAssignModal = async (standeeOnly = false) => {
    setAssignForm({ catalogProductId: '', quantity: '1', cardUid: '', notes: '' });
    setAssignWithoutCard(false);
    setAssignPlatforms(STANDEE_PLATFORMS.map((p) => p.id as string));
    setAssignError('');
    setAssignResult(null);
    setAssignStandeeOnly(standeeOnly);
    setTwoProfileOperationKey('');
    setShowTwoProfileConfirm(false);
    setShowAssignModal(true);
    try {
      const catalogRes = await fetch('/api/admin/catalog');
      if (catalogRes.ok) {
        const data = await catalogRes.json();
        const active = (data.catalog || []).filter((item: CatalogProductLite & { active: boolean }) => item.active);
        setCatalogItems(
          standeeOnly ? active.filter((item: CatalogProductLite) => item.category === 'standee') : active
        );
      }
    } catch (error) {
      console.error('Failed to load assign modal data:', error);
    }
  };

  const toggleAssignPlatform = (id: string) => {
    setAssignPlatforms((prev) => {
      if (isTwoProfileSelected) {
        // Two distinct platforms in the order the admin picked them.
        if (prev.includes(id)) return prev.filter((p) => p !== id);
        if (prev.length >= 2) return prev;
        return [...prev, id];
      }
      return prev.includes(id) ? prev.filter((p) => p !== id) : [...prev, id];
    });
    // Any selection change invalidates a previously confirmed payload.
    setTwoProfileOperationKey('');
  };

  const openTwoProfileConfirmation = () => {
    if (!user || !selectedCatalogItem || !twoProfileSelectionValid) {
      setAssignError('Select exactly two different platforms for the two profile QR codes.');
      return;
    }
    setAssignError('');
    setTwoProfileOperationKey(newTwoProfileOperationKey());
    setShowTwoProfileConfirm(true);
  };

  // Preview popup teardown — clears the success payload AND closes the modal so
  // <Modal>'s effect cleanup (components/ui/modal.tsx) can release
  // document.body.style.overflow and refocus the element that opened it.
  const closeAssignPreview = () => {
    setAssignResult(null);
    setShowAssignModal(false);
  };

  // Post-assignment CTAs ("Set the redirect destination URL", "Configure review
  // settings", "Edit card") point at the CUSTOMER dashboard
  // (/dashboard/vcards/{id}/edit). They now open in a NEW TAB (target="_blank"
  // rel="noopener noreferrer"), so the admin's /admin/... route, sidebar nav set
  // and "Admin Mode" shell context are never replaced by the customer context.
  // The popup teardown is deferred one tick so the anchor's default action
  // (opening the tab) is committed before React unmounts the clicked subtree.
  const handlePreviewLinkClick = () => {
    window.setTimeout(closeAssignPreview, 0);
  };

  const handleAssignProduct = async () => {
    if (!user || !selectedCatalogItem) return;
    setAssignError('');

    if (isTwoProfileSelected) {
      if (!twoProfileSelectionValid) {
        setAssignError('Select exactly two different platforms for the two profile QR codes.');
        return;
      }
      if (!twoProfileOperationKey) {
        setAssignError('Open the confirmation dialog before assigning this product.');
        return;
      }
    }

    if (selectedCatalogItem.category === 'card' && !isCardCompatible(selectedKind)) {
      setAssignError(`Product kind '${selectedKind}' cannot be assigned to a card`);
      return;
    }
    if (selectedCatalogItem.category === 'card' && !assignWithoutCard && !assignForm.cardUid.trim()) {
      setAssignError('Enter the NFC Card UID to bind');
      return;
    }

    setAssigning(true);
    try {
      const res = await fetch(`/api/admin/users/${user._id}/products`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          catalogProductId: selectedCatalogItem._id,
          quantity: Math.max(1, Number.parseInt(assignForm.quantity, 10) || 1),
          ...(selectedCatalogItem.category === 'card' && !assignWithoutCard ? { cardUid: assignForm.cardUid } : {}),
          ...(selectedCatalogItem.category === 'standee' && assignPlatforms.length > 0
            ? { platforms: assignPlatforms }
            : {}),
          ...(isTwoProfileSelected
            ? {
                operationKey: twoProfileOperationKey,
                confirmation: {
                  customerName: user.name,
                  ...(isUsableCustomerEmail(user.email)
                    ? { customerEmail: user.email.trim() }
                    : {}),
                  productName: TWO_PROFILE_STANDEE_NAME,
                  platforms: [...assignPlatforms],
                  acknowledged: true,
                },
              }
            : {}),
          notes: assignForm.notes,
        }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        setAssignError(data?.error || 'Failed to assign product');
        return;
      }
      setAssignResult({
        productName: selectedCatalogItem.name,
        quantity: Math.max(1, Number.parseInt(assignForm.quantity, 10) || 1),
        kindLabel:
          PRODUCT_KIND_LABEL[selectedKind] ??
          CATEGORY_LABEL[selectedCatalogItem.category] ??
          selectedCatalogItem.category,
        card: data?.card
          ? {
              _id: data.card._id,
              cardUid: data.card.cardUid,
              slug: data.card.slug,
              kind: data.card.kind ?? selectedKind,
            }
          : null,
        standee: Boolean(data?.standee),
        unbound: Boolean(data?.userProduct && !data?.card && selectedCatalogItem.category === 'card'),
      });
      setAssignError('');
      setShowTwoProfileConfirm(false);
      setTwoProfileOperationKey('');
      fetchPurchasedProducts();
      fetchUserDetail();
    } catch (error) {
      console.error('Assign product failed:', error);
      setAssignError('An error occurred');
    } finally {
      setAssigning(false);
    }
  };

  const handleRemoveProduct = async (record: UserProductRecord) => {
    if (!user || !confirm('Remove this product record? Hardware bindings are not changed.')) return;
    try {
      const res = await fetch(`/api/admin/users/${user._id}/products`, {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userProductId: record._id }),
      });
      if (res.ok) {
        fetchPurchasedProducts();
      } else {
        alert('Failed to remove product record');
      }
    } catch (error) {
      console.error('Remove product failed:', error);
    }
  };

  const userProductForCard = (cardId: string) =>
    purchasedProducts.find((p) => p.cardId === cardId);

  const openReplaceCard = (record: UserProductRecord) => {
    if (!user) return;
    const card = cards.find((c) => c._id === record.cardId);
    if (!card) return;
    setReplaceTarget({
      userProductId: record._id,
      currentUid: card.cardUid,
      slug: card.slug,
      routeSlug: card.routeSlug,
    });
    setReplaceUid('');
    setReplaceError('');
  };

  const handleReplaceCard = async () => {
    if (!user || !replaceTarget) return;
    const uid = replaceUid.trim();
    if (!uid) {
      setReplaceError('Enter the new Card UID');
      return;
    }
    setReplacing(true);
    setReplaceError('');
    try {
      const res = await fetch(`/api/admin/users/${user._id}/products/${replaceTarget.userProductId}/card`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cardUid: uid }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        setReplaceError(data?.error || 'Failed to replace card');
        return;
      }
      setReplaceTarget(null);
      setReplaceUid('');
      fetchUserDetail();
      fetchPurchasedProducts();
    } catch (error) {
      console.error('Replace card failed:', error);
      setReplaceError('An error occurred');
    } finally {
      setReplacing(false);
    }
  };

  if (loading) {
    return (
      <div className="space-y-6 animate-fade-in">
        <div className="flex items-center gap-4">
          <div className="skeleton h-10 w-10 rounded-lg" />
          <div className="skeleton h-8 w-48" />
        </div>
        <div className="grid gap-6 lg:grid-cols-3">
          {Array.from({ length: 3 }).map((_, i) => (
            <Card key={i} className="p-6 bg-surface border-transparent ring-1 ring-line-subtle"><div className="skeleton h-40" /></Card>
          ))}
        </div>
      </div>
    );
  }

  if (!user) return (
    <div className="space-y-4">
      <Card className="p-6 bg-surface border-transparent ring-1 ring-line-subtle">
        <p className="text-sm font-medium text-ink">{loadError || 'Customer details are not available.'}</p>
        <p className="mt-1 text-xs text-ink-mute">No customer record was returned for this request.</p>
        <div className="mt-4 flex gap-2">
          <Button variant="outline" size="sm" onClick={() => router.push('/admin/users')}>
            <ArrowLeft className="mr-2 h-4 w-4" />
            Back to Users
          </Button>
          <Button size="sm" onClick={() => { setLoading(true); void fetchUserDetail(); }}>
            Retry
          </Button>
        </div>
      </Card>
    </div>
  );

  const reportedTaps = cards.filter((c) => typeof c.stats?.taps === 'number');
  const totalCardTaps = reportedTaps.length
    ? reportedTaps.reduce((sum, c) => sum + (c.stats?.taps ?? 0), 0)
    : null;
  const activeCardCount = cards.filter((c) => c.status === 'active').length;
  const activeProductCount = purchasedProducts.filter((p) => p.status === 'active').length;

  return (
    <div className="space-y-6 animate-fade-in">
      {pdfError && (
        <p className="rounded-lg bg-bad/10 px-3 py-2 text-xs text-red-300 ring-1 ring-bad/20">{pdfError}</p>
      )}

      <Card className="p-5 bg-surface border-transparent ring-1 ring-line-subtle">
        <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex min-w-0 items-center gap-3">
            <Button variant="outline" size="sm" onClick={() => router.push('/admin/users')} className="border-line-strong bg-transparent text-ink hover:bg-white/5 hover:border-line-strong focus:ring-accent-500 shrink-0" title="Back to users">
              <ArrowLeft className="h-4 w-4" />
            </Button>
            {profile?.personalInfo?.avatarUrl ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img src={profile.personalInfo.avatarUrl} alt={user.name} className="h-14 w-14 shrink-0 rounded-full object-cover ring-1 ring-line-subtle" />
            ) : (
              <div className="flex h-14 w-14 shrink-0 items-center justify-center rounded-full bg-accent-600/15 text-xl font-bold text-accent-400 ring-1 ring-accent-500/25">
                {(user.name || '?').charAt(0).toUpperCase()}
              </div>
            )}
            <div className="min-w-0">
              <h1 className="truncate text-xl font-bold text-ink tracking-tight">{user.name || 'Unnamed customer'}</h1>
              <p className="truncate text-sm text-ink-mute">{user.email || 'Not available'}</p>
              <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                <Badge variant={user.role === 'admin' ? 'warning' : 'default'} className={user.role === 'admin' ? 'bg-warn/15 text-warn ring-line-subtle' : 'ring-line-subtle'}>
                  {user.role}
                </Badge>
                <Badge variant={user.status === 'active' ? 'success' : 'danger'} className={user.status === 'active' ? 'bg-ok/15 text-emerald-300 ring-line-subtle' : 'bg-bad/15 text-bad ring-line-subtle'}>
                  {user.status}
                </Badge>
              </div>
            </div>
          </div>
          <Button variant="outline" onClick={handleStatusToggle} className="border-line-strong bg-transparent text-ink hover:bg-white/5 hover:border-line-strong focus:ring-accent-500 shrink-0">
            {user.status === 'active' ? (
              <>
                <ShieldOff className="mr-2 h-4 w-4 text-warn" />
                Suspend
              </>
            ) : (
              <>
                <ShieldCheck className="mr-2 h-4 w-4 text-ok" />
                Activate
              </>
            )}
          </Button>
        </div>
      </Card>

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        {[
          { label: 'NFC Cards', value: String(cards.length), hint: cards.length ? `${activeCardCount} active` : 'None assigned' },
          { label: 'Card Taps', value: totalCardTaps === null ? 'Not available' : String(totalCardTaps), hint: cards.length ? `${reportedTaps.length} of ${cards.length} cards reporting` : 'No cards assigned' },
          { label: 'Standees', value: String(standees.length), hint: standees.length ? 'QR destinations active' : 'None assigned' },
          { label: 'Active Products', value: String(activeProductCount), hint: `${purchasedProducts.length} assignment records` },
        ].map((stat) => (
          <Card key={stat.label} className="p-4 bg-surface border-transparent ring-1 ring-line-subtle">
            <p className="text-[10px] font-semibold uppercase tracking-wider text-ink-faint">{stat.label}</p>
            <p className="mt-1 truncate text-xl font-bold text-ink tabular-nums" title={stat.value}>{stat.value}</p>
            <p className="mt-1 truncate text-[11px] text-ink-mute" title={stat.hint}>{stat.hint}</p>
          </Card>
        ))}
      </div>

      <div className="grid gap-4 lg:grid-cols-3">
        <Card className="p-5 bg-surface border-transparent ring-1 ring-line-subtle">
          <h2 className="text-sm font-semibold text-ink-faint uppercase tracking-wider mb-4">Profile Information</h2>
          <div className="flex items-center gap-3">
            {profile?.personalInfo?.avatarUrl ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img src={profile.personalInfo.avatarUrl} alt={user.name} className="h-12 w-12 rounded-full object-cover ring-1 ring-line-subtle" />
            ) : (
              <div className="flex h-12 w-12 items-center justify-center rounded-full bg-accent-600/15 text-lg font-bold text-accent-400 ring-1 ring-accent-500/25">
                {(user.name || '?').charAt(0).toUpperCase()}
              </div>
            )}
            <div className="min-w-0">
              <p className="truncate font-semibold text-ink" title={profile?.personalInfo?.fullName || user.name}>
                {profile?.personalInfo?.fullName || user.name || 'Not available'}
              </p>
              <p className="truncate text-xs text-ink-mute">{profile?.personalInfo?.jobTitle || 'Job title not available'}</p>
            </div>
          </div>
          <div className="mt-4 space-y-2 text-sm">
            <div className="flex items-center gap-2 text-ink-mute">
              <Building className="h-4 w-4 shrink-0 text-ink-faint" />
              <span className="truncate" title={profile?.companyInfo?.companyName || undefined}>
                {profile?.companyInfo?.companyName || 'Company not available'}
              </span>
            </div>
            <div className="flex items-center gap-2 text-ink-mute">
              <MapPin className="h-4 w-4 shrink-0 text-ink-faint" />
              <span className="truncate" title={profile?.companyInfo?.address || undefined}>
                {profile?.companyInfo?.address || 'Address not available'}
              </span>
            </div>
            {profile?.companyInfo?.website && (
              <div className="flex items-center gap-2 text-ink-mute">
                <ExternalLink className="h-4 w-4 shrink-0 text-ink-faint" />
                <a href={profile.companyInfo.website} target="_blank" rel="noopener noreferrer" className="truncate text-accent-400 hover:underline">
                  {profile.companyInfo.website}
                </a>
              </div>
            )}
          </div>
        </Card>

        <Card className="p-5 bg-surface border-transparent ring-1 ring-line-subtle">
          <h2 className="text-sm font-semibold text-ink-faint uppercase tracking-wider mb-4">Account Details</h2>
          <dl className="space-y-2 text-sm">
            <div className="flex items-center justify-between gap-3">
              <dt className="flex items-center gap-2 text-ink-mute"><Mail className="h-4 w-4 text-ink-faint" />Email</dt>
              <dd className="truncate text-right text-ink" title={user.email || undefined}>{user.email || 'Not available'}</dd>
            </div>
            <div className="flex items-center justify-between gap-3">
              <dt className="flex items-center gap-2 text-ink-mute"><Fingerprint className="h-4 w-4 text-ink-faint" />Customer ID</dt>
              <dd className="truncate text-right font-mono text-accent-400" title={user.customerId || undefined}>{user.customerId || 'Not available'}</dd>
            </div>
            <div className="flex items-center justify-between gap-3">
              <dt className="flex items-center gap-2 text-ink-mute"><Calendar className="h-4 w-4 text-ink-faint" />Joined</dt>
              <dd className="text-right text-ink">{new Date(user.createdAt).toLocaleDateString()}</dd>
            </div>
            <div className="flex items-center justify-between gap-3">
              <dt className="text-ink-mute">Role</dt>
              <dd><Badge variant={user.role === 'admin' ? 'warning' : 'default'} className={user.role === 'admin' ? 'bg-warn/15 text-warn ring-line-subtle' : 'ring-line-subtle'}>{user.role}</Badge></dd>
            </div>
            <div className="flex items-center justify-between gap-3">
              <dt className="text-ink-mute">Account status</dt>
              <dd>
                <Badge variant={user.status === 'active' ? 'success' : 'danger'} className={user.status === 'active' ? 'bg-ok/15 text-emerald-300 ring-line-subtle' : 'bg-bad/15 text-bad ring-line-subtle'}>
                  {user.status}
                </Badge>
              </dd>
            </div>
          </dl>
        </Card>

        <Card className="p-5 bg-surface border-transparent ring-1 ring-line-subtle">
          <h2 className="text-sm font-semibold text-ink-faint uppercase tracking-wider mb-1">
            <TrendingUp className="inline h-4 w-4 mr-1" />
            Analytics
          </h2>
          <p className="mb-4 truncate text-xs text-ink-faint" title={cards[0]?.canonicalPublicUrl ?? undefined}>
            {cards[0]?.canonicalPublicUrl ? `Newest card: ${cards[0].canonicalPublicUrl}` : 'No NFC card assigned'}
          </p>
          {analytics ? (
            <div className="grid grid-cols-2 gap-2">
              <div className="rounded-lg bg-accent-600/15 p-2.5 text-center">
                <p className="text-xl font-bold text-accent-400">{analytics.totalVisits ?? 0}</p>
                <p className="text-[10px] leading-tight text-ink">Total Visits</p>
              </div>
              <div className="rounded-lg bg-accent-600/15 p-2.5 text-center">
                <p className="text-xl font-bold text-accent-400">{analytics.totalTaps}</p>
                <p className="text-[10px] leading-tight text-ink">Taps (newest card)</p>
              </div>
              <div className="rounded-lg bg-ok/15 p-2.5 text-center">
                <p className="text-xl font-bold text-ok">{analytics.uniqueVisitors}</p>
                <p className="text-[10px] leading-tight text-ink">Unique IPs (latest 500)</p>
              </div>
              <div className="rounded-lg bg-warn/15 p-2.5 text-center">
                <p className="text-xl font-bold text-warn">{analytics.linkClicks}</p>
                <p className="text-[10px] leading-tight text-ink">Link Clicks (newest card)</p>
              </div>
              <div className="rounded-lg bg-bad/15 p-2.5 text-center">
                <p className="text-xl font-bold text-bad">{analytics.vcardDownloads}</p>
                <p className="text-[10px] leading-tight text-ink">Lead Records (legacy)</p>
              </div>
            </div>
          ) : (
            <div className="py-6 text-center text-ink-faint">
              <p className="text-sm">No analytics available for this customer</p>
            </div>
          )}
          {analytics && (
            <p className="mt-3 text-[10px] leading-relaxed text-ink-faint">
              On this panel, Total Visits, taps, link clicks and unique IPs cover the newest assigned card only. Total Visits counts all public entries recorded from Phase 2A-3C onward; unique IPs are legacy and are not exact person identification. Lead records are legacy entries, not verified downloads.
            </p>
          )}
        </Card>
      </div>

      <Card className="p-5 bg-surface border-transparent ring-1 ring-line-subtle">
        <div className="mb-4 flex items-center justify-between gap-3">
          <h2 className="text-sm font-semibold text-ink-faint uppercase tracking-wider">NFC Cards ({cards.length})</h2>
          <span className="text-[11px] text-ink-faint">Physical cards assigned to this customer</span>
        </div>
        {cards.length ? (
          <>
            <div className="grid gap-4 md:grid-cols-2">
              {visibleAdminCards(cards, showAllCards).map((c, idx) => {
              const templateName =
                (c.templateKey ? templateNames[c.templateKey] : undefined) ??
                CARD_TEMPLATE_META.find((t) => t.key === c.templateKey)?.name ??
                c.templateKey;
              const record = userProductForCard(c._id);
              return (
                <div key={c._id} className="min-w-0 rounded-xl border border-line-subtle bg-field/30 p-4">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <p className="truncate text-sm font-semibold text-ink" title={templateName || undefined}>
                        {templateName || 'Not available'}
                      </p>
                      <p className="text-[11px] text-ink-faint">Card {idx + 1}</p>
                    </div>
                    <Badge
                      variant={c.status === 'active' ? 'success' : c.status === 'suspended' ? 'danger' : 'default'}
                      className={
                        c.status === 'active'
                          ? 'bg-ok/15 text-emerald-300 ring-line-subtle'
                          : c.status === 'suspended'
                            ? 'bg-bad/15 text-bad ring-line-subtle'
                            : 'bg-field text-ink-faint ring-line-subtle'
                      }
                    >
                      {c.status || 'unknown'}
                    </Badge>
                  </div>

                  <div className="mt-3 flex gap-3">
                    {(() => {
                      const legacy = cardQrIsLegacy(c);
                      const qrPayload = cardQrPayload(c, publicBaseUrl);
                      const qr = qrDataUrls[c._id];
                      if (qr) {
                        return (
                          <div className="shrink-0 text-center">
                            {legacy && (
                              <p className="mb-1 text-[10px] font-semibold uppercase tracking-wide text-warn">
                                Legacy QR
                              </p>
                            )}
                            {/* eslint-disable-next-line @next/next/no-img-element */}
                            <img src={qr} alt={`${legacy ? 'Legacy ' : ''}QR code for card ${c.slug}`} className="h-24 w-24 rounded-lg bg-white p-1" />
                            <button type="button" title="Download PDF" disabled={Boolean(pdfBusy) || !qr} onClick={() => handleDownloadCardQr(c)} className="mt-1 inline-flex items-center gap-1 text-[11px] text-ink-mute hover:text-ink disabled:opacity-50">
                              <Download className="h-3 w-3" /> PDF
                            </button>
                            {legacy && (
                              <p className="mt-1 max-w-[96px] text-[10px] leading-tight text-ink-faint">
                                Legacy fallback URL
                              </p>
                            )}
                          </div>
                        );
                      }
                      return (
                        <div className="flex h-24 w-24 shrink-0 flex-col items-center justify-center rounded-lg border border-dashed border-line-subtle px-2 text-center">
                          <QrCode className="h-5 w-5 text-ink-faint" aria-hidden="true" />
                          <span className="mt-1 text-[10px] leading-tight text-ink-faint">
                            {!publicBaseUrl
                              ? 'Public base URL not configured'
                              : qrPayload
                                ? 'QR unavailable'
                                : legacy
                                  ? 'Legacy QR unavailable'
                                  : 'QR URL unavailable'}
                          </span>
                        </div>
                      );
                    })()}
                    <dl className="min-w-0 flex-1 space-y-1 text-xs">
                      <div className="flex items-center justify-between gap-2">
                        <dt className="text-ink-mute">UID</dt>
                        <dd className="truncate font-mono text-ink" title={c.cardUid || undefined}>{c.cardUid || 'Not available'}</dd>
                      </div>
                      <div className="flex items-center justify-between gap-2">
                        <dt className="text-ink-mute">Public</dt>
                        <dd className="truncate">
                          {c.canonicalPublicUrl ? (
                            <a href={c.canonicalPublicUrl} target="_blank" rel="noopener noreferrer" className="font-mono text-accent-400 hover:underline">
                              {c.canonicalPublicUrl}
                            </a>
                          ) : (
                            <span className="text-ink-faint">Setup required</span>
                          )}
                        </dd>
                      </div>
                      {c.permanentEntryUrl ? (
                        <div className="flex items-center justify-between gap-2">
                          <dt className="text-ink-mute">Permanent</dt>
                          <dd className="flex min-w-0 items-center gap-1.5">
                            <a href={c.permanentEntryUrl} target="_blank" rel="noopener noreferrer" className="inline-block truncate py-1 font-mono text-accent-400 hover:underline">
                              {c.permanentEntryUrl}
                            </a>
                            <button
                              type="button"
                              title="Copy permanent URL"
                              onClick={() => handleCopyQr(absolutePublicUrl(c.permanentEntryUrl), `perm:${c._id}`)}
                              className="shrink-0 text-ink-mute transition-colors hover:text-ink"
                            >
                              {copiedQrId === `perm:${c._id}` ? <Check className="h-3.5 w-3.5 text-ok" /> : <Copy className="h-3.5 w-3.5" />}
                            </button>
                          </dd>
                        </div>
                      ) : (
                        <div className="flex items-center justify-between gap-2">
                          <dt className="text-ink-mute">Permanent</dt>
                          <dd className="truncate text-ink-faint">URL unavailable — legacy card</dd>
                        </div>
                      )}
                      {!c.permanentEntryUrl && c.legacyEntryUrl && (
                        <div className="flex items-center justify-between gap-2">
                          <dt className="text-warn">Legacy URL</dt>
                          <dd className="flex min-w-0 items-center gap-1.5">
                            <a href={c.legacyEntryUrl} target="_blank" rel="noopener noreferrer" className="inline-block truncate py-1 font-mono text-warn hover:underline">
                              {c.legacyEntryUrl}
                            </a>
                            <button
                              type="button"
                              title="Copy legacy URL"
                              onClick={() => handleCopyQr(absolutePublicUrl(c.legacyEntryUrl), `legacy:${c._id}`)}
                              className="shrink-0 text-ink-mute transition-colors hover:text-ink"
                            >
                              {copiedQrId === `legacy:${c._id}` ? <Check className="h-3.5 w-3.5 text-ok" /> : <Copy className="h-3.5 w-3.5" />}
                            </button>
                          </dd>
                        </div>
                      )}
                      <div className="flex items-center justify-between gap-2">
                        <dt className="text-ink-mute">Taps</dt>
                        <dd className="font-semibold text-ink tabular-nums">
                          {typeof c.stats?.taps === 'number' ? c.stats.taps : 'Not available'}
                        </dd>
                      </div>
                    </dl>
                  </div>

                  <div className="mt-3 flex gap-2">
                    <a
                      href={c.canonicalPublicUrl ?? '#'}
                      target="_blank"
                      rel="noopener noreferrer"
                      className={c.canonicalPublicUrl ? 'flex-1' : 'pointer-events-none flex-1 opacity-50'}
                    >
                      <Button variant="outline" size="sm" className="w-full border-line-strong bg-transparent text-ink hover:bg-white/5 hover:border-line-strong focus:ring-accent-500">
                        <ExternalLink className="mr-1.5 h-3.5 w-3.5" />
                        View Public Profile
                      </Button>
                    </a>
                    {record && (
                      <Button
                        variant="outline"
                        size="sm"
                        className="border-line-strong bg-transparent text-ink hover:bg-white/5 hover:border-line-strong focus:ring-accent-500"
                        onClick={() => openReplaceCard(record)}
                        title="Replace physical card"
                      >
                        <CreditCard className="h-3.5 w-3.5" />
                      </Button>
                    )}
                  </div>
                </div>
              );
            })}
            </div>
            {remainingCardCount(cards.length) > 0 && (
              <div className="mt-4 flex justify-center">
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => setShowAllCards((v) => !v)}
                  className="border-line-strong bg-transparent text-ink hover:bg-white/5 hover:border-line-strong focus:ring-accent-500"
                >
                  {showAllCards ? 'Show Less' : `View More (${remainingCardCount(cards.length)} remaining)`}
                </Button>
              </div>
            )}
          </>
        ) : (
          <div className="py-8 text-center text-ink-faint">
            <p className="text-sm">No NFC card assigned</p>
            <p className="mt-1 text-[11px]">Assign a card product to bind a physical card.</p>
          </div>
        )}
      </Card>

      <Card className="p-6 bg-surface border-transparent ring-1 ring-line-subtle">
        <div className="flex items-center justify-between mb-4">
          <h2 className="text-sm font-semibold text-ink-faint uppercase tracking-wider">
            <QrCode className="inline h-4 w-4 mr-1" />
            Standee QR Codes ({standees.length})
          </h2>
          <Button
            variant="outline"
            size="sm"
            onClick={() => openAssignModal(true)}
            className="border-line-strong bg-transparent text-ink hover:bg-white/5 hover:border-line-strong focus:ring-accent-500"
          >
            <Plus className="mr-1.5 h-3.5 w-3.5 text-accent-400" />
            Add Standee
          </Button>
        </div>

        {!publicBaseUrl && (
          <p className="mb-4 rounded-lg bg-bad/10 px-3 py-2 text-xs text-red-300 ring-1 ring-bad/20">
            Public base URL is not configured. Standee QR links cannot be generated.
          </p>
        )}

        {standees.length === 0 ? (
          <div className="text-center py-8 text-ink-faint">
            <p className="text-sm">No standees yet — customer purchased a card only.</p>
            <p className="text-xs mt-1">Use &quot;Add Standee&quot; if they buy one later; QR codes generate instantly.</p>
          </div>
        ) : (
          <div className="space-y-5">
            {standees.map((standee, idx) => (
              <div key={standee._id} className="rounded-xl border border-line-subtle p-4 space-y-3">
                <div className="flex items-center justify-between">
                  <p className="text-sm font-semibold text-ink">
                    {standee.displayName || standee.name || 'Counter Standee'} {standees.length > 1 && `#${idx + 1}`}
                  </p>
                  <button
                    type="button"
                    title="Delete standee"
                    onClick={() => handleDeleteStandee(standee._id)}
                    className="grid h-7 w-7 place-items-center rounded-md text-red-400/80 transition-colors hover:bg-red-500/10 hover:text-red-400"
                  >
                    <Trash2 className="h-4 w-4" />
                  </button>
                </div>

                {standee.permanentEntryUrl ? (
                  <div className="flex flex-wrap items-center gap-2 text-xs">
                    <span className="text-ink-mute uppercase tracking-wide">Permanent</span>
                    <a href={standee.permanentEntryUrl} target="_blank" rel="noopener noreferrer" className="inline-block truncate py-1 font-mono text-accent-400 hover:underline">
                      {standee.permanentEntryUrl}
                    </a>
                    <button
                      type="button"
                      title="Copy permanent URL"
                      onClick={() => handleCopyQr(absolutePublicUrl(standee.permanentEntryUrl), `standee-perm:${standee._id}`)}
                      className="text-ink-mute transition-colors hover:text-ink"
                    >
                      {copiedQrId === `standee-perm:${standee._id}` ? <Check className="h-3.5 w-3.5 text-ok" /> : <Copy className="h-3.5 w-3.5" />}
                    </button>
                  </div>
                ) : (
                  <div className="flex flex-wrap items-center gap-2 text-xs">
                    <span className="text-ink-mute uppercase tracking-wide">Permanent</span>
                    <span className="text-ink-faint">URL unavailable — legacy standee</span>
                  </div>
                )}
                {!standee.permanentEntryUrl && standee.legacyEntryUrl && (
                  <div className="flex flex-wrap items-center gap-2 text-xs">
                    <span className="text-warn uppercase tracking-wide">Legacy URL</span>
                    <a href={standee.legacyEntryUrl} target="_blank" rel="noopener noreferrer" className="inline-block truncate py-1 font-mono text-warn hover:underline">
                      {standee.legacyEntryUrl}
                    </a>
                    <button
                      type="button"
                      title="Copy legacy URL"
                      onClick={() => handleCopyQr(absolutePublicUrl(standee.legacyEntryUrl), `standee-legacy:${standee._id}`)}
                      className="text-ink-mute transition-colors hover:text-ink"
                    >
                      {copiedQrId === `standee-legacy:${standee._id}` ? <Check className="h-3.5 w-3.5 text-ok" /> : <Copy className="h-3.5 w-3.5" />}
                    </button>
                  </div>
                )}
                {standee.canonicalPublicUrl && (
                  <div className="flex flex-wrap items-center gap-2 text-xs">
                    <span className="text-ink-mute uppercase tracking-wide">Public</span>
                    <a href={standee.canonicalPublicUrl} target="_blank" rel="noopener noreferrer" className="inline-block truncate py-1 font-mono text-accent-400 hover:underline">
                      {standee.canonicalPublicUrl}
                    </a>
                    <button
                      type="button"
                      title="Copy public URL"
                      onClick={() => handleCopyQr(absolutePublicUrl(standee.canonicalPublicUrl), `pub:${standee._id}`)}
                      className="text-ink-mute transition-colors hover:text-ink"
                    >
                      {copiedQrId === `pub:${standee._id}` ? <Check className="h-3.5 w-3.5 text-ok" /> : <Copy className="h-3.5 w-3.5" />}
                    </button>
                  </div>
                )}
                {standee.panelQr ? (
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-xs font-medium text-ink-mute uppercase tracking-wide mr-1">Panel</span>
                    {!standee.permanentEntryUrl && (
                      <span className="mr-1 text-[10px] font-semibold uppercase tracking-wide text-warn">Legacy QR</span>
                    )}
                    <div className="inline-flex flex-wrap items-center gap-2 rounded-lg bg-field px-3 py-1.5">
                      {standeeQrDataUrls[`panel:${standee._id}`] ? (
                        // eslint-disable-next-line @next/next/no-img-element
                        <img
                          src={standeeQrDataUrls[`panel:${standee._id}`]}
                          alt={`Permanent QR code for standee ${standee.displayName || standee.name || standee._id}`}
                          className="h-16 w-16 rounded bg-white p-1"
                        />
                      ) : (
                        <span className="text-[10px] text-ink-faint">QR unavailable</span>
                      )}
                      <span className="font-mono text-xs text-accent-400">{standee.panelQr.qrId}</span>
                      <button type="button" title="Copy link" onClick={() => handleCopyQr(standeeQrUrl(standee, 'panel'), standee.panelQr!.qrId)} className="inline-grid h-6 w-6 place-items-center rounded text-ink-mute transition-colors hover:text-ink">
                        {copiedQrId === standee.panelQr!.qrId ? <Check className="h-3.5 w-3.5 text-ok" /> : <Copy className="h-3.5 w-3.5" />}
                      </button>
                      <button type="button" title="Download PDF" disabled={Boolean(pdfBusy) || !standeeQrDataUrls[`panel:${standee._id}`]} onClick={() => handleDownloadQr(standeeQrUrl(standee, 'panel'), 'panel', standee.panelQr!.qrId)} className="inline-grid h-6 w-6 place-items-center rounded text-ink-mute transition-colors hover:text-ink disabled:opacity-50">
                        <Download className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>
                ) : (
                  <p className="text-xs text-ink-faint">Panel QR not generated.</p>
                )}

                {standee.socialQrs && standee.socialQrs.length > 0 && (
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-xs font-medium text-ink-mute uppercase tracking-wide mr-1">Social</span>
                    {!standee.permanentEntryUrl && (
                      <span className="mr-1 text-[10px] font-semibold uppercase tracking-wide text-warn">Legacy QR</span>
                    )}
                    {standee.socialQrs.map((qr, index) => (
                      <div key={qr.qrId} className="inline-flex flex-wrap items-center gap-2 rounded-lg bg-field px-3 py-1.5">
                        {standeeQrDataUrls[`social:${standee._id}:${index}`] ? (
                          // eslint-disable-next-line @next/next/no-img-element
                          <img
                            src={standeeQrDataUrls[`social:${standee._id}:${index}`]}
                            alt={`QR code for ${qr.label || qr.platform}`}
                            className="h-16 w-16 rounded bg-white p-1"
                          />
                        ) : (
                          <span className="text-[10px] text-ink-faint">QR unavailable</span>
                        )}
                        <span className="text-xs font-medium text-ink">{qr.label || qr.platform}</span>
                        <span className="font-mono text-xs text-ink-faint">{qr.qrId}</span>
                        <button type="button" title="Copy link" onClick={() => handleCopyQr(standeeQrUrl(standee, 'social', index), qr.qrId)} className="inline-grid h-6 w-6 place-items-center rounded text-ink-mute transition-colors hover:text-ink">
                          {copiedQrId === qr.qrId ? <Check className="h-3.5 w-3.5 text-ok" /> : <Copy className="h-3.5 w-3.5" />}
                        </button>
                        <button type="button" title="Download PDF" disabled={Boolean(pdfBusy) || !standeeQrDataUrls[`social:${standee._id}:${index}`]} onClick={() => handleDownloadQr(standeeQrUrl(standee, 'social', index), qr.platform, qr.qrId)} className="inline-grid h-6 w-6 place-items-center rounded text-ink-mute transition-colors hover:text-ink disabled:opacity-50">
                          <Download className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </Card>

      <Card className="p-6 bg-surface border-transparent ring-1 ring-line-subtle">
        <div className="flex items-center justify-between mb-4">
          <h2 className="text-sm font-semibold text-ink-faint uppercase tracking-wider">
            <Package className="inline h-4 w-4 mr-1" />
            Assigned Products ({purchasedProducts.filter((p) => p.status === 'active').length} active)
          </h2>
          <Button
            variant="outline"
            size="sm"
            onClick={() => openAssignModal()}
            className="border-line-strong bg-transparent text-ink hover:bg-white/5 hover:border-line-strong focus:ring-accent-500"
          >
            <ShoppingCart className="mr-1.5 h-3.5 w-3.5 text-accent-400" />
            Assign Product
          </Button>
        </div>

        {purchasedProducts.length === 0 ? (
          <div className="text-center py-8 text-ink-faint">
            <p className="text-sm">No product assignments recorded yet.</p>
            <p className="text-xs mt-1">Use &quot;Assign Product&quot; to record a product assignment; card bindings and QR generation happen automatically.</p>
          </div>
        ) : (
          <div className="space-y-3">
            {purchasedProducts.map((record) => {
              const item = record.catalogProductId;
              const typeLabel = item ? catalogTypeLabel(item) : 'Other';
              const categoryClass = item?.category === 'card'
                ? 'bg-accent-600/15 text-accent-400 ring-accent-500/25'
                : item?.category === 'standee'
                ? 'bg-warn/15 text-warn ring-line-subtle'
                : 'bg-field text-ink-faint ring-line-subtle';
              return (
                <div key={record._id} className={`rounded-xl border border-line-subtle p-4 ${record.status === 'removed' ? 'opacity-50' : ''}`}>
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="flex items-center gap-3 min-w-0">
                      <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-accent-600/15 ring-1 ring-accent-500/25">
                        <Package className="h-4 w-4 text-accent-400" />
                      </div>
                      <div className="min-w-0">
                        <p className="text-sm font-semibold text-ink truncate">{(record.productTitle ?? item?.name) || 'Unknown product'}</p>
                        <p className="text-xs text-ink-mute">
                          Qty {record.quantity}
                          {record.cardId && ' · card bound'}
                          {record.standeeId && ' · QR codes generated'}
                          {' · '}{new Date(record.createdAt).toLocaleDateString()}
                        </p>
                      </div>
                    </div>
                    <div className="flex min-w-0 flex-wrap items-center gap-2">
                      <Badge variant="default" className={categoryClass}>{typeLabel}</Badge>
                      <Badge
                        variant={record.status === 'active' ? 'success' : 'default'}
                        className={record.status === 'active'
                          ? 'bg-ok/15 text-emerald-300 ring-line-subtle'
                          : 'bg-field text-ink-faint ring-line-subtle'}
                      >
                        {record.status === 'active' ? 'Assigned' : 'Removed'}
                      </Badge>
                      {record.cardId && (
                        <button
                          type="button"
                          title="Replace physical card"
                          onClick={() => openReplaceCard(record)}
                          className="grid h-7 w-7 place-items-center rounded-md text-accent-400/80 transition-colors hover:bg-accent-600/15 hover:text-accent-400"
                        >
                          <CreditCard className="h-4 w-4" />
                        </button>
                      )}
                      {record.status === 'active' && (
                        <button
                          type="button"
                          title="Remove record"
                          onClick={() => handleRemoveProduct(record)}
                          className="grid h-7 w-7 place-items-center rounded-md text-red-400/80 transition-colors hover:bg-red-500/10 hover:text-red-400"
                        >
                          <Trash2 className="h-4 w-4" />
                        </button>
                      )}
                    </div>
                  </div>
                  {record.notes && (
                    <p className="mt-2 text-xs text-ink-mute pl-12">{record.notes}</p>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </Card>

      {profile?.socialLinks && profile.socialLinks.length > 0 && (
        <Card className="p-6 bg-surface border-transparent ring-1 ring-line-subtle">
          <h2 className="text-sm font-semibold text-ink-faint uppercase tracking-wider mb-4">Social Links</h2>
          <div className="flex flex-wrap gap-2">
            {profile.socialLinks.map((link, i) => (
              <a
                key={i}
                href={link.url}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-2 rounded-full border border-line-subtle px-3 py-1.5 text-sm text-ink-mute hover:bg-white/5 hover:text-ink transition-colors"
              >
                {link.label || link.platform}
                <span className="text-xs text-ink-faint">({link.clicks})</span>
                <ExternalLink className="h-3 w-3" />
              </a>
            ))}
          </div>
        </Card>
      )}

      <Card className="p-6 bg-surface border-transparent ring-1 ring-line-subtle">
        <div className="flex items-center justify-between mb-4">
          <h2 className="text-sm font-semibold text-ink-faint uppercase tracking-wider">Inquiries — legacy leads ({leads.length})</h2>
        </div>
        {leads.length === 0 ? (
          <div className="text-center py-8 text-ink-faint">
            <p className="text-sm">No inquiries captured yet</p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full">
              <thead>
                <tr className="border-b border-line-subtle">
                  <th className="px-4 py-2 text-left text-xs font-semibold text-ink-faint uppercase">Name</th>
                  <th className="px-4 py-2 text-left text-xs font-semibold text-ink-faint uppercase">Email</th>
                  <th className="px-4 py-2 text-left text-xs font-semibold text-ink-faint uppercase">Phone</th>
                  <th className="px-4 py-2 text-left text-xs font-semibold text-ink-faint uppercase">Company</th>
                  <th className="px-4 py-2 text-left text-xs font-semibold text-ink-faint uppercase">Note</th>
                  <th className="px-4 py-2 text-left text-xs font-semibold text-ink-faint uppercase">Date</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line-subtle">
                {leads.map((lead) => (
                  <tr key={lead._id} className="hover:bg-white/5">
                    <td className="px-4 py-3 text-sm font-medium text-ink">{lead.name}</td>
                    <td className="px-4 py-3 text-sm text-ink-mute">{lead.email || '-'}</td>
                    <td className="px-4 py-3 text-sm text-ink-mute">{lead.phone || '-'}</td>
                    <td className="px-4 py-3 text-sm text-ink-mute">{lead.company || '-'}</td>
                    <td className="px-4 py-3 text-sm text-ink-mute max-w-xs truncate">{lead.note || '-'}</td>
                    <td className="px-4 py-3 text-sm text-ink-mute">{new Date(lead.createdAt).toLocaleDateString()}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      {analytics?.recentActivity && analytics.recentActivity.length > 0 && (
        <Card className="p-6 bg-surface border-transparent ring-1 ring-line-subtle">
          <h2 className="text-sm font-semibold text-ink-faint uppercase tracking-wider mb-4">Recent Activity — newest card</h2>
          <div className="space-y-2">
            {analytics.recentActivity.slice(0, 10).map((activity, i) => (
              <div key={i} className="flex items-center justify-between rounded-lg bg-field px-4 py-2.5 text-sm">
                <div className="flex items-center gap-3">
                  <Badge
                    variant={activity.action === 'tap' ? 'default' : activity.action === 'link_click' ? 'success' : 'default'}
                    className={activity.action === 'tap'
                      ? 'bg-field text-ink-faint ring-line-subtle'
                      : activity.action === 'link_click'
                      ? 'bg-ok/15 text-emerald-300 ring-line-subtle'
                      : 'bg-field text-ink-faint ring-line-subtle'}
                  >
                    {activity.action}
                  </Badge>
                  {activity.metadata && <span className="text-ink-mute">{activity.metadata}</span>}
                </div>
                <span className="text-xs text-ink-faint">{new Date(activity.timestamp).toLocaleString()}</span>
              </div>
            ))}
          </div>
        </Card>
      )}

      {/* Legacy "Add Standee" modal removed — standees are created via the
          canonical product-assignment flow above. */}

      <Modal
        isOpen={showAssignModal && !showTwoProfileConfirm}
        onClose={() => setShowAssignModal(false)}
        title={assignStandeeOnly ? 'Add Standee' : 'Assign Product'}
        className="bg-bg-raised text-ink ring-1 ring-line-subtle shadow-pop [&>div]:border-line-subtle [&_h2]:text-ink [&_button]:text-ink-faint hover:[&_button]:text-ink hover:[&_button]:bg-white/5"
      >
        {assignResult ? (
          <div className="space-y-4">
            <div className="flex items-start gap-3 rounded-lg bg-ok/10 p-4 ring-1 ring-ok/30">
              <CheckCircle2 className="mt-0.5 h-5 w-5 shrink-0 text-ok" />
              <div>
                <p className="text-sm font-semibold text-ink">Product assigned successfully</p>
                <p className="text-sm text-ink-mute mt-0.5">
                  {assignResult.productName} · {assignResult.kindLabel} × {assignResult.quantity}
                </p>
                {assignResult.card && (
                  <p className="mt-1 font-mono text-xs text-ink-mute">
                    NFC card {assignResult.card.cardUid} (/c/{assignResult.card.slug}) · experience: {assignResult.card.kind}
                  </p>
                )}
                {assignResult.standee && (
                  <p className="mt-1 text-xs text-ink-mute">Panel + social QR codes generated below.</p>
                )}
                {assignResult.unbound && (
                  <p className="mt-1 text-xs text-ink-mute">
                    No NFC card bound yet — the customer can configure this product now; a physical card can be
                    linked later.
                  </p>
                )}
              </div>
            </div>

            {assignResult.card?.kind === 'social' && (
              <a
                href={`/dashboard/vcards/${assignResult.card._id}/edit`}
                target="_blank"
                rel="noopener noreferrer"
                onClick={handlePreviewLinkClick}
                className="block"
              >
                <Button className="w-full">
                  <Settings className="mr-2 h-4 w-4" />
                  Set the redirect destination URL
                </Button>
              </a>
            )}
            {assignResult.card?.kind === 'review' && (
              <a
                href={`/dashboard/vcards/${assignResult.card._id}/edit`}
                target="_blank"
                rel="noopener noreferrer"
                onClick={handlePreviewLinkClick}
                className="block"
              >
                <Button className="w-full">
                  <Settings className="mr-2 h-4 w-4" />
                  Configure review settings
                </Button>
              </a>
            )}
            {assignResult.card?.kind === 'profile' && (
              <div className="grid grid-cols-2 gap-2">
                <a
                  href={`/dashboard/vcards/${assignResult.card._id}/edit`}
                  target="_blank"
                  rel="noopener noreferrer"
                  onClick={handlePreviewLinkClick}
                  className="block"
                >
                  <Button variant="outline" className="w-full border-line-strong bg-transparent text-ink hover:bg-white/5 hover:border-line-strong">
                    <Pencil className="mr-2 h-4 w-4" />
                    Edit card
                  </Button>
                </a>
                <a
                  href={`/c/${assignResult.card.slug}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  onClick={handlePreviewLinkClick}
                  className="block"
                >
                  <Button variant="outline" className="w-full border-line-strong bg-transparent text-ink hover:bg-white/5 hover:border-line-strong">
                    <ExternalLink className="mr-2 h-4 w-4" />
                    View card
                  </Button>
                </a>
              </div>
            )}
            {assignResult.standee && (
              <p className="text-xs text-ink-mute">No configuration needed — printed QR codes resolve immediately.</p>
            )}

            <div className="flex justify-end pt-2">
              <Button variant="outline" onClick={closeAssignPreview}>
                Done
              </Button>
            </div>
          </div>
        ) : (
        <div className="space-y-4">
          {assignError && (
            <div className="rounded-lg bg-red-50 p-3 text-sm text-red-600 ring-1 ring-red-200">{assignError}</div>
          )}

          <div>
            <label htmlFor="assign-catalog" className="block text-sm font-medium text-gray-700 mb-1.5">Product</label>
            {catalogItems.length > 0 ? (
              <select
                id="assign-catalog"
                value={assignForm.catalogProductId}
                onChange={(e) => {
                  const id = e.target.value;
                  const item = catalogItems.find((c) => c._id === id);
                  const preset =
                    item?.category === 'standee' && item.slug
                      ? getFixedStandeeProfiles(item.slug)
                      : null;
                  const twoProfile = isTwoProfileCatalogItem(item);
                  setAssignForm({
                    ...assignForm,
                    catalogProductId: id,
                    cardUid: '',
                    // The server requires exactly one two-profile standee per operation.
                    quantity: twoProfile ? '1' : assignForm.quantity,
                  });
                  // Fixed-profile standees lock the platform list; two-profile
                  // standees start with an empty ordered selection; everything
                  // else defaults the free platform selection to all options.
                  setAssignPlatforms(
                    twoProfile
                      ? []
                      : preset
                        ? preset.profiles
                        : STANDEE_PLATFORMS.map((p) => p.id as string)
                  );
                  setTwoProfileOperationKey('');
                  setShowTwoProfileConfirm(false);
                }}
                className="w-full rounded-lg border border-line bg-field px-3 py-2.5 text-sm text-ink hover:border-line-strong focus:border-accent-500 focus:outline-none focus:ring-2 focus:ring-accent-500/25 transition-all duration-200"
              >
                <option value="">Select a product</option>
                {catalogItems.map((item) => {
                  const name = item.name || 'Unnamed product';
                  const typeLabel = catalogTypeLabel(item);
                  const optionLabel = `${name} (${typeLabel})`;
                  return (
                    <option key={item._id} value={item._id}>
                      {optionLabel}
                    </option>
                  );
                })}
              </select>
            ) : (
              <div className="flex items-center gap-3 rounded-lg border border-line-subtle bg-field p-3.5 text-sm text-ink-mute">
                <Package className="h-4 w-4 text-ink-faint" />
                No active products in the catalog. Add products from the Products page first.
              </div>
            )}
          </div>

          {selectedCatalogItem?.category === 'card' && isCardCompatible(selectedKind) && (
            <div>
              <label className="flex cursor-pointer items-center gap-2 text-sm text-ink">
                <input
                  type="checkbox"
                  checked={assignWithoutCard}
                  onChange={(e) => setAssignWithoutCard(e.target.checked)}
                  className="h-4 w-4 rounded border-line-strong text-accent-600 focus:ring-accent-500"
                />
                Assign without a physical card (UID optional)
              </label>
              {!assignWithoutCard ? (
                <div className="mt-2 space-y-1">
                  <label htmlFor="assign-card" className="block text-sm font-medium text-gray-700">
                    Bind NFC Card (UID) — optional
                  </label>
                  <Input
                    id="assign-card"
                    value={assignForm.cardUid}
                    onChange={(e) => setAssignForm({ ...assignForm, cardUid: e.target.value })}
                    placeholder="Enter NFC Card UID (e.g. 04A1B2C3D4E5)"
                    className="font-mono bg-field border-line text-ink placeholder:text-ink-faint hover:border-line-strong focus:border-accent-500 focus:ring-accent-500/25"
                  />
                  <p className="text-xs text-ink-mute">
                    Only needed if the physical card is available now. When provided, the card is bound directly by
                    its UID and its experience is set to &quot;{catalogTypeLabel(selectedCatalogItem)}&quot;
                    automatically. Not sure of the UID? Leave it blank and tick the option above.
                  </p>
                </div>
              ) : (
                <p className="mt-1 text-xs text-ink-mute">
                  No NFC Card UID required. The product is created unbound so the customer can configure it
                  immediately; its permanent digital route is generated automatically when a physical card is later
                  bound.
                </p>
              )}
            </div>
          )}

          {selectedCatalogItem?.category === 'card' && !isCardCompatible(selectedKind) && (
            <div className="flex items-center gap-3 rounded-lg border border-line-subtle bg-field p-3.5 text-sm text-ink-mute">
              <Package className="h-4 w-4 text-ink-faint" />
              Product kind &quot;{selectedKind}&quot; is not compatible with a card and cannot be allocated to this customer yet.
            </div>
          )}

          {selectedCatalogItem?.category === 'standee' && (
            <div className="rounded-lg border border-line-subtle bg-field p-3.5">
              {isTwoProfileSelected ? (
                <div className="space-y-2.5">
                  <p className="text-sm font-medium text-ink-mute">
                    Profile QR Platforms — select exactly two, in order
                  </p>
                  <div className="grid grid-cols-2 gap-2">
                    {STANDEE_PLATFORMS.map((platform) => {
                      const picked = assignPlatforms.includes(platform.id);
                      const blocked = !picked && assignPlatforms.length >= 2;
                      return (
                        <label
                          key={platform.id}
                          className={`flex items-center gap-2 rounded-md px-2.5 py-2 text-sm text-ink cursor-pointer hover:bg-white/5 transition-colors ${
                            blocked ? 'opacity-50 cursor-not-allowed hover:bg-transparent' : ''
                          }`}
                        >
                          <input
                            type="checkbox"
                            checked={picked}
                            disabled={blocked}
                            onChange={() => toggleAssignPlatform(platform.id)}
                            className="h-4 w-4 rounded border-line-strong text-accent-600 focus:ring-accent-500"
                          />
                          {platform.name}
                        </label>
                      );
                    })}
                  </div>
                  <div className="flex flex-wrap gap-2">
                    {[0, 1].map((slotIndex) => (
                      <span
                        key={slotIndex}
                        className="rounded-md bg-white/5 px-2 py-1 text-xs text-ink"
                      >
                        <span className="text-ink-faint">Profile {slotIndex + 1}:</span>{' '}
                        {assignPlatforms[slotIndex]
                          ? standeePlatformName(assignPlatforms[slotIndex])
                          : 'Not selected'}
                      </span>
                    ))}
                  </div>
                  <p className="text-xs text-ink-faint">
                    Exactly two different platforms are required. Their order becomes Profile 1 and
                    Profile 2 and cannot be changed after assignment.
                  </p>
                </div>
              ) : standeePreset ? (
                <div>
                  <p className="text-sm font-medium text-ink-mute mb-1.5">
                    Standee QR Platform
                  </p>
                  <div className="flex items-center gap-2">
                    <span className="inline-flex h-6 w-6 items-center justify-center rounded-full bg-accent-600/15 text-xs font-semibold text-accent-400">
                      {standeePreset.maxProfiles}
                    </span>
                    <span className="text-sm text-ink">
                      {standeePreset.profiles
                        .map((p) => getStandeePlatformById(p)?.name ?? p)
                        .join(', ')}
                    </span>
                  </div>
                  <p className="mt-1.5 text-xs text-ink-faint">
                    {standeePreset.maxProfiles === 1
                      ? 'This standee has 1 fixed QR code — the platform is set by the product.'
                      : 'This standee has fixed QR slots — the platforms are set by the product.'}
                  </p>
                </div>
              ) : (
                <>
                  <p className="text-sm font-medium text-ink-mute mb-2">Standee QR Platforms</p>
                  <div className="grid grid-cols-2 gap-2">
                    {STANDEE_PLATFORMS.map((platform) => (
                      <label
                        key={platform.id}
                        className="flex items-center gap-2 rounded-md px-2.5 py-2 text-sm text-ink cursor-pointer hover:bg-white/5 transition-colors"
                      >
                        <input
                          type="checkbox"
                          checked={assignPlatforms.includes(platform.id)}
                          onChange={() => toggleAssignPlatform(platform.id)}
                          className="h-4 w-4 rounded border-line-strong text-accent-600 focus:ring-accent-500"
                        />
                        {platform.name}
                      </label>
                    ))}
                  </div>
                  <p className="mt-2 text-xs text-ink-faint">
                    Optional — when no platform is selected, all platforms are enabled.
                  </p>
                </>
              )}
            </div>
          )}

          {selectedCatalogItem && (
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label htmlFor="assign-qty" className="block text-sm font-medium text-gray-700 mb-1.5">Quantity</label>
                <Input
                  id="assign-qty"
                  type="number"
                  min="1"
                  max="99"
                  value={assignForm.quantity}
                  onChange={(e) => setAssignForm({ ...assignForm, quantity: e.target.value })}
                  disabled={isTwoProfileSelected}
                  className="bg-field border-line text-ink placeholder:text-ink-faint hover:border-line-strong focus:border-accent-500 focus:ring-accent-500/25 disabled:opacity-60"
                />
              </div>
              <div className="flex items-end pb-1">
                <Input
                  id="assign-notes"
                  placeholder="Notes (optional)"
                  value={assignForm.notes}
                  onChange={(e) => setAssignForm({ ...assignForm, notes: e.target.value })}
                  className="bg-field border-line text-ink placeholder:text-ink-faint hover:border-line-strong focus:border-accent-500 focus:ring-accent-500/25"
                />
              </div>
            </div>
          )}

          <div className="flex justify-end gap-2 pt-2">
            <Button variant="outline" onClick={() => setShowAssignModal(false)}>Cancel</Button>
            <Button
              onClick={isTwoProfileSelected ? openTwoProfileConfirmation : handleAssignProduct}
              isLoading={assigning}
              disabled={
                !selectedCatalogItem ||
                (isTwoProfileSelected && !twoProfileSelectionValid) ||
                (selectedCatalogItem.category === 'card' &&
                  (!isCardCompatible(selectedKind) || (!assignWithoutCard && !assignForm.cardUid)))
              }
            >
              <Tag className="mr-2 h-4 w-4" />
              Assign
            </Button>
          </div>
        </div>
        )}
      </Modal>

      <Modal
        isOpen={showTwoProfileConfirm}
        onClose={() => setShowTwoProfileConfirm(false)}
        title="Confirm 2 Profile Standee Assignment"
        className="bg-bg-raised text-ink ring-1 ring-line-subtle shadow-pop [&>div]:border-line-subtle [&_h2]:text-ink [&_button]:text-ink-faint hover:[&_button]:text-ink hover:[&_button]:bg-white/5"
      >
        <div className="space-y-4">
          {assignError && (
            <div className="rounded-lg bg-red-50 p-3 text-sm text-red-600 ring-1 ring-red-200">{assignError}</div>
          )}
          <dl className="space-y-2 rounded-lg border border-line-subtle bg-field p-3 text-sm">
            <div className="flex justify-between gap-3">
              <dt className="text-ink-mute">Customer</dt>
              <dd className="text-right font-medium text-ink">{user.name}</dd>
            </div>
            <div className="flex justify-between gap-3">
              <dt className="text-ink-mute">Product</dt>
              <dd className="text-right font-medium text-ink">
                {selectedCatalogItem?.name ?? TWO_PROFILE_STANDEE_NAME}
              </dd>
            </div>
            <div className="flex justify-between gap-3">
              <dt className="text-ink-mute">Profile 1</dt>
              <dd className="text-right font-medium text-ink">
                {assignPlatforms[0] ? standeePlatformName(assignPlatforms[0]) : 'Not selected'}
              </dd>
            </div>
            <div className="flex justify-between gap-3">
              <dt className="text-ink-mute">Profile 2</dt>
              <dd className="text-right font-medium text-ink">
                {assignPlatforms[1] ? standeePlatformName(assignPlatforms[1]) : 'Not selected'}
              </dd>
            </div>
          </dl>
          <p className="rounded-lg bg-warn/10 px-3 py-2 text-xs leading-relaxed text-warn ring-1 ring-warn/25">
            Once assigned, the selected platforms cannot be changed by the admin or customer. Only destination links can be updated.
          </p>
          <div className="flex justify-end gap-2 pt-2">
            <Button
              variant="outline"
              onClick={() => setShowTwoProfileConfirm(false)}
            >
              Cancel
            </Button>
            <Button onClick={handleAssignProduct} isLoading={assigning}>
              Confirm Assignment
            </Button>
          </div>
        </div>
      </Modal>

      <Modal
        isOpen={Boolean(replaceTarget)}
        onClose={() => setReplaceTarget(null)}
        title="Replace Physical Card"
        className="bg-bg-raised text-ink ring-1 ring-line-subtle shadow-pop [&>div]:border-line-subtle [&_h2]:text-ink [&_button]:text-ink-faint hover:[&_button]:text-ink hover:[&_button]:bg-white/5"
      >
        <div className="space-y-4">
          {replaceError && (
            <div className="rounded-lg bg-red-50 p-3 text-sm text-red-600 ring-1 ring-red-200">{replaceError}</div>
          )}

          {replaceTarget && (
            <div className="rounded-lg border border-line-subtle bg-field p-3 text-sm">
              <p className="text-ink-mute">
                Swapping the physical card behind the product record. The digital profile, product configuration
                and permanent URL are preserved — only the printed NFC UID changes.
              </p>
              <div className="mt-2 space-y-1 font-mono text-xs">
                <div className="flex justify-between">
                  <span className="text-ink-faint">Current UID</span>
                  <span className="text-ink">{replaceTarget.currentUid}</span>
                </div>
                {replaceTarget.routeSlug && (
                  <div className="flex justify-between">
                    <span className="text-ink-faint">Permanent route</span>
                    <span className="text-accent-400">/r/{replaceTarget.routeSlug}</span>
                  </div>
                )}
              </div>
            </div>
          )}

          <div>
            <label htmlFor="replace-card" className="block text-sm font-medium text-gray-700 mb-1.5">New NFC Card UID</label>
            <Input
              id="replace-card"
              value={replaceUid}
              onChange={(e) => setReplaceUid(e.target.value)}
              placeholder="Enter new NFC Card UID (e.g. 04A1B2C3D4E5)"
              className="font-mono bg-field border-line text-ink placeholder:text-ink-faint hover:border-line-strong focus:border-accent-500 focus:ring-accent-500/25"
            />
          </div>

          <div className="flex justify-end gap-2 pt-2">
            <Button variant="outline" onClick={() => setReplaceTarget(null)}>Cancel</Button>
            <Button
              onClick={handleReplaceCard}
              isLoading={replacing}
              disabled={!replaceTarget || !replaceUid.trim()}
            >
              <CreditCard className="mr-2 h-4 w-4" />
              Replace Card
            </Button>
          </div>
        </div>
      </Modal>
    </div>
  );
}
