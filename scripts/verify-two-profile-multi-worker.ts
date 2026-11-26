/**
 * Test-only multi-instance worker for TWO_PROFILE_STANDEE verification.
 *
 * Spawned by scripts/verify-two-profile-multi-instance.ts with a local-only
 * environment. No application source is modified. Every mode verifies the
 * approved MongoDB target before doing any work.
 *
 * Modes:
 *  claim       concurrent same-key assignment through the real service
 *  config      HTTP PATCH to /api/my/products/[id]/config
 *  http-assign HTTP POST to /api/admin/users/[id]/products
 *  legacy      real legacy assignUserProduct path
 *  entitlement independent-process capability check
 *
 * Emitted JSON lines use the `MI ` prefix and contain no secrets or customer
 * data beyond sanitized test identifiers supplied by the orchestrator.
 */

import fs from 'node:fs';
import path from 'node:path';
import mongoose from 'mongoose';
import { formatTargetSummary, parseMongoTarget } from '@/lib/ops-script-safety';

const APPROVED_HOST = '127.0.0.1';
const APPROVED_PORT = '27017';
const APPROVED_DB = 'taprevia_V2_atlas_copy';
const APPROVED_URI = `mongodb://${APPROVED_HOST}:${APPROVED_PORT}/${APPROVED_DB}`;
const TWO_PROFILE_ID = 'TWO_PROFILE_STANDEE';
const TWO_PROFILE_SLUG = 'two-profile-standee';

function emit(event: string, extra: Record<string, unknown> = {}): void {
  try {
    fs.writeSync(1, `MI ${JSON.stringify({ event, ...extra })}\n`);
  } catch {
    // Never let a killed/piped parent affect the test path.
  }
}

function redact(value: unknown): string {
  return String(value ?? '')
    .replace(/https?:\/\/[^\s"']+/gi, '<url>')
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '<email>')
    .slice(0, 500);
}

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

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
    throw new Error('MONGODB_URI is invalid');
  }
  if (parsed.protocol !== 'mongodb:') throw new Error('mongodb:// is required');
  if (parsed.username || parsed.password) throw new Error('credentials in URI are not allowed');
  if (parsed.hostname.toLowerCase() !== APPROVED_HOST || parsed.port !== APPROVED_PORT) {
    throw new Error(`expected ${APPROVED_HOST}:${APPROVED_PORT}`);
  }
  const target = parseMongoTarget(uri, process.env.MONGODB_DB);
  if (target.isRemote || target.dbName !== APPROVED_DB) {
    throw new Error(`only ${APPROVED_HOST}:${APPROVED_PORT}/${APPROVED_DB} is approved`);
  }
  process.env.MONGODB_URI = APPROVED_URI;
  process.env.MONGODB_DB = APPROVED_DB;
  return target;
}

function assertLiveTarget(connection: mongoose.Connection): void {
  if (
    String(connection.host ?? '').toLowerCase() !== APPROVED_HOST ||
    String(connection.port ?? '') !== APPROVED_PORT ||
    String(connection.name ?? '') !== APPROVED_DB ||
    connection.readyState !== 1
  ) {
    throw new Error('live MongoDB target is not the approved local database');
  }
}

function loopbackBase(): URL {
  const base = new URL(requireEnv('TEST_BASE'));
  if (!['http:', 'https:'].includes(base.protocol)) throw new Error('TEST_BASE must be http(s)');
  if (!['127.0.0.1', 'localhost'].includes(base.hostname)) {
    throw new Error('TEST_BASE must be loopback');
  }
  return base;
}

function sameOrigin(base: URL): string {
  // Next resolves request.nextUrl.origin from Host; the dev server normalizes
  // 127.0.0.1 to localhost, so send the matching Origin for same-origin writes.
  return `http://localhost:${base.port || '80'}`;
}

async function httpJson(
  base: URL,
  method: string,
  pathname: string,
  token: string,
  body?: unknown
): Promise<{ status: number; data: any }> {
  const response = await fetch(`${base.origin}${pathname}`, {
    method,
    headers: {
      cookie: `token=${token}`,
      origin: sameOrigin(base),
      'content-type': 'application/json',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: 'manual',
  });
  let data: any = null;
  try {
    data = await response.json();
  } catch {
    // non-JSON response
  }
  return { status: response.status, data };
}

async function runClaim(dbModule: any): Promise<void> {
  const heartbeatMsRaw = Number(process.env.MULTI_HEARTBEAT_MS ?? '0');
  const heartbeatMs = Number.isFinite(heartbeatMsRaw) && heartbeatMsRaw > 0 ? heartbeatMsRaw : 0;
  if (heartbeatMs > 0) {
    const originalSetInterval = globalThis.setInterval;
    (globalThis as any).setInterval = (
      fn: (...args: any[]) => void,
      ms?: number,
      ...args: any[]
    ): NodeJS.Timeout => {
      const interval = typeof ms === 'number' && ms >= 1000 ? heartbeatMs : Number(ms ?? 0);
      return originalSetInterval(fn, interval, ...args);
    };
  }

  const [assignment, StandeeModule, AssignmentIdempotencyModule, UserModule, CatalogModule] =
    await Promise.all([
      import('@/lib/services/assignment-idempotency'),
      import('@/models/Standee'),
      import('@/models/AssignmentIdempotency'),
      import('@/models/User'),
      import('@/models/CatalogProduct'),
    ]);

  const Standee = StandeeModule.default;
  const AssignmentIdempotency = AssignmentIdempotencyModule.default;
  const User = UserModule.default;
  const CatalogProduct = CatalogModule.default;

  const userId = requireEnv('MULTI_USER_ID');
  const catalogId = requireEnv('MULTI_CATALOG_ID');
  const opKey = requireEnv('MULTI_OP_KEY');
  const name = requireEnv('MULTI_NAME');
  const email = requireEnv('MULTI_EMAIL');
  const assignedBy = requireEnv('MULTI_ASSIGNED_BY');
  const platforms = JSON.parse(requireEnv('MULTI_PLATFORMS')) as string[];
  const delayMsRaw = Number(process.env.MULTI_DELAY_MS ?? '0');
  const delayMs = Number.isFinite(delayMsRaw) && delayMsRaw > 0 ? delayMsRaw : 0;

  let heartbeats = 0;
  const originalUpdateOne = AssignmentIdempotency.updateOne;
  AssignmentIdempotency.updateOne = function patchedUpdateOne(...args: any[]): any {
    const update = (args[1] ?? {}) as Record<string, any>;
    if (update?.$set?.leaseExpiresAt && !update?.$set?.status) heartbeats += 1;
    return (originalUpdateOne as any).call(AssignmentIdempotency, ...args);
  };

  const originalCreate = Standee.create;
  Standee.create = function patchedCreate(...args: any[]): any {
    const docs = Array.isArray(args[0]) ? args[0] : [args[0]];
    const relevant = docs.some(
      (doc: any) =>
        String(doc?.userId ?? '') === userId && doc?.productKey === TWO_PROFILE_ID
    );
    if (!relevant || delayMs <= 0) return originalCreate.apply(Standee, args);
    emit('holding', { opKey, delayMs });
    return (async () => {
      await sleep(delayMs);
      return originalCreate.apply(Standee, args);
    })();
  };

  const [user, catalogItem] = await Promise.all([
    User.findById(userId),
    CatalogProduct.findById(catalogId),
  ]);
  if (!user || !catalogItem) throw new Error('test user or catalog item missing');

  const result = await assignment.assignTwoProfileStandee({
    user,
    catalogItem,
    quantity: 1,
    notes: `${opKey} multi-instance verification`,
    assignedBy,
    operationKey: opKey,
    confirmation: {
      customerName: name,
      customerEmail: email,
      productName: '2 Profile Standee',
      platforms: [...platforms] as any,
      acknowledged: true as const,
    },
    platforms: [...platforms] as any,
    customerNameForBinding: name,
    customerEmailForBinding: email,
  });
  const data = result.ok ? (result.data as Record<string, any>) : null;
  emit('result', {
    opKey,
    ok: result.ok,
    status: result.status,
    replayed: Boolean(data?.replayed),
    standeeId: String(data?.standee?._id ?? ''),
    userProductId: String(data?.userProduct?._id ?? ''),
    publicSlug: String(data?.standee?.publicSlug ?? ''),
    heartbeats,
    error: result.ok ? undefined : redact(result.error),
  });
  await mongoose.disconnect();
}

async function runConfig(dbModule: any): Promise<void> {
  const base = loopbackBase();
  const token = requireEnv('MULTI_TOKEN');
  const assignmentId = requireEnv('MULTI_ASSIGNMENT_ID');
  const body = JSON.parse(requireEnv('MULTI_BODY')) as Record<string, unknown>;
  const response = await httpJson(base, 'PATCH', `/api/my/products/${assignmentId}/config`, token, body);
  emit('result', {
    status: response.status,
    settingsRevision: Number(response.data?.standee?.settingsRevision ?? 0),
    slotRevision: response.data?.standee?.socialQrs?.[0]?.revision ?? null,
    error: response.status >= 400 ? redact(response.data?.error ?? '') : undefined,
  });
  await mongoose.disconnect();
}

async function runHttpAssign(dbModule: any): Promise<void> {
  const base = loopbackBase();
  const token = requireEnv('MULTI_TOKEN');
  const userId = requireEnv('MULTI_USER_ID');
  const catalogId = requireEnv('MULTI_CATALOG_ID');
  const opKey = requireEnv('MULTI_OP_KEY');
  const name = requireEnv('MULTI_NAME');
  const email = requireEnv('MULTI_EMAIL');
  const platforms = JSON.parse(requireEnv('MULTI_PLATFORMS')) as string[];
  const response = await httpJson(base, 'POST', `/api/admin/users/${userId}/products`, token, {
    catalogProductId: catalogId,
    quantity: 1,
    operationKey: opKey,
    platforms,
    confirmation: {
      customerName: name,
      customerEmail: email,
      productName: '2 Profile Standee',
      platforms: [...platforms],
      acknowledged: true,
    },
  });
  emit('result', {
    opKey,
    status: response.status,
    standeeId: String(response.data?.standee?._id ?? ''),
    userProductId: String(response.data?.userProduct?._id ?? ''),
    publicSlug: String(response.data?.standee?.publicSlug ?? ''),
    error: response.status >= 400 ? redact(response.data?.error ?? '') : undefined,
  });
  await mongoose.disconnect();
}

async function runLegacy(dbModule: any): Promise<void> {
  const [assignment, UserModule, CatalogModule] = await Promise.all([
    import('@/lib/services/user-product-assignment'),
    import('@/models/User'),
    import('@/models/CatalogProduct'),
  ]);
  const userId = requireEnv('MULTI_USER_ID');
  const catalogId = requireEnv('MULTI_CATALOG_ID');
  const assignedBy = requireEnv('MULTI_ASSIGNED_BY');
  const [user, catalogItem] = await Promise.all([
    UserModule.default.findById(userId),
    CatalogModule.default.findById(catalogId),
  ]);
  if (!user || !catalogItem) throw new Error('test user or catalog item missing');
  const result = await assignment.assignUserProduct({
    user,
    catalogItem,
    quantity: 1,
    assignedBy,
  });
  const data = result.ok ? (result.data as Record<string, any>) : null;
  const standee = data?.standee ?? null;
  emit('result', {
    ok: result.ok,
    status: result.status,
    userProductId: String(data?.userProduct?._id ?? ''),
    standeeId: String(standee?._id ?? ''),
    productKey: String(standee?.productKey ?? ''),
    hasRevision: standee ? Object.prototype.hasOwnProperty.call(standee, 'revision') : false,
    error: result.ok ? undefined : redact(result.error),
  });
  await mongoose.disconnect();
}

async function runEntitlement(dbModule: any): Promise<void> {
  const capability = await import('@/lib/services/capability-access');
  const googleUserId = requireEnv('MULTI_GOOGLE_USER_ID');
  const nonGoogleUserId = requireEnv('MULTI_NONGOOGLE_USER_ID');
  const [googleReview, nonGoogleReview, googleStandee, nonGoogleStandee] = await Promise.all([
    capability.hasCapability(googleUserId, 'review_ai_suggestions'),
    capability.hasCapability(nonGoogleUserId, 'review_ai_suggestions'),
    capability.hasCapability(googleUserId, 'standee'),
    capability.hasCapability(nonGoogleUserId, 'standee'),
  ]);
  emit('result', {
    googleReview,
    nonGoogleReview,
    googleStandee,
    nonGoogleStandee,
  });
  await mongoose.disconnect();
}

async function main(): Promise<void> {
  loadLocalEnv();
  Object.assign(process.env, { NODE_ENV: 'test' });
  const target = assertApprovedTarget();
  const mode = requireEnv('MULTI_MODE');
  emit('target', { mode, summary: formatTargetSummary(target) });

  const dbModule = await import('@/lib/db');
  const connection = await dbModule.connectDB();
  assertLiveTarget(connection.connection);
  emit('connected', { host: APPROVED_HOST, port: APPROVED_PORT, db: APPROVED_DB });

  switch (mode) {
    case 'claim':
      await runClaim(dbModule);
      break;
    case 'config':
      await runConfig(dbModule);
      break;
    case 'http-assign':
      await runHttpAssign(dbModule);
      break;
    case 'legacy':
      await runLegacy(dbModule);
      break;
    case 'entitlement':
      await runEntitlement(dbModule);
      break;
    default:
      throw new Error(`unknown MULTI_MODE ${mode}`);
  }
}

void main().catch(async (error: unknown) => {
  emit('worker-error', { message: redact(error instanceof Error ? error.message : String(error)) });
  try {
    await mongoose.disconnect();
  } catch {
    // ignore
  }
  process.exitCode = 1;
});
