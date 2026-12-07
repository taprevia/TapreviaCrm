/**
 * Test-only process-death worker for TWO_PROFILE_STANDEE provisioning.
 *
 * This file is NEVER used by the application. It is spawned by
 * scripts/verify-two-profile-crash.ts with an explicitly local-only environment.
 *
 * Safety:
 *  - Writes require an approved URI (127.0.0.1:27017/taprevia_V2_atlas_copy)
 *    AND a verified live mongoose connection to that exact target.
 *  - Only the real service is exercised. Crash hooks monkey-patch model statics
 *    in THIS worker process only; they never touch application source.
 *  - All emitted lines are JSON with a `TPCRASH ` marker and contain no secrets,
 *    customer names, emails, URLs or production identifiers.
 *
 * Environment:
 *  WORKER_SCENARIO   direct checkpoint id | customer checkpoint id | recover |
 *                    replay | payload-conflict | cross-product | slow-recovery | stale
 *  CRASH_MODE        crash | recover | slow | stale |
 *                    customer-crash | customer-recover | customer-slow
 *  CRASH_OP_KEY      test-prefixed operation key
 *  CRASH_USER_ID     isolated test user id (direct flow only)
 *  CRASH_NAME        isolated test user name (prefixed)
 *  CRASH_EMAIL       isolated test email (example.test)
 *  CRASH_PASSWORD    test-only pre-hashed credential, never logged
 *  CRASH_URL_SLUG    prefixed explicit business slug (customer flow)
 *  CRASH_CATALOG_ID  real TWO_PROFILE_STANDEE catalog id (or a legacy id for
 *                    the cross-product reuse check)
 *  CRASH_ASSIGNED_BY test-only ObjectId string
 *  CRASH_PLATFORMS   JSON array of two ordered platforms
 *  CRASH_LEASE_OWNER stale owner used by the stale-mode direct update
 *  CRASH_CONFLICT    '1' reverses platforms to force a payload hash conflict
 *  CRASH_SLOW_MS     delay inserted after claim in slow mode (default 800ms)
 *
 * Exit code 0 means the worker emitted a result/stale line. For negative API
 * results (409/400) the worker still exits 0 so transport failures remain
 * distinguishable from expected service rejections. In crash mode the worker
 * is terminated by SIGKILL from inside the checkpoint hook.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import mongoose from 'mongoose';
import { formatTargetSummary, parseMongoTarget } from '@/lib/ops-script-safety';

const APPROVED_HOST = '127.0.0.1';
const APPROVED_PORT = '27017';
const APPROVED_DB = 'taprevia_V2_atlas_copy';
const APPROVED_URI = `mongodb://${APPROVED_HOST}:${APPROVED_PORT}/${APPROVED_DB}`;
const TWO_PROFILE_ID = 'TWO_PROFILE_STANDEE';
const PRODUCT_NAME = '2 Profile Standee';
const MODES = new Set([
  'crash',
  'recover',
  'slow',
  'stale',
  'customer-crash',
  'customer-recover',
  'customer-slow',
]);
const CHECKPOINTS = new Set([
  'after-stable-allocation',
  'after-claim',
  'partial-standee',
  'after-userproduct',
  'before-completion',
  'after-completion-before-response',
]);
const CUSTOMER_CHECKPOINTS = new Set([
  'customer-before-operation',
  'customer-after-operation',
  'customer-after-user-before-profile',
  'customer-after-profile-before-assignment',
  'customer-identity-allocated',
  'customer-partial-standee',
  'customer-after-userproduct',
  'customer-before-completion',
  'customer-after-completion-before-response',
  'customer-simultaneous-recovery',
]);
const DIRECT_RECOVERY_SCENARIOS = new Set([
  'recover',
  'replay',
  'payload-conflict',
  'cross-product',
  'slow-recovery',
  'stale',
]);
const ALLOWED_SCENARIOS = new Set([
  ...CHECKPOINTS,
  ...CUSTOMER_CHECKPOINTS,
  ...DIRECT_RECOVERY_SCENARIOS,
]);

type JsonLine = Record<string, unknown>;

function emit(event: string, extra: JsonLine = {}): void {
  try {
    fs.writeSync(1, `TPCRASH ${JSON.stringify({ event, ...extra })}\n`);
  } catch {
    // A killed parent must never prevent the checkpoint from firing.
  }
}

function redact(value: unknown): string {
  return String(value ?? '')
    .replace(/https?:\/\/[^\s"']+/gi, '<url>')
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '<email>')
    .replace(/\b[0-9a-f]{24}\b/gi, '<id>')
    .slice(0, 500);
}

/** Redaction for emitted errors, including the test-only credential if present. */
function safeErrorText(value: unknown): string {
  const text = redact(value instanceof Error ? value.message : String(value));
  const password = process.env.CRASH_PASSWORD ?? '';
  return password && password.length > 0 ? text.split(password).join('<redacted>') : text;
}

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
}

function sleep(ms: number): Promise<void> {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

/** Read only the two connection values from .env.local when run standalone. */
function loadLocalEnv(): void {
  const file = path.resolve(process.cwd(), '.env.local');
  if (!fs.existsSync(file)) return;
  const text = fs.readFileSync(file, 'utf8');
  for (const key of ['MONGODB_URI', 'MONGODB_DB']) {
    if (process.env[key]) continue;
    const match = text.match(new RegExp(`^${key}=(.*)$`, 'm'));
    if (!match) continue;
    const value = match[1].trim().replace(/^"|"$/g, '').replace(/^'|'$/g, '');
    if (value) process.env[key] = value;
  }
}

function assertApprovedTarget(): ReturnType<typeof parseMongoTarget> {
  const uri = process.env.MONGODB_URI ?? '';
  let parsed: URL;
  try {
    parsed = new URL(uri);
  } catch {
    throw new Error('Refusing to start: MONGODB_URI is invalid');
  }
  if (parsed.protocol !== 'mongodb:') throw new Error('Refusing to start: mongodb:// is required');
  if (parsed.username || parsed.password) {
    throw new Error('Refusing to start: credentials in URI are not allowed');
  }
  if (parsed.hostname.toLowerCase() !== APPROVED_HOST || parsed.port !== APPROVED_PORT) {
    throw new Error(`Refusing to start: expected ${APPROVED_HOST}:${APPROVED_PORT}`);
  }
  const target = parseMongoTarget(uri, process.env.MONGODB_DB);
  if (target.isRemote || target.dbName !== APPROVED_DB) {
    throw new Error(`Refusing to start: only ${APPROVED_HOST}:${APPROVED_PORT}/${APPROVED_DB} is approved`);
  }
  // Pin the effective connection to the approved target, dropping any options.
  process.env.MONGODB_URI = APPROVED_URI;
  process.env.MONGODB_DB = APPROVED_DB;
  return target;
}

function assertLiveTarget(connection: mongoose.Connection): void {
  assert.equal(String(connection.host ?? '').toLowerCase(), APPROVED_HOST, 'live host mismatch');
  assert.equal(String(connection.port ?? ''), APPROVED_PORT, 'live port mismatch');
  assert.equal(String(connection.name ?? ''), APPROVED_DB, 'live database mismatch');
  assert.equal(connection.readyState, 1, 'live connection is not connected');
}

interface HookContext {
  scenario: string;
  mode: string;
  opKey: string;
  opId: string;
  userId: string;
  catalogId: string;
  standeeId: string;
  userProductId: string;
  slowMs: number;
}

/**
 * Patch only the statics used by the real service. Every wrapper preserves the
 * original behaviour and kills this process only at the configured checkpoint.
 */
function installCrashHooks(
  ctx: HookContext,
  models: { AssignmentIdempotency: any; Standee: any; UserProduct: any }
): void {
  const killAt = (checkpoint: string): void => {
    if (ctx.mode !== 'crash' || ctx.scenario !== checkpoint) return;
    emit('crash', { checkpoint, opKey: ctx.opKey });
    process.kill(process.pid, 'SIGKILL');
  };
  const patch = (
    model: any,
    name: 'findOneAndUpdate' | 'updateOne' | 'create',
    wrapper: (original: any, args: any[]) => any
  ): void => {
    const original = model[name];
    model[name] = function patchedStatic(...args: any[]) {
      return wrapper(original, args);
    };
  };
  const toDocs = (value: any): any[] => (Array.isArray(value) ? value : [value]);

  // Checkpoints 1 (stable allocation) and 2 (claim).
  patch(models.AssignmentIdempotency, 'findOneAndUpdate', async (original: any, args: any[]) => {
    const filter = (args[0] ?? {}) as Record<string, any>;
    const update = (args[1] ?? {}) as Record<string, any>;
    const result = await original.apply(models.AssignmentIdempotency, args);
    if (
      filter.key &&
      update.$setOnInsert?.provisioning &&
      String(result?.key ?? '') === ctx.opKey
    ) {
      killAt('after-stable-allocation');
    }
    const set = update.$set ?? {};
    if (
      set.status === 'reconciling' &&
      typeof set.leaseOwner === 'string' &&
      set.leaseOwner.length > 0 &&
      (!ctx.opId || String(result?._id ?? '') === ctx.opId)
    ) {
      killAt('after-claim');
    }
    return result;
  });

  // Checkpoints 5 (before completion) and 6 (after completion, before response).
  patch(models.AssignmentIdempotency, 'updateOne', async (original: any, args: any[]) => {
    const filter = (args[0] ?? {}) as Record<string, any>;
    const update = (args[1] ?? {}) as Record<string, any>;
    if (update?.$set?.status === 'completed' && (!ctx.opId || String(filter._id ?? '') === ctx.opId)) {
      if (ctx.scenario === 'before-completion') killAt('before-completion');
      const result = await original.apply(models.AssignmentIdempotency, args);
      if (result?.modifiedCount === 1) killAt('after-completion-before-response');
      return result;
    }
    return original.apply(models.AssignmentIdempotency, args);
  });

  // Checkpoint 3 (partial standee). Slow mode inserts the post-claim delay here.
  patch(models.Standee, 'create', async (original: any, args: any[]) => {
    const docs = toDocs(args[0]);
    const relevant = docs.some(
      (doc) =>
        (Boolean(ctx.standeeId) && String(doc?._id ?? '') === ctx.standeeId) ||
        (String(doc?.userId ?? '') === ctx.userId && doc?.productKey === TWO_PROFILE_ID)
    );
    if (ctx.mode === 'slow' && relevant) await sleep(ctx.slowMs);
    const result = await original.apply(models.Standee, args);
    const created = Array.isArray(result) ? result[0] : result;
    // On the first crash attempt the stable IDs are generated inside this
    // call, so ctx.standeeId is empty. On recovery/replay attempts the stored
    // provisioning ID must match exactly.
    if (relevant && (!ctx.standeeId || String(created?._id ?? '') === ctx.standeeId)) {
      killAt('partial-standee');
    }
    return result;
  });

  // Checkpoint 4. Patches every UserProduct.create path in
  // user-product-assignment.ts (card, standee and default branches).
  patch(models.UserProduct, 'create', async (original: any, args: any[]) => {
    const docs = toDocs(args[0]);
    const relevant = docs.some(
      (doc) =>
        (Boolean(ctx.userProductId) && String(doc?._id ?? '') === ctx.userProductId) ||
        (String(doc?.userId ?? '') === ctx.userId &&
          String(doc?.catalogProductId ?? '') === ctx.catalogId)
    );
    const result = await original.apply(models.UserProduct, args);
    const created = Array.isArray(result) ? result[0] : result;
    // Same first-attempt caveat as Standee.create: the stable assignment ID is
    // created inside this call, so enforce an exact match only on retries.
    if (relevant && (!ctx.userProductId || String(created?._id ?? '') === ctx.userProductId)) {
      killAt('after-userproduct');
    }
    return result;
  });
}

function patchModel(
  model: any,
  name: 'findOneAndUpdate' | 'updateOne' | 'create',
  wrapper: (original: any, args: any[]) => any
): void {
  const original = model[name];
  model[name] = function patchedStatic(...args: any[]) {
    return wrapper(original, args);
  };
}

function toDocs(value: any): any[] {
  return Array.isArray(value) ? value : [value];
}

/**
 * Customer-creation hooks. These are installed only in customer modes, so the
 * direct-assignment hooks above remain unchanged. Kill points are on the real
 * createCustomerWithProducts path: durable upsert, User, Profile, bizSlug save,
 * Standee, UserProduct and final completion.
 */
function installCustomerHooks(
  ctx: HookContext,
  models: {
    AssignmentIdempotency: any;
    Profile: any;
    User: any;
    Standee: any;
    UserProduct: any;
  }
): void {
  const isCustomerCrashMode = (): boolean => ctx.mode === 'customer-crash';
  // The simultaneous-recovery scenario reuses the post-operation boundary.
  const activeCheckpoint =
    ctx.scenario === 'customer-simultaneous-recovery'
      ? 'customer-after-operation'
      : ctx.scenario;
  const killAt = (checkpoint: string): void => {
    if (!isCustomerCrashMode() || activeCheckpoint !== checkpoint) return;
    emit('crash', { checkpoint, opKey: ctx.opKey });
    process.kill(process.pid, 'SIGKILL');
  };
  const killBefore = (checkpoint: string): void => {
    if (!isCustomerCrashMode() || activeCheckpoint !== checkpoint) return;
    emit('crash', { checkpoint, opKey: ctx.opKey, phase: 'before' });
    process.kill(process.pid, 'SIGKILL');
    // Prevent the original write even if signal delivery is briefly deferred.
    throw new Error(`crash checkpoint reached: ${checkpoint}`);
  };
  const matchesUser = (doc: any): boolean => {
    const candidate = String(doc?.userId ?? doc?._id ?? '');
    return Boolean(ctx.userId) ? candidate === ctx.userId : candidate.length > 0;
  };

  // Boundaries 1 (before durable op upsert) and 2 (after op, before User.create).
  // Customer slow mode delays after the successful lease claim so two workers
  // contend on the same operation key.
  patchModel(models.AssignmentIdempotency, 'findOneAndUpdate', async (original: any, args: any[]) => {
    const filter = (args[0] ?? {}) as Record<string, any>;
    const update = (args[1] ?? {}) as Record<string, any>;
    const isUpsert = Boolean(filter.key) && Boolean(update.$setOnInsert?.provisioning);
    const isClaim =
      update.$set?.status === 'reconciling' &&
      typeof update.$set?.leaseOwner === 'string' &&
      update.$set.leaseOwner.length > 0;
    if (isUpsert) {
      killBefore('customer-before-operation');
    }
    const result = await original.apply(models.AssignmentIdempotency, args);
    if (isUpsert && String(result?.key ?? '') === ctx.opKey) {
      killAt('customer-after-operation');
    }
    if (
      ctx.mode === 'customer-slow' &&
      isClaim &&
      String(result?.key ?? '') === ctx.opKey
    ) {
      await sleep(ctx.slowMs);
    }
    return result;
  });

  // Boundaries 3 (before Profile.create) and 4 (after Profile.create).
  patchModel(models.Profile, 'create', async (original: any, args: any[]) => {
    const relevant = toDocs(args[0]).some(matchesUser);
    if (relevant) killBefore('customer-after-user-before-profile');
    const result = await original.apply(models.Profile, args);
    const created = Array.isArray(result) ? result[0] : result;
    if (relevant && (!ctx.userId || String(created?._id ?? '') === ctx.userId)) {
      killAt('customer-after-profile-before-assignment');
    }
    return result;
  });

  // Boundary 5: permanent company identity allocation. User.create does not
  // carry bizSlug; only ensureUserBizSlug marks it modified before save.
  const originalSave = models.User.prototype.save;
  models.User.prototype.save = async function patchedInstanceSave(...args: any[]) {
    const modifiedBizSlug =
      typeof this.isModified === 'function' && this.isModified('bizSlug');
    const result = await originalSave.apply(this, args);
    if (
      modifiedBizSlug &&
      Boolean(this.bizSlug) &&
      (!ctx.userId || String(this._id ?? '') === ctx.userId)
    ) {
      killAt('customer-identity-allocated');
    }
    return result;
  };

  // Boundary 6: standee exists, assignment does not, public URL not allocated.
  patchModel(models.Standee, 'create', async (original: any, args: any[]) => {
    const relevant = toDocs(args[0]).some(
      (doc) =>
        (Boolean(ctx.standeeId) && String(doc?._id ?? '') === ctx.standeeId) ||
        (matchesUser(doc) && doc?.productKey === TWO_PROFILE_ID)
    );
    const result = await original.apply(models.Standee, args);
    const created = Array.isArray(result) ? result[0] : result;
    if (
      relevant &&
      (!ctx.standeeId || String(created?._id ?? '') === ctx.standeeId)
    ) {
      killAt('customer-partial-standee');
    }
    return result;
  });

  // Boundary 7: assignment exists, completion and public URL metadata do not.
  patchModel(models.UserProduct, 'create', async (original: any, args: any[]) => {
    const relevant = toDocs(args[0]).some(
      (doc) =>
        (Boolean(ctx.userProductId) && String(doc?._id ?? '') === ctx.userProductId) ||
        (matchesUser(doc) && String(doc?.catalogProductId ?? '') === ctx.catalogId)
    );
    const result = await original.apply(models.UserProduct, args);
    const created = Array.isArray(result) ? result[0] : result;
    if (
      relevant &&
      (!ctx.userProductId || String(created?._id ?? '') === ctx.userProductId)
    ) {
      killAt('customer-after-userproduct');
    }
    return result;
  });

  // Boundaries 8 (before final completion) and 9 (after completion, before
  // response). Metadata-only updates and heartbeats never match this filter.
  patchModel(models.AssignmentIdempotency, 'updateOne', async (original: any, args: any[]) => {
    const filter = (args[0] ?? {}) as Record<string, any>;
    const update = (args[1] ?? {}) as Record<string, any>;
    const isCompletion =
      update?.$set?.status === 'completed' &&
      (!ctx.opId || String(filter._id ?? '') === ctx.opId);
    if (isCompletion) killBefore('customer-before-completion');
    const result = await original.apply(models.AssignmentIdempotency, args);
    if (isCompletion && Number(result?.modifiedCount ?? 0) === 1) {
      killAt('customer-after-completion-before-response');
    }
    return result;
  });
}

/** Stale mode: a direct, guarded completion attempt using a captured old owner. */
async function runStale(AssignmentIdempotency: any, opKey: string, staleOwner: string): Promise<void> {
  const op = (await AssignmentIdempotency.findOne({ key: opKey }).lean()) as { _id?: unknown } | null;
  if (!op) throw new Error('Stale check: operation record not found');
  const update = await AssignmentIdempotency.updateOne(
    { _id: op._id, key: opKey, status: 'reconciling', leaseOwner: staleOwner },
    {
      $set: {
        status: 'completed',
        leaseOwner: staleOwner,
        leaseExpiresAt: null,
        completedAt: new Date(),
        'result.standeeId': `${opKey}-stale`,
        'result.userProductId': `${opKey}-stale`,
        'result.publicSlug': `${opKey}/stale`,
      },
    }
  );
  emit('stale', { opKey, modifiedCount: Number(update?.modifiedCount ?? 0) });
}

async function main(): Promise<void> {
  const scenario = process.env.WORKER_SCENARIO ?? '';
  const mode = process.env.CRASH_MODE ?? '';
  const customerFlow = mode.startsWith('customer-') || scenario.startsWith('customer-');
  if (!MODES.has(mode)) {
    throw new Error('CRASH_MODE must be crash|recover|slow|stale|customer-crash|customer-recover|customer-slow');
  }
  if (!ALLOWED_SCENARIOS.has(scenario)) throw new Error('WORKER_SCENARIO is not allowed');
  if (customerFlow && !CUSTOMER_CHECKPOINTS.has(scenario)) {
    throw new Error('customer scenarios must name a customer checkpoint');
  }
  if (mode === 'crash' && !CHECKPOINTS.has(scenario)) {
    throw new Error('WORKER_SCENARIO must name a direct crash checkpoint in crash mode');
  }
  if (mode === 'customer-crash' && !CUSTOMER_CHECKPOINTS.has(scenario)) {
    throw new Error('WORKER_SCENARIO must name a customer checkpoint in customer-crash mode');
  }
  if (customerFlow && mode === 'crash') throw new Error('customer flow requires a customer mode');
  if (!customerFlow && mode.startsWith('customer-')) {
    throw new Error('customer modes require a customer checkpoint');
  }

  loadLocalEnv();
  Object.assign(process.env, { NODE_ENV: 'test' });
  const target = assertApprovedTarget();
  emit('target', { scenario, mode, summary: formatTargetSummary(target) });

  const db = await import('@/lib/db');
  const conn = await db.connectDB();
  assertLiveTarget(conn.connection);
  emit('connected', { host: APPROVED_HOST, port: APPROVED_PORT, db: APPROVED_DB });

  const [
    idempotencyModule,
    standeeModule,
    userProductModule,
    userModule,
    profileModule,
    catalogModule,
    twoModule,
    assignmentModule,
    customerModule,
  ] = await Promise.all([
    import('@/models/AssignmentIdempotency'),
    import('@/models/Standee'),
    import('@/models/UserProduct'),
    import('@/models/User'),
    import('@/models/Profile'),
    import('@/models/CatalogProduct'),
    import('@/lib/services/two-profile-standee'),
    import('@/lib/services/assignment-idempotency'),
    import('@/lib/services/customer-creation'),
  ]);

  const AssignmentIdempotency = idempotencyModule.default;
  const Standee = standeeModule.default;
  const UserProduct = userProductModule.default;
  const User = userModule.default;
  const Profile = profileModule.default;
  const CatalogProduct = catalogModule.default;

  const opKey = requireEnv('CRASH_OP_KEY').trim();
  if (!assignmentModule.isTwoProfileOperationKey(opKey)) throw new Error('CRASH_OP_KEY is invalid');

  if (mode === 'stale') {
    await runStale(AssignmentIdempotency, opKey, requireEnv('CRASH_LEASE_OWNER'));
    await mongoose.disconnect();
    return;
  }

  const catalogId = requireEnv('CRASH_CATALOG_ID');
  const name = requireEnv('CRASH_NAME');
  const email = requireEnv('CRASH_EMAIL');
  const assignedBy = requireEnv('CRASH_ASSIGNED_BY');
  if (!mongoose.isValidObjectId(catalogId)) throw new Error('CRASH_CATALOG_ID must be an ObjectId');

  let rawPlatforms: string[];
  try {
    rawPlatforms = JSON.parse(requireEnv('CRASH_PLATFORMS')) as string[];
  } catch {
    throw new Error('CRASH_PLATFORMS must be a JSON array');
  }
  const parsedPlatforms = twoModule.parseTwoProfilePlatforms(rawPlatforms);
  if (!parsedPlatforms.ok) throw new Error('CRASH_PLATFORMS is invalid');
  const selected: Array<(typeof parsedPlatforms.platforms)[number]> = [...parsedPlatforms.platforms];
  const effectivePlatforms =
    process.env.CRASH_CONFLICT === '1' ? [...selected].reverse() : selected;

  const confirmation = {
    customerName: name,
    customerEmail: email,
    productName: PRODUCT_NAME,
    platforms: effectivePlatforms,
    acknowledged: true as const,
  };
  const slowMsRaw = Number(process.env.CRASH_SLOW_MS ?? '800');
  const slowMs = Number.isFinite(slowMsRaw) && slowMsRaw > 0 ? slowMsRaw : 800;
  const op = (await AssignmentIdempotency.findOne({ key: opKey }).lean()) as any | null;
  const provisioning = op?.provisioning ?? {};
  const hookCtx: HookContext = {
    scenario,
    mode,
    opKey,
    opId: op ? String(op._id) : '',
    userId: customerFlow ? String(op?.userId ?? '') : requireEnv('CRASH_USER_ID'),
    catalogId,
    standeeId: String(provisioning.standeeId ?? ''),
    userProductId: String(provisioning.userProductId ?? ''),
    slowMs,
  };

  let result: any;
  if (customerFlow) {
    if (mode === 'customer-crash' || mode === 'customer-slow') {
      installCustomerHooks(hookCtx, {
        AssignmentIdempotency,
        Profile,
        User,
        Standee,
        UserProduct,
      });
    }
    result = await customerModule.createCustomerWithProducts({
      name,
      email,
      password: requireEnv('CRASH_PASSWORD'),
      ...(process.env.CRASH_URL_SLUG?.trim()
        ? { urlSlug: process.env.CRASH_URL_SLUG.trim() }
        : {}),
      products: [
        {
          catalogProductId: catalogId,
          quantity: 1,
          platforms: effectivePlatforms,
          notes: `${opKey} process-death verification`,
          operationKey: opKey,
          confirmation,
        },
      ],
      assignedBy,
    });
  } else {
    const userId = hookCtx.userId;
    const [user, catalogItem] = await Promise.all([
      User.findById(userId),
      CatalogProduct.findById(catalogId),
    ]);
    if (!user || !catalogItem) throw new Error('Test user or catalog item not found');
    if (mode === 'crash' || mode === 'slow') {
      installCrashHooks(hookCtx, { AssignmentIdempotency, Standee, UserProduct });
    }
    result = await assignmentModule.assignTwoProfileStandee({
      user,
      catalogItem,
      quantity: 1,
      notes: `${opKey} process-death verification`,
      assignedBy,
      operationKey: opKey,
      confirmation,
      platforms: effectivePlatforms,
      customerNameForBinding: name,
      customerEmailForBinding: email,
    });
  }

  const data = result.ok ? (result.data as Record<string, any>) : null;
  const products = Array.isArray(data?.products) ? data.products : [];
  const assignedProduct: Record<string, any> =
    (products.find((entry: any) => Boolean(entry?.standee)) as Record<string, any> | undefined) ??
    (products[0] as Record<string, any> | undefined) ??
    {};
  const resultUserId = String(data?.user?._id ?? hookCtx.userId ?? '');
  const profileRow = resultUserId
    ? await Profile.findOne({ userId: resultUserId }).select('_id').lean<{ _id?: unknown } | null>()
    : null;
  emit('result', {
    opKey,
    scenario,
    ok: result.ok,
    status: result.status,
    userId: resultUserId,
    profileId: String(profileRow?._id ?? resultUserId),
    ...(result.ok
      ? {
          replayed: Boolean(data?.replayed ?? assignedProduct.replayed ?? false),
          standeeId: String(assignedProduct.standee?._id ?? data?.standee?._id ?? ''),
          userProductId: String(assignedProduct.userProduct?._id ?? data?.userProduct?._id ?? ''),
          publicSlug: String(
            assignedProduct.standee?.publicSlug ?? data?.standee?.publicSlug ?? ''
          ),
        }
      : { error: safeErrorText(result.error) }),
  });
  process.exitCode = 0;
  await mongoose.disconnect();
}

void main().catch(async (error: unknown) => {
  emit('worker-error', {
    message: safeErrorText(error),
  });
  try {
    await mongoose.disconnect();
  } catch {
    // ignore disconnect failures on an aborted worker
  }
  process.exitCode = 1;
});
