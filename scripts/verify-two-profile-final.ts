/**
 * Focused TWO_PROFILE_STANDEE regression suite (test-only).
 *
 * Scope: pure validators, catalog metadata, assignment shape for all 12 ordered
 * platform selections, immutable identity/CAS behaviour through the real PATCH
 * handler, review-management consistency, durable idempotency, isolation and
 * the 11 legacy products. No browser tests are run.
 *
 * Safety:
 *  - Writes are allowed only after the URI host/port/database AND the live
 *    mongoose connection have been verified as 127.0.0.1:27017/taprevia_V2_atlas_copy.
 *  - All test-owned string identities use a runtime prefix; emails and URLs use
 *    example.test. No production ObjectIds, customer data or credentials.
 *  - Cleanup deletes only records tracked by this run. Public URL reservations
 *    are retired (never deleted) and permanent counters are retained.
 *
 * Run with tsx. Set FOCUSED_RESULT_PATH for the JSON artifact; otherwise a
 * sanitized artifact is written to the OS temp directory. Set TEST_BASE only to
 * a loopback Next server; HTTP mutation checks then use token cookie + Origin.
 */

import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import mongoose from 'mongoose';
import { NextRequest } from 'next/server';
import { formatTargetSummary, parseMongoTarget } from '@/lib/ops-script-safety';

const PREFIX = `finalverify-${randomBytes(5).toString('hex')}-${Date.now()}`;
const APPROVED_HOST = '127.0.0.1';
const APPROVED_PORT = '27017';
const APPROVED_DB = 'taprevia_V2_atlas_copy';
const ASSIGNED_BY = new mongoose.Types.ObjectId().toString();

type Row = { id: string; status: 'PASS' | 'FAIL' | 'SKIP'; detail?: string };
const results: Row[] = [];
const cleanupNotes = {
  retiredReservations: 0,
  retireFailures: 0,
  deleted: { users: 0, profiles: 0, standees: 0, cards: 0, assignments: 0, operations: 0, rateCounters: 0 },
  retained: ['public_url_reservations (retired, never deleted)', 'permanent bizslug/number counters'],
};
const created = {
  users: [] as string[],
  profilesForUsers: [] as string[],
  standees: [] as string[],
  cards: [] as string[],
  userProducts: [] as string[],
  operationKeys: [] as string[],
  rateKeys: [] as string[],
};
const reservationByStandee = new Map<string, { standeeId: string; ownerId: string; publicSlug: string }>();

function redact(value: unknown): string {
  return String(value ?? '')
    .replace(/https?:\/\/[^\s"']+/gi, '<url>')
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '<email>')
    .replace(/\b[0-9a-f]{24}\b/gi, '<id>')
    .slice(0, 500);
}
function report(status: Row['status'], id: string, detail?: unknown): void {
  const row: Row = { id, status };
  if (detail !== undefined && detail !== null && String(detail) !== '') row.detail = redact(detail);
  results.push(row);
  console.log(`${status} ${id}${row.detail ? ` — ${row.detail}` : ''}`);
}
async function check(id: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn();
    report('PASS', id);
  } catch (error) {
    report('FAIL', id, error instanceof Error ? error.message : String(error));
  }
}
function skip(id: string, reason: string): void {
  report('SKIP', id, reason);
}
function plain(value: any): any {
  return value && typeof value.toObject === 'function' ? value.toObject() : value;
}
function opKey(label: string): string {
  return `${PREFIX}-${label.replace(/[^A-Za-z0-9_-]/g, '-')}`;
}
function urlFor(label: string): string {
  return `https://example.test/${PREFIX}/${label.replace(/[^A-Za-z0-9_-]/g, '-')}`;
}
function emailFor(label: string): string {
  return `${PREFIX}-${label.replace(/[^A-Za-z0-9_-]/g, '-')}@example.test`;
}
function hashRateKey(raw: string): string {
  return createHash('sha256').update(raw).digest('hex');
}

/** Load selected values from .env.local without printing or exporting secrets. */
function loadLocalEnv(): void {
  const file = path.resolve(process.cwd(), '.env.local');
  if (!fs.existsSync(file)) return;
  const text = fs.readFileSync(file, 'utf8');
  for (const key of ['MONGODB_URI', 'MONGODB_DB', 'JWT_SECRET']) {
    if (process.env[key]) continue;
    const match = text.match(new RegExp(`^${key}=(.*)$`, 'm'));
    if (!match) continue;
    const value = match[1].trim().replace(/^"|"$/g, '').replace(/^'|'$/g, '');
    if (value) process.env[key] = value;
  }
}
loadLocalEnv();
Object.assign(process.env, { NODE_ENV: 'test' }); // Test-only script: never take production branches.

function assertApprovedTarget(): ReturnType<typeof parseMongoTarget> {
  const uri = process.env.MONGODB_URI ?? '';
  let parsed: URL;
  try {
    parsed = new URL(uri);
  } catch {
    throw new Error('Refusing to start: MONGODB_URI is invalid');
  }
  if (parsed.protocol !== 'mongodb:') throw new Error('Refusing to start: mongodb:// is required');
  if (parsed.username || parsed.password) throw new Error('Refusing to start: credentials in URI are not allowed');
  if (parsed.hostname.toLowerCase() !== APPROVED_HOST || parsed.port !== APPROVED_PORT) {
    throw new Error(`Refusing to start: expected ${APPROVED_HOST}:${APPROVED_PORT}`);
  }
  const target = parseMongoTarget(uri, process.env.MONGODB_DB);
  if (target.isRemote || target.dbName !== APPROVED_DB) {
    throw new Error(`Refusing to start: only ${APPROVED_HOST}:${APPROVED_PORT}/${APPROVED_DB} is approved`);
  }
  process.env.MONGODB_DB = APPROVED_DB;
  return target;
}

function assertionMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

interface Modules {
  db: any; auth: any; capability: any; middleware: any; configRoute: any; two: any; assignment: any;
  validator: any; helpers: any; urlIdentity: any; reviewElig: any; reviewConn: any;
  reviewValidator: any; customer: any; rate: any; products: any; publicReservation: any;
  models: Record<string, any>;
}

async function loadModules(): Promise<Modules> {
  const [
    db, auth, capability, middleware, configRoute, two, assignment, validator, helpers, urlIdentity,
    reviewElig, reviewConn, reviewValidator, customer, rate, products, publicReservation,
    User, CatalogProduct, Standee, Card, Profile, UserProduct, AssignmentIdempotency,
    RateCounter, PublicUrlReservation, ReviewSettings,
  ] = await Promise.all([
    import('@/lib/db'), import('@/lib/auth'), import('@/lib/services/capability-access'), import('@/middleware'),
    import('@/app/api/my/products/[id]/config/route'),
    import('@/lib/services/two-profile-standee'),
    import('@/lib/services/assignment-idempotency'),
    import('@/lib/validation/catalog'),
    import('@/lib/services/user-product-assignment'),
    import('@/lib/services/url-identity'),
    import('@/lib/services/review-product-eligibility'),
    import('@/lib/services/review-product-connection'),
    import('@/lib/validation/review-settings'),
    import('@/lib/services/customer-creation'),
    import('@/lib/rate-limit'),
    import('@/config/products'),
    import('@/lib/services/public-url-reservation'),
    import('@/models/User'), import('@/models/CatalogProduct'), import('@/models/Standee'),
    import('@/models/Card'), import('@/models/Profile'), import('@/models/UserProduct'),
    import('@/models/AssignmentIdempotency'), import('@/models/RateCounter'),
    import('@/models/PublicUrlReservation'), import('@/models/ReviewSettings'),
  ]);
  return {
    db, auth, capability, middleware, configRoute, two, assignment, validator, helpers, urlIdentity,
    reviewElig, reviewConn, reviewValidator, customer, rate, products, publicReservation,
    models: {
      User: User.default, CatalogProduct: CatalogProduct.default, Standee: Standee.default,
      Card: Card.default, Profile: Profile.default, UserProduct: UserProduct.default,
      AssignmentIdempotency: AssignmentIdempotency.default, RateCounter: RateCounter.default,
      PublicUrlReservation: PublicUrlReservation.default, ReviewSettings: ReviewSettings.default,
    },
  };
}

/** Compute the same operation payload hash used by the service (test-side only). */
function canonicalPayloadHash(payload: Record<string, any>): string {
  return createHash('sha256').update(JSON.stringify({ version: 1, ...payload })).digest('hex');
}

async function main(): Promise<void> {
  let modules!: Modules;
  let target: ReturnType<typeof parseMongoTarget> | null = null;
  let baseUrl: URL | null = null;
  let httpEnabled = false;
  let httpReason = 'TEST_BASE is not set; protected mutations called in-process';

  try {
    target = assertApprovedTarget();
    report('PASS', 'target-guard', formatTargetSummary(target));
    modules = await loadModules();
    const conn = await modules.db.connectDB();
    const actualHost = String(conn.connection.host ?? '').toLowerCase();
    const actualPort = String(conn.connection.port ?? '');
    const actualDb = String(conn.connection.name ?? '');
    assert.equal(actualHost, APPROVED_HOST, 'live connection host mismatch');
    assert.equal(actualPort, APPROVED_PORT, 'live connection port mismatch');
    assert.equal(actualDb, APPROVED_DB, 'live connection database mismatch');
    report('PASS', 'live-connection-target', `${actualHost}:${actualPort}/${actualDb}`);

    const { models } = modules;
    const twoCatalog = await models.CatalogProduct.findOne({ slug: modules.two.TWO_PROFILE_STANDEE_SLUG }).lean();
    const writeReady = Boolean(twoCatalog) && await modules.publicReservation.isPublicUrlReservationReady();
    if (!twoCatalog) skip('two-profile-catalog-present', 'catalog product not found in approved DB');
    if (!writeReady && twoCatalog) skip('public-url-reservation-ready', 'allocation refuses to run until the permanent registry is ready');

    const productsById = new Set(modules.products.ALL_PRODUCT_IDS as string[]);
    const legacyIds = (modules.products.ALL_PRODUCT_IDS as string[]).filter(
      (id) => id !== modules.two.TWO_PROFILE_STANDEE_PRODUCT_ID
    );
    assert.equal(legacyIds.length, 11, 'expected 11 legacy products');
    const slugForId = (id: string) => id.toLowerCase().replace(/_/g, '-');
    const catalogs = new Map<string, any>();
    for (const id of modules.products.ALL_PRODUCT_IDS as string[]) {
      const doc = await models.CatalogProduct.findOne({ slug: slugForId(id) }).lean();
      if (doc) catalogs.set(id, doc);
    }
    const catalogSnapshot = JSON.stringify(
      [...catalogs.entries()].map(([id, doc]) => ({
        id, slug: doc.slug, name: doc.name, kind: doc.kind, category: doc.category,
        priceMinor: doc.priceMinor, currency: doc.currency, sortOrder: doc.sortOrder, active: doc.active,
      }))
    );

    const twoDef = modules.products.PRODUCT_CATALOG[modules.two.TWO_PROFILE_STANDEE_PRODUCT_ID];
    const twoId = twoCatalog ? String(twoCatalog._id) : '';

    async function makeUser(label: string, role: 'customer' | 'admin' = 'customer'): Promise<any> {
      const user = await models.User.create({
        name: `${PREFIX}-${label}`,
        email: emailFor(label),
        passwordHash: `test-only-${randomBytes(6).toString('hex')}`,
        role,
        status: 'active',
      });
      created.users.push(String(user._id));
      created.profilesForUsers.push(String(user._id));
      return user;
    }
    function trackProvisioned(data: any): void {
      if (data?.userProduct?._id) created.userProducts.push(String(data.userProduct._id));
      if (data?.standee?._id) {
        const id = String(data.standee._id);
        created.standees.push(id);
        if (data.standee.publicSlug) {
          reservationByStandee.set(id, {
            standeeId: id,
            ownerId: String(data.standee.userId ?? ''),
            publicSlug: String(data.standee.publicSlug),
          });
        }
      }
      if (data?.card?._id) created.cards.push(String(data.card._id));
    }
    function confirmationFor(user: any, platforms: string[]): any {
      return {
        customerName: String(user.name),
        customerEmail: String(user.email),
        productName: String(twoDef.name),
        platforms: [...platforms],
        acknowledged: true as const,
      };
    }
    type TwoAssignment = { user: any; key: string; assignmentId: string; standeeId: string; platforms: string[] };
    const assignments: TwoAssignment[] = [];
    async function assignTwo(label: string, platforms: string[]): Promise<{
      result: any; user: any; key: string; confirmation: any;
    }> {
      const user = await makeUser(`two-${label}`);
      const key = opKey(`op-${label}`);
      created.operationKeys.push(key);
      const confirmation = confirmationFor(user, platforms);
      const result = await modules.assignment.assignTwoProfileStandee({
        user, catalogItem: twoCatalog, quantity: 1, notes: `${PREFIX} ${label}`,
        assignedBy: ASSIGNED_BY, operationKey: key, confirmation, platforms,
        customerNameForBinding: user.name, customerEmailForBinding: user.email,
      });
      if (result.ok) {
        trackProvisioned(result.data);
        const standee: any = await models.Standee.findById(result.data.standee?._id).lean();
        if (standee?.publicSlug) {
          reservationByStandee.set(String(standee._id), {
            standeeId: String(standee._id), ownerId: String(standee.userId),
            publicSlug: String(standee.publicSlug),
          });
        }
        assignments.push({
          user, key, assignmentId: String(result.data.userProduct?._id),
          standeeId: String(result.data.standee?._id), platforms: [...platforms],
        });
      }
      return { result, user, key, confirmation };
    }
    async function standeeDoc(id: string): Promise<any> {
      return models.Standee.findById(id).lean();
    }
    async function httpJson(method: string, pathname: string, token: string, body?: unknown, origin?: string | null): Promise<{ status: number; data: any }> {
      // Next resolves request.nextUrl.origin from the Host header; the dev
      // server normalizes 127.0.0.1 to localhost. Use the matching Origin so
      // the CSRF gate sees a genuine same-origin request.
      const sameOrigin = `http://localhost:${baseUrl!.port || '80'}`;
      const headers: Record<string, string> = {
        cookie: `token=${token}`,
        origin: origin === undefined ? sameOrigin : origin ?? '',
        'content-type': 'application/json',
      };
      if (origin === null) delete headers.origin;
      const response = await fetch(`${baseUrl!.origin}${pathname}`, {
        method, headers, body: body === undefined ? undefined : JSON.stringify(body), redirect: 'manual',
      });
      let data: any = null;
      try { data = await response.json(); } catch { /* non-JSON response */ }
      return { status: response.status, data };
    }
    async function patchConfig(assignmentId: string, userId: any, body: any): Promise<{ status: number; data: any }> {
      const token = modules.auth.generateToken(String(userId), 'customer');
      if (httpEnabled && baseUrl) {
        return httpJson('PATCH', `/api/my/products/${assignmentId}/config`, token, body);
      }
      const request = new NextRequest(`http://localhost/api/my/products/${assignmentId}/config`, {
        method: 'PATCH',
        headers: { cookie: `token=${token}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      const response = await modules.configRoute.PATCH(request, { params: { id: String(assignmentId) } });
      let data: any = null;
      try { data = await response.json(); } catch { /* non-JSON response */ }
      return { status: response.status, data };
    }
    async function connect(args: any): Promise<any> {
      const parsed = modules.reviewValidator.reviewProductConnectionSchema.safeParse(args.input);
      assert.equal(parsed.success, true, `review connection payload invalid: ${assertionMessage(parsed.error)}`);
      return modules.reviewConn.connectReviewProduct({ userId: String(args.userId), assignmentId: String(args.assignmentId), input: parsed.data });
    }

    /* ── Pure validation and metadata (no writes) ──────────────────────── */

    await check('two-profile-catalog-metadata', () => {
      assert.ok(twoCatalog, 'two-profile catalog product missing');
      assert.equal(String(twoCatalog.slug), modules.two.TWO_PROFILE_STANDEE_SLUG);
      assert.equal(String(twoCatalog.kind), 'standee');
      assert.equal(String(twoCatalog.category), 'standee');
      assert.equal(String(twoCatalog.currency), 'INR');
      assert.ok(Number.isFinite(twoCatalog.priceMinor) && Number(twoCatalog.priceMinor) >= 0, 'price missing');
      assert.ok(Number.isInteger(twoCatalog.sortOrder) && Number(twoCatalog.sortOrder) > 0, 'sortOrder missing');
      assert.equal(twoCatalog.active, true);
      assert.equal(twoDef.metadata.maxProfiles, 2);
      assert.equal(twoDef.metadata.nfcSlots, 0);
      assert.equal(twoDef.metadata.qrSlots, 3);
      assert.deepEqual([...twoDef.metadata.fixedProfiles ?? []], []);
    });
    await check('assignment-idempotency-schema-exact-approved-fields', () => {
      const schema = models.AssignmentIdempotency.schema;
      const fields = Object.keys(schema.obj)
        .filter((field) => field !== '_id' && field !== '__v')
        .sort();
      assert.deepEqual(fields, [
        'adminId', 'attempts', 'catalogProductId', 'completedAt', 'confirmedPlatforms',
        'customerEmail', 'customerName', 'key', 'lastError', 'leaseExpiresAt',
        'leaseOwner', 'operationType', 'payloadHash', 'productSlug', 'provisioning',
        'result', 'status', 'userId',
      ]);
      assert.equal(Boolean(schema.options.timestamps), false, 'no createdAt/updatedAt fields are approved');
      assert.notEqual(schema.options.strict, false, 'unapproved fields must not be accepted');
    });
    await check('two-profile-capabilities-have-no-static-review-shortcut', () => {
      const caps = modules.products.getProductCapabilities(modules.two.TWO_PROFILE_STANDEE_PRODUCT_ID);
      assert.equal(caps.includes('google_review'), false);
      assert.equal(caps.includes('review_ai_suggestions'), false);
      assert.equal(caps.includes('standee'), true);
      assert.equal(modules.two.standeeGrantsReview(modules.two.TWO_PROFILE_STANDEE_SLUG, null), false);
      assert.equal(
        modules.two.standeeGrantsReview(modules.two.TWO_PROFILE_STANDEE_SLUG, {
          productKey: modules.two.TWO_PROFILE_STANDEE_PRODUCT_ID, maxProfiles: 2,
          fixedProfiles: ['instagram', 'whatsapp'],
          socialQrs: [{ qrId: `${PREFIX}-a`, platform: 'instagram' }, { qrId: `${PREFIX}-b`, platform: 'whatsapp' }],
          panelQr: { qrId: `${PREFIX}-p` },
        }),
        false,
      );
      const base = modules.two.getTwoProfileStandeeCapabilities([{ platform: 'instagram' }, { platform: 'whatsapp' }]);
      assert.equal(base.includes('google_review'), false);
      assert.equal(base.includes('review_ai_suggestions'), false);
      const withGoogle = modules.two.getTwoProfileStandeeCapabilities([{ platform: 'instagram' }, { platform: 'google_review' }]);
      assert.ok(withGoogle.includes('google_review') && withGoogle.includes('review_ai_suggestions'));
    });
    for (const [label, value] of [
      ['duplicate', ['instagram', 'instagram']], ['missing', ['instagram']],
      ['unsupported', ['instagram', 'twitter']], ['extra', ['instagram', 'facebook', 'whatsapp']],
      ['not-array', `instagram,facebook`], ['case-variant', ['INSTAGRAM', 'facebook']],
    ] as Array<[string, unknown]>) {
      await check(`parse-two-profile-platforms-rejects-${label}`, () => {
        assert.equal(modules.two.parseTwoProfilePlatforms(value).ok, false);
      });
    }
    await check('parse-two-profile-platforms-preserves-order', () => {
      const parsed = modules.two.parseTwoProfilePlatforms(['whatsapp', 'instagram']);
      assert.equal(parsed.ok, true);
      assert.deepEqual(parsed.ok ? parsed.platforms : [], ['whatsapp', 'instagram']);
    });
    await check('assign-product-schema-rejects-two-profile-abuse', () => {
      const base = { catalogProductId: new mongoose.Types.ObjectId().toString(), quantity: 1 };
      const badKey = modules.validator.assignProductSchema.safeParse({
        ...base, operationKey: `${PREFIX} bad key`,
        confirmation: confirmationFor({ name: `${PREFIX}-c`, email: emailFor('c') }, ['instagram', 'facebook']),
      });
      assert.equal(badKey.success, false);
      for (const [label, platforms] of [
        ['missing', ['instagram']], ['extra', ['instagram', 'facebook', 'whatsapp']], ['unsupported', ['instagram', 'twitter']],
      ] as Array<[string, string[]]>) {
        const parsed = modules.validator.assignProductSchema.safeParse({
          ...base, operationKey: opKey(`schema-${label}`),
          confirmation: confirmationFor({ name: `${PREFIX}-c`, email: emailFor('c') }, platforms),
        });
        assert.equal(parsed.success, false, `${label} should fail schema`);
      }
      const unacknowledged = modules.validator.assignProductSchema.safeParse({
        ...base, confirmation: { ...confirmationFor({ name: `${PREFIX}-c`, email: emailFor('c') }, ['instagram', 'facebook']), acknowledged: false },
      });
      assert.equal(unacknowledged.success, false);
    });
    await check('immutable-standee-change-helper', () => {
      const state = {
        routeSlug: `${PREFIX}-route`, uid: `${PREFIX}-uid`, publicSlug: `${PREFIX}/standee`,
        panelQr: { qrId: `${PREFIX}-panel` },
        socialQrs: [{ qrId: `${PREFIX}-q0`, platform: 'instagram' }, { qrId: `${PREFIX}-q1`, platform: 'facebook' }],
      };
      const attempts: Array<[any, string]> = [
        [{ routeSlug: `${PREFIX}-other` }, 'routeSlug'],
        [{ uid: `${PREFIX}-other` }, 'uid'],
        [{ publicSlug: `${PREFIX}/other` }, 'publicSlug'],
        [{ panelQr: { qrId: `${PREFIX}-other` } }, 'panelQr.qrId'],
        [{ socialQrs: [{ qrId: `${PREFIX}-q0`, platform: 'facebook' }, { qrId: `${PREFIX}-q1`, platform: 'instagram' }] }, 'socialQrs.0.platform'],
        [{ socialQrs: [{ qrId: `${PREFIX}-hijack`, platform: 'instagram' }, { qrId: `${PREFIX}-q1`, platform: 'facebook' }] }, 'socialQrs.0.qrId'],
      ];
      for (const [body, field] of attempts) {
        assert.equal(modules.urlIdentity.findImmutableStandeeChange(body, state)?.field, field, field);
      }
      assert.equal(modules.urlIdentity.findImmutableStandeeChange({
        displayName: `${PREFIX}-renamed`,
        slotConfig: { slot: 1, destinationUrl: urlFor('helper-slot'), revision: 0 },
      }, state), null);
    });

    /* ── Additional granular validation checks ────────────────────────── */

    const syntheticStandee = (platforms: string[], revision = 0) => ({
      productKey: modules.two.TWO_PROFILE_STANDEE_PRODUCT_ID,
      maxProfiles: 2,
      fixedProfiles: [...platforms],
      cardId: undefined,
      panelQr: { qrId: `${PREFIX}-panel-check` },
      socialQrs: platforms.map((platform, index) => ({
        qrId: `${PREFIX}-slot-check-${index}`, platform, revision,
      })),
    });

    await check('confirmation-rejects-wrong-customer-name', async () => {
      const result = await modules.assignment.assignTwoProfileStandee({
        user: { _id: new mongoose.Types.ObjectId() } as any,
        catalogItem: twoCatalog,
        quantity: 1, assignedBy: ASSIGNED_BY, operationKey: opKey('conf-name'),
        confirmation: { ...confirmationFor({ name: `${PREFIX}-other`, email: emailFor('conf') }, ['instagram', 'facebook']), acknowledged: true },
        platforms: ['instagram', 'facebook'],
        customerNameForBinding: `${PREFIX}-expected`, customerEmailForBinding: emailFor('conf'),
      });
      assert.equal(result.ok, false);
      assert.equal(result.status, 400);
    });
    await check('confirmation-rejects-wrong-customer-email', async () => {
      const result = await modules.assignment.assignTwoProfileStandee({
        user: { _id: new mongoose.Types.ObjectId() } as any,
        catalogItem: twoCatalog,
        quantity: 1, assignedBy: ASSIGNED_BY, operationKey: opKey('conf-email'),
        confirmation: { ...confirmationFor({ name: `${PREFIX}-expected`, email: emailFor('other') }, ['instagram', 'facebook']), acknowledged: true },
        platforms: ['instagram', 'facebook'],
        customerNameForBinding: `${PREFIX}-expected`, customerEmailForBinding: emailFor('conf'),
      });
      assert.equal(result.ok, false);
      assert.equal(result.status, 400);
    });
    await check('confirmation-rejects-wrong-product-name', async () => {
      const confirmation = confirmationFor({ name: `${PREFIX}-expected`, email: emailFor('conf') }, ['instagram', 'facebook']);
      confirmation.productName = 'Wrong Product';
      const result = await modules.assignment.assignTwoProfileStandee({
        user: { _id: new mongoose.Types.ObjectId() } as any,
        catalogItem: twoCatalog,
        quantity: 1, assignedBy: ASSIGNED_BY, operationKey: opKey('conf-product'),
        confirmation, platforms: ['instagram', 'facebook'],
        customerNameForBinding: `${PREFIX}-expected`, customerEmailForBinding: emailFor('conf'),
      });
      assert.equal(result.ok, false);
      assert.equal(result.status, 400);
    });
    await check('operation-key-format-validation', () => {
      assert.equal(modules.assignment.isTwoProfileOperationKey(opKey('valid')), true);
      assert.equal(modules.assignment.isTwoProfileOperationKey('short'), false);
      assert.equal(modules.assignment.isTwoProfileOperationKey('bad key'), false);
    });
    for (const [label, mutate] of [
      ['wrong-product-key', (doc: any) => { doc.productKey = 'OTHER'; }],
      ['wrong-profile-count', (doc: any) => { doc.maxProfiles = 3; }],
      ['mismatched-order', (doc: any) => { doc.fixedProfiles.reverse(); }],
      ['negative-revision', (doc: any) => { doc.socialQrs[0].revision = -1; }],
    ] as Array<[string, (doc: any) => void]>) {
      await check(`two-profile-well-formed-rejects-${label}`, () => {
        const doc = syntheticStandee(['instagram', 'whatsapp']);
        mutate(doc);
        assert.equal(modules.two.isWellFormedTwoProfileStandee(doc), false);
      });
    }
    await check('google-review-slot-index-first-order', () => {
      assert.equal(modules.two.googleReviewSlotIndex([{ platform: 'google_review' }, { platform: 'facebook' }]), 0);
    });
    await check('google-review-slot-index-second-order', () => {
      assert.equal(modules.two.googleReviewSlotIndex([{ platform: 'facebook' }, { platform: 'google_review' }]), 1);
    });
    await check('standee-grants-review-requires-google', () => {
      assert.equal(modules.two.standeeGrantsReview(modules.two.TWO_PROFILE_STANDEE_SLUG, syntheticStandee(['instagram', 'facebook'])), false);
      assert.equal(modules.two.standeeGrantsReview(modules.two.TWO_PROFILE_STANDEE_SLUG, syntheticStandee(['facebook', 'google_review'])), true);
    });
    for (const platform of modules.two.TWO_PROFILE_PLATFORMS) {
      await check(`two-profile-capabilities-for-${platform}`, () => {
        const caps = modules.two.getTwoProfileStandeeCapabilities([{ platform }, { platform: platform === 'instagram' ? 'facebook' : 'instagram' }]);
        assert.ok(caps.includes('standee') && caps.includes('qr'));
        if (platform === 'google_review') {
          assert.ok(caps.includes('review_ai_suggestions'));
        } else {
          assert.equal(caps.includes('review_ai_suggestions'), false);
        }
      });
    }
    await check('platform-label-known-and-fallback', () => {
      assert.ok(String(modules.two.platformLabel('instagram')).length > 0);
      assert.equal(modules.two.platformLabel('unknown' as any), 'unknown');
    });
    await check('standee-profile-config-two-profile', () => {
      const config = modules.products.getStandeeProfileConfig(modules.two.TWO_PROFILE_STANDEE_PRODUCT_ID);
      assert.equal(config?.maxProfiles, 2);
      assert.equal(config?.nfcSlots, 0);
      assert.equal(config?.qrSlots, 3);
      assert.deepEqual(config?.fixedProfiles ?? [], []);
    });

    /* ── Isolated HTTP server (optional) ───────────────────────────────── */

    let adminToken = '';
    let rateCustomerId = '';
    if (process.env.TEST_BASE) {
      try {
        baseUrl = new URL(process.env.TEST_BASE);
        const loopback = baseUrl.hostname === '127.0.0.1' || baseUrl.hostname === 'localhost';
        if (!loopback || !['http:', 'https:'].includes(baseUrl.protocol)) {
          httpReason = 'TEST_BASE must be a loopback http(s) server';
        } else if (!twoCatalog) {
          httpReason = 'two-profile catalog product missing';
        } else {
          const admin = await makeUser('admin-http', 'admin');
          const rateCustomer = await makeUser('rate-customer');
          rateCustomerId = String(rateCustomer._id);
          adminToken = modules.auth.generateToken(String(admin._id), 'admin');
          const preflight = await httpJson('GET', `/api/admin/users/${rateCustomerId}/products`, adminToken);
          if (preflight.status !== 200 || !Array.isArray(preflight.data?.products)) {
            httpReason = `HTTP preflight status ${preflight.status}: server is not using the approved DB`;
          } else {
            httpEnabled = true;
            httpReason = `HTTP mutations via ${baseUrl.host}`;
            report('PASS', 'http-target-preflight', httpReason);
          }
        }
      } catch (error) {
        httpReason = `TEST_BASE unusable: ${assertionMessage(error)}`;
      }
      if (!httpEnabled) skip('http-target-preflight', httpReason);
    } else {
      skip('http-target-preflight', httpReason);
    }

    /* ── Rate limiter (test-prefixed keys only) ─────────────────────────── */

    await check('rate-limit-direct-key', async () => {
      const raw = `${PREFIX}-direct-rate`;
      created.rateKeys.push(hashRateKey(raw));
      const first = await modules.rate.check(raw, 2, 60_000);
      const second = await modules.rate.check(raw, 2, 60_000);
      const third = await modules.rate.check(raw, 2, 60_000);
      assert.equal(first.success, true);
      assert.equal(second.success, true);
      assert.equal(third.success, false);
      assert.notEqual(third.unavailable, true, 'limiter store must be available');
    });

    if (!writeReady || !twoCatalog) {
      skip('write-dependent-regressions', 'catalog missing or public URL reservation registry not ready');
    } else {
      /* ── 12 ordered assignments ───────────────────────────────────────── */

      const comboPairs: Array<[string, string]> = [];
      for (let i = 0; i < modules.two.TWO_PROFILE_PLATFORMS.length; i += 1) {
        for (let j = i + 1; j < modules.two.TWO_PROFILE_PLATFORMS.length; j += 1) {
          const a = modules.two.TWO_PROFILE_PLATFORMS[i];
          const b = modules.two.TWO_PROFILE_PLATFORMS[j];
          comboPairs.push([a, b], [b, a]);
        }
      }
      await check('twelve-ordered-combinations-enumerated', () => {
        assert.equal(comboPairs.length, 12);
        assert.equal(new Set(comboPairs.map((pair) => pair.join('>'))).size, 12);
      });
      for (let index = 0; index < comboPairs.length; index += 1) {
        const [left, right] = comboPairs[index];
        await check(`assignment-order-${index}-${left}-${right}`, async () => {
          const { result, key } = await assignTwo(`combo-${index}`, [left, right]);
          assert.equal(result.ok, true, result.ok ? '' : result.error);
          assert.ok(result.status === 201 || result.status === 200);
          const doc = await standeeDoc(String(result.data.standee?._id));
          assert.ok(doc, 'standee missing');
          assert.equal(doc.productKey, modules.two.TWO_PROFILE_STANDEE_PRODUCT_ID);
          assert.equal(doc.maxProfiles, 2);
          assert.ok(!doc.cardId, 'two-profile standee must have no cardId/NFC slot');
          assert.ok(!doc.nfcSlots, 'two-profile standee must have no NFC slots');
          assert.deepEqual([...doc.fixedProfiles ?? []], [left, right]);
          assert.equal(doc.socialQrs?.length, 2);
          assert.deepEqual((doc.socialQrs ?? []).map((slot: any) => slot.platform), [left, right]);
          for (const slot of doc.socialQrs ?? []) assert.equal(slot.revision, 0);
          const qrIds = [doc.panelQr?.qrId, ...(doc.socialQrs ?? []).map((slot: any) => slot.qrId)];
          assert.equal(qrIds.length, 3);
          assert.equal(new Set(qrIds).size, 3, 'panel + 2 social QR ids must be unique');
          assert.ok(qrIds.every((id) => typeof id === 'string' && id.length > 0));
          assert.equal(modules.two.isWellFormedTwoProfileStandee(plain(doc)), true);
          const operation = await modules.assignment.findTwoProfileOperation(key);
          assert.equal(operation.ok, true);
          assert.equal(operation.record?.status, 'completed');
        });
      }

      /* ── Service-level rejection of invalid selections ───────────────── */

      for (const [label, platforms] of [
        ['duplicate', ['facebook', 'facebook']], ['missing', ['facebook']],
        ['unsupported', ['facebook', 'tiktok']], ['extra', ['facebook', 'instagram', 'whatsapp']],
      ] as Array<[string, string[]]>) {
        await check(`assign-two-profile-rejects-${label}`, async () => {
          const user = await makeUser(`neg-${label}`);
          const key = opKey(`neg-${label}`);
          created.operationKeys.push(key);
          const result = await modules.assignment.assignTwoProfileStandee({
            user, catalogItem: twoCatalog, quantity: 1, assignedBy: ASSIGNED_BY,
            operationKey: key, confirmation: confirmationFor(user, ['instagram', 'facebook']),
            platforms, customerNameForBinding: user.name, customerEmailForBinding: user.email,
          });
          assert.equal(result.ok, false);
          assert.equal(result.status, 400);
          assert.equal((await modules.assignment.findTwoProfileOperation(key)).record, undefined);
        });
      }
      await check('assign-two-profile-rejects-missing-confirmation', async () => {
        const user = await makeUser('neg-no-confirm');
        const key = opKey('neg-no-confirm');
        created.operationKeys.push(key);
        const result = await modules.assignment.assignTwoProfileStandee({
          user, catalogItem: twoCatalog, quantity: 1, assignedBy: ASSIGNED_BY,
          operationKey: key, confirmation: undefined, platforms: ['instagram', 'facebook'],
          customerNameForBinding: user.name, customerEmailForBinding: user.email,
        });
        assert.equal(result.ok, false);
        assert.equal(result.status, 400);
      });
      await check('assign-two-profile-rejects-non-legacy-catalog', async () => {
        const user = await makeUser('neg-wrong-catalog');
        const legacy = catalogs.get('BUSINESS_NFC_CARD');
        assert.ok(legacy, 'legacy catalog lookup failed');
        const key = opKey('neg-wrong-catalog');
        created.operationKeys.push(key);
        const result = await modules.assignment.assignTwoProfileStandee({
          user, catalogItem: legacy, quantity: 1, assignedBy: ASSIGNED_BY,
          operationKey: key, confirmation: confirmationFor(user, ['instagram', 'facebook']),
          platforms: ['instagram', 'facebook'], customerNameForBinding: user.name,
          customerEmailForBinding: user.email,
        });
        assert.equal(result.ok, false);
        assert.equal(result.status, 400);
      });

      /* ── Permanent identity + immutable slot order via PATCH ─────────── */

      const first = assignments[0];
      await check('immutable-platform-selection-and-slot-order', async () => {
        assert.ok(first, 'first assignment missing');
        const before = await standeeDoc(first.standeeId);
        const attempts: Array<[any, number[]]> = [
          [{ routeSlug: `${PREFIX}-hijack` }, [400, 403]],
          [{ publicSlug: `${PREFIX}/hijack` }, [400, 403]],
          [{ uid: `${PREFIX}-hijack` }, [400, 403]],
          [{ panelQr: { qrId: `${PREFIX}-hijack` } }, [403]],
          [{ socialQrs: [{ qrId: before.socialQrs[0].qrId, platform: before.socialQrs[1].platform }, { qrId: before.socialQrs[1].qrId, platform: before.socialQrs[0].platform }] }, [403]],
          [{ revision: 7 }, [400]],
          [{ socialQrs: [{ revision: 7 }, { revision: 7 }] }, [400]],
        ];
        for (const [body, allowed] of attempts) {
          const response = await patchConfig(first.assignmentId, first.user._id, body);
          assert.ok(allowed.includes(response.status), `unexpected status ${response.status} for ${JSON.stringify(Object.keys(body))}`);
        }
        const after = await standeeDoc(first.standeeId);
        assert.deepEqual([...after.fixedProfiles ?? []], [...before.fixedProfiles ?? []]);
        assert.deepEqual((after.socialQrs ?? []).map((slot: any) => [slot.qrId, slot.platform]),
          (before.socialQrs ?? []).map((slot: any) => [slot.qrId, slot.platform]));
        assert.equal(after.panelQr?.qrId, before.panelQr?.qrId);
        assert.equal(after.routeSlug, before.routeSlug);
      });
      await check('display-name-remains-editable', async () => {
        const displayName = `${PREFIX}-renamed-panel`;
        const response = await patchConfig(first.assignmentId, first.user._id, { displayName });
        assert.equal(response.status, 200);
        assert.equal((await standeeDoc(first.standeeId)).displayName, displayName);
      });

      /* ── Independent destination updates, conflicts and CAS ──────────── */

      const googleAssignment = assignments.find((entry) => entry.platforms.includes('google_review'));
      assert.ok(googleAssignment, 'no two-profile assignment with a Google Review slot');
      const googleUser = googleAssignment!.user;
      const googleAssignmentId = googleAssignment!.assignmentId;
      const googleStandeeId = googleAssignment!.standeeId;
      let casVersion = 0;
      const urlA = urlFor('slot1-a');
      const urlB = urlFor('slot1-b');
      const googleA = urlFor('google-a');
      const googleB = urlFor('google-b');

      await check('independent-slot-destination-updates', async () => {
        const before = await standeeDoc(googleStandeeId);
        casVersion = Number(before.reviewSettingsVersion ?? 0);
        const firstPatch = await patchConfig(googleAssignmentId, googleUser._id, {
          slotConfig: { slot: 1, destinationUrl: urlA, label: `${PREFIX}-slot1`, revision: 0 },
        });
        assert.equal(firstPatch.status, 200, JSON.stringify(firstPatch.data));
        assert.equal(firstPatch.data.standee.revision, 1);
        assert.equal(firstPatch.data.standee.settingsRevision, casVersion + 1);
        casVersion += 1;
        const afterFirst = await standeeDoc(googleStandeeId);
        assert.equal(afterFirst.socialQrs[0].destinationUrl, urlA);
        assert.equal(afterFirst.socialQrs[0].revision, 1);
        assert.equal(afterFirst.socialQrs[1].destinationUrl ?? '', '', 'slot 2 must remain unconfigured');

        const secondPatch = await patchConfig(googleAssignmentId, googleUser._id, {
          slotConfig: { slot: 2, destinationUrl: googleA, label: `${PREFIX}-slot2`, revision: 0 },
        });
        assert.equal(secondPatch.status, 200, JSON.stringify(secondPatch.data));
        assert.equal(secondPatch.data.standee.revision, 1);
        assert.equal(secondPatch.data.standee.settingsRevision, casVersion + 1);
        casVersion += 1;
        const afterSecond = await standeeDoc(googleStandeeId);
        assert.equal(afterSecond.socialQrs[0].destinationUrl, urlA, 'slot 1 must not change');
        assert.equal(afterSecond.socialQrs[0].revision, 1);
        assert.equal(afterSecond.socialQrs[1].destinationUrl, googleA);
        assert.equal(afterSecond.socialQrs[1].revision, 1);
        assert.equal(Number(afterSecond.reviewSettingsVersion ?? 0), casVersion);
      });
      await check('same-slot-concurrent-conflict', async () => {
        const before = await standeeDoc(googleStandeeId);
        const revision = before.socialQrs[0].revision;
        const responses = await Promise.all([
          patchConfig(googleAssignmentId, googleUser._id, { slotConfig: { slot: 1, destinationUrl: urlA, revision } }),
          patchConfig(googleAssignmentId, googleUser._id, { slotConfig: { slot: 1, destinationUrl: urlB, revision } }),
        ]);
        assert.deepEqual(responses.map((response) => response.status).sort(), [200, 409]);
        const after = await standeeDoc(googleStandeeId);
        assert.equal(after.socialQrs[0].revision, revision + 1);
        assert.equal(Number(after.reviewSettingsVersion ?? 0), casVersion + 1);
        casVersion += 1;
      });
      await check('different-slot-concurrent-updates', async () => {
        const before = await standeeDoc(googleStandeeId);
        const responses = await Promise.all([
          patchConfig(googleAssignmentId, googleUser._id, { slotConfig: { slot: 1, destinationUrl: urlA, revision: before.socialQrs[0].revision } }),
          patchConfig(googleAssignmentId, googleUser._id, { slotConfig: { slot: 2, destinationUrl: googleB, revision: before.socialQrs[1].revision } }),
        ]);
        assert.deepEqual(responses.map((response) => response.status).sort(), [200, 200]);
        // Concurrent writes are independent per slot; completion order is not
        // request order, so compare the returned versions as an ordered set.
        assert.deepEqual(
          responses.map((response) => Number(response.data.standee.settingsRevision)).sort((a, b) => a - b),
          [casVersion + 1, casVersion + 2],
        );
        const after = await standeeDoc(googleStandeeId);
        assert.equal(after.socialQrs[0].revision, before.socialQrs[0].revision + 1);
        assert.equal(after.socialQrs[1].revision, before.socialQrs[1].revision + 1);
        assert.equal(after.socialQrs[1].destinationUrl, googleB);
        assert.equal(Number(after.reviewSettingsVersion ?? 0), casVersion + 2);
        casVersion += 2;
      });
      await check('stale-missing-and-manipulated-revisions-rejected', async () => {
        const before = await standeeDoc(googleStandeeId);
        const current = before.socialQrs[0].revision;
        assert.ok(current >= 2);
        const stale = await patchConfig(googleAssignmentId, googleUser._id, { slotConfig: { slot: 1, destinationUrl: urlB, revision: current - 2 } });
        assert.equal(stale.status, 409);
        const missing = await patchConfig(googleAssignmentId, googleUser._id, { slotConfig: { slot: 1, destinationUrl: urlB } });
        assert.equal(missing.status, 400);
        const negative = await patchConfig(googleAssignmentId, googleUser._id, { slotConfig: { slot: 1, destinationUrl: urlB, revision: -1 } });
        assert.equal(negative.status, 400);
        const fractional = await patchConfig(googleAssignmentId, googleUser._id, { slotConfig: { slot: 1, destinationUrl: urlB, revision: 1.5 } });
        assert.equal(fractional.status, 400);
        const topLevel = await patchConfig(googleAssignmentId, googleUser._id, { revision: current + 1, slotConfig: { slot: 1, destinationUrl: urlB, revision: current } });
        assert.equal(topLevel.status, 400);
        const nested = await patchConfig(googleAssignmentId, googleUser._id, {
          socialQrs: [{ revision: current + 1 }, { revision: current + 1 }],
          slotConfig: { slot: 1, destinationUrl: urlB, revision: current },
        });
        assert.equal(nested.status, 400);
        const after = await standeeDoc(googleStandeeId);
        assert.equal(after.socialQrs[0].revision, current, 'rejected writes must not consume a revision');
        assert.equal(after.socialQrs[0].destinationUrl, urlA);
        assert.equal(Number(after.reviewSettingsVersion ?? 0), casVersion);
      });
      await check('aba-stale-token-rejected-after-destination-cycle', async () => {
        const before = await standeeDoc(googleStandeeId);
        const revision = before.socialQrs[0].revision;
        const stale = await patchConfig(googleAssignmentId, googleUser._id, { slotConfig: { slot: 1, destinationUrl: urlA, revision: revision - 1 } });
        assert.equal(stale.status, 409, 'returning to an old value must not revive an old token');
        const fresh = await patchConfig(googleAssignmentId, googleUser._id, { slotConfig: { slot: 1, destinationUrl: urlA, revision } });
        assert.equal(fresh.status, 200);
        casVersion += 1;
        const replay = await patchConfig(googleAssignmentId, googleUser._id, { slotConfig: { slot: 1, destinationUrl: urlB, revision } });
        assert.equal(replay.status, 409);
        const after = await standeeDoc(googleStandeeId);
        assert.equal(after.socialQrs[0].destinationUrl, urlA);
        assert.equal(after.socialQrs[0].revision, revision + 1);
        assert.equal(Number(after.reviewSettingsVersion ?? 0), casVersion);
      });

      /* ── Standee Manager / Review Management consistency ─────────────── */

      await check('review-management-consistency-and-google-eligibility', async () => {
        const doc = await standeeDoc(googleStandeeId);
        const slotIndex = doc.socialQrs.findIndex((slot: any) => String(slot.platform).toLowerCase() === 'google_review');
        assert.ok(slotIndex >= 0);
        const listed = await modules.reviewElig.listEligibleReviewProducts(String(googleUser._id));
        const entry = listed.find((item: any) => item.assignmentId === googleAssignmentId);
        assert.ok(entry, 'eligible Google Review standee missing from Review Management');
        assert.equal(entry.eligible, true);
        assert.equal(entry.productGrantsReview, true);
        assert.equal(entry.standeeGoogleReviewUrl ?? '', doc.socialQrs[slotIndex].destinationUrl ?? '');
        assert.equal(entry.slotRevision ?? 0, doc.socialQrs[slotIndex].revision ?? 0);
        const lookup = await modules.reviewElig.getReviewProductForUser(String(googleUser._id), googleAssignmentId);
        assert.equal(lookup.ok, true);
        assert.equal(lookup.product?.assignmentId, googleAssignmentId);
      });
      await check('connect-review-product-destination-cas', async () => {
        const before = await standeeDoc(googleStandeeId);
        const nextUrl = urlFor('review-connect');
        const currentRevision = Number(before.socialQrs.find((slot: any) => slot.platform === 'google_review').revision);
        assert.ok(currentRevision >= 1, 'expected a consumed Google slot revision');
        const stale = await connect({
          userId: googleUser._id, assignmentId: googleAssignmentId,
          input: { source: 'destination', destination: { googleReviewUrl: nextUrl }, slotRevision: currentRevision - 1 },
        });
        assert.equal(stale.ok, false);
        assert.equal(stale.status, 409);
        const accepted = await connect({
          userId: googleUser._id, assignmentId: googleAssignmentId,
          input: { source: 'destination', destination: { googleReviewUrl: nextUrl }, slotRevision: Number(before.socialQrs.find((slot: any) => slot.platform === 'google_review').revision) },
        });
        assert.equal(accepted.ok, true, accepted.ok ? '' : accepted.message);
        assert.equal(accepted.source, 'destination');
        assert.equal(accepted.slotRevision, Number(before.socialQrs.find((slot: any) => slot.platform === 'google_review').revision) + 1);
        casVersion += 1;
        assert.equal(accepted.revision, casVersion);
        const after = await standeeDoc(googleStandeeId);
        assert.equal(after.socialQrs.find((slot: any) => slot.platform === 'google_review').destinationUrl, nextUrl);
        assert.equal(Number(after.reviewSettingsVersion ?? 0), casVersion);
      });
      const nonGoogle = assignments.find((entry) => !entry.platforms.includes('google_review'));
      await check('non-google-two-profile-review-rejected', async () => {
        assert.ok(nonGoogle, 'no non-Google assignment available');
        const listed = await modules.reviewElig.listEligibleReviewProducts(String(nonGoogle!.user._id));
        assert.equal(listed.some((item: any) => item.assignmentId === nonGoogle!.assignmentId), false);
        const lookup = await modules.reviewElig.getReviewProductForUser(String(nonGoogle!.user._id), nonGoogle!.assignmentId);
        assert.equal(lookup.ok, false);
        assert.equal(lookup.reason, 'forbidden');
        const connected = await connect({
          userId: nonGoogle!.user._id, assignmentId: nonGoogle!.assignmentId,
          input: { source: 'destination', destination: { googleReviewUrl: urlFor('non-google-dest') }, slotRevision: 0 },
        });
        assert.equal(connected.ok, false);
        assert.equal(connected.status, 403);
      });

      /* ── Durable idempotency ──────────────────────────────────────────── */

      await check('durable-idempotency-same-key-replay', async () => {
        const user = await makeUser('idem-replay');
        const key = opKey('idem-replay');
        created.operationKeys.push(key);
        const confirmation = confirmationFor(user, ['whatsapp', 'google_review']);
        const build = () => modules.assignment.assignTwoProfileStandee({
          user, catalogItem: twoCatalog, quantity: 1, assignedBy: ASSIGNED_BY,
          operationKey: key, confirmation, platforms: ['whatsapp', 'google_review'],
          customerNameForBinding: user.name, customerEmailForBinding: user.email,
        });
        const firstResult = await build();
        const replay = await build();
        assert.equal(firstResult.ok, true, firstResult.ok ? '' : firstResult.error);
        assert.equal(firstResult.status, 201);
        assert.equal(replay.ok, true, replay.ok ? '' : replay.error);
        assert.equal(replay.status, 200);
        assert.equal(replay.data.replayed, true);
        assert.equal(String(replay.data.standee._id), String(firstResult.data.standee._id));
        assert.equal(String(replay.data.userProduct._id), String(firstResult.data.userProduct._id));
        trackProvisioned(firstResult.data);
      });
      await check('durable-idempotency-same-key-different-payload', async () => {
        const found = await modules.assignment.findTwoProfileOperation(opKey('idem-replay'));
        assert.equal(found.ok, true);
        assert.equal(found.record?.status, 'completed');
        const user = await modules.models.User.findById(found.record?.userId);
        const changedConfirmation = confirmationFor(user, ['google_review', 'whatsapp']);
        const key = opKey('idem-replay');
        const result = await modules.assignment.assignTwoProfileStandee({
          user, catalogItem: twoCatalog, quantity: 1, assignedBy: ASSIGNED_BY,
          operationKey: key, confirmation: changedConfirmation,
          platforms: ['google_review', 'whatsapp'],
          customerNameForBinding: user.name, customerEmailForBinding: user.email,
        });
        assert.equal(result.ok, false);
        assert.equal(result.status, 409);
      });
      await check('durable-idempotency-active-lease-conflict', async () => {
        const user = await makeUser('idem-lease');
        const key = opKey('idem-lease');
        created.operationKeys.push(key);
        const confirmation = confirmationFor(user, ['instagram', 'facebook']);
        const platforms = ['instagram', 'facebook'];
        const payload = {
          adminId: ASSIGNED_BY, userId: String(user._id), customerName: String(user.name),
          customerEmail: String(user.email), catalogProductId: twoId,
          productSlug: modules.two.TWO_PROFILE_STANDEE_SLUG, quantity: 1,
          platforms, confirmation,
        };
        await models.AssignmentIdempotency.create({
          key, operationType: 'ASSIGN_TWO_PROFILE_STANDEE', adminId: payload.adminId,
          userId: payload.userId, customerName: payload.customerName, customerEmail: payload.customerEmail,
          catalogProductId: payload.catalogProductId, productSlug: payload.productSlug,
          payloadHash: canonicalPayloadHash(payload), confirmedPlatforms: platforms,
          status: 'in_progress', leaseOwner: `${PREFIX}-lease`,
          leaseExpiresAt: new Date(Date.now() + 60_000), attempts: 0,
          provisioning: {
            standeeId: new mongoose.Types.ObjectId().toString(),
            userProductId: new mongoose.Types.ObjectId().toString(),
            routeSlug: opKey('lease-route'), panelQrId: opKey('lease-panel'),
            socialQrIds: [opKey('lease-q0'), opKey('lease-q1')],
          },
        });
        const result = await modules.assignment.assignTwoProfileStandee({
          user, catalogItem: twoCatalog, quantity: 1, assignedBy: ASSIGNED_BY,
          operationKey: key, confirmation, platforms,
          customerNameForBinding: user.name, customerEmailForBinding: user.email,
        });
        assert.equal(result.ok, false);
        assert.equal(result.status, 409);
      });
      await check('find-two-profile-operation-invalid-and-unknown', async () => {
        assert.equal((await modules.assignment.findTwoProfileOperation('short')).ok, false);
        const unknown = await modules.assignment.findTwoProfileOperation(opKey('never-created'));
        assert.equal(unknown.ok, true);
        assert.equal(unknown.record, undefined);
      });
      await check('customer-creation-retry-reuses-user', async () => {
        const key = opKey('customer-retry');
        created.operationKeys.push(key);
        const email = emailFor('customer-retry');
        const platforms = ['facebook', 'whatsapp'];
        const build = () => modules.customer.createCustomerWithProducts({
          name: `${PREFIX}-customer-retry`, email,
          password: `test-only-${randomBytes(8).toString('hex')}`,
          assignedBy: ASSIGNED_BY,
          products: [{ catalogProductId: twoId, quantity: 1, operationKey: key, confirmation: {
            customerName: `${PREFIX}-customer-retry`, customerEmail: email,
            productName: String(twoDef.name), platforms, acknowledged: true as const,
          }, platforms }],
        });
        const first = await build();
        assert.equal(first.ok, true, first.ok ? '' : first.error);
        const retry = await build();
        assert.equal(retry.ok, true, retry.ok ? '' : retry.error);
        assert.equal(String(retry.data.user._id), String(first.data.user._id));
        created.users.push(String(first.data.user._id));
        created.profilesForUsers.push(String(first.data.user._id));
        const firstProvisioned = first.data.products?.[0] as any;
        const retryProvisioned = retry.data.products?.[0] as any;
        if (firstProvisioned?.userProduct) created.userProducts.push(String(firstProvisioned.userProduct._id));
        const standees = [firstProvisioned?.standee, retryProvisioned?.standee]
          .filter(Boolean).map((item: any) => String(item._id));
        for (const id of standees) created.standees.push(id);
        assert.equal(new Set(standees).size, 1, 'retry must not provision a second standee');
        assert.equal(retryProvisioned?.replayed, true);
        assert.equal(await models.UserProduct.countDocuments({ userId: first.data.user._id, status: 'active' }), 1);
      });
      await check('legacy-customer-creation-without-operation-key', async () => {
        const item = catalogs.get('BUSINESS_NFC_CARD');
        assert.ok(item, 'legacy card catalog missing');
        const email = emailFor('legacy-customer');
        const name = `${PREFIX}-legacy-customer`;
        const result = await modules.customer.createCustomerWithProducts({
          name,
          email,
          password: `test-only-${randomBytes(8).toString('hex')}`,
          assignedBy: ASSIGNED_BY,
          products: [{ catalogProductId: String(item._id), quantity: 1 }],
        });
        assert.equal(result.ok, true, result.ok ? '' : result.error);
        assert.equal(result.status, 201);
        const userId = String(result.data.user?._id ?? '');
        created.users.push(userId);
        created.profilesForUsers.push(userId);
        const user = await models.User.findById(userId);
        assert.ok(user, 'legacy customer missing');
        assert.equal(String(user.email), email);
        const profile = (await models.Profile.findOne({ userId }).lean()) as
          | { personalInfo?: { fullName?: string } }
          | null;
        assert.ok(profile, 'legacy profile missing');
        assert.equal(String(profile.personalInfo?.fullName ?? ''), name);
        const operations = await models.AssignmentIdempotency.countDocuments({
          $or: [{ userId }, { customerEmail: email }],
        });
        assert.equal(operations, 0, 'legacy creation must not write an idempotency record');
        assert.equal((result.data.products ?? []).length, 1);
        for (const product of result.data.products ?? []) trackProvisioned(product);
      });

      /* ── Product-specific entitlement and cross-customer isolation ───── */

      await check('product-specific-entitlements', async () => {
        assert.ok(nonGoogle);
        assert.equal(await modules.capability.hasCapability(nonGoogle!.user._id, 'google_review'), false);
        assert.equal(await modules.capability.hasCapability(nonGoogle!.user._id, 'review_ai_suggestions'), false);
        assert.equal(await modules.capability.hasCapability(googleUser._id, 'google_review'), true);
        assert.equal(await modules.capability.hasCapability(googleUser._id, 'review_ai_suggestions'), true);
        const ids = await modules.capability.getUserProductIds(nonGoogle!.user._id);
        assert.deepEqual([...ids].sort(), [modules.two.TWO_PROFILE_STANDEE_PRODUCT_ID]);
      });
      await check('cross-customer-access-rejected', async () => {
        const outsider = await makeUser('outsider');
        const crossPatch = await patchConfig(googleAssignmentId, outsider._id, {
          slotConfig: { slot: 1, destinationUrl: urlB, revision: 0 },
        });
        assert.equal(crossPatch.status, 404);
        const lookup = await modules.reviewElig.getReviewProductForUser(String(outsider._id), googleAssignmentId);
        assert.equal(lookup.ok, false);
        assert.equal(lookup.reason, 'not_found');
        const connected = await connect({
          userId: outsider._id, assignmentId: googleAssignmentId,
          input: { source: 'destination', destination: { googleReviewUrl: urlFor('cross-dest') }, slotRevision: 0 },
        });
        assert.equal(connected.ok, false);
        assert.equal(connected.status, 404);
      });

      /* ── Corrupted record fails closed ───────────────────────────────── */

      await check('corrupted-two-profile-record-fails-closed', async () => {
        const before = await standeeDoc(googleStandeeId);
        const originalPlatform = before.socialQrs[0].platform;
        const originalFixed = [...before.fixedProfiles];
        try {
          await models.Standee.updateOne(
            { _id: googleStandeeId },
            { $set: { 'socialQrs.0.platform': 'unsupported', 'fixedProfiles.0': 'unsupported' } },
          );
          const corrupted = await standeeDoc(googleStandeeId);
          assert.equal(modules.two.standeeGrantsReview(modules.two.TWO_PROFILE_STANDEE_SLUG, plain(corrupted)), false);
          assert.equal(modules.two.isWellFormedTwoProfileStandee(plain(corrupted)), false);
          const patch = await patchConfig(googleAssignmentId, googleUser._id, {
            slotConfig: { slot: 1, destinationUrl: urlA, revision: Number(corrupted.socialQrs[0].revision ?? 0) },
          });
          assert.equal(patch.status, 403);
          const lookup = await modules.reviewElig.getReviewProductForUser(String(googleUser._id), googleAssignmentId);
          assert.equal(lookup.ok, false);
          assert.equal(lookup.reason, 'forbidden');
          const listed = await modules.reviewElig.listEligibleReviewProducts(String(googleUser._id));
          assert.equal(listed.some((item: any) => item.assignmentId === googleAssignmentId), false);
        } finally {
          await models.Standee.updateOne(
            { _id: googleStandeeId },
            { $set: { 'socialQrs.0.platform': originalPlatform, 'fixedProfiles.0': originalFixed[0] } },
          );
        }
      });

      /* ── CSRF ─────────────────────────────────────────────────────────── */

      await check(httpEnabled ? 'csrf-http-missing-and-foreign-origin' : 'csrf-middleware-missing-and-foreign-origin', async () => {
        const victim = await makeUser('csrf');
        const token = modules.auth.generateToken(String(victim._id), 'customer');
        const targetId = new mongoose.Types.ObjectId().toString();
        if (httpEnabled && baseUrl) {
          const noOrigin = await httpJson('PATCH', `/api/my/products/${targetId}/config`, token, { displayName: `${PREFIX}-csrf` }, null);
          const foreign = await httpJson('PATCH', `/api/my/products/${targetId}/config`, token, { displayName: `${PREFIX}-csrf` }, 'https://evil.example.test');
          const same = await httpJson('PATCH', `/api/my/products/${targetId}/config`, token, { displayName: `${PREFIX}-csrf` });
          assert.equal(noOrigin.status, 403);
          assert.equal(foreign.status, 403);
          assert.notEqual(same.status, 403);
        } else {
          const build = (origin: string | null) => {
            const headers: Record<string, string> = { cookie: `token=${token}` };
            if (origin !== null) headers.origin = origin;
            return new NextRequest(`http://localhost/api/my/products/${targetId}/config`, { method: 'PATCH', headers });
          };
          const noOrigin = await modules.middleware.middleware(build(null));
          const foreign = await modules.middleware.middleware(build('https://evil.example.test'));
          const same = await modules.middleware.middleware(build('http://localhost'));
          assert.equal(noOrigin.status, 403);
          assert.equal(foreign.status, 403);
          assert.notEqual(same.status, 403);
        }
      });

      /* ── Admin two-profile assignment rate limit (isolated admin) ────── */

      if (httpEnabled && adminToken && rateCustomerId) {
        await check('admin-two-profile-assignment-rate-limit', async () => {
          // The server keys by admin id; the token belongs to the isolated admin.
          // Hash the real key from the admin user id stored on the token payload.
          const adminId = (modules.auth.verifyToken(adminToken) as any)?.userId ?? '';
          assert.ok(adminId, 'isolated admin token has no user id');
          const serverKey = `admin-two-profile-assign:${adminId}`;
          created.rateKeys.push(hashRateKey(serverKey));
          const statuses: number[] = [];
          const rateCustomer = await models.User.findById(rateCustomerId).lean() as any;
          assert.ok(rateCustomer, 'isolated rate-limit customer missing');
          for (let i = 0; i < 12; i += 1) {
            const key = opKey(`rate-http-${i}`);
            created.operationKeys.push(key);
            const platforms = ['instagram', 'facebook'];
            const response = await httpJson('POST', `/api/admin/users/${rateCustomerId}/products`, adminToken, {
              catalogProductId: twoId, quantity: 1, operationKey: key, platforms,
              confirmation: {
                customerName: String(rateCustomer.name),
                customerEmail: String(rateCustomer.email),
                productName: String(twoDef.name),
                platforms, acknowledged: true,
              },
            });
            statuses.push(response.status);
            if (response.status < 400 && response.data?.userProduct) trackProvisioned(response.data);
          }
          assert.deepEqual(statuses.slice(0, 10), Array(10).fill(201));
          assert.deepEqual(statuses.slice(10), [429, 429]);
        });
      } else {
        skip('admin-two-profile-assignment-rate-limit', httpReason);
      }

      /* ── All 11 legacy products ──────────────────────────────────────── */

      await check('legacy-products-no-idempotency-records', async () => {
        const count = await models.AssignmentIdempotency.countDocuments({
          key: { $regex: `^${PREFIX}-legacy-` },
        });
        assert.equal(count, 0);
      });
      for (let index = 0; index < legacyIds.length; index += 1) {
        const id = legacyIds[index];
        await check(`legacy-product-${index}-${id}`, async () => {
          const item = catalogs.get(id);
          assert.ok(item, `catalog product missing for ${id}`);
          assert.ok(productsById.has(id));
          const user = await makeUser(`legacy-${index}`);
          const result = await modules.helpers.assignUserProduct({
            user, catalogItem: item, quantity: 1, assignedBy: ASSIGNED_BY,
          });
          assert.equal(result.ok, true, result.ok ? '' : result.error);
          trackProvisioned(result.data);
          const assignment: any = await models.UserProduct.findById(result.data.userProduct._id).lean();
          assert.equal(String(assignment.userId), String(user._id));
          assert.equal(assignment.operationKey, undefined);
          const productDef = modules.products.PRODUCT_CATALOG[id];
          const grantsReview = productDef.capabilities.includes('review_ai_suggestions');
          if (assignment.standeeId) {
            const standee = await standeeDoc(String(assignment.standeeId));
            assert.notEqual(standee.productKey, modules.two.TWO_PROFILE_STANDEE_PRODUCT_ID);
            const hasLinkedCard = id === 'BUSINESS_PROFILE_STANDEE';
            if (hasLinkedCard) {
              // Legacy linked-profile standees intentionally keep their
              // historical instance shape; assert only that they gained no
              // two-profile markers.
              // Its own QR slot list is intentionally empty; profile identity
              // lives on the linked Card.
              assert.notEqual(standee.maxProfiles, 2);
              assert.ok(Array.isArray(standee.socialQrs));
            } else {
              assert.equal(standee.maxProfiles, productDef.metadata.maxProfiles);
              assert.deepEqual([...standee.fixedProfiles ?? []], [...productDef.metadata.fixedProfiles ?? []]);
              assert.equal(standee.socialQrs.length, productDef.metadata.qrSlots);
            }
            for (const slot of standee.socialQrs) assert.equal(Object.prototype.hasOwnProperty.call(slot, 'revision'), false);
            assert.equal(Boolean(standee.cardId), hasLinkedCard);
            assert.equal(Boolean(assignment.cardId), hasLinkedCard);
            if (hasLinkedCard) created.cards.push(String(assignment.cardId));
            assert.equal(Number(standee.reviewSettingsVersion ?? 0), 0, 'legacy standee must not gain a new-product revision');
            assert.equal(standee.reviewSettingsSource === 'central', grantsReview, 'legacy review source behavior changed');
          } else if (assignment.cardId) {
            const card = await models.Card.findById(assignment.cardId).lean();
            assert.ok(card, 'card missing');
            assert.equal(card.kind, String(item.kind));
            assert.ok(String(card.cardUid).startsWith('DIGITAL-'));
            assert.equal(card.reviewSettingsVersion, undefined);
            assert.equal(card.reviewSettingsSource === 'central', grantsReview);
          } else {
            assert.fail('legacy assignment has neither card nor standee');
          }
          const owned = await modules.capability.getUserProductIds(user._id);
          assert.ok(owned.includes(id), `entitlement missing for ${id}`);
          assert.equal(await modules.capability.hasCapability(user._id, 'review_ai_suggestions'), grantsReview);
        });
      }
      await check('legacy-catalog-and-review-settings-unchanged', () => {
        const after = JSON.stringify(
          [...catalogs.entries()].map(([id, doc]) => ({
            id, slug: doc.slug, name: doc.name, kind: doc.kind, category: doc.category,
            priceMinor: doc.priceMinor, currency: doc.currency, sortOrder: doc.sortOrder, active: doc.active,
          }))
        );
        assert.equal(after, catalogSnapshot, 'catalog metadata was modified');
      });
      await check('no-central-review-settings-created-for-test-users', async () => {
        const count = await models.ReviewSettings.countDocuments({ businessId: { $in: created.users } });
        assert.equal(count, 0);
      });
      await check('legacy-products-no-idempotency-records-after-assignment', async () => {
        const count = await models.AssignmentIdempotency.countDocuments({
          key: { $regex: `^${PREFIX}-legacy-` },
        });
        assert.equal(count, 0);
      });
    }
  } catch (error) {
    report('FAIL', 'setup-or-run', assertionMessage(error));
    skip('remaining-groups', 'setup failed before all groups completed');
  } finally {
    if (modules) {
      const { models, publicReservation } = modules;
      for (const [id, info] of reservationByStandee) {
        if (!info.publicSlug || !info.ownerId) continue;
        try {
          await publicReservation.retireStandeePublicSlugReservation({
            standeeId: id, ownerId: info.ownerId, publicSlug: info.publicSlug,
          });
          cleanupNotes.retiredReservations += 1;
        } catch {
          cleanupNotes.retireFailures += 1;
        }
      }
      const remove = async (model: any, filter: any, bucket?: keyof typeof cleanupNotes.deleted) => {
        try {
          const result = await model.deleteOne(filter);
          if (bucket) cleanupNotes.deleted[bucket] += result.deletedCount ?? 0;
        } catch { /* best-effort cleanup of test-owned data only */ }
      };
      for (const key of created.operationKeys) await remove(models.AssignmentIdempotency, { key }, 'operations');
      for (const hash of created.rateKeys) await remove(models.RateCounter, { key: hash }, 'rateCounters');
      for (const id of created.userProducts) await remove(models.UserProduct, { _id: id }, 'assignments');
      for (const id of created.cards) await remove(models.Card, { _id: id }, 'cards');
      for (const id of created.standees) await remove(models.Standee, { _id: id }, 'standees');
      for (const id of created.profilesForUsers) await remove(models.Profile, { userId: id }, 'profiles');
      for (const id of created.users) await remove(models.User, { _id: id }, 'users');
      try { await mongoose.disconnect(); } catch { /* ignore */ }
    }

    const passed = results.filter((row) => row.status === 'PASS').length;
    const failed = results.filter((row) => row.status === 'FAIL').length;
    const skipped = results.filter((row) => row.status === 'SKIP').length;
    const artifact = {
      prefixLabel: PREFIX,
      generatedAt: new Date().toISOString(),
      target: target ? { host: APPROVED_HOST, port: APPROVED_PORT, db: APPROVED_DB } : null,
      counts: { passed, failed, skipped },
      checks: results.map((row) => ({
        id: row.id, status: row.status, ...(row.detail ? { detail: redact(row.detail) } : {}),
      })),
      cleanup: cleanupNotes,
      notes: [
        'No browser tests were run.',
        'Public URL reservations were retired, never deleted; permanent counters retained.',
        'HTTP mode uses token cookie + Origin and a loopback preflight only.',
      ],
    };
    const artifactPath = process.env.FOCUSED_RESULT_PATH
      ? path.resolve(process.env.FOCUSED_RESULT_PATH)
      : path.join(os.tmpdir(), `${PREFIX}-focused-result.json`);
    try {
      fs.writeFileSync(artifactPath, `${JSON.stringify(artifact, null, 2)}\n`, 'utf8');
      console.log(`ARTIFACT ${artifactPath}`);
    } catch (error) {
      console.log(`ARTIFACT_FAILED ${redact(assertionMessage(error))}`);
    }
    console.log(`RESULT: ${passed} passed, ${failed} failed, ${skipped} skipped`);
    process.exitCode = failed > 0 ? 1 : 0;
  }
}

void main();
