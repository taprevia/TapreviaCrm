import { phoneDigits } from '@/lib/phone';

/**
 * Pure, client-compatible WhatsApp inquiry utility.
 *
 * Callers remain responsible for:
 * - product entitlement and public visibility checks,
 * - profile/card ownership and tenant isolation at the data-selection layer,
 * - per-template form validation and UI state/navigation behavior.
 *
 * This module does not verify WhatsApp registration, perform navigation,
 * or access network/storage/databases/logging.
 */

export interface WhatsAppInquiryFields {
  name: string;
  email?: string;
  phone?: string;
  message?: string;
}

export type WhatsAppInquiryBuildResult =
  | {
      ok: true;
      href: string;
      digits: string;
      text: string;
    }
  | {
      ok: false;
      reason: 'missing_phone' | 'invalid_phone' | 'invalid_input';
    };

function asOptionalText(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') return undefined;
  return value;
}

function normalizeOptionalField(value: unknown): string | undefined {
  const text = asOptionalText(value);
  if (text === undefined) return undefined;
  const trimmed = text.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function normalizeRequiredName(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function isSafeRuntimeFields(value: unknown): value is WhatsAppInquiryFields {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  const allowed = new Set(['name', 'email', 'phone', 'message']);
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) {
      // Unknown keys are ignored for forward compatibility; validation below
      // still enforces known field types.
    }
  }
  const { name, email, phone, message } = record;
  if (typeof name !== 'string') return false;
  if (email !== undefined && email !== null && typeof email !== 'string') return false;
  if (phone !== undefined && phone !== null && typeof phone !== 'string') return false;
  if (message !== undefined && message !== null && typeof message !== 'string') return false;
  return true;
}

/**
 * Normalizes a rendered profile primary phone for WhatsApp deep links.
 * Returns digits only (no leading +), or null when missing/invalid/unsafe.
 *
 * Reuses existing phone normalization contracts from src/lib/phone.ts.
 * No fallback to alternate/admin/account/other card/tenant numbers.
 */
export function resolvePublicWhatsAppInquiryPhone(
  rawPhone: string | null | undefined
): string | null {
  if (rawPhone === null || rawPhone === undefined) return null;
  if (typeof rawPhone !== 'string') return null;
  const trimmed = rawPhone.trim();
  if (trimmed.length === 0) return null;

  const digits = phoneDigits(trimmed);
  if (digits.length < 8) return null;
  if (!/^\d+$/.test(digits)) return null;
  return digits;
}

/**
 * Builds the approved WhatsApp inquiry message.
 * Omits empty/whitespace optional fields and preserves field order.
 * Preserves Unicode/multiline content and does not truncate.
 */
export function buildWhatsAppInquiryMessage(fields: WhatsAppInquiryFields): string {
  if (!isSafeRuntimeFields(fields)) {
    throw new TypeError('Invalid WhatsApp inquiry fields');
  }

  const name = normalizeRequiredName(fields.name);
  if (!name) {
    throw new TypeError('WhatsApp inquiry name is required');
  }

  const email = normalizeOptionalField(fields.email);
  const phone = normalizeOptionalField(fields.phone);
  const message = normalizeOptionalField(fields.message);

  const lines: string[] = [
    'Hello,',
    '',
    'I would like to inquire about your services.',
    '',
    `Name: ${name}`,
  ];

  if (email) lines.push(`Email: ${email}`);
  if (phone) lines.push(`Phone: ${phone}`);
  if (message) lines.push(`Message: ${message}`);

  lines.push('', 'Thank you.');
  return lines.join('\n');
}

/**
 * Builds a fixed https://wa.me/<digits>?text=<encoded> URL for a WhatsApp inquiry.
 * Fails safely for invalid/malformed runtime input without unhandled exceptions.
 */
export function buildWhatsAppInquiryHref(
  rawPhone: string | null | undefined,
  fields: WhatsAppInquiryFields
): WhatsAppInquiryBuildResult {
  try {
    if (rawPhone === null || rawPhone === undefined) {
      return { ok: false, reason: 'missing_phone' };
    }
    if (typeof rawPhone !== 'string') {
      return { ok: false, reason: 'invalid_phone' };
    }
    if (rawPhone.trim().length === 0) {
      return { ok: false, reason: 'missing_phone' };
    }

    const digits = resolvePublicWhatsAppInquiryPhone(rawPhone);
    if (!digits) {
      return { ok: false, reason: 'invalid_phone' };
    }

    if (!isSafeRuntimeFields(fields)) {
      return { ok: false, reason: 'invalid_input' };
    }

    const name = normalizeRequiredName(fields.name);
    if (!name) {
      return { ok: false, reason: 'invalid_input' };
    }

    let text: string;
    try {
      text = buildWhatsAppInquiryMessage(fields);
    } catch {
      return { ok: false, reason: 'invalid_input' };
    }

    let encoded: string;
    try {
      encoded = encodeURIComponent(text);
    } catch {
      return { ok: false, reason: 'invalid_input' };
    }

    const href = `https://wa.me/${digits}?text=${encoded}`;
    return { ok: true, href, digits, text };
  } catch {
    return { ok: false, reason: 'invalid_input' };
  }
}
