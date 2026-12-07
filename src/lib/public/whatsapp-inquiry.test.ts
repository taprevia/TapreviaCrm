/**
 * Phase 2 — Shared WhatsApp inquiry utility verification.
 *
 * Pure, lightweight tests. No DB, no network, no browser, no app startup.
 * Run: npx tsx src/lib/public/whatsapp-inquiry.test.ts
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { phoneDigits, toE164 } from '@/lib/phone';
import {
  buildWhatsAppInquiryHref,
  buildWhatsAppInquiryMessage,
  resolvePublicWhatsAppInquiryPhone,
  type WhatsAppInquiryFields,
} from './whatsapp-inquiry';

let passed = 0;
let failed = 0;

function report(name: string, fn: () => void): void {
  try {
    fn();
    passed += 1;
    console.log(`  ok   ${name}`);
  } catch (error) {
    failed += 1;
    const detail = error instanceof Error ? error.message : String(error);
    console.log(`  FAIL ${name} — ${detail}`);
  }
}

function section(title: string): void {
  console.log(`\n${title}`);
}

function expectFailure(
  result: ReturnType<typeof buildWhatsAppInquiryHref>,
  reason: 'missing_phone' | 'invalid_phone' | 'invalid_input'
): void {
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.reason, reason);
}

function decodedText(href: string): string {
  const url = new URL(href);
  return url.searchParams.get('text') ?? '';
}

// ─── Phone normalization ─────────────────────────────────────────────────────

section('Phone normalization');

report('valid Indian mobile number', () => {
  assert.equal(resolvePublicWhatsAppInquiryPhone('9876543210'), '919876543210');
});

report('valid Indian E.164 number', () => {
  assert.equal(resolvePublicWhatsAppInquiryPhone('+919876543210'), '919876543210');
});

report('supported Indian legacy formats', () => {
  for (const raw of ['09876543210', '919876543210', '00919876543210', '+91 98765 43210', '91-9876543210']) {
    assert.equal(resolvePublicWhatsAppInquiryPhone(raw), '919876543210', raw);
  }
});

report('valid international numbers', () => {
  assert.equal(resolvePublicWhatsAppInquiryPhone('+14155552671'), '14155552671');
  assert.equal(resolvePublicWhatsAppInquiryPhone('+447911123456'), '447911123456');
});

report('supported international prefix formats', () => {
  assert.equal(resolvePublicWhatsAppInquiryPhone('0014155552671'), '14155552671');
  assert.equal(resolvePublicWhatsAppInquiryPhone('00447911123456'), '447911123456');
});

report('missing phone', () => {
  assert.equal(resolvePublicWhatsAppInquiryPhone(null), null);
  assert.equal(resolvePublicWhatsAppInquiryPhone(undefined), null);
});

report('empty and whitespace-only phone', () => {
  assert.equal(resolvePublicWhatsAppInquiryPhone(''), null);
  assert.equal(resolvePublicWhatsAppInquiryPhone('   '), null);
});

report('too-short number', () => {
  assert.equal(resolvePublicWhatsAppInquiryPhone('12345'), null);
  assert.equal(resolvePublicWhatsAppInquiryPhone('+91123'), null);
});

report('number exceeding E.164 length', () => {
  assert.equal(resolvePublicWhatsAppInquiryPhone('+1234567890123456'), null);
});

report('ambiguous international number is rejected', () => {
  assert.equal(resolvePublicWhatsAppInquiryPhone('4155552671'), null);
});

report('alphabetic phone input', () => {
  assert.equal(resolvePublicWhatsAppInquiryPhone('abc1234567'), null);
});

report('malicious URL-like phone input', () => {
  for (const raw of [
    'javascript:alert(1)',
    'https://evil.example/919876543210',
    '//evil.example',
    'wa.me/919876543210',
    'tel:+919876543210',
  ]) {
    assert.equal(resolvePublicWhatsAppInquiryPhone(raw), null, raw);
  }
});

report('query-string injection attempts in phone', () => {
  for (const raw of ['919876543210?text=evil', '919876543210&x=1', '+919876543210#frag']) {
    assert.equal(resolvePublicWhatsAppInquiryPhone(raw), null, raw);
  }
});

report('unexpected runtime input types for phone', () => {
  const badValues: unknown[] = [0, 919876543210, true, false, {}, [], () => '+919876543210', Symbol('x')];
  for (const raw of badValues) {
    assert.equal(resolvePublicWhatsAppInquiryPhone(raw as unknown as string), null, String(raw));
  }
});

report('compatibility authority: phoneDigits/toE164', () => {
  const samples = ['+919876543210', '9876543210', '+14155552671', '0014155552671', '', 'abc', '+123'];
  for (const raw of samples) {
    const digits = phoneDigits(raw);
    const expected = digits.length >= 8 ? digits : null;
    assert.equal(resolvePublicWhatsAppInquiryPhone(raw), expected, raw);
    if (expected) assert.equal(toE164(raw)?.slice(1), expected, raw);
  }
});

// ─── Message formatting ───────────────────────────────────────────────────────

section('Message formatting');

const fullFields: WhatsAppInquiryFields = {
  name: 'Rahul Shah',
  email: 'rahul@example.com',
  phone: '+91 98765 43210',
  message: 'I would like to know more about your services.',
};

report('all four fields populated uses approved structure', () => {
  const text = buildWhatsAppInquiryMessage(fullFields);
  assert.equal(
    text,
    [
      'Hello,',
      '',
      'I would like to inquire about your services.',
      '',
      'Name: Rahul Shah',
      'Email: rahul@example.com',
      'Phone: +91 98765 43210',
      'Message: I would like to know more about your services.',
      '',
      'Thank you.',
    ].join('\n')
  );
});

report('only required name populated', () => {
  const text = buildWhatsAppInquiryMessage({ name: 'Rahul Shah' });
  assert.equal(text.includes('Name: Rahul Shah'), true);
  assert.equal(text.includes('Email:'), false);
  assert.equal(text.includes('Phone:'), false);
  assert.equal(text.includes('Message:'), false);
  assert.equal(text.endsWith('\n\nThank you.'), true);
});

report('missing optional fields omitted', () => {
  const text = buildWhatsAppInquiryMessage({ name: 'A', email: undefined, phone: undefined, message: undefined });
  assert.equal(text.match(/^Email:/m), null);
  assert.equal(text.match(/^Phone:/m), null);
  assert.equal(text.match(/^Message:/m), null);
});

report('empty optional fields omitted', () => {
  const text = buildWhatsAppInquiryMessage({ name: 'A', email: '', phone: '', message: '' });
  assert.equal(text.includes('Email:'), false);
  assert.equal(text.includes('Phone:'), false);
  assert.equal(text.includes('Message:'), false);
});

report('whitespace-only optional fields omitted', () => {
  const text = buildWhatsAppInquiryMessage({ name: 'A', email: '   ', phone: '\n\t', message: '  ' });
  assert.equal(text.includes('Email:'), false);
  assert.equal(text.includes('Phone:'), false);
  assert.equal(text.includes('Message:'), false);
});

report('empty or whitespace-only name rejected', () => {
  assert.throws(() => buildWhatsAppInquiryMessage({ name: '' }));
  assert.throws(() => buildWhatsAppInquiryMessage({ name: '   ' }));
  expectFailure(buildWhatsAppInquiryHref('+919876543210', { name: '' }), 'invalid_input');
  expectFailure(buildWhatsAppInquiryHref('+919876543210', { name: '   ' }), 'invalid_input');
});

report('Gujarati, Hindi, English, emoji, punctuation preserved', () => {
  const fields: WhatsAppInquiryFields = {
    name: 'રાહુલ શાહ',
    email: 'test@example.com',
    phone: '+919876543210',
    message: 'नमस्ते! Hello 😊 — Need details, please.',
  };
  const text = buildWhatsAppInquiryMessage(fields);
  assert.equal(text.includes('Name: રાહુલ શાહ'), true);
  assert.equal(text.includes('Message: नमस्ते! Hello 😊 — Need details, please.'), true);
});

report('multiline message preserved', () => {
  const msg = 'Line 1\nLine 2\n\nLine 4';
  const text = buildWhatsAppInquiryMessage({ name: 'A', message: msg });
  assert.equal(text.includes(`Message: ${msg}`), true);
});

report('special characters and legitimate brackets preserved', () => {
  const msg = 'Price [INR] (approx) <not html> & 50% #1? a+b=c';
  const text = buildWhatsAppInquiryMessage({ name: 'A', message: msg });
  assert.equal(text.includes(msg), true);
  assert.equal(text.includes('[unresolved]'), false);
});

report('surrounding whitespace trimmed consistently', () => {
  const text = buildWhatsAppInquiryMessage({
    name: '  Rahul Shah  ',
    email: '  rahul@example.com  ',
    phone: '  +91 98765 43210  ',
    message: '  Hello  ',
  });
  assert.equal(text.includes('Name: Rahul Shah\n'), true);
  assert.equal(text.includes('Email: rahul@example.com\n'), true);
  assert.equal(text.includes('Phone: +91 98765 43210\n'), true);
  assert.equal(text.includes('Message: Hello\n'), true);
});

report('existing maximum-length boundary examples not truncated', () => {
  const name = 'N'.repeat(100);
  const email = `${'e'.repeat(64)}@example.com`;
  const phone = '1'.repeat(20);
  const message = 'M'.repeat(2000);
  const text = buildWhatsAppInquiryMessage({ name, email, phone, message });
  assert.equal(text.includes(`Name: ${name}`), true);
  assert.equal(text.includes(`Email: ${email}`), true);
  assert.equal(text.includes(`Phone: ${phone}`), true);
  assert.equal(text.includes(`Message: ${message}`), true);
  assert.equal(text.length > 2000, true);
});

report('long message without truncation', () => {
  const message = 'लंबा संदेश '.repeat(400);
  const text = buildWhatsAppInquiryMessage({ name: 'A', message });
  assert.equal(text.includes(message.trim()), true);
  assert.equal(text.includes('लंबा संदेश'), true);
});

// ─── URL construction ────────────────────────────────────────────────────────

section('URL construction');

report('exact HTTPS scheme, wa.me hostname, digits-only destination', () => {
  const result = buildWhatsAppInquiryHref('+91 98765 43210', { name: 'Rahul' });
  assert.equal(result.ok, true);
  if (result.ok) {
    const url = new URL(result.href);
    assert.equal(url.protocol, 'https:');
    assert.equal(url.hostname, 'wa.me');
    assert.equal(url.pathname, '/919876543210');
    assert.equal(/^\d+$/.test(result.digits), true);
    assert.equal(result.href.startsWith('https://wa.me/919876543210?text='), true);
  }
});

report('correct decoded message and single text parameter', () => {
  const result = buildWhatsAppInquiryHref('+919876543210', fullFields);
  assert.equal(result.ok, true);
  if (result.ok) {
    const url = new URL(result.href);
    assert.equal([...url.searchParams.keys()].length, 1);
    assert.equal(url.searchParams.get('text'), result.text);
    assert.equal(decodedText(result.href), buildWhatsAppInquiryMessage(fullFields));
  }
});

report('encodes ampersands, hashes, question marks, plus signs and percent characters', () => {
  const message = 'A&B #1? 100% +plus';
  const result = buildWhatsAppInquiryHref('+919876543210', { name: 'A', message });
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.href.includes('&B'), false);
    assert.equal(result.href.includes('#1'), false);
    assert.equal(result.href.includes('?100'), false);
    assert.equal(decodedText(result.href).includes(message), true);
  }
});

report('no additional injected query parameters or destination override', () => {
  const result = buildWhatsAppInquiryHref('+919876543210', {
    name: 'A',
    message: 'https://evil.example/?x=1&text=evil#frag',
  });
  assert.equal(result.ok, true);
  if (result.ok) {
    const url = new URL(result.href);
    assert.equal(url.hostname, 'wa.me');
    assert.equal([...url.searchParams.keys()].join(','), 'text');
    assert.equal(decodedText(result.href).includes('https://evil.example/?x=1&text=evil#frag'), true);
  }
});

report('customer phone remains message content only', () => {
  const result = buildWhatsAppInquiryHref('+919876543210', {
    name: 'A',
    phone: '+14155552671',
  });
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.digits, '919876543210');
    assert.equal(result.href.includes('/14155552671'), false);
    assert.equal(decodedText(result.href).includes('Phone: +14155552671'), true);
  }
});

report('invalid destination returns failure', () => {
  expectFailure(buildWhatsAppInquiryHref('', { name: 'A' }), 'missing_phone');
  expectFailure(buildWhatsAppInquiryHref('   ', { name: 'A' }), 'missing_phone');
  expectFailure(buildWhatsAppInquiryHref(null, { name: 'A' }), 'missing_phone');
  expectFailure(buildWhatsAppInquiryHref(undefined, { name: 'A' }), 'missing_phone');
  expectFailure(buildWhatsAppInquiryHref('123', { name: 'A' }), 'invalid_phone');
  expectFailure(buildWhatsAppInquiryHref('javascript:alert(1)', { name: 'A' }), 'invalid_phone');
});

report('invalid input returns failure', () => {
  expectFailure(buildWhatsAppInquiryHref('+919876543210', { name: '' }), 'invalid_input');
  expectFailure(buildWhatsAppInquiryHref('+919876543210', { name: '   ' }), 'invalid_input');
  expectFailure(buildWhatsAppInquiryHref('+919876543210', null as unknown as WhatsAppInquiryFields), 'invalid_input');
  expectFailure(buildWhatsAppInquiryHref('+919876543210', 'bad' as unknown as WhatsAppInquiryFields), 'invalid_input');
});

report('unexpected runtime input types fail safely', () => {
  expectFailure(buildWhatsAppInquiryHref(919876543210 as unknown as string, { name: 'A' }), 'invalid_phone');
  expectFailure(buildWhatsAppInquiryHref({} as unknown as string, { name: 'A' }), 'invalid_phone');
  expectFailure(
    buildWhatsAppInquiryHref('+919876543210', { name: 'A', message: 123 as unknown as string }),
    'invalid_input'
  );
});

report('malformed Unicode fails safely', () => {
  const bad = 'Hello \uD800';
  const result = buildWhatsAppInquiryHref('+919876543210', { name: 'A', message: bad });
  expectFailure(result, 'invalid_input');
});

report('long valid Unicode content remains intact', () => {
  const message = 'ગુજરાતી हिन्दी English 😊 '.repeat(200);
  const result = buildWhatsAppInquiryHref('+919876543210', { name: 'A', message });
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(decodedText(result.href).includes(message.trim()), true);
    assert.equal(decodedText(result.href).includes('ગુજરાતી हिन्दी English 😊'), true);
  }
});

report('deterministic output for identical inputs', () => {
  const a = buildWhatsAppInquiryHref('+919876543210', fullFields);
  const b = buildWhatsAppInquiryHref('+919876543210', fullFields);
  assert.deepEqual(a, b);
});

// ─── Purity and compatibility ────────────────────────────────────────────────

section('Purity and compatibility');

report('no input object mutation', () => {
  const fields: WhatsAppInquiryFields = {
    name: ' Rahul ',
    email: ' a@b.com ',
    phone: ' +919876543210 ',
    message: ' hi ',
  };
  const snapshot = JSON.parse(JSON.stringify(fields));
  buildWhatsAppInquiryMessage(fields);
  buildWhatsAppInquiryHref('+919876543210', fields);
  assert.deepEqual(fields, snapshot);
});

report('no network/fetch/storage/navigation side effects by source inspection', () => {
  // Source-level guard: this test file and utility must not use browser/network/storage APIs.
  // Runtime behavioral absence of DB/network is covered by isolated pure execution.
  const utility = readFileSync(new URL('./whatsapp-inquiry.ts', import.meta.url), 'utf8');
  for (const token of ['fetch(', 'axios', 'mongoose', 'prisma', 'window.', 'document.', 'localStorage', 'sessionStorage', 'console.', 'process.env']) {
    assert.equal(utility.includes(token), false, token);
  }
});

report('no server-only module imports in utility', () => {
  const utility = readFileSync(new URL('./whatsapp-inquiry.ts', import.meta.url), 'utf8');
  for (const token of ['next/', 'server-only', 'mongodb', 'mongoose', '@/lib/db', 'fs', 'node:fs']) {
    assert.equal(utility.includes(token), false, token);
  }
});

report('existing phone utilities remain unchanged by reference behavior', () => {
  assert.equal(toE164('+919876543210'), '+919876543210');
  assert.equal(phoneDigits('+919876543210'), '919876543210');
});

console.log(`\nWhatsApp inquiry utility tests: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
