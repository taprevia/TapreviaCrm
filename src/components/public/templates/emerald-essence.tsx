'use client';

/**
 * EmeraldEssenceTemplate — premium botanical public profile.
 *
 * Independent presentation-only template. Every customer-facing string and
 * image comes from the live `vcard` / `products` / `reviewCta` props; nothing
 * is hardcoded. All business logic (VCF download, contact exchange, enquiry,
 * lead capture, sharing, gallery viewing, sticky navigation) is delegated to
 * existing, shared helpers and endpoints. No AI Review Assistant is rendered.
 *
 * Theme: the native signature (accent #065F46 / bg #FFF9F0) renders the full
 * ivory-and-emerald design. Saved custom colours only override the accent and
 * page-canvas tokens. The gold-edged curve, botanical leaf artwork and card
 * surfaces are fixed design elements and are never themed. The customer cover
 * image and the decorative leaves are separate layers: changing either the
 * cover or the theme never removes the leaves.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties, FormEvent, SyntheticEvent } from 'react';
import {
  ArrowLeftRight,
  Box,
  Check,
  ChevronLeft,
  ChevronRight,
  Clock3,
  Crown,
  Gem,
  Gift,
  Heart,
  Images,
  Link2,
  Mail,
  MessageCircle,
  MessageSquare,
  Package,
  Phone,
  Send,
  Share2,
  ShieldCheck,
  Sparkles,
  Star,
  UserPlus,
  X,
} from 'lucide-react';
import { getBrandIcon } from '@/utils/getBrandIcon';
import { isSafeExternalUrl, safeExternalUrl } from '@/lib/safe-url';
import { phoneDigits, telHref } from '@/lib/phone';
import { buildWhatsAppInquiryHref, resolvePublicWhatsAppInquiryPhone } from '@/lib/public/whatsapp-inquiry';
import { publicBusinessHours } from '@/lib/business-hours';
import { SafeHtml } from '@/lib/sanitizer';
import { downloadVcfForCard, requestVcfDownload } from '@/lib/vcf-download';
import { resolveCustomerPublicUrl } from '@/lib/services/customer-public-url';
import { canonicalPublicBase } from '@/lib/public-base';
import {
  GALLERY_PREVIEW_COUNT,
  galleryPreview,
  useGalleryViewer,
  type GalleryImage,
} from '@/lib/hooks/use-gallery-viewer';
import { BrandIcon } from '../socials-row';
import type { IProduct, IVcard, ReviewCta } from '../types';

const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const VISIBLE_COUNT = 3;

/**
 * One shared wave geometry drives the clipped cover boundary, the ivory fill
 * and the thin metallic gold outline. Unit coordinates map to the cover box,
 * so the same path scales with any viewport width and no layer can drift.
 *
 * Three connected cubic segments form a deliberately asymmetric botanical
 * wave: a broad crest on the left, a gradual descent behind the profile
 * photo, then a gentler, differently-sloped rise into the right edge. Each
 * join reuses the previous segment's outgoing tangent vector, so the slope is
 * continuous and there are no kinks. This replaces the former symmetric
 * single-cubic U dip (and its mirrored control points).
 */
const COVER_WAVE_EDGE =
  'M0 .74 ' +
  'C .05 .715, .16 .695, .24 .72 ' +
  'C .32 .745, .46 .93, .54 .935 ' +
  'C .62 .94, .90 .80, 1 .795';
const COVER_WAVE_BODY = `${COVER_WAVE_EDGE} L1 0 L0 0 Z`;

/**
 * Scoped theme tokens. Values come only from pre-validated #RRGGBB CSS vars
 * supplied by the public page / builder preview — no raw client CSS is
 * injected. The ivory/gold botanical palette and curved cover geometry are
 * fixed design elements, never themed.
 */
const STYLES = `
.ee-root{--ee-accent:#065F46;--ee-accent-2:#D9AE63;--ee-page:#FFF9F0;--ee-gold:#D9AE63;--ee-gold-light:#EBCB92;--ee-navy:#FFF9F0;--ee-navy-2:#F1F7F2;--ee-deep:#E8F3EC;--ee-magenta:#0F766E;--ee-lav:#FFFFFF;--ee-ink:#123D2B;}
.ee-root.ee-custom-accent{--ee-accent:var(--v-accent,#065F46);}
.ee-root.ee-custom-bg{--ee-page:var(--v-bg,#FFF9F0);}
.ee-root{background:var(--ee-page);color:var(--ee-ink);}
.ee-panel{background:linear-gradient(160deg,rgba(255,255,255,.96),rgba(248,250,246,.96));border:1px solid rgba(6,95,70,.14);box-shadow:0 12px 32px rgba(18,61,43,.10),inset 0 1px 0 rgba(255,255,255,.7);}
.ee-card{background:linear-gradient(160deg,rgba(255,255,255,.98),rgba(249,250,244,.98));border:1px solid rgba(6,95,70,.12);box-shadow:0 8px 24px rgba(18,61,43,.10);}
.ee-outline{border:1px solid rgba(217,174,99,.55);}
.ee-grad{background-image:linear-gradient(135deg,var(--ee-accent),#047857);}
.ee-wave-gold{stroke:var(--ee-gold);}
.ee-wave-gold-light{stroke:var(--ee-gold-light);}
.ee-ring{background:linear-gradient(135deg,var(--ee-gold-light),var(--ee-gold));}
.ee-focus:focus-visible{outline:2px solid var(--ee-accent);outline-offset:2px;}
.ee-shimmer{background-color:#F1F7F2;background-image:linear-gradient(135deg,#E4EFE7,#FFFFFF);}
.ee-root .text-ee-ink{color:var(--ee-ink);}
.ee-root .bg-ee-lav{background-color:var(--ee-lav);}
.ee-root .bg-ee-navy{background-color:var(--ee-navy);}
.ee-photo-shadow{box-shadow:0 14px 34px rgba(18,61,43,.20);}
/* Decorative leaf artwork: non-interactive, non-selectable, theme-independent. */
.ee-leaf{pointer-events:none;user-select:none;-webkit-user-select:none;-webkit-user-drag:none;}
.ee-actions{display:grid;grid-template-columns:1fr;gap:.5rem;}
/* Action labels stay on one line when the row has room to hold all four. */
@media(min-width:360px) and (max-width:439px){
  .ee-actions{grid-template-columns:repeat(2,minmax(0,1fr));}
  .ee-actions > :last-child:nth-child(odd){grid-column:1/-1;}
}
@media(min-width:440px){
  .ee-actions{grid-template-columns:repeat(auto-fit,minmax(0,1fr));}
  .ee-root .ee-action-btn{white-space:nowrap;font-size:11px;}
}
.ee-products-row{display:flex;gap:.6rem;overflow-x:auto;position:relative;scroll-snap-type:x proximity;-webkit-overflow-scrolling:touch;overscroll-behavior-x:contain;scroll-behavior:smooth;}
.ee-products-row::-webkit-scrollbar{display:none;}
.ee-products-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:.6rem;}
.ee-product-card{flex:0 0 64%;max-width:170px;min-width:132px;scroll-snap-align:start;}
@media(min-width:420px){.ee-product-card{flex:0 0 calc((100% - 1.2rem)/3);max-width:none;min-width:0;}}
/* Height guide matches the product image area (4:3) so edge arrows center on it. */
.ee-carousel-guide{position:absolute;top:0;left:0;right:0;height:0;padding-bottom:clamp(99px,48%,127.5px);pointer-events:none;z-index:20;}
@media(min-width:420px){.ee-carousel-guide{padding-bottom:calc(25% - .3rem);}}
.ee-services-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:.5rem;}
/* Exactly three displayed services stay on one row at every width. */
.ee-services-grid-three{grid-template-columns:repeat(3,minmax(0,1fr));}
@media(max-width:419px){.ee-services-grid-three{gap:.4rem;}}
@media(max-width:359px){.ee-services-grid-three{gap:.3rem;}.ee-services-grid-three > *{padding-left:.4rem;padding-right:.4rem;}}
.ee-gallery-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:.4rem;}
.ee-form-grid{display:grid;grid-template-columns:1fr;gap:.7rem;}
.ee-span-all{grid-column:1/-1;}
.ee-scroll::-webkit-scrollbar{height:4px;}
.ee-scroll::-webkit-scrollbar-thumb{background:#A8BFAF;border-radius:999px;}
@media(min-width:420px){
  .ee-services-grid{grid-template-columns:repeat(3,minmax(0,1fr));}
  .ee-form-grid{grid-template-columns:repeat(2,minmax(0,1fr));}
}
@media(min-width:640px){.ee-gallery-grid{grid-template-columns:repeat(4,minmax(0,1fr));}}
@media (prefers-reduced-motion:reduce){
  .ee-root *,.ee-root *::before,.ee-root *::after{
    scroll-behavior:auto!important;transition-duration:0.01ms!important;
    animation-duration:0.01ms!important;animation-iteration-count:1!important;
  }
}
`;

const SERVICE_ICONS = [Gem, Crown, Sparkles, Gift, Heart, ShieldCheck, Package, Star];

interface Notice {
  kind: 'error' | 'success';
  text: string;
}

function initialsFor(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return '?';
  return words
    .slice(0, 2)
    .map((word) => word[0])
    .join('')
    .toUpperCase();
}

function fallbackImage(label: string): string {
  const safe = label.toUpperCase().replace(/[<>&'"]/g, '').slice(0, 40);
  return `data:image/svg+xml,${encodeURIComponent(
    `<svg xmlns='http://www.w3.org/2000/svg' width='480' height='360'>` +
      `<rect width='480' height='360' fill='#F1F7F2'/>` +
      `<rect x='12' y='12' width='456' height='336' rx='20' fill='none' stroke='#065F46' stroke-opacity='.55' stroke-width='2'/>` +
      `<g transform='translate(240 148)' fill='none' stroke='#D9AE63' stroke-opacity='.72' stroke-width='5' stroke-linejoin='round'>` +
      `<path d='M-34 -14 L0 -32 L34 -14 L34 22 L0 40 L-34 22 Z'/><path d='M-34 -14 L0 4 L34 -14 M0 4 L0 40'/></g>` +
      `<text x='240' y='268' text-anchor='middle' font-family='Georgia,serif' font-weight='bold' letter-spacing='2' font-size='22' fill='#123D2B'>${safe}</text></svg>`,
  )}`;
}

/** Presentational platform tint for social tiles — never a data or URL change. */
function socialIconColor(url: string): string {
  const palette: Array<[string, string]> = [
    ['instagram', '#E1306C'],
    ['linkedin', '#0A66C2'],
    ['twitter', '#111827'],
    ['x.com', '#111827'],
    ['facebook', '#1877F2'],
    ['youtube', '#FF0033'],
    ['whatsapp', '#25D366'],
    ['wa.me', '#25D366'],
    ['tiktok', '#111827'],
    ['github', '#24292F'],
    ['pinterest', '#E60023'],
    ['telegram', '#229ED9'],
    ['spotify', '#1DB954'],
    ['snapchat', '#FFFC00'],
  ];
  const lower = url.toLowerCase();
  const match = palette.find(([host]) => lower.includes(host));
  return match ? match[1] : 'var(--ee-accent)';
}

const onImgError = (event: SyntheticEvent<HTMLImageElement>, label: string): void => {
  const img = event.currentTarget;
  if (img.dataset.eefb === '1') return;
  img.dataset.eefb = '1';
  img.src = fallbackImage(label);
};

/**
 * Mirror the repository media policy for customer-supplied cover sources:
 * absolute http(s) URLs or a genuine site-relative path. Rejects javascript:,
 * data:, protocol-relative and other unexpected schemes.
 */
function isSafeCoverMediaUrl(value: string): boolean {
  if (!value || value.length > 2048) return false;
  if (value.startsWith('/')) return !/^\/[\\/]/.test(value);
  return isSafeExternalUrl(value);
}

function SectionHeading({
  icon,
  children,
  action,
  id,
}: {
  icon: React.ReactNode;
  children: React.ReactNode;
  action?: React.ReactNode;
  id?: string;
}) {
  return (
    <div className="mb-3.5 flex items-center gap-2.5">
      <span className="ee-focus grid h-9 w-9 shrink-0 place-items-center rounded-full bg-[#065F46] text-white shadow-[0_4px_10px_rgba(6,95,70,.25)] ring-2 ring-white/80">
        {icon}
      </span>
      <h2 id={id} className="font-serif text-base font-bold tracking-wide text-ee-ink">
        {children}
      </h2>
      {action ? <div className="ml-auto shrink-0">{action}</div> : null}
    </div>
  );
}

export function EmeraldEssenceTemplate({
  vcard,
  products,
  reviewCta,
}: {
  vcard: IVcard;
  products: IProduct[];
  reviewCta?: ReviewCta;
}) {
  // ── Derived data (all from existing editable fields) ─────────────────────
  const name =
    vcard.name?.trim() ||
    [vcard.basic?.firstName?.trim(), vcard.basic?.lastName?.trim()]
      .filter(Boolean)
      .join(' ')
      .trim() ||
    'Profile';
  const designation =
    vcard.occupation?.trim() || vcard.basic?.jobTitle?.trim() || vcard.basic?.company?.trim() || '';
  const company = vcard.basic?.company?.trim() || '';
  const showCompany = company.length > 0 && company.toLowerCase() !== designation.toLowerCase();
  const website = safeExternalUrl(
    (vcard.basic as { website?: string } | undefined)?.website?.trim() ||
      (vcard as IVcard & { website?: string }).website?.trim() ||
      '',
  );
  const bio = vcard.descriptionHtml?.trim() || '';
  const primaryPhone = vcard.basic?.phone?.trim() || '';
  const alternatePhone = vcard.basic?.alternatePhone?.trim() || '';
  const email = vcard.basic?.email?.trim() || '';
  const avatarUrl = vcard.profileImageUrl?.trim() || '';
  // DTO exposes coverImageUrl plus coverValue. Prefer the first safe candidate
  // without changing stored data or shared contracts.
  const coverImageCandidates = [
    (vcard as IVcard & { coverImageUrl?: string }).coverImageUrl?.trim() ?? '',
    vcard.coverValue?.trim() ?? '',
  ];
  const coverImage =
    vcard.coverType !== 'color' ? coverImageCandidates.find(isSafeCoverMediaUrl) ?? '' : '';

  const phoneLinks = useMemo(
    () =>
      [
        primaryPhone ? { label: 'Call', href: telHref(primaryPhone), value: primaryPhone, icon: Phone } : null,
        alternatePhone ? { label: 'Alt', href: telHref(alternatePhone), value: alternatePhone, icon: Phone } : null,
        email ? { label: 'Email', href: `mailto:${email.replace(/[\r\n<>"]/g, '')}`, value: email, icon: Mail } : null,
      ].filter((row): row is { label: string; href: string | null; value: string; icon: typeof Phone } => row !== null),
    [primaryPhone, alternatePhone, email],
  );

  const socialLinks = useMemo(
    () =>
      (vcard.socialLinks ?? [])
        .map((link) => ({ url: safeExternalUrl(link.url), label: link.label?.trim() || link.platform?.trim() || 'Visit' }))
        .filter((link) => link.url.length > 0),
    [vcard.socialLinks],
  );

  const activeProducts = useMemo(
    () => (products ?? []).filter((p) => p.active !== false),
    [products],
  );

  const services = useMemo(
    () => (vcard.services ?? []).map((s) => s.title?.trim()).filter((title): title is string => Boolean(title)),
    [vcard.services],
  );

  const galleryImages = useMemo<GalleryImage[]>(
    () =>
      (vcard.galleryImages ?? [])
        .map((g) => ({
          url: g?.imageUrl?.trim() ?? '',
          caption: typeof g?.caption === 'string' ? g.caption.trim() : '',
        }))
        .filter((row) => row.url.length > 0),
    [vcard.galleryImages],
  );
  const productLightboxImages = useMemo<GalleryImage[]>(
    () =>
      activeProducts.map((product) => ({
        url: product.imageUrl || fallbackImage(product.title),
        caption: '',
      })),
    [activeProducts]
  );
  const gallery = useGalleryViewer();
  const galleryPreviewRows = galleryPreview(galleryImages, GALLERY_PREVIEW_COUNT);
  // The first captioned preview row keeps its caption attached to its own tile.
  const firstCaptionedPreviewIndex = galleryPreviewRows.findIndex((row) => Boolean(row.caption));
  const galleryTotal = galleryImages.length;
  const galleryExtra = Math.max(0, galleryTotal - GALLERY_PREVIEW_COUNT);

  const hours = useMemo(
    () => publicBusinessHours(vcard.businessHours, vcard.businessHoursFormat),
    [vcard.businessHours, vcard.businessHoursFormat],
  );

  // ── Theme signature ─────────────────────────────────────────────────────
  const accentHex = (vcard.themeConfig?.accentColor ?? '').trim().toUpperCase();
  const bgHex = (vcard.themeConfig?.bgColor ?? '').trim().toUpperCase();
  const isNativeTheme = accentHex === '#065F46' && bgHex === '#FFF9F0';
  const themedAccent = !isNativeTheme && HEX_COLOR_RE.test(vcard.themeConfig?.accentColor ?? '');
  const themedBg = !isNativeTheme && HEX_COLOR_RE.test(vcard.themeConfig?.bgColor ?? '');

  // ── Local UI state ───────────────────────────────────────────────────────
  const [productsExpanded, setProductsExpanded] = useState(false);
  const [servicesExpanded, setServicesExpanded] = useState(false);
  const displayedServices = servicesExpanded ? services : services.slice(0, VISIBLE_COUNT);
  const [modal, setModal] = useState<'closed' | 'vcf' | 'exchange'>('closed');
  const [modalName, setModalName] = useState('');
  const [modalEmail, setModalEmail] = useState('');
  const [modalPhone, setModalPhone] = useState('');
  const [modalBusy, setModalBusy] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [shareSheetOpen, setShareSheetOpen] = useState(false);
  const [copied, setCopied] = useState(false);

  const [leadName, setLeadName] = useState('');
  const [leadEmail, setLeadEmail] = useState('');
  const [leadPhone, setLeadPhone] = useState('');
  const [leadMessage, setLeadMessage] = useState('');
  const [leadBusy, setLeadBusy] = useState(false);
  const leadSubmitLockRef = useRef(false);
  const leadSubmitUnlockTimer = useRef<number | null>(null);
  const leadSubmitSeq = useRef(0);

  useEffect(() => {
    const onPageShow = () => {
      if (leadSubmitUnlockTimer.current !== null) {
        window.clearTimeout(leadSubmitUnlockTimer.current);
        leadSubmitUnlockTimer.current = null;
      }
      leadSubmitSeq.current += 1;
      leadSubmitLockRef.current = false;
      setLeadBusy(false);
    };
    window.addEventListener('pageshow', onPageShow);
    return () => {
      window.removeEventListener('pageshow', onPageShow);
      if (leadSubmitUnlockTimer.current !== null) {
        window.clearTimeout(leadSubmitUnlockTimer.current);
        leadSubmitUnlockTimer.current = null;
      }
    };
  }, []);

  // ── Finite product carousel (scroll-snap track + bounded controls) ───────
  const productTrackRef = useRef<HTMLDivElement | null>(null);
  const productScrollRaf = useRef<number | null>(null);
  const [productNav, setProductNav] = useState({ atStart: true, atEnd: true, scrollable: false });

  const measureProductNav = useCallback(() => {
    const track = productTrackRef.current;
    if (!track) return;
    const maxScroll = Math.max(0, track.scrollWidth - track.clientWidth);
    const next = {
      atStart: track.scrollLeft <= 1,
      atEnd: track.scrollLeft >= maxScroll - 1,
      scrollable: maxScroll > 1,
    };
    setProductNav((prev) =>
      prev.atStart === next.atStart && prev.atEnd === next.atEnd && prev.scrollable === next.scrollable
        ? prev
        : next,
    );
  }, []);

  useEffect(() => {
    const track = productTrackRef.current;
    if (!track) return;
    measureProductNav();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measureProductNav);
    observer.observe(track);
    const firstCard = track.firstElementChild;
    if (firstCard) observer.observe(firstCard);
    return () => observer.disconnect();
  }, [activeProducts.length, productsExpanded, measureProductNav]);

  useEffect(
    () => () => {
      if (productScrollRaf.current !== null) window.cancelAnimationFrame(productScrollRaf.current);
    },
    [],
  );

  const handleProductScroll = (): void => {
    if (productScrollRaf.current !== null) return;
    productScrollRaf.current = window.requestAnimationFrame(() => {
      productScrollRaf.current = null;
      measureProductNav();
    });
  };

  const scrollProducts = (direction: -1 | 1): void => {
    const track = productTrackRef.current;
    const firstCard = track?.firstElementChild as HTMLElement | undefined;
    if (!track || !firstCard) return;
    const gap = parseFloat(window.getComputedStyle(track).columnGap || '0') || 0;
    const step = firstCard.getBoundingClientRect().width + gap;
    if (step <= 0) return;
    const maxScroll = Math.max(0, track.scrollWidth - track.clientWidth);
    const target = Math.min(maxScroll, Math.max(0, track.scrollLeft + direction * step));
    const reduceMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    track.scrollTo({ left: target, behavior: reduceMotion ? 'auto' : 'smooth' });
  };

  // Share sheet lifecycle: Esc to close, scroll lock — same as StickyDock.
  useEffect(() => {
    if (!shareSheetOpen) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setShareSheetOpen(false);
    };
    window.addEventListener('keydown', onKey);
    const previous = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      window.removeEventListener('keydown', onKey);
      document.body.style.overflow = previous;
    };
  }, [shareSheetOpen]);

  const waDigits = phoneDigits(primaryPhone);
  const waLink = (message: string): string | null =>
    waDigits.length >= 8
      ? `https://wa.me/${waDigits}?text=${encodeURIComponent(message)}`
      : null;
  const whatsappInquiryPhone = resolvePublicWhatsAppInquiryPhone(vcard.basic?.phone);

  // ── Shared actions ───────────────────────────────────────────────────────
  const addToContact = async () => {
    setNotice(null);
    const result = await downloadVcfForCard(vcard);
    if (result.status === 'gateRequired') {
      setModalName('');
      setModalEmail('');
      setModalPhone('');
      setModal('vcf');
      return;
    }
    if (result.status === 'error') setNotice({ kind: 'error', text: 'Could not save the contact. Please try again.' });
  };

  const shareUrl = resolveCustomerPublicUrl(vcard, canonicalPublicBase()) ?? '';
  const shareText = `Check out ${name}'s digital card`;

  const handleShare = () => {
    // Track FIRST, unconditionally — identical to StickyDock: one event/click.
    void fetch('/api/public/track', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      keepalive: true,
      body: JSON.stringify({ alias: vcard.urlAlias, action: 'share' }),
    }).catch(() => {});
    if (!shareUrl) return;
    if (typeof navigator !== 'undefined' && typeof navigator.share === 'function') {
      void navigator
        .share({ title: name, text: shareText, url: shareUrl })
        .catch((error: unknown) => {
          if (error instanceof DOMException && error.name === 'AbortError') return;
          setCopied(false);
          setShareSheetOpen(true);
        });
      return;
    }
    setCopied(false);
    setShareSheetOpen(true);
  };

  const handleCopyLink = () => {
    navigator.clipboard
      ?.writeText(shareUrl)
      .then(() => setCopied(true))
      .catch(() => {});
  };

  const submitModal = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const person = modalName.trim();
    const mail = modalEmail.trim();
    const phone = modalPhone.trim();
    if (!person) return;
    if (modal === 'vcf' && !EMAIL_RE.test(mail)) return;
    if (modal === 'exchange' && (!phone || (mail && !EMAIL_RE.test(mail)))) return;
    setModalBusy(true);
    setNotice(null);

    if (modal === 'vcf') {
      // Gate path: the endpoint logs the lead and releases the canonical .vcf.
      const result = await requestVcfDownload(vcard.urlAlias || '', {
        name: person,
        email: mail,
        ...(phone ? { phone } : {}),
      });
      if (result.status === 'downloaded') {
        setModal('closed');
        setNotice({ kind: 'success', text: 'Contact saved.' });
      } else {
        setNotice({ kind: 'error', text: 'Could not save the contact. Please try again.' });
      }
      setModalBusy(false);
      return;
    }

    // Exchange: the same validated delivery pattern used by the existing
    // templates — wa.me for cards with WhatsApp, else the gated VCF/lead API.
    const lines = [
      `Hello ${name}! Sharing my contact details from your digital card.`,
      '',
      `Name: ${person}`,
      `Phone: ${phone}`,
      ...(mail ? [`Email: ${mail}`] : []),
    ];
    const wa = waLink(lines.join('\n'));
    if (wa) {
      window.open(wa, '_blank', 'noopener,noreferrer');
      setModal('closed');
      setNotice({ kind: 'success', text: 'Details sent. Thank you!' });
      setModalBusy(false);
      return;
    }
    const result = await requestVcfDownload(vcard.urlAlias || '', { name: person, email: mail, phone });
    if (result.status === 'downloaded') {
      setModal('closed');
      setNotice({ kind: 'success', text: 'Details shared. Thank you!' });
    } else if (result.status === 'gateRequired') {
      setNotice({ kind: 'error', text: 'Please enter a valid email address.' });
    } else {
      setNotice({ kind: 'error', text: 'Could not share your details. Please try again.' });
    }
    setModalBusy(false);
  };

  const submitLead = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (leadSubmitLockRef.current) return;
    leadSubmitLockRef.current = true;

    const name = leadName.trim();
    const email = leadEmail.trim();
    const phone = leadPhone.trim();
    const message = leadMessage.trim();
    const emailOk = email === '' || (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) && email.length <= 255);

    if (!name || name.length > 100 || !emailOk || phone.length > 20 || message.length > 2000) {
      leadSubmitLockRef.current = false;
      setNotice({ kind: 'error', text: 'Please check your details and try again.' });
      return;
    }

    setLeadBusy(true);
    setNotice(null);

    const result = buildWhatsAppInquiryHref(vcard.basic?.phone, { name, email, phone, message });
    if (!result.ok) {
      leadSubmitLockRef.current = false;
      setLeadBusy(false);
      setNotice({ kind: 'error', text: 'Could not open WhatsApp. Please try again.' });
      return;
    }

    setNotice({ kind: 'success', text: 'Continue in WhatsApp to send your message.' });
    try {
      window.location.assign(result.href);
    } catch {
      leadSubmitLockRef.current = false;
      setLeadBusy(false);
      setNotice({ kind: 'error', text: 'Could not open WhatsApp. Please try again.' });
      return;
    }

    // Bounded guard: prevents duplicate navigation if the page remains open;
    // never claims delivery. Released on BFCache/pageshow or after cooldown.
    const seq = ++leadSubmitSeq.current;
    if (leadSubmitUnlockTimer.current !== null) {
      window.clearTimeout(leadSubmitUnlockTimer.current);
    }
    leadSubmitUnlockTimer.current = window.setTimeout(() => {
      if (leadSubmitSeq.current !== seq) return;
      leadSubmitUnlockTimer.current = null;
      leadSubmitLockRef.current = false;
      setLeadBusy(false);
    }, 1500);
  };

  const inputClass =
    'ee-focus h-11 w-full rounded-xl border border-[#065F46]/20 bg-[#FFFFFF] px-3.5 text-base text-ee-ink placeholder:text-[#718F7E] shadow-sm';
  const rootStyle = {
    '--ee-accent': themedAccent ? 'var(--v-accent, #065F46)' : '#065F46',
    '--ee-page': themedBg ? 'var(--v-bg, #FFF9F0)' : '#FFF9F0',
  } as CSSProperties;

  return (
    <div
      className={`ee-root relative mx-auto w-full overflow-hidden pb-28 font-sans shadow-[0_24px_70px_rgba(18,61,43,.18)]${themedAccent ? ' ee-custom-accent' : ''}${themedBg ? ' ee-custom-bg' : ''}`}
      style={rootStyle}
    >
      <style dangerouslySetInnerHTML={{ __html: STYLES }} />

      {/* ── Cover ─────────────────────────────────────────────────────────── */}
      {/* Fixed cover box keeps the curve and profile-photo overlap stable. */}
      <header className="relative overflow-hidden" style={{ minHeight: 204, paddingBottom: 96 }}>
        {/* Shared geometry: CSS clip for HTML layers, SVG clip for decorative shapes. */}
        <svg aria-hidden="true" width="0" height="0" className="absolute">
          <defs>
            <clipPath id="ee-cover-html-clip" clipPathUnits="objectBoundingBox">
              <path d={COVER_WAVE_BODY} />
            </clipPath>
            <clipPath id="ee-cover-svg-clip" clipPathUnits="userSpaceOnUse">
              <path d={COVER_WAVE_BODY} />
            </clipPath>
          </defs>
        </svg>

        {/* ivory base with restrained pale-gold corner light */}
        <svg aria-hidden="true" className="absolute inset-0 h-full w-full" viewBox="0 0 1 1" preserveAspectRatio="none">
          <defs>
            <linearGradient id="ee-diag" x1="0" y1="0" x2="1" y2="1">
              <stop offset="0" stopColor="#D9AE63" stopOpacity=".18" />
              <stop offset="1" stopColor="#065F46" stopOpacity="0" />
            </linearGradient>
          </defs>
          <path d={COVER_WAVE_BODY} fill="#FFF9F0" />
          <g clipPath="url(#ee-cover-svg-clip)">
            <path d="M-.1 0 L.3 0 L-.1 .82 Z" fill="url(#ee-diag)" />
            <path d="M1.1 0 L.7 0 L1.1 .86 Z" fill="url(#ee-diag)" opacity=".8" />
            <path d="M-.05 .27 L.45 -.14 M-.05 .43 L.53 -.05 M1.03 .32 L.58 -.09 M1.03 .5 L.65 .05" stroke="var(--ee-gold-light)" strokeOpacity=".12" strokeWidth=".8" vectorEffect="non-scaling-stroke" fill="none" />
          </g>
        </svg>

        {/* existing customer cover image, clipped to the same wave */}
        {coverImage ? (
          <div aria-hidden="true" className="absolute inset-0" style={{ clipPath: 'url(#ee-cover-html-clip)' }}>
            {/* eslint-disable-next-line @next/next/no-img-element -- customer cover image */}
            <img
              src={coverImage}
              alt=""
              onError={(e) => onImgError(e, name)}
              className="h-full w-full object-cover opacity-[0.92]"
            />
          </div>
        ) : null}

        {/* Subtle top-only overlay: keeps the share control legible without
            hiding the customer's cover image. No scrim without a cover image. */}
        <div
          aria-hidden="true"
          className="absolute inset-0"
          style={{
            clipPath: 'url(#ee-cover-html-clip)',
            opacity: coverImage ? 1 : 0,
            background:
              'radial-gradient(95% 85% at 0% 6%, rgba(6,95,70,.30) 0%, transparent 60%),' +
              'radial-gradient(95% 85% at 100% 6%, rgba(217,174,99,.22) 0%, transparent 58%),' +
              'linear-gradient(180deg, rgba(6,46,34,.26) 0%, rgba(6,46,34,0) 46%)',
          }}
        />

        {/* share button */}
        <button
          type="button"
          onClick={handleShare}
          aria-label={`Share ${name}'s card`}
          className="ee-focus absolute right-3 top-3 z-20 grid h-9 w-9 place-items-center rounded-full border border-[#D9AE63]/70 bg-[#FFF9F0]/90 text-[#065F46] shadow-md backdrop-blur transition hover:bg-[#F1F7F2]"
        >
          <Share2 size={16} aria-hidden="true" />
        </button>

        {/* Thin metallic gold edge on the exact same boundary as the clipped cover */}
        <svg aria-hidden="true" className="pointer-events-none absolute inset-0 h-full w-full" viewBox="0 0 1 1" preserveAspectRatio="none">
          <defs>
            <linearGradient id="ee-gold-band" x1="0" y1="0" x2="1" y2="0">
              <stop offset="0" stopColor="#B98F4A" />
              <stop offset=".45" stopColor="#D9AE63" />
              <stop offset="1" stopColor="#C49B57" />
            </linearGradient>
          </defs>
          <path d={COVER_WAVE_EDGE} fill="none" stroke="url(#ee-gold-band)" strokeWidth="1.5" strokeLinecap="round" vectorEffect="non-scaling-stroke" />
          <path d={COVER_WAVE_EDGE} transform="translate(0 .009)" fill="none" stroke="var(--ee-gold-light)" strokeWidth="1" strokeOpacity=".55" vectorEffect="non-scaling-stroke" />
        </svg>
      </header>

      {/* ── Profile identity ──────────────────────────────────────────────── */}
      <section className="relative z-10 -mt-12 px-5 text-center">
        {/* Permanent Emerald Essence botanical artwork — a separate layer from
            the customer cover image and from saved theme colours. Decorative
            only: never clickable, never covering profile content or controls. */}
        <div aria-hidden="true" className="ee-leaf absolute inset-0 z-0 overflow-hidden">
          {/* eslint-disable-next-line @next/next/no-img-element -- local decorative SVG */}
          <img src="/images/templates/emerald-essence/leaf-left.svg" alt="" draggable={false}
            className="ee-leaf absolute -left-2 top-4 w-20 max-w-[26%] opacity-50 sm:w-28 sm:opacity-60 lg:w-32" />
          {/* eslint-disable-next-line @next/next/no-img-element -- local decorative SVG */}
          <img src="/images/templates/emerald-essence/leaf-right.svg" alt="" draggable={false}
            className="ee-leaf absolute -right-2 top-2 w-20 max-w-[26%] opacity-50 sm:w-28 sm:opacity-60 lg:w-32" />
          {/* eslint-disable-next-line @next/next/no-img-element -- local decorative SVG */}
          <img src="/images/templates/emerald-essence/leaf-corner.svg" alt="" draggable={false}
            className="ee-leaf absolute bottom-0 left-1 w-12 opacity-35 sm:w-16 sm:opacity-45" />
        </div>
        <div className="relative z-10">
        <div className="relative mx-auto w-fit">
          {avatarUrl ? (
            // eslint-disable-next-line @next/next/no-img-element -- remote/S3 avatar; sanitized upstream
            <img
              src={avatarUrl}
              alt={name}
              width={96}
              height={96}
              onError={(e) => onImgError(e, name)}
              className="ee-ring ee-photo-shadow mx-auto h-24 w-24 rounded-full border-[3px] border-[#D9AE63]/70 object-cover p-[3px]"
            />
          ) : (
            <div className="ee-ring ee-photo-shadow mx-auto grid h-24 w-24 place-items-center rounded-full border-[3px] border-[#D9AE63]/70 p-[3px] text-2xl font-bold text-[#123D2B] shadow-lg">
              <span className="grid h-full w-full place-items-center rounded-full bg-ee-deep" style={{ backgroundColor: 'var(--ee-deep)' }}>
                {initialsFor(name)}
              </span>
            </div>
          )}
        </div>
        <h1 className="mt-2.5 break-words font-serif text-xl font-bold tracking-wide text-ee-ink sm:text-2xl">{name}</h1>
        {designation ? (
          <span className="ee-outline mt-1.5 inline-block rounded-full bg-[#FFFFFF] px-3 py-1 text-xs font-semibold shadow-sm" style={{ color: 'var(--ee-accent)' }}>
            {designation}
          </span>
        ) : null}
        {showCompany ? (
          <p className="mt-0.5 text-[11px] font-medium uppercase tracking-[0.18em] text-[#5C7A6B]">{company}</p>
        ) : null}
        {bio ? (
          <div className="mx-auto mt-2 max-w-md text-[13px] leading-relaxed text-[#4A6B5A]">
            <SafeHtml html={bio} />
          </div>
        ) : null}

        {/* contact rows */}
        {phoneLinks.length > 0 ? (
          <div className="mt-2.5 flex flex-wrap items-center justify-center gap-x-2.5 gap-y-1.5">
            {phoneLinks.map((row, index) => (
              <div key={`${row.label}-${index}`} className="flex items-center gap-1.5">
                {index > 0 ? <span aria-hidden="true" className="h-3.5 w-px bg-[#065F46]/30" /> : null}
                {row.href ? (
                  <a href={row.href} className="ee-focus inline-flex items-center gap-1.5 text-[12px] font-medium text-ee-ink hover:opacity-70">
                    <row.icon size={14} style={{ color: 'var(--ee-accent)' }} aria-hidden="true" />
                    <span className="max-w-[150px] truncate">{row.value}</span>
                  </a>
                ) : (
                  <span className="inline-flex items-center gap-1.5 text-[12px] font-medium text-ee-ink">
                    <row.icon size={14} style={{ color: 'var(--ee-accent)' }} aria-hidden="true" />
                    <span className="max-w-[150px] truncate">{row.value}</span>
                  </span>
                )}
              </div>
            ))}
          </div>
        ) : null}
        </div>
      </section>

      {/* ── Primary actions — balanced compact row, responsive fallback ──── */}
      <section className="ee-actions mt-4 px-5" aria-label="Quick actions">
        <button type="button" onClick={addToContact} className="ee-grad ee-action-btn ee-focus flex min-h-[42px] w-full items-center justify-center gap-1.5 rounded-full border border-[#065F46]/25 px-3 text-center text-[11px] font-bold leading-tight text-[#FFFFFF] shadow-md transition hover:-translate-y-0.5 hover:shadow-lg active:scale-[0.99]">
          <UserPlus size={14} aria-hidden="true" /> Add to Contacts
        </button>
        <button
          type="button"
          onClick={() => { setNotice(null); setModalName(''); setModalEmail(''); setModalPhone(''); setModal('exchange'); }}
          className="ee-action-btn ee-focus flex min-h-[42px] w-full items-center justify-center gap-1.5 rounded-full border border-[#065F46]/25 bg-[#FFFFFF] px-3 text-center text-[11px] font-bold leading-tight shadow-sm transition hover:-translate-y-0.5 hover:shadow-md active:scale-[0.99]"
          style={{ color: 'var(--ee-accent)' }}
        >
          <ArrowLeftRight size={14} aria-hidden="true" /> Exchange Contact
        </button>
        {website ? (
          <a href={website} target="_blank" rel="noopener noreferrer" className="ee-action-btn ee-focus flex min-h-[42px] w-full items-center justify-center gap-1.5 rounded-full border border-[#065F46]/25 bg-[#FFFFFF] px-3 text-center text-[11px] font-bold leading-tight shadow-sm transition hover:-translate-y-0.5 hover:shadow-md active:scale-[0.99]" style={{ color: 'var(--ee-accent)' }}>
            <Link2 size={14} aria-hidden="true" /> Website
          </a>
        ) : null}
        {reviewCta ? (
          <a href={reviewCta.href} aria-label={`Rate ${name} on Google`} className="ee-action-btn ee-focus flex min-h-[42px] w-full items-center justify-center gap-1.5 rounded-full border border-[#065F46]/25 bg-[#FFFFFF] px-3 text-center text-[11px] font-bold leading-tight shadow-sm transition hover:-translate-y-0.5 hover:shadow-md active:scale-[0.99]" style={{ color: 'var(--ee-accent)' }}>
            <Star size={14} aria-hidden="true" /> Rate us on Google
          </a>
        ) : null}
      </section>

      {/* ── Social links ──────────────────────────────────────────────────── */}
      {socialLinks.length > 0 ? (
        <section className="mt-6 px-5" aria-label="Social links">
          <div className="flex flex-wrap justify-center gap-2.5">
            {socialLinks.map((link, index) => (
              <a
                key={`${link.url}-${index}`}
                href={link.url}
                target="_blank"
                rel="noopener noreferrer"
                aria-label={link.label}
                title={link.label}
                className="ee-focus grid h-10 w-10 place-items-center rounded-xl border border-[#065F46]/15 bg-[#FFFFFF] text-base shadow-sm transition hover:-translate-y-0.5 hover:shadow-md"
                style={{ color: socialIconColor(link.url) }}
              >
                {getBrandIcon(link.url)}
              </a>
            ))}
          </div>
        </section>
      ) : null}

      {/* ── Products ──────────────────────────────────────────────────────── */}
      {activeProducts.length > 0 ? (
        <section className="mt-7 px-5" aria-labelledby="ee-products-head">
          <SectionHeading
            id="ee-products-head"
            icon={<Box size={16} />}
            action={
              activeProducts.length > VISIBLE_COUNT ? (
                <button type="button" onClick={() => setProductsExpanded((v) => !v)} className="ee-focus rounded-full bg-[#E8F3EC] px-2.5 py-1 text-[11px] font-bold transition hover:bg-[#DCEBDC]" style={{ color: 'var(--ee-accent)' }}>
                  {productsExpanded ? 'Show Less' : 'See All Products'}
                </button>
              ) : null
            }
          >
            Products
          </SectionHeading>
          <div className="relative">
            <div
              id="ee-products-track"
              role="region"
              ref={productTrackRef}
              onScroll={handleProductScroll}
              onKeyDown={(event) => {
                if (event.target !== event.currentTarget) return;
                if (event.key === 'ArrowRight') {
                  event.preventDefault();
                  scrollProducts(1);
                } else if (event.key === 'ArrowLeft') {
                  event.preventDefault();
                  scrollProducts(-1);
                }
              }}
              tabIndex={0}
              aria-label="Product carousel"
              className={productsExpanded ? 'ee-products-grid' : 'ee-products-row ee-scroll pb-2'}
            >
              {activeProducts.map((product, index) => {
                const enquiry = waLink(`Hello ${name}! I'd like to enquire about your "${product.title}" product.`);
                return (
                  <article key={product._id || index} className={productsExpanded ? 'min-w-0' : 'ee-product-card'}>
                    <div className="ee-card overflow-hidden rounded-2xl border border-[#065F46]/10">
                      <button
                        type="button"
                        onClick={() =>
                          gallery.openProductImage(productLightboxImages, index)
                        }
                        aria-label={`View ${product.title} photo`}
                        className="block w-full cursor-zoom-in border-0 bg-transparent p-0 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--ee-accent)]"
                      >
                        {/* eslint-disable-next-line @next/next/no-img-element -- customer catalogue image */}
                        <img
                          src={product.imageUrl || fallbackImage(product.title)}
                          alt={product.title}
                          width={300}
                          height={240}
                          loading="lazy"
                          decoding="async"
                          onError={(e) => onImgError(e, product.title)}
                          className="ee-shimmer aspect-[4/3] w-full object-cover"
                        />
                      </button>
                      <div className="p-2.5">
                        <h3 className="line-clamp-2 text-xs font-bold leading-tight text-ee-ink">{product.title}</h3>
                        {enquiry ? (
                          <a href={enquiry} target="_blank" rel="noopener noreferrer" className="ee-grad ee-focus mt-2.5 flex min-h-[34px] items-center justify-center gap-1.5 rounded-full border border-white/20 px-2 text-[11px] font-bold text-[#FFFFFF] shadow-sm transition hover:brightness-110">
                            <MessageCircle size={12} aria-hidden="true" /> Enquire
                          </a>
                        ) : null}
                      </div>
                    </div>
                  </article>
                );
              })}
            </div>
            {!productsExpanded && productNav.scrollable ? (
              <div className="ee-carousel-guide">
                <button
                  type="button"
                  onClick={() => scrollProducts(-1)}
                  disabled={productNav.atStart}
                  aria-label="Previous products"
                  aria-controls="ee-products-track"
                  className="ee-focus pointer-events-auto absolute left-0 top-1/2 grid h-9 w-9 -translate-x-1/2 -translate-y-1/2 place-items-center rounded-full border border-[#065F46]/20 bg-[#FFFFFF] shadow-md ring-2 ring-white/70 transition hover:scale-105 disabled:cursor-not-allowed disabled:opacity-40"
                  style={{ color: 'var(--ee-accent)' }}
                >
                  <ChevronLeft size={16} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  onClick={() => scrollProducts(1)}
                  disabled={productNav.atEnd}
                  aria-label="Next products"
                  aria-controls="ee-products-track"
                  className="ee-focus pointer-events-auto absolute right-0 top-1/2 grid h-9 w-9 translate-x-1/2 -translate-y-1/2 place-items-center rounded-full border border-[#065F46]/20 bg-[#FFFFFF] shadow-md ring-2 ring-white/70 transition hover:scale-105 disabled:cursor-not-allowed disabled:opacity-40"
                  style={{ color: 'var(--ee-accent)' }}
                >
                  <ChevronRight size={16} aria-hidden="true" />
                </button>
              </div>
            ) : null}
          </div>
        </section>
      ) : null}

      {/* ── Services ──────────────────────────────────────────────────────── */}
      {services.length > 0 ? (
        <section className="mt-7 px-5" aria-labelledby="ee-services-head">
          <div className="ee-panel rounded-2xl px-3.5 py-4">
            <SectionHeading
              id="ee-services-head"
              icon={<Crown size={16} />}
              action={
                services.length > VISIBLE_COUNT ? (
                  <button type="button" onClick={() => setServicesExpanded((v) => !v)} className="ee-focus rounded-full bg-[#E8F3EC] px-2.5 py-1 text-[11px] font-bold transition hover:bg-[#DCEBDC]" style={{ color: 'var(--ee-accent)' }}>
                    {servicesExpanded ? 'Show Less' : 'See All Services'}
                  </button>
                ) : null
              }
            >
              Services
            </SectionHeading>
            <div className={`ee-services-grid${displayedServices.length === VISIBLE_COUNT ? ' ee-services-grid-three' : ''}`}>
              {displayedServices.map((service, index) => {
                const Icon = SERVICE_ICONS[index % SERVICE_ICONS.length] ?? Sparkles;
                const enquiry = waLink(`Hello ${name}! I'm interested in ${service}. Please share details.`);
                return (
                  <div key={`${service}-${index}`} className="ee-card min-w-0 rounded-2xl border border-[#065F46]/10 px-2 py-3.5 text-center shadow-sm">
                    <span className="ee-focus mx-auto mb-2 grid h-9 w-9 place-items-center rounded-full bg-[#E8F3EC] ring-1 ring-[#065F46]/10" style={{ color: 'var(--ee-accent)' }}>
                      <Icon size={16} aria-hidden="true" />
                    </span>
                    <p className="line-clamp-2 break-words text-xs font-bold leading-tight text-ee-ink">{service}</p>
                    {enquiry ? (
                      <a href={enquiry} target="_blank" rel="noopener noreferrer" aria-label={`Enquire about ${service}`} className="ee-focus mt-2 inline-flex items-center justify-center text-[11px] font-bold" style={{ color: 'var(--ee-accent)' }}>
                        Enquire
                      </a>
                    ) : null}
                  </div>
                );
              })}
            </div>
          </div>
        </section>
      ) : null}

      {/* ── Gallery ───────────────────────────────────────────────────────── */}
      {galleryTotal > 0 ? (
        <section className="mt-7 px-5" aria-labelledby="ee-gallery-head">
          <SectionHeading
            id="ee-gallery-head"
            icon={<Images size={16} />}
            action={
              <button type="button" onClick={() => gallery.openGrid(galleryImages)} className="ee-focus rounded-full bg-[#E8F3EC] px-2.5 py-1 text-[11px] font-bold transition hover:bg-[#DCEBDC]" style={{ color: 'var(--ee-accent)' }}>
                View All {galleryTotal} Photos
              </button>
            }
          >
            Gallery
          </SectionHeading>
          <div className="ee-gallery-grid">
            {galleryPreviewRows.map((row, index) => (
              <button
                key={`${row.url}-${index}`}
                type="button"
                onClick={() => gallery.openPreviewImage(galleryImages, index)}
                aria-label={`Open photo ${index + 1} of ${galleryTotal}`}
                className="ee-focus relative aspect-square overflow-hidden rounded-xl shadow-md ring-1 ring-[#065F46]/15 transition hover:shadow-lg"
              >
                {/* eslint-disable-next-line @next/next/no-img-element -- customer gallery image */}
                <img src={row.url} alt={`${name} gallery photo ${index + 1}`} width={300} height={300} loading="lazy" decoding="async" onError={(e) => onImgError(e, name)} className="h-full w-full object-cover" />
                {index === GALLERY_PREVIEW_COUNT - 1 && galleryExtra > 0 ? (
                  <span className="absolute inset-0 grid place-items-center bg-gradient-to-t from-black/85 via-black/55 to-transparent text-[11px] font-bold text-white">
                    +{galleryExtra} More
                  </span>
                ) : null}
                {index === firstCaptionedPreviewIndex && row.caption ? (
                  <span className="pointer-events-none absolute inset-x-0 bottom-0 z-10 truncate bg-gradient-to-t from-black/90 to-transparent px-1.5 pb-1 pt-3 text-left text-[9px] font-medium text-white">
                    {row.caption}
                  </span>
                ) : null}
              </button>
            ))}
          </div>
        </section>
      ) : null}

      {/* ── Business hours ────────────────────────────────────────────────── */}
      {hours.length > 0 ? (
        <section className="mt-7 px-5" aria-labelledby="ee-hours-head">
          <SectionHeading id="ee-hours-head" icon={<Clock3 size={16} />}>Business Hours</SectionHeading>
          <div className="ee-panel space-y-1.5 rounded-2xl p-4">
            {hours.map((row) => (
              <div key={row.day} className="flex items-center justify-between gap-3 text-xs">
                <span className="font-semibold text-ee-ink">{row.label}</span>
                <span className={row.closed ? 'italic text-[#7C9888]' : 'tabular-nums text-[#4A6B5A]'}>{row.time}</span>
              </div>
            ))}
          </div>
        </section>
      ) : null}

      {/* ── Get in touch ──────────────────────────────────────────────────── */}
      {whatsappInquiryPhone ? (
        <section className="mt-7 px-5" aria-labelledby="ee-contact-head">
          <div className="ee-panel rounded-2xl p-4 sm:p-5">
            <SectionHeading id="ee-contact-head" icon={<Send size={16} />}>Get in touch</SectionHeading>
            <form onSubmit={submitLead} className="ee-form-grid" noValidate>
              <div><label htmlFor="ee-lead-name" className="sr-only">Name</label><input id="ee-lead-name" className={inputClass} placeholder="Your name" autoComplete="name" maxLength={100} value={leadName} onChange={(e) => setLeadName(e.target.value)} required /></div>
              <div><label htmlFor="ee-lead-email" className="sr-only">Email</label><input id="ee-lead-email" type="email" className={inputClass} placeholder="Email address" autoComplete="email" value={leadEmail} onChange={(e) => setLeadEmail(e.target.value)} /></div>
              <div className="ee-span-all"><label htmlFor="ee-lead-phone" className="sr-only">Phone</label><input id="ee-lead-phone" type="tel" className={inputClass} placeholder="Phone number" autoComplete="tel" maxLength={20} value={leadPhone} onChange={(e) => setLeadPhone(e.target.value)} /></div>
              <div className="ee-span-all"><label htmlFor="ee-lead-message" className="sr-only">Message</label><textarea id="ee-lead-message" className={`${inputClass} h-24 resize-none py-2.5`} placeholder="Your message" maxLength={2000} value={leadMessage} onChange={(e) => setLeadMessage(e.target.value)} /></div>
              <button type="submit" disabled={leadBusy} className="ee-grad ee-focus ee-span-all flex min-h-[48px] w-full items-center justify-center gap-2 rounded-xl border border-white/20 text-sm font-bold text-[#FFFFFF] shadow-md transition hover:brightness-110 disabled:opacity-60">
                <Send size={16} aria-hidden="true" /> {leadBusy ? 'Sending…' : 'Send Message'}
              </button>
            </form>
          </div>
        </section>
      ) : null}

      {/* ── Notices ───────────────────────────────────────────────────────── */}
      {notice ? (
        <div role="status" className={`ee-outline mx-5 mt-4 flex items-center gap-2 rounded-xl px-3 py-2.5 text-sm font-medium ${notice.kind === 'error' ? 'bg-[#FEE2E2] text-[#B91C1C]' : 'bg-[#D1FAE5] text-[#047857]'}`}>
          {notice.kind === 'success' ? <Check size={16} aria-hidden="true" /> : <X size={16} aria-hidden="true" />}
          {notice.text}
        </div>
      ) : null}

      {/* ── Footer ────────────────────────────────────────────────────────── */}
      <footer className="mt-7 px-5 pb-1 pt-5 text-center">
        <span aria-hidden="true" className="mx-auto mb-2 block h-px w-12 bg-gradient-to-r from-transparent via-[var(--ee-gold)] to-transparent" />
        <p className="text-[11px] tracking-wide text-[#5C7A6B]">
          Powered by <span className="font-bold" style={{ color: 'var(--ee-accent)' }}>Taprevia</span>
        </p>
        <a
          href="https://taprevia.com/"
          target="_blank"
          rel="noopener noreferrer"
          className="ee-focus mx-auto mt-1.5 inline-flex min-h-11 items-center justify-center px-2 text-[11px] font-medium tracking-wide transition hover:underline"
          style={{ color: 'var(--ee-accent)' }}
        >
          Click here to create your digital business card
        </a>
      </footer>

      {/* ── VCF gate / exchange modal ─────────────────────────────────────── */}
      {modal !== 'closed' ? (
        <div className="fixed inset-0 z-[60] grid place-items-center bg-black/50 p-4" onClick={(e) => { if (e.target === e.currentTarget && !modalBusy) setModal('closed'); }}>
          <form onSubmit={submitModal} noValidate role="dialog" aria-modal="true" aria-label={modal === 'vcf' ? 'Save contact details' : 'Exchange contact'} className="ee-root ee-panel w-full max-w-sm rounded-2xl p-5 shadow-2xl">
            <div className="mb-3 flex items-center justify-between">
              <h2 className="font-serif text-base font-semibold tracking-wide text-ee-ink">{modal === 'vcf' ? 'Save Contact' : 'Exchange Contact'}</h2>
              <button type="button" onClick={() => setModal('closed')} aria-label="Close" className="ee-focus grid h-9 w-9 place-items-center rounded-full text-[#5C7A6B]"><X size={18} /></button>
            </div>
            <p className="mb-3 text-xs text-[#5C7A6B]">{modal === 'vcf' ? `Enter your details to save ${name}'s contact.` : `Share your details with ${name}.`}</p>
            <div className="space-y-2.5">
              <label htmlFor="ee-modal-name" className="sr-only">Your name</label>
              <input id="ee-modal-name" className={inputClass} placeholder="Your name" autoComplete="name" value={modalName} onChange={(e) => setModalName(e.target.value)} required />
              <label htmlFor="ee-modal-email" className="sr-only">Your email</label>
              <input id="ee-modal-email" type="email" className={inputClass} placeholder="Email address" autoComplete="email" value={modalEmail} onChange={(e) => setModalEmail(e.target.value)} required={modal === 'vcf'} />
              <label htmlFor="ee-modal-phone" className="sr-only">Your phone</label>
              <input id="ee-modal-phone" type="tel" className={inputClass} placeholder={modal === 'vcf' ? 'Phone number (optional)' : 'Your phone'} autoComplete="tel" value={modalPhone} onChange={(e) => setModalPhone(e.target.value)} required={modal === 'exchange'} />
            </div>
            <div className="mt-4 flex gap-2">
              <button type="button" onClick={() => setModal('closed')} className="ee-focus h-11 flex-1 rounded-xl border border-[#065F46]/25 text-sm font-semibold text-[#4A6B5A]">Cancel</button>
              <button type="submit" disabled={modalBusy} className="ee-grad ee-focus h-11 flex-1 rounded-xl text-sm font-bold text-[#FFFFFF] disabled:opacity-60">{modalBusy ? 'Please wait…' : modal === 'vcf' ? 'Save Contact' : 'Share'}</button>
            </div>
          </form>
        </div>
      ) : null}

      {/* ── Share fallback sheet (mirrors StickyDock) ────────────────────── */}
      {shareSheetOpen ? (
        <div
          role="dialog"
          aria-modal="true"
          aria-label={`Share ${name}'s card`}
          className="fixed inset-0 z-[65] flex items-end justify-center bg-black/50 p-0"
          onClick={(event) => { if (event.target === event.currentTarget) setShareSheetOpen(false); }}
        >
          <div className="ee-root ee-panel mx-auto w-full max-w-md rounded-t-2xl p-2 pb-[calc(env(safe-area-inset-bottom)+0.5rem)] shadow-2xl">
            {copied ? (
              <div role="status" className="flex h-12 items-center gap-3 rounded-xl px-4 text-sm font-medium text-ee-ink">
                <Check size={18} className="text-[#047857]" aria-hidden="true" /> Link copied
              </div>
            ) : (
              <>
                <a href={`https://wa.me/?text=${encodeURIComponent(`${shareText} ${shareUrl}`)}`} target="_blank" rel="noopener noreferrer" className="flex h-12 w-full items-center gap-3 rounded-xl px-4 text-sm font-medium text-ee-ink hover:bg-[#F1F7F2]">
                  <BrandIcon platform="whatsapp" size={18} /> WhatsApp
                </a>
                <a href={`sms:?body=${encodeURIComponent(`${shareText} ${shareUrl}`)}`} className="flex h-12 w-full items-center gap-3 rounded-xl px-4 text-sm font-medium text-ee-ink hover:bg-[#F1F7F2]">
                  <MessageSquare size={18} aria-hidden="true" /> SMS
                </a>
                <a href={`mailto:?subject=${encodeURIComponent(name)}&body=${encodeURIComponent(`${shareText} ${shareUrl}`)}`} className="flex h-12 w-full items-center gap-3 rounded-xl px-4 text-sm font-medium text-ee-ink hover:bg-[#F1F7F2]">
                  <Mail size={18} aria-hidden="true" /> Email
                </a>
                <button type="button" onClick={handleCopyLink} className="ee-focus flex h-12 w-full items-center gap-3 rounded-xl px-4 text-sm font-medium text-ee-ink hover:bg-[#F1F7F2]">
                  <Link2 size={18} aria-hidden="true" /> Copy link
                </button>
              </>
            )}
          </div>
        </div>
      ) : null}

      {/* ── Shared gallery layers (grid + lightbox) ───────────────────────── */}
      {gallery.isGridOpen ? (
        <div ref={gallery.gridOverlayRef} role="presentation" onKeyDown={gallery.trapTabKeys} className="fixed inset-0 z-[70]">
          <div aria-hidden="true" className="absolute inset-0 bg-black/70" {...gallery.gridBackdropProps} />
          <div role="dialog" aria-modal="true" aria-label="Photo gallery" className="ee-root ee-panel absolute inset-x-0 bottom-0 mx-auto flex max-h-[85vh] max-w-md flex-col rounded-t-2xl p-4">
            <div className="mb-3 flex items-center justify-between">
              <h2 className="font-serif text-base font-semibold tracking-wide text-ee-ink">Gallery <span className="text-xs font-normal text-[#5C7A6B]">{gallery.gridImages.length} photos</span></h2>
              <button type="button" onClick={gallery.closeGrid} aria-label="Close gallery" className="ee-focus grid h-9 w-9 place-items-center rounded-full text-[#4A6B5A]"><X size={18} /></button>
            </div>
            <div ref={gallery.gridScrollRef} className="grid grid-cols-3 gap-2 overflow-y-auto">
              {gallery.gridImages.map((row, index) => (
                <figure key={`${row.url}-${index}`} className="min-w-0">
                  <button type="button" onClick={() => gallery.openGridImage(index)} aria-label={`Open photo ${index + 1} of ${gallery.gridImages.length}`} className="ee-focus aspect-square w-full overflow-hidden rounded-lg">
                    {/* eslint-disable-next-line @next/next/no-img-element -- customer gallery image */}
                    <img src={row.url} alt={`${name} gallery photo ${index + 1}`} width={300} height={300} loading="lazy" onError={(e) => onImgError(e, name)} className="h-full w-full object-cover" />
                  </button>
                  {row.caption ? <figcaption className="mt-0.5 line-clamp-1 text-[10px] text-[#5C7A6B]">{row.caption}</figcaption> : null}
                </figure>
              ))}
            </div>
          </div>
        </div>
      ) : null}

      {gallery.isImageOpen && gallery.current ? (
        <div ref={gallery.imageOverlayRef} role="presentation" onKeyDown={gallery.trapTabKeys} className="fixed inset-0 z-[80]">
          <div aria-hidden="true" className="absolute inset-0 bg-black/85" />
          <div role="dialog" aria-modal="true" aria-label="Photo viewer" {...gallery.touchHandlers} {...gallery.imageBackdropProps} className="absolute inset-0 grid place-items-center p-12">
            <span className="absolute left-4 top-4 text-xs font-medium text-white">{gallery.index + 1} / {gallery.total}</span>
            <button type="button" onClick={gallery.closeImage} aria-label="Close photo viewer" className="ee-focus absolute right-4 top-4 grid h-11 w-11 place-items-center rounded-full bg-black/50 text-white"><X size={20} /></button>
            <button type="button" onClick={() => gallery.step(-1)} aria-label="Previous photo" className="ee-focus absolute left-3 top-1/2 grid h-11 w-11 -translate-y-1/2 place-items-center rounded-full bg-black/50 text-white"><ChevronLeft size={20} /></button>
            {/* eslint-disable-next-line @next/next/no-img-element -- full-size customer image */}
            <img src={gallery.current.url} alt={`${name} gallery photo ${gallery.index + 1}`} className="max-h-full max-w-full rounded-lg object-contain" onError={(e) => onImgError(e, name)} />
            <button type="button" onClick={() => gallery.step(1)} aria-label="Next photo" className="ee-focus absolute right-3 top-1/2 grid h-11 w-11 -translate-y-1/2 place-items-center rounded-full bg-black/50 text-white"><ChevronRight size={20} /></button>
            {gallery.current.caption ? <p className="absolute bottom-5 left-1/2 max-w-[85%] -translate-x-1/2 text-center text-xs text-white">{gallery.current.caption}</p> : null}
          </div>
        </div>
      ) : null}
    </div>
  );
}

