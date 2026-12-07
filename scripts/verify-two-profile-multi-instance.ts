/**
 * Test-only multi-instance verification for TWO_PROFILE_STANDEE.
 *
 * Separate Node processes exercise the real services and the loopback HTTP
 * API concurrently. No application source is changed.
 *
 * Coverage: same-key claims with live lease heartbeat, unique indexes,
 * concurrent destination writes, cross-customer ownership isolation,
 * assignment-specific entitlement, MongoDB-backed rate limiting and unchanged
 * legacy assignment behavior.
 *
 * Safety:
 *  - URI host/port/database and the live mongoose connection are verified as
 *    127.0.0.1:27017/taprevia_V2_atlas_copy before any write.
 *  - All string identities use a runtime `multiinst-*` prefix and @example.test
 *    emails/URLs. No production identifiers, credentials or customer data.
 *  - Child workers receive a local-only environment.
 *  - Cleanup deletes only tracked test records; public URL reservations are
 *    retired, never deleted, and permanent counters are left alone.
 *
 * Run with tsx. Set TEST_BASE to a loopback Next server. MULTI_RESULT_PATH
 * selects the sanitized JSON artifact.
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import mongoose from 'mongoose';
import { formatTargetSummary, parseMongoTarget } from '@/lib/ops-script-safety';

const PREFIX = `multiinst-${randomBytes(5).toString('hex')}-${Date.now()}`;
const APPROVED_HOST = '127.0.0.1';
const APPROVED_PORT = '27017';
const APPROVED_DB = 'taprevia_V2_atlas_copy';
const APPROVED_URI = `mongodb://${APPROVED_HOST}:${APPROVED_PORT}/${APPROVED_DB}`;
const WORKER_SCRIPT = path.join(process.cwd(), 'scripts/verify-two-profile-multi-worker.ts');
const TSX_CLI = path.join(process.cwd(), 'node_modules/tsx/dist/cli.mjs');
const WORKER_TIMEOUT_MS = 30_000;
const ASSIGNED_BY = new mongoose.Types.ObjectId().toString();
const TWO_PLATFORMS = ['facebook', 'google_review'] as const;
const SCENARIOS = [
  'target-preflight',
  'unique-indexes',
  'same-key-claims-heartbeat',
  'concurrent-destination-writes',
  'cross-customer-ownership-isolation',
  'assignment-specific-entitlement',
  'multi-process-rate-limit',
  'legacy-assignment-behavior',
] as const;

interface WorkerRun {
  code: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  lines: Array<Record<string, any>>;
  stdout: string;
  stderr: string;
  spawnError?: string;
}
interface Models {
  User: any;
  CatalogProduct: any;
  Standee: any;
  UserProduct: any;
  Profile: any;
  Card: any;
  AssignmentIdempotency: any;
  RateCounter: any;
  PublicUrlReservation: any;
}
interface ResultRow {
  scenario: string;
  status: 'PASS' | 'FAIL';
  detail?: string;
}

const results: ResultRow[] = [];
const tracked = {
  users: new Set<string>(),
  profiles: new Set<string>(),
  standees: new Set<string>(),
  userProducts: new Set<string>(),
  cards: new Set<string>(),
  operationKeys: new Set<string>(),
  rateKeys: new Set<string>(),
  reservations: new Map<string, { ownerId: string; publicSlug: string }>(),
};
const cleanupNotes = {
  retiredReservations: 0,
  retireFailures: 0,
  deleted: {
    users: 0,
    profiles: 0,
    standees: 0,
    cards: 0,
    userProducts: 0,
    operations: 0,
    rateCounters: 0,
  },
  retained: ['public_url_reservations (retired, never deleted)', 'permanent bizslug/number counters'],
};

let models!: Models;
let authModule: any;
let twoModule: any;
let assignmentModule: any;
let publicReservation: any;
let dbModule: any;
let twoCatalogId = '';
let legacyCatalogId = '';
let httpBase: URL | null = null;
let httpReason = 'TEST_BASE not supplied';

function redact(value: unknown): string {
  return String(value ?? '')
    .replace(/https?:\/\/[^\s"']+/gi, '<url>')
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '<email>')
    .slice(0, 700);
}

function report(scenario: string, status: ResultRow['status'], detail?: unknown): void {
  const row: ResultRow = { scenario, status };
  if (detail !== undefined && detail !== null && String(detail) !== '') row.detail = redact(detail);
  results.push(row);
  console.log(`${status} ${scenario}${row.detail ? ` — ${row.detail}` : ''}`);
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function opKey(label: string): string {
  return `${PREFIX}-${label.replace(/[^A-Za-z0-9_-]/g, '-')}`;
}

function emailFor(label: string): string {
  return `${PREFIX}-${label.replace(/[^A-Za-z0-9_-]/g, '-')}@example.test`;
}

function nameFor(label: string): string {
  return `${PREFIX}-${label.replace(/[^A-Za-z0-9_-]/g, '-')}`;
}

function urlFor(label: string): string {
  return `https://example.test/${PREFIX}/${label.replace(/[^A-Za-z0-9_-]/g, '-')}`;
}

function googleUrlFor(label: string): string {
  return `https://g.page/${PREFIX}-${label.replace(/[^A-Za-z0-9_-]/g, '-')}?review`;
}

function hashRateKey(raw: string): string {
  return createHash('sha256').update(raw).digest('hex');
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
  assert.equal(String(connection.host ?? '').toLowerCase(), APPROVED_HOST);
  assert.equal(String(connection.port ?? ''), APPROVED_PORT);
  assert.equal(String(connection.name ?? ''), APPROVED_DB);
  assert.equal(connection.readyState, 1);
}

function childEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    HOME: process.env.HOME ?? '',
    TMPDIR: process.env.TMPDIR ?? os.tmpdir(),
    NODE_ENV: 'test',
    MONGODB_URI: APPROVED_URI,
    MONGODB_DB: APPROVED_DB,
    ...extra,
  };
}

function spawnWorker(extra: Record<string, string>): Promise<WorkerRun> {
  return new Promise<WorkerRun>((resolve) => {
    const child = spawn(process.execPath, [TSX_CLI, WORKER_SCRIPT], {
      cwd: process.cwd(),
      env: childEnv(extra),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    const finish = (partial: Partial<WorkerRun>): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const lines = stdout
        .split(/\r?\n/)
        .filter((line) => line.startsWith('MI '))
        .map((line) => {
          try {
            return JSON.parse(line.slice(3)) as Record<string, any>;
          } catch {
            return null;
          }
        })
        .filter((line): line is Record<string, any> => Boolean(line));
      resolve({ code: null, signal: null, timedOut, lines, stdout, stderr, ...partial });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill('SIGKILL');
      } catch {
        // already gone
      }
    }, WORKER_TIMEOUT_MS);
    child.stdout?.on('data', (chunk: Buffer | string) => {
      stdout += String(chunk);
    });
    child.stderr?.on('data', (chunk: Buffer | string) => {
      stderr += String(chunk);
    });
    child.on('error', (error: Error) => finish({ spawnError: error.message }));
    child.on('close', (code, signal) => finish({ code, signal }));
  });
}

function expectResult(run: WorkerRun, label: string): Record<string, any> {
  assert.equal(run.timedOut, false, `${label}: timed out`);
  assert.equal(run.spawnError, undefined, `${label}: spawn failed ${run.spawnError ?? ''}`);
  const error = run.lines.find((line) => line.event === 'worker-error');
  assert.equal(error, undefined, `${label}: worker-error ${redact(error?.message ?? '')}`);
  assert.equal(run.code, 0, `${label}: exit=${run.code} signal=${run.signal} stderr=${redact(run.stderr)}`);
  const result = run.lines.find((line) => line.event === 'result');
  assert.ok(result, `${label}: no result line stdout=${redact(run.stdout)}`);
  return result;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function loadModules(): Promise<void> {
  const [
    db,
    auth,
    two,
    assignment,
    reservations,
    User,
    CatalogProduct,
    Standee,
    UserProduct,
    Profile,
    Card,
    AssignmentIdempotency,
    RateCounter,
    PublicUrlReservation,
  ] = await Promise.all([
    import('@/lib/db'),
    import('@/lib/auth'),
    import('@/lib/services/two-profile-standee'),
    import('@/lib/services/assignment-idempotency'),
    import('@/lib/services/public-url-reservation'),
    import('@/models/User'),
    import('@/models/CatalogProduct'),
    import('@/models/Standee'),
    import('@/models/UserProduct'),
    import('@/models/Profile'),
    import('@/models/Card'),
    import('@/models/AssignmentIdempotency'),
    import('@/models/RateCounter'),
    import('@/models/PublicUrlReservation'),
  ]);
  dbModule = db;
  authModule = auth;
  twoModule = two;
  assignmentModule = assignment;
  publicReservation = reservations;
  models = {
    User: User.default,
    CatalogProduct: CatalogProduct.default,
    Standee: Standee.default,
    UserProduct: UserProduct.default,
    Profile: Profile.default,
    Card: Card.default,
    AssignmentIdempotency: AssignmentIdempotency.default,
    RateCounter: RateCounter.default,
    PublicUrlReservation: PublicUrlReservation.default,
  };
}

async function createUser(label: string, role: 'customer' | 'admin' = 'customer'): Promise<any> {
  const user = await models.User.create({
    name: nameFor(label),
    email: emailFor(label),
    passwordHash: `test-only-${randomBytes(6).toString('hex')}`,
    role,
    status: 'active',
  });
  tracked.users.add(String(user._id));
  tracked.profiles.add(String(user._id));
  return user;
}

function trackStandee(doc: any): void {
  if (!doc) return;
  tracked.standees.add(String(doc._id));
  if (doc.userId) tracked.profiles.add(String(doc.userId));
  if (doc.cardId) tracked.cards.add(String(doc.cardId));
  if (doc.publicSlug && doc.userId) {
    tracked.reservations.set(String(doc._id), {
      ownerId: String(doc.userId),
      publicSlug: String(doc.publicSlug),
    });
  }
}

function trackUserProduct(doc: any): void {
  if (!doc) return;
  tracked.userProducts.add(String(doc._id));
  if (doc.userId) tracked.profiles.add(String(doc.userId));
  if (doc.standeeId) tracked.standees.add(String(doc.standeeId));
  if (doc.cardId) tracked.cards.add(String(doc.cardId));
}

function trackOperation(key: string): void {
  tracked.operationKeys.add(key);
}

async function readStandee(id: unknown): Promise<any> {
  if (!id) return null;
  const standee = await models.Standee.findById(id).lean();
  trackStandee(standee);
  return standee;
}

async function assignTwoLocal(
  label: string,
  platforms: readonly string[],
  user?: any
): Promise<{ user: any; key: string; standeeId: string; userProductId: string }> {
  const owner = user ?? (await createUser(label));
  const key = opKey(label);
  trackOperation(key);
  const catalogItem = await models.CatalogProduct.findById(twoCatalogId);
  const result = await assignmentModule.assignTwoProfileStandee({
    user: owner,
    catalogItem,
    quantity: 1,
    notes: `${PREFIX} ${label}`,
    assignedBy: ASSIGNED_BY,
    operationKey: key,
    confirmation: {
      customerName: String(owner.name),
      customerEmail: String(owner.email),
      productName: '2 Profile Standee',
      platforms: [...platforms],
      acknowledged: true as const,
    },
    platforms: [...platforms],
    customerNameForBinding: String(owner.name),
    customerEmailForBinding: String(owner.email),
  });
  assert.equal(result.ok, true, result.ok ? '' : result.error);
  const data = result.data as Record<string, any>;
  const standeeId = String(data.standee?._id ?? '');
  const userProductId = String(data.userProduct?._id ?? '');
  trackUserProduct(await models.UserProduct.findById(userProductId).lean());
  await readStandee(standeeId);
  return { user: owner, key, standeeId, userProductId };
}

async function assertSingleProvisioning(
  userId: string,
  catalogId: string,
  provisioning: { standeeId: string; userProductId: string; panelQrId?: string; socialQrIds?: string[] }
): Promise<void> {
  const standees = (await models.Standee.find({ userId }).lean()) as any[];
  const userProducts = (await models.UserProduct.find({ userId, catalogProductId: catalogId }).lean()) as any[];
  for (const standee of standees) trackStandee(standee);
  for (const product of userProducts) trackUserProduct(product);
  assert.equal(standees.length, 1, 'exactly one standee');
  assert.equal(userProducts.length, 1, 'exactly one assignment');
  assert.equal(String(standees[0]._id), provisioning.standeeId, 'standee identity reused');
  assert.equal(String(userProducts[0]._id), provisioning.userProductId, 'assignment identity reused');
  const qrIds = [provisioning.panelQrId, ...(provisioning.socialQrIds ?? [])].filter(Boolean).map(String);
  if (qrIds.length > 0) {
    assert.equal(new Set(qrIds).size, qrIds.length, 'QR ids unique within operation');
    assert.equal(
      await models.Standee.countDocuments({
        _id: { $ne: new mongoose.Types.ObjectId(provisioning.standeeId) },
        $or: [{ 'panelQr.qrId': { $in: qrIds } }, { 'socialQrs.qrId': { $in: qrIds } }],
      }),
      0,
      'QR id reassigned to another standee'
    );
  }
  const publicSlug = String(standees[0].publicSlug ?? '');
  assert.ok(publicSlug, 'standee publicSlug allocated');
  const reservation = (await models.PublicUrlReservation.findOne({ path: publicSlug }).lean()) as any;
  assert.ok(reservation, 'public URL reservation exists');
  assert.equal(String(reservation.instanceId ?? ''), provisioning.standeeId, 'reservation instance');
  assert.equal(String(reservation.ownerId ?? ''), userId, 'reservation owner');
  assert.notEqual(String(reservation.status ?? ''), 'retired', 'reservation not retired');
  tracked.reservations.set(provisioning.standeeId, { ownerId: userId, publicSlug });
}

async function configPatch(
  label: string,
  assignmentId: string,
  token: string,
  body: Record<string, unknown>
): Promise<Record<string, any>> {
  const run = await spawnWorker({
    MULTI_MODE: 'config',
    TEST_BASE: httpBase!.origin,
    MULTI_TOKEN: token,
    MULTI_ASSIGNMENT_ID: assignmentId,
    MULTI_BODY: JSON.stringify(body),
    MULTI_LABEL: label,
  });
  return expectResult(run, label);
}

async function setupHttp(): Promise<void> {
  if (!process.env.TEST_BASE) {
    httpReason = 'TEST_BASE not supplied';
    return;
  }
  try {
    const base = new URL(process.env.TEST_BASE);
    if (!['http:', 'https:'].includes(base.protocol)) throw new Error('TEST_BASE must be http(s)');
    if (!['127.0.0.1', 'localhost'].includes(base.hostname)) {
      throw new Error('TEST_BASE must be loopback');
    }
    httpBase = base;
    const admin = await createUser('http-preflight-admin', 'admin');
    const customer = await createUser('http-preflight-customer');
    const token = authModule.generateToken(String(admin._id), 'admin');
    const response = await fetch(`${base.origin}/api/admin/users/${customer._id}/products`, {
      headers: {
        cookie: `token=${token}`,
        origin: `http://localhost:${base.port || '80'}`,
      },
      redirect: 'manual',
    });
    if (response.status !== 200) throw new Error(`preflight status ${response.status}`);
    const body = (await response.json()) as { products?: unknown[] };
    if (!Array.isArray(body.products)) throw new Error('preflight product payload invalid');
    httpReason = `HTTP mutations via ${base.host}`;
  } catch (error) {
    httpBase = null;
    httpReason = `TEST_BASE unusable: ${message(error)}`;
  }
}

async function runScenario(
  scenario: string,
  fn: () => Promise<void>,
  options?: { requireHttp?: boolean }
): Promise<void> {
  try {
    if (options?.requireHttp && !httpBase) throw new Error(httpReason);
    await fn();
    report(scenario, 'PASS');
  } catch (error) {
    report(scenario, 'FAIL', message(error));
  }
}

async function checkUniqueIndexes(): Promise<void> {
  const assignmentIndexes = (await models.AssignmentIdempotency.collection.indexes()) as any[];
  assert.ok(
    assignmentIndexes.some((index) => index.unique === true && index.key?.key === 1),
    'AssignmentIdempotency unique key index missing'
  );
  const standeeIndexes = (await models.Standee.collection.indexes()) as any[];
  for (const field of ['routeSlug', 'panelQr.qrId', 'socialQrs.qrId']) {
    assert.ok(
      standeeIndexes.some((index) => index.unique === true && index.key?.[field] === 1),
      `Standee unique index missing for ${field}`
    );
  }
  const reservationIndexes = (await models.PublicUrlReservation.collection.indexes()) as any[];
  assert.ok(
    reservationIndexes.some((index) => index.unique === true && index.key?.path === 1),
    'PublicUrlReservation unique path index missing'
  );

  const key = opKey('unique-index-probe');
  trackOperation(key);
  const baseDoc = {
    key,
    operationType: 'ASSIGN_TWO_PROFILE_STANDEE',
    adminId: ASSIGNED_BY,
    catalogProductId: twoCatalogId,
    productSlug: twoModule.TWO_PROFILE_STANDEE_SLUG,
    payloadHash: `${PREFIX}-probe`,
    status: 'in_progress',
  };
  await models.AssignmentIdempotency.create(baseDoc);
  let duplicateCode = 0;
  try {
    await models.AssignmentIdempotency.create(baseDoc);
  } catch (error) {
    duplicateCode = Number((error as { code?: number }).code ?? 0);
  }
  assert.equal(duplicateCode, 11000, 'duplicate operation key was not rejected');
}

async function checkSameKeyClaims(): Promise<void> {
  const user = await createUser('claim-race');
  const key = opKey('claim-race');
  trackOperation(key);
  const platforms = ['instagram', 'facebook'];
  const env = {
    MULTI_MODE: 'claim',
    MULTI_USER_ID: String(user._id),
    MULTI_CATALOG_ID: twoCatalogId,
    MULTI_OP_KEY: key,
    MULTI_NAME: nameFor('claim-race'),
    MULTI_EMAIL: emailFor('claim-race'),
    MULTI_ASSIGNED_BY: ASSIGNED_BY,
    MULTI_PLATFORMS: JSON.stringify(platforms),
    MULTI_DELAY_MS: '1500',
    MULTI_HEARTBEAT_MS: '150',
  };
  const winnerRun = spawnWorker(env);
  await sleep(350);
  const challengerRun = spawnWorker(env);
  const [winner, challenger] = await Promise.all([winnerRun, challengerRun]);
  const winnerResult = expectResult(winner, 'claim-race:winner');
  const challengerResult = expectResult(challenger, 'claim-race:challenger');
  assert.equal(winnerResult.ok, true, `winner failed: ${redact(winnerResult.error ?? '')}`);
  assert.equal(Number(winnerResult.status), 201, 'winner status');
  assert.equal(challengerResult.ok, false, 'challenger must be rejected');
  assert.equal(Number(challengerResult.status), 409, 'challenger status');
  assert.ok(
    String(challengerResult.error ?? '').includes('already in progress'),
    'challenger must lose by live lease claim'
  );
  assert.ok(Number(winnerResult.heartbeats ?? 0) >= 2, 'lease heartbeat did not renew during work');

  const op = (await models.AssignmentIdempotency.findOne({ key }).lean()) as any;
  assert.ok(op, 'operation record missing');
  assert.equal(String(op.status), 'completed', 'operation completed');
  assert.equal(String(op.leaseOwner ?? ''), '', 'lease released after completion');
  await assertSingleProvisioning(String(user._id), twoCatalogId, {
    standeeId: String(op.provisioning.standeeId),
    userProductId: String(op.provisioning.userProductId),
    panelQrId: String(op.provisioning.panelQrId),
    socialQrIds: (op.provisioning.socialQrIds ?? []).map(String),
  });
}

async function checkConcurrentDestinationWrites(): Promise<void> {
  const { user, standeeId, userProductId } = await assignTwoLocal('config-race', TWO_PLATFORMS);
  const token = authModule.generateToken(String(user._id), 'customer');
  const seedSlot1 = await configPatch(
    'config-race:seed-slot-1',
    userProductId,
    token,
    { slotConfig: { slot: 1, destinationUrl: urlFor('slot-1-seed'), revision: 0 } }
  );
  assert.equal(Number(seedSlot1.status), 200, 'seed slot 1');
  const seedSlot2 = await configPatch(
    'config-race:seed-slot-2',
    userProductId,
    token,
    { slotConfig: { slot: 2, destinationUrl: googleUrlFor('slot-2-seed'), revision: 0 } }
  );
  assert.equal(Number(seedSlot2.status), 200, 'seed slot 2');

  let standee = await readStandee(standeeId);
  const sameRevision = Number(standee.socialQrs[0].revision ?? 0);
  const [sameA, sameB] = await Promise.all([
    configPatch('config-race:same-slot-a', userProductId, token, {
      slotConfig: { slot: 1, destinationUrl: urlFor('same-a'), revision: sameRevision },
    }),
    configPatch('config-race:same-slot-b', userProductId, token, {
      slotConfig: { slot: 1, destinationUrl: urlFor('same-b'), revision: sameRevision },
    }),
  ]);
  const statuses = [Number(sameA.status), Number(sameB.status)].sort();
  assert.deepEqual(statuses, [200, 409], 'same-slot CAS must allow one writer');

  standee = await readStandee(standeeId);
  const slot1Revision = Number(standee.socialQrs[0].revision ?? 0);
  const slot2Revision = Number(standee.socialQrs[1].revision ?? 0);
  const settingsBefore = Number(standee.reviewSettingsVersion ?? 0);
  const [diff1, diff2] = await Promise.all([
    configPatch('config-race:diff-slot-1', userProductId, token, {
      slotConfig: { slot: 1, destinationUrl: urlFor('diff-1'), revision: slot1Revision },
    }),
    configPatch('config-race:diff-slot-2', userProductId, token, {
      slotConfig: { slot: 2, destinationUrl: googleUrlFor('diff-2'), revision: slot2Revision },
    }),
  ]);
  assert.equal(Number(diff1.status), 200, 'different slot 1 write');
  assert.equal(Number(diff2.status), 200, 'different slot 2 write');
  const returned = [Number(diff1.settingsRevision), Number(diff2.settingsRevision)].sort((a, b) => a - b);
  assert.deepEqual(returned, [settingsBefore + 1, settingsBefore + 2], 'monotonic standee-wide revisions');

  standee = await readStandee(standeeId);
  assert.equal(
    Number(standee.reviewSettingsVersion ?? 0),
    settingsBefore + 2,
    'final reviewSettingsVersion'
  );
  assert.equal(Number(standee.socialQrs[0].revision ?? 0), slot1Revision + 1, 'slot 1 revision');
  assert.equal(Number(standee.socialQrs[1].revision ?? 0), slot2Revision + 1, 'slot 2 revision');
  assert.equal(String(standee.socialQrs[1].destinationUrl ?? ''), googleUrlFor('diff-2'), 'google slot URL');
}

async function checkCrossCustomerOwnership(): Promise<void> {
  const owner = await createUser('owner-isolation');
  const attacker = await createUser('attacker-isolation');
  const { standeeId, userProductId } = await assignTwoLocal('owner-isolation', TWO_PLATFORMS, owner);
  const before = await readStandee(standeeId);
  const attackerToken = authModule.generateToken(String(attacker._id), 'customer');
  const result = await configPatch('cross-customer', userProductId, attackerToken, {
    slotConfig: { slot: 1, destinationUrl: urlFor('attacker-write'), revision: 0 },
  });
  assert.ok(
    Number(result.status) === 403 || Number(result.status) === 404,
    `cross-customer write must be rejected (${Number(result.status)})`
  );
  const after = await readStandee(standeeId);
  assert.deepEqual(after.socialQrs, before.socialQrs, 'cross-customer write changed destination');
  assert.equal(
    Number(after.reviewSettingsVersion ?? 0),
    Number(before.reviewSettingsVersion ?? 0),
    'cross-customer bumped version'
  );
}

async function checkEntitlement(): Promise<void> {
  const google = await createUser('entitlement-google');
  const nonGoogle = await createUser('entitlement-non-google');
  await assignTwoLocal('entitlement-google', ['instagram', 'google_review'], google);
  await assignTwoLocal('entitlement-non-google', ['instagram', 'facebook'], nonGoogle);
  const result = expectResult(
    await spawnWorker({
      MULTI_MODE: 'entitlement',
      MULTI_GOOGLE_USER_ID: String(google._id),
      MULTI_NONGOOGLE_USER_ID: String(nonGoogle._id),
    }),
    'entitlement-worker'
  );
  assert.equal(result.googleStandee, true, 'google assignment lacks standee capability');
  assert.equal(result.nonGoogleStandee, true, 'non-google assignment lacks standee capability');
  assert.equal(result.googleReview, true, 'google slot must grant Review Assistant');
  assert.equal(result.nonGoogleReview, false, 'non-google slot must not grant Review Assistant');
}

async function checkRateLimit(): Promise<void> {
  const admin = await createUser('rate-admin', 'admin');
  const adminToken = authModule.generateToken(String(admin._id), 'admin');
  const customers = await Promise.all(
    Array.from({ length: 12 }, (_, index) => createUser(`rate-customer-${index}`))
  );
  const runs = customers.map((customer, index) => {
    const key = opKey(`rate-${index}`);
    trackOperation(key);
    return spawnWorker({
      MULTI_MODE: 'http-assign',
      TEST_BASE: httpBase!.origin,
      MULTI_TOKEN: adminToken,
      MULTI_USER_ID: String(customer._id),
      MULTI_CATALOG_ID: twoCatalogId,
      MULTI_OP_KEY: key,
      MULTI_NAME: nameFor(`rate-customer-${index}`),
      MULTI_EMAIL: emailFor(`rate-customer-${index}`),
      MULTI_PLATFORMS: JSON.stringify(['instagram', 'facebook']),
    });
  });
  const results = await Promise.all(runs);
  const parsed = results.map((run, index) => expectResult(run, `rate-worker-${index}`));
  const statuses = parsed.map((entry) => Number(entry.status));
  const errors = parsed.map((entry) => redact(entry.error ?? ''));
  const successes = parsed.filter((entry) => Number(entry.status) === 201);
  const limited = parsed.filter((entry) => Number(entry.status) === 429);
  assert.equal(
    successes.length,
    10,
    `expected 10 allowed assignments, got ${successes.length}; statuses=${statuses.join(',')}; errors=${errors.join('|')}`
  );
  assert.equal(limited.length, 2, `expected 2 rate-limited assignments, got ${limited.length}`);

  for (let index = 0; index < customers.length; index += 1) {
    const key = opKey(`rate-${index}`);
    const op = (await models.AssignmentIdempotency.findOne({ key }).lean()) as any;
    if (!op) continue;
    trackStandee(await readStandee(op.provisioning?.standeeId));
    trackUserProduct(await models.UserProduct.findById(op.provisioning?.userProductId).lean());
  }
  const rateKey = hashRateKey(`admin-two-profile-assign:${String(admin._id)}`);
  tracked.rateKeys.add(rateKey);
  const counter = (await models.RateCounter.findOne({ key: rateKey }).lean()) as any;
  assert.ok(counter, 'MongoDB-backed rate counter missing');
  assert.ok(Number(counter.hits) >= 10, 'rate counter did not record allowed hits');
}

async function checkLegacy(): Promise<void> {
  const user = await createUser('legacy-worker');
  const legacyCatalog = (await models.CatalogProduct.findOne({ slug: 'business-nfc-card' }).lean()) as any;
  assert.ok(legacyCatalog, 'legacy BUSINESS_NFC_CARD catalog item missing');
  legacyCatalogId = String(legacyCatalog._id);
  const result = expectResult(
    await spawnWorker({
      MULTI_MODE: 'legacy',
      MULTI_USER_ID: String(user._id),
      MULTI_CATALOG_ID: legacyCatalogId,
      MULTI_ASSIGNED_BY: ASSIGNED_BY,
    }),
    'legacy-worker'
  );
  assert.equal(result.ok, true, `legacy assignment failed: ${redact(result.error ?? '')}`);
  assert.equal(Number(result.status), 201, 'legacy assignment status');
  assert.notEqual(String(result.productKey ?? ''), twoModule.TWO_PROFILE_STANDEE_PRODUCT_ID);
  assert.equal(Boolean(result.hasRevision), false, 'legacy standee gained a QR revision field');
  assert.equal(
    await models.AssignmentIdempotency.countDocuments({ userId: String(user._id) }),
    0,
    'legacy assignment created an idempotency record'
  );
}

async function cleanup(): Promise<void> {
  if (!models) return;
  for (const [standeeId, info] of tracked.reservations) {
    try {
      await publicReservation.retireStandeePublicSlugReservation({
        standeeId,
        ownerId: info.ownerId,
        publicSlug: info.publicSlug,
      });
      cleanupNotes.retiredReservations += 1;
    } catch {
      cleanupNotes.retireFailures += 1;
    }
  }
  try {
    const ids = [...tracked.standees]
      .filter((id) => mongoose.isValidObjectId(id))
      .map((id) => new mongoose.Types.ObjectId(id));
    if (ids.length > 0) {
      const pending = (await models.PublicUrlReservation.find({
        instanceId: { $in: ids },
        status: { $ne: 'retired' },
      })
        .select('_id')
        .lean()) as Array<{ _id: unknown }>;
      for (const row of pending) {
        const updated = await models.PublicUrlReservation.updateOne(
          { _id: row._id, status: { $ne: 'retired' } },
          { $set: { status: 'retired', retiredAt: new Date() } }
        );
        cleanupNotes.retiredReservations += Number(updated.modifiedCount ?? 0);
      }
    }
  } catch {
    cleanupNotes.retireFailures += 1;
  }

  const remove = async (
    model: any,
    filter: Record<string, unknown>,
    bucket?: keyof typeof cleanupNotes.deleted
  ): Promise<void> => {
    try {
      const result = await model.deleteOne(filter);
      if (bucket) cleanupNotes.deleted[bucket] += Number(result.deletedCount ?? 0);
    } catch {
      // best-effort cleanup of test-owned records only
    }
  };
  for (const key of tracked.operationKeys) await remove(models.AssignmentIdempotency, { key }, 'operations');
  for (const key of tracked.rateKeys) await remove(models.RateCounter, { key }, 'rateCounters');
  for (const id of tracked.userProducts) await remove(models.UserProduct, { _id: id }, 'userProducts');
  for (const id of tracked.cards) await remove(models.Card, { _id: id }, 'cards');
  for (const id of tracked.standees) await remove(models.Standee, { _id: id }, 'standees');
  for (const id of tracked.profiles) await remove(models.Profile, { userId: id }, 'profiles');
  for (const id of tracked.users) await remove(models.User, { _id: id }, 'users');
  try {
    await mongoose.disconnect();
  } catch {
    // ignore
  }
}

async function main(): Promise<void> {
  let target: ReturnType<typeof parseMongoTarget> | null = null;
  try {
    loadLocalEnv();
    Object.assign(process.env, { NODE_ENV: 'test' });
    target = assertApprovedTarget();
    await loadModules();
    const connection = await dbModule.connectDB();
    assertLiveTarget(connection.connection);
    report('target-preflight', 'PASS', formatTargetSummary(target));

    const twoCatalog = (await models.CatalogProduct.findOne({
      slug: twoModule.TWO_PROFILE_STANDEE_SLUG,
    }).lean()) as any;
    assert.ok(twoCatalog, 'TWO_PROFILE_STANDEE catalog missing');
    twoCatalogId = String(twoCatalog._id);
    assert.equal(
      await publicReservation.isPublicUrlReservationReady(),
      true,
      'public URL reservation registry is not ready'
    );
    await setupHttp();
    report('http-preflight', httpBase ? 'PASS' : 'FAIL', httpReason);

    await runScenario('unique-indexes', checkUniqueIndexes);
    await runScenario('same-key-claims-heartbeat', checkSameKeyClaims);
    await runScenario('concurrent-destination-writes', checkConcurrentDestinationWrites, { requireHttp: true });
    await runScenario('cross-customer-ownership-isolation', checkCrossCustomerOwnership, { requireHttp: true });
    await runScenario('assignment-specific-entitlement', checkEntitlement);
    await runScenario('multi-process-rate-limit', checkRateLimit, { requireHttp: true });
    await runScenario('legacy-assignment-behavior', checkLegacy);
  } catch (error) {
    const detail = `setup: ${message(error)}`;
    for (const scenario of SCENARIOS) report(scenario, 'FAIL', detail);
  } finally {
    await cleanup();
    const passed = results.filter((row) => row.status === 'PASS').length;
    const failed = results.filter((row) => row.status === 'FAIL').length;
    const artifact = {
      prefix: PREFIX,
      generatedAt: new Date().toISOString(),
      target: target ? { host: APPROVED_HOST, port: APPROVED_PORT, db: APPROVED_DB } : null,
      http: { enabled: Boolean(httpBase), reason: redact(httpReason) },
      counts: { passed, failed },
      scenarios: results.map((row) => ({
        scenario: row.scenario,
        status: row.status,
        ...(row.detail ? { detail: redact(row.detail) } : {}),
      })),
      cleanup: cleanupNotes,
      notes: [
        'Separate Node processes exercised the real services and loopback HTTP API concurrently.',
        'Lease heartbeat was accelerated only inside test child processes.',
        'Public URL reservations were retired, never deleted; permanent counters retained.',
        'Child workers received a local-only environment; no customer data or credentials emitted.',
      ],
    };
    const artifactPath = process.env.MULTI_RESULT_PATH
      ? path.resolve(process.env.MULTI_RESULT_PATH)
      : path.join(os.tmpdir(), `${PREFIX}-multi-result.json`);
    try {
      fs.writeFileSync(artifactPath, `${JSON.stringify(artifact, null, 2)}\n`, 'utf8');
      console.log(`ARTIFACT ${artifactPath}`);
    } catch (error) {
      console.log(`ARTIFACT_FAILED ${redact(message(error))}`);
    }
    console.log(`RESULT: ${passed} passed, ${failed} failed`);
    process.exitCode = failed > 0 ? 1 : 0;
  }
}

void main();
