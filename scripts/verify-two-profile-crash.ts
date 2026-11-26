/**
 * Test-only orchestrator for real process-death verification of
 * TWO_PROFILE_STANDEE assignment. It never modifies application source.
 *
 * Scenarios: the six direct-assignment crash checkpoints, ten customer-creation
 * crash boundaries, and simultaneous recovery after lease expiry. Every
 * scenario includes a stale-owner overwrite check after recovery, replay, and
 * a payload-conflict check. Customer scenarios call the real creation service
 * without pre-creating a customer and use a pre-hashed test marker credential.
 *
 * Safety:
 *  - Writes are allowed only after URI host/port/database AND a live mongoose
 *    connection have been verified as 127.0.0.1:27017/taprevia_V2_atlas_copy.
 *  - All owned string identities use a runtime `tpcrash-<random>-<timestamp>`
 *    prefix; emails are @example.test and no URLs are printed.
 *  - Child workers receive a local-only environment (no inherited secrets).
 *  - Cleanup deletes ONLY records tracked by this run. Public URL reservations
 *    are retired (never deleted); permanent counters and pre-existing records
 *    are left alone. No polling and no reliance on the 2-minute lease: the
 *    isolated test lease is expired explicitly.
 *
 * Run with tsx. CRASH_RESULT_PATH selects the JSON artifact; otherwise a
 * sanitized artifact is written to the OS temp directory.
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import mongoose from 'mongoose';
import { formatTargetSummary, parseMongoTarget } from '@/lib/ops-script-safety';

const PREFIX = `tpcrash-${randomBytes(5).toString('hex')}-${Date.now()}`;
const APPROVED_HOST = '127.0.0.1';
const APPROVED_PORT = '27017';
const APPROVED_DB = 'taprevia_V2_atlas_copy';
const APPROVED_URI = `mongodb://${APPROVED_HOST}:${APPROVED_PORT}/${APPROVED_DB}`;
const WORKER_SCRIPT = path.join(process.cwd(), 'scripts/verify-two-profile-crash-worker.ts');
const TSX_CLI = path.join(process.cwd(), 'node_modules/tsx/dist/cli.mjs');
const WORKER_TIMEOUT_MS = 20_000;
const SLOW_DELAY_MS = 800;
const ASSIGNED_BY = new mongoose.Types.ObjectId().toString();
const PLATFORMS = ['instagram', 'facebook'] as const;
const CHECKPOINTS = [
  'after-stable-allocation',
  'after-claim',
  'partial-standee',
  'after-userproduct',
  'before-completion',
  'after-completion-before-response',
] as const;
const CUSTOMER_CHECKPOINTS = [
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
] as const;
const SCENARIOS: readonly string[] = [
  ...CHECKPOINTS,
  ...CUSTOMER_CHECKPOINTS,
  'simultaneous-recovery',
  'publicslug-metadata',
];
type Checkpoint = (typeof CHECKPOINTS)[number];
type CustomerCheckpoint = (typeof CUSTOMER_CHECKPOINTS)[number];
// Pre-hashed marker credential: the service stores the supplied value verbatim
// as passwordHash, so no plaintext password is ever created or logged.
const CUSTOMER_PASSWORD = `$2b$10$${createHash('sha256').update(PREFIX).digest('hex').slice(0, 53)}`;
const CUSTOMER_URL_SLUG = `${PREFIX}-slug`;

interface Provisioning {
  standeeId: string;
  userProductId: string;
  routeSlug: string;
  panelQrId: string;
  socialQrIds: string[];
  publicSlug?: string;
}
interface OpRecord {
  _id: unknown;
  key: string;
  userId?: string;
  status: string;
  leaseOwner?: string;
  leaseExpiresAt?: Date | null;
  attempts?: number;
  provisioning: Provisioning;
  result?: { standeeId?: string; userProductId?: string; publicSlug?: string };
}
interface WorkerResult {
  opKey?: string;
  scenario?: string;
  ok?: boolean;
  status?: number;
  replayed?: boolean;
  userId?: string;
  profileId?: string;
  standeeId?: string;
  userProductId?: string;
  publicSlug?: string;
  error?: string;
  modifiedCount?: number;
}
interface WorkerRun {
  code: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  lines: Record<string, any>[];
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
interface ScenarioRow {
  scenario: string;
  status: 'PASS' | 'FAIL';
  detail?: string;
}

const results: ScenarioRow[] = [];
const responseMetadataGaps: string[] = [];
const idempotencyMetadataGaps: string[] = [];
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

let models!: Models;
let publicReservation: any;
let twoModule: any;
let twoCatalogId = '';
let legacyCatalogId = '';

function redact(value: unknown): string {
  return String(value ?? '')
    .replace(/https?:\/\/[^\s"']+/gi, '<url>')
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '<email>')
    .replace(/\b[0-9a-f]{24}\b/gi, '<id>')
    .slice(0, 700);
}

function report(scenario: string, status: ScenarioRow['status'], detail?: unknown): void {
  const row: ScenarioRow = { scenario, status };
  if (detail !== undefined && detail !== null && String(detail) !== '') row.detail = redact(detail);
  results.push(row);
  console.log(`${status} ${scenario}${row.detail ? ` — ${row.detail}` : ''}`);
}

function assertionMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function opKey(label: string): string {
  return `${PREFIX}-${label.replace(/[^A-Za-z0-9_-]/g, '-')}`;
}

function emailFor(label: string): string {
  return `${PREFIX}-${label.replace(/[^A-Za-z0-9_-]/g, '-')}@example.test`;
}

function hashRateKey(raw: string): string {
  return createHash('sha256').update(raw).digest('hex');
}

/** Read only the two connection values from .env.local. */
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

async function loadModules(): Promise<any> {
  const [
    db,
    two,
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
    import('@/lib/services/two-profile-standee'),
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
  twoModule = two;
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
  return db;
}

/** Local-only child environment: no inherited credentials or remote DB settings. */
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

function workerVars(args: {
  scenario: string;
  mode: string;
  key: string;
  userId: string;
  catalogId: string;
  name: string;
  email: string;
  extra?: Record<string, string>;
}): NodeJS.ProcessEnv {
  return childEnv({
    WORKER_SCENARIO: args.scenario,
    CRASH_MODE: args.mode,
    CRASH_OP_KEY: args.key,
    CRASH_USER_ID: args.userId,
    CRASH_NAME: args.name,
    CRASH_EMAIL: args.email,
    CRASH_CATALOG_ID: args.catalogId,
    CRASH_ASSIGNED_BY: ASSIGNED_BY,
    CRASH_PLATFORMS: JSON.stringify([...PLATFORMS]),
    ...(args.extra ?? {}),
  });
}

function customerWorkerVars(args: {
  scenario: string;
  mode: string;
  key: string;
  catalogId: string;
  name: string;
  email: string;
  extra?: Record<string, string>;
}): NodeJS.ProcessEnv {
  return workerVars({
    scenario: args.scenario,
    mode: args.mode,
    key: args.key,
    userId: '',
    catalogId: args.catalogId,
    name: args.name,
    email: args.email,
    extra: {
      CRASH_PASSWORD: CUSTOMER_PASSWORD,
      CRASH_URL_SLUG: CUSTOMER_URL_SLUG,
      ...(args.extra ?? {}),
    },
  });
}

function spawnWorker(env: NodeJS.ProcessEnv): Promise<WorkerRun> {
  return new Promise<WorkerRun>((resolve) => {
    const child = spawn(process.execPath, [TSX_CLI, WORKER_SCRIPT], {
      cwd: process.cwd(),
      env,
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
        .filter((line) => line.startsWith('TPCRASH '))
        .map((line) => {
          try {
            return JSON.parse(line.slice(8)) as Record<string, any>;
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
        // child may already be gone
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

function expectResult(run: WorkerRun, label: string): WorkerResult {
  assert.equal(run.timedOut, false, `${label}: timed out`);
  assert.equal(run.spawnError, undefined, `${label}: spawn failed: ${run.spawnError ?? ''}`);
  assert.equal(
    run.code,
    0,
    `${label}: exit=${run.code} signal=${run.signal} stderr=${redact(run.stderr)}`
  );
  const result = run.lines.find((line) => line.event === 'result') as WorkerResult | undefined;
  assert.ok(result, `${label}: no result line; stdout=${redact(run.stdout)}`);
  return result;
}

function expectCrash(run: WorkerRun, label: string): void {
  assert.equal(run.timedOut, false, `${label}: timed out`);
  // A self-inflicted SIGKILL is reported differently across Node versions:
  // some runs surface signal=SIGKILL, others exit=137 with signal=null.
  assert.ok(
    run.signal === 'SIGKILL' || run.code === 137,
    `${label}: expected SIGKILL, got exit=${run.code} signal=${run.signal} stderr=${redact(run.stderr)}`
  );
}

function expectStale(run: WorkerRun, label: string): number {
  assert.equal(run.timedOut, false, `${label}: timed out`);
  assert.equal(run.code, 0, `${label}: exit=${run.code} stderr=${redact(run.stderr)}`);
  const line = run.lines.find((entry) => entry.event === 'stale');
  assert.ok(line, `${label}: no stale line; stdout=${redact(run.stdout)}`);
  return Number(line.modifiedCount);
}

function assertNoPasswordLeak(run: WorkerRun, label: string): void {
  assert.equal(
    run.stdout.includes(CUSTOMER_PASSWORD),
    false,
    `${label}: test credential appeared in worker stdout`
  );
  assert.equal(
    run.stderr.includes(CUSTOMER_PASSWORD),
    false,
    `${label}: test credential appeared in worker stderr`
  );
}

async function createUser(label: string): Promise<any> {
  const user = await models.User.create({
    name: `${PREFIX}-${label}`,
    email: emailFor(label),
    passwordHash: `test-only-${randomBytes(6).toString('hex')}`,
    role: 'customer',
    status: 'active',
  });
  tracked.users.add(String(user._id));
  tracked.profiles.add(String(user._id));
  return user;
}

function trackStandee(doc: any): void {
  if (!doc) return;
  tracked.standees.add(String(doc._id));
  if (doc.userId) {
    tracked.profiles.add(String(doc.userId));
    tracked.users.add(String(doc.userId));
  }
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
  if (doc.userId) {
    tracked.profiles.add(String(doc.userId));
    tracked.users.add(String(doc.userId));
  }
  if (doc.standeeId) tracked.standees.add(String(doc.standeeId));
  if (doc.cardId) tracked.cards.add(String(doc.cardId));
}

function trackOperation(op: OpRecord): void {
  tracked.operationKeys.add(op.key);
  if (op.userId && mongoose.isValidObjectId(String(op.userId))) {
    tracked.users.add(String(op.userId));
    tracked.profiles.add(String(op.userId));
  }
  if (op.provisioning?.standeeId) tracked.standees.add(String(op.provisioning.standeeId));
  if (op.provisioning?.userProductId) tracked.userProducts.add(String(op.provisioning.userProductId));
  if (op.result?.standeeId) tracked.standees.add(String(op.result.standeeId));
  if (op.result?.userProductId) tracked.userProducts.add(String(op.result.userProductId));
}

async function readOp(key: string): Promise<OpRecord | null> {
  return ((await models.AssignmentIdempotency.findOne({ key }).lean()) as OpRecord | null) ?? null;
}

function assertProvisioningIdentities(op: OpRecord): void {
  assert.ok(op.provisioning, 'operation has no provisioning identities');
  assert.ok(mongoose.isValidObjectId(op.provisioning.standeeId), 'standeeId missing');
  assert.ok(mongoose.isValidObjectId(op.provisioning.userProductId), 'userProductId missing');
  assert.ok(Boolean(op.provisioning.routeSlug), 'routeSlug missing');
  assert.ok(Boolean(op.provisioning.panelQrId), 'panelQrId missing');
  assert.equal(op.provisioning.socialQrIds?.length, 2, 'expected two social QR ids');
  assert.ok(
    op.provisioning.socialQrIds?.every((id) => typeof id === 'string' && id.length > 0),
    'social QR ids are invalid'
  );
}

async function assertPartialState(
  checkpoint: Checkpoint,
  op: OpRecord,
  userId: string,
  catalogId: string
): Promise<void> {
  assertProvisioningIdentities(op);
  const standee = (await models.Standee.findById(op.provisioning.standeeId).lean()) as any;
  const userProduct = (await models.UserProduct.findById(op.provisioning.userProductId).lean()) as any;
  trackStandee(standee);
  trackUserProduct(userProduct);
  const standeeCount = await models.Standee.countDocuments({ userId });
  const productCount = await models.UserProduct.countDocuments({ userId, catalogProductId: catalogId });

  switch (checkpoint) {
    case 'after-stable-allocation':
      assert.equal(op.status, 'in_progress', 'stable allocation status');
      assert.equal(String(op.leaseOwner ?? ''), '', 'no lease before claim');
      assert.equal(standeeCount, 0, 'standee must not exist yet');
      assert.equal(productCount, 0, 'assignment must not exist yet');
      break;
    case 'after-claim':
      assert.equal(op.status, 'reconciling', 'claimed status');
      assert.ok(Boolean(op.leaseOwner), 'leaseOwner must be set');
      assert.ok(Number(op.attempts ?? 0) >= 1, 'attempts must be incremented');
      assert.ok(
        op.leaseExpiresAt && new Date(op.leaseExpiresAt).getTime() > Date.now(),
        'lease must be live immediately after claim'
      );
      assert.equal(standeeCount, 0, 'standee must not exist yet');
      assert.equal(productCount, 0, 'assignment must not exist yet');
      break;
    case 'partial-standee':
      assert.equal(op.status, 'reconciling', 'claimed status');
      assert.equal(standeeCount, 1, 'standee must exist');
      assert.equal(productCount, 0, 'assignment must not exist yet');
      break;
    case 'after-userproduct':
      assert.equal(op.status, 'reconciling', 'claimed status');
      assert.equal(standeeCount, 1, 'standee must exist');
      assert.equal(productCount, 1, 'assignment must exist');
      assert.equal(String(op.result?.standeeId ?? ''), '', 'not completed yet');
      break;
    case 'before-completion':
      assert.equal(op.status, 'reconciling', 'claimed status');
      assert.equal(standeeCount, 1, 'standee must exist');
      assert.equal(productCount, 1, 'assignment must exist');
      assert.equal(String(op.result?.standeeId ?? ''), '', 'completion not written yet');
      assert.ok(Boolean(standee?.publicSlug), 'publicSlug allocated before completion');
      break;
    case 'after-completion-before-response':
      assert.equal(op.status, 'completed', 'completion written before response');
      assert.equal(standeeCount, 1, 'standee must exist');
      assert.equal(productCount, 1, 'assignment must exist');
      assert.equal(String(op.result?.standeeId ?? ''), op.provisioning.standeeId);
      assert.equal(String(op.result?.userProductId ?? ''), op.provisioning.userProductId);
      break;
  }

  if (standee) {
    assert.equal(String(standee.panelQr?.qrId ?? ''), op.provisioning.panelQrId, 'panel QR identity');
    assert.deepEqual(
      (standee.socialQrs ?? []).map((slot: any) => String(slot.qrId ?? '')),
      [...op.provisioning.socialQrIds],
      'social QR identities'
    );
    assert.deepEqual(
      (standee.socialQrs ?? []).map((slot: any) => String(slot.platform ?? '')),
      [...PLATFORMS],
      'ordered platforms'
    );
  }
  if (userProduct) {
    assert.equal(String(userProduct.standeeId), op.provisioning.standeeId, 'assignment standee link');
    assert.equal(userProduct.status, 'active', 'assignment status');
  }
}

async function assertCounts(userId: string, catalogId: string, expected: number): Promise<void> {
  const standees = (await models.Standee.find({ userId }).lean()) as any[];
  const products = (await models.UserProduct.find({ userId, catalogProductId: catalogId }).lean()) as any[];
  for (const standee of standees) trackStandee(standee);
  for (const product of products) trackUserProduct(product);
  assert.equal(standees.length, expected, `standee count should be ${expected}`);
  assert.equal(products.length, expected, `assignment count should be ${expected}`);
}

const CUSTOMER_EXPECTED_COUNTS: Record<
  CustomerCheckpoint,
  { users: number; profiles: number; standees: number; products: number }
> = {
  'customer-before-operation': { users: 0, profiles: 0, standees: 0, products: 0 },
  'customer-after-operation': { users: 0, profiles: 0, standees: 0, products: 0 },
  'customer-after-user-before-profile': { users: 1, profiles: 0, standees: 0, products: 0 },
  'customer-after-profile-before-assignment': { users: 1, profiles: 1, standees: 0, products: 0 },
  'customer-identity-allocated': { users: 1, profiles: 1, standees: 0, products: 0 },
  'customer-partial-standee': { users: 1, profiles: 1, standees: 1, products: 0 },
  'customer-after-userproduct': { users: 1, profiles: 1, standees: 1, products: 1 },
  'customer-before-completion': { users: 1, profiles: 1, standees: 1, products: 1 },
  'customer-after-completion-before-response': { users: 1, profiles: 1, standees: 1, products: 1 },
  'customer-simultaneous-recovery': { users: 0, profiles: 0, standees: 0, products: 0 },
};

async function assertCustomerCounts(
  email: string,
  userId: string,
  catalogId: string,
  expected: { users: number; profiles: number; standees: number; products: number }
): Promise<void> {
  const users = (await models.User.find({ email }).lean()) as any[];
  for (const user of users) {
    tracked.users.add(String(user._id));
    tracked.profiles.add(String(user._id));
  }
  assert.equal(users.length, expected.users, 'customer count by email');
  if (!userId) return;
  assert.equal(await models.Profile.countDocuments({ userId }), expected.profiles, 'profile count by userId');
  assert.equal(await models.Standee.countDocuments({ userId }), expected.standees, 'standee count by userId');
  assert.equal(
    await models.UserProduct.countDocuments({ userId, catalogProductId: catalogId }),
    expected.products,
    'UserProduct count by catalog product'
  );
}

function assertStandeeIdentities(standee: any, provisioning: Provisioning): void {
  assert.ok(standee, 'standee missing for identity check');
  assert.equal(String(standee.panelQr?.qrId ?? ''), provisioning.panelQrId, 'panel QR identity');
  assert.deepEqual(
    (standee.socialQrs ?? []).map((slot: any) => String(slot.qrId ?? '')),
    [...provisioning.socialQrIds],
    'social QR identities'
  );
  assert.deepEqual(
    (standee.socialQrs ?? []).map((slot: any) => String(slot.platform ?? '')),
    [...PLATFORMS],
    'ordered platforms'
  );
}

async function assertCustomerPartialState(
  checkpoint: CustomerCheckpoint,
  op: OpRecord | null,
  email: string,
  catalogId: string
): Promise<void> {
  const expected = CUSTOMER_EXPECTED_COUNTS[checkpoint];
  if (checkpoint === 'customer-before-operation') {
    assert.equal(op, null, 'no durable operation before the upsert');
    await assertCustomerCounts(email, '', catalogId, expected);
    return;
  }
  assert.ok(op, `${checkpoint}: operation record missing after crash`);
  trackOperation(op);
  assertProvisioningIdentities(op);
  const userId = String(op.userId ?? '');
  await assertCustomerCounts(email, userId, catalogId, expected);

  const leased = [
    'customer-after-user-before-profile',
    'customer-after-profile-before-assignment',
    'customer-identity-allocated',
    'customer-partial-standee',
    'customer-after-userproduct',
    'customer-before-completion',
  ].includes(checkpoint);
  if (leased) {
    assert.equal(op.status, 'reconciling', `${checkpoint}: claimed status`);
    assert.ok(Boolean(op.leaseOwner), `${checkpoint}: leaseOwner must be set`);
    assert.ok(
      op.leaseExpiresAt && new Date(op.leaseExpiresAt).getTime() > Date.now(),
      `${checkpoint}: lease must be live immediately after crash`
    );
  } else if (checkpoint === 'customer-after-completion-before-response') {
    assert.equal(op.status, 'completed', `${checkpoint}: completion written before response`);
    assert.equal(String(op.leaseOwner ?? ''), '', `${checkpoint}: completed lease released`);
    assert.equal(op.leaseExpiresAt ?? null, null, `${checkpoint}: completed lease expiry cleared`);
  } else {
    assert.equal(op.status, 'in_progress', `${checkpoint}: operation created but not claimed`);
    assert.equal(String(op.leaseOwner ?? ''), '', `${checkpoint}: no lease before claim`);
    assert.equal(op.leaseExpiresAt ?? null, null, `${checkpoint}: no lease expiry before claim`);
  }

  if (expected.users === 1) {
    const user = (await models.User.findById(userId).lean()) as any;
    assert.ok(user, `${checkpoint}: user must exist`);
    const hasPermanentIdentity = [
      'customer-identity-allocated',
      'customer-partial-standee',
      'customer-after-userproduct',
      'customer-before-completion',
      'customer-after-completion-before-response',
    ].includes(checkpoint);
    assert.equal(
      Boolean(String(user.bizSlug ?? '')),
      hasPermanentIdentity,
      `${checkpoint}: bizSlug persistence`
    );
  }

  if (expected.standees === 1) {
    const standee = (await models.Standee.findById(op.provisioning.standeeId).lean()) as any;
    trackStandee(standee);
    assert.ok(standee, `${checkpoint}: standee must exist`);
    assertStandeeIdentities(standee, op.provisioning);
    const hasPublicSlug = [
      'customer-before-completion',
      'customer-after-completion-before-response',
    ].includes(checkpoint);
    assert.equal(
      Boolean(String(standee.publicSlug ?? '')),
      hasPublicSlug,
      `${checkpoint}: standee publicSlug persistence`
    );
  }

  const hasMetadata = [
    'customer-before-completion',
    'customer-after-completion-before-response',
  ].includes(checkpoint);
  assert.equal(
    Boolean(String(op.provisioning.publicSlug ?? '')),
    hasMetadata,
    `${checkpoint}: provisioning publicSlug persistence`
  );
  if (checkpoint === 'customer-after-completion-before-response') {
    assert.equal(String(op.result?.standeeId ?? ''), op.provisioning.standeeId, 'result standee id');
    assert.equal(String(op.result?.userProductId ?? ''), op.provisioning.userProductId, 'result UserProduct id');
    assert.ok(Boolean(op.result?.publicSlug), 'result publicSlug must be set');
  } else {
    assert.equal(String(op.result?.standeeId ?? ''), '', `${checkpoint}: no result standee id yet`);
  }

  if (expected.products === 1) {
    const userProduct = (await models.UserProduct.findById(op.provisioning.userProductId).lean()) as any;
    trackUserProduct(userProduct);
    assert.ok(userProduct, `${checkpoint}: UserProduct must exist`);
    assert.equal(String(userProduct.standeeId), op.provisioning.standeeId, 'assignment standee link');
    assert.equal(userProduct.status, 'active', 'assignment status');
  }
}

async function expireCustomerLease(op: OpRecord | null, key: string, label: string): Promise<void> {
  if (!op || op.status === 'completed' || !op.leaseOwner) return;
  const expired = await models.AssignmentIdempotency.updateOne(
    { _id: op._id, key, status: { $ne: 'completed' }, leaseOwner: op.leaseOwner },
    { $set: { leaseExpiresAt: new Date(Date.now() - 1000) } }
  );
  assert.equal(expired.matchedCount, 1, `${label}: isolated lease match`);
  assert.equal(expired.modifiedCount, 1, `${label}: isolated lease expiry`);
}

async function assertCompletedCustomerState(
  label: string,
  key: string,
  crashedOp: OpRecord | null,
  recovery: WorkerResult,
  replay: WorkerResult,
  catalogId: string,
  expectedRecoveryReplayed: boolean
): Promise<string> {
  const email = emailFor(label);
  const completedOp = await readOp(key);
  assert.ok(completedOp, `${label}: operation missing after recovery`);
  trackOperation(completedOp);
  assert.equal(completedOp.status, 'completed', `${label}: operation must complete`);
  assertProvisioningIdentities(completedOp);
  const provisioning = completedOp.provisioning;
  if (crashedOp) {
    assertProvisioningIdentities(crashedOp);
    assert.equal(provisioning.standeeId, crashedOp.provisioning.standeeId, 'stable standee identity');
    assert.equal(provisioning.userProductId, crashedOp.provisioning.userProductId, 'stable assignment identity');
    assert.equal(provisioning.routeSlug, crashedOp.provisioning.routeSlug, 'stable route slug');
    assert.equal(provisioning.panelQrId, crashedOp.provisioning.panelQrId, 'stable panel QR identity');
    assert.deepEqual(provisioning.socialQrIds, crashedOp.provisioning.socialQrIds, 'stable social QR identities');
    assert.equal(String(completedOp.userId ?? ''), String(crashedOp.userId ?? ''), 'stable customer identity');
  }

  assert.equal(recovery.ok, true, `${label}: recovery failed: ${recovery.error ?? ''}`);
  assert.equal(recovery.status, 201, `${label}: recovery status`);
  assert.equal(Boolean(recovery.replayed), expectedRecoveryReplayed, `${label}: recovery replay flag`);
  assert.equal(replay.ok, true, `${label}: replay failed: ${replay.error ?? ''}`);
  assert.equal(replay.status, 201, `${label}: replay status`);
  assert.equal(replay.replayed, true, `${label}: replay flag`);

  const users = (await models.User.find({ email }).lean()) as any[];
  assert.equal(users.length, 1, `${label}: exactly one intended customer`);
  const user = users[0];
  const userId = String(user._id);
  tracked.users.add(userId);
  tracked.profiles.add(userId);
  assert.equal(userId, String(completedOp.userId ?? ''), `${label}: operation customer identity`);
  assert.equal(userId, String(recovery.userId ?? ''), `${label}: worker customer identity`);

  const profiles = (await models.Profile.find({ userId }).lean()) as any[];
  assert.equal(profiles.length, 1, `${label}: exactly one profile`);
  assert.equal(String(profiles[0]._id), String(recovery.profileId ?? ''), `${label}: worker profile identity`);

  const standees = (await models.Standee.find({ userId }).lean()) as any[];
  assert.equal(standees.length, 1, `${label}: exactly one standee`);
  const standee = standees[0];
  trackStandee(standee);
  assert.equal(String(standee._id), provisioning.standeeId, `${label}: standee identity`);
  assert.equal(String(recovery.standeeId ?? ''), provisioning.standeeId, `${label}: worker standee identity`);
  assert.equal(String(replay.standeeId ?? ''), provisioning.standeeId, `${label}: replay standee identity`);
  assertStandeeIdentities(standee, provisioning);
  await assertNoDuplicateQr(provisioning);

  const userProducts = (await models.UserProduct.find({
    userId,
    catalogProductId: catalogId,
  }).lean()) as any[];
  assert.equal(userProducts.length, 1, `${label}: exactly one UserProduct`);
  const userProduct = userProducts[0];
  trackUserProduct(userProduct);
  assert.equal(String(userProduct._id), provisioning.userProductId, `${label}: UserProduct identity`);
  assert.equal(String(recovery.userProductId ?? ''), provisioning.userProductId, `${label}: worker UserProduct identity`);
  assert.equal(String(replay.userProductId ?? ''), provisioning.userProductId, `${label}: replay UserProduct identity`);
  assert.equal(String(userProduct.standeeId), String(standee._id), `${label}: assignment standee link`);
  assert.equal(userProduct.status, 'active', `${label}: assignment status`);

  const publicSlug = String(standee.publicSlug ?? '');
  assert.ok(Boolean(publicSlug), `${label}: standee publicSlug must be allocated`);
  assert.equal(String(recovery.publicSlug ?? ''), publicSlug, `${label}: response publicSlug`);
  assert.equal(String(replay.publicSlug ?? ''), publicSlug, `${label}: replay publicSlug`);
  assert.equal(String(completedOp.result?.publicSlug ?? ''), publicSlug, `${label}: op result publicSlug`);
  assert.equal(String(completedOp.provisioning?.publicSlug ?? ''), publicSlug, `${label}: op provisioning publicSlug`);
  assert.equal(String(completedOp.result?.standeeId ?? ''), provisioning.standeeId, `${label}: op result standee id`);
  assert.equal(String(completedOp.result?.userProductId ?? ''), provisioning.userProductId, `${label}: op result UserProduct id`);

  const reservation = (await models.PublicUrlReservation.findOne({ path: publicSlug }).lean()) as any;
  assert.ok(reservation, `${label}: public URL reservation missing`);
  assert.equal(String(reservation.path ?? ''), publicSlug, `${label}: reservation path`);
  assert.equal(String(reservation.instanceId ?? ''), String(standee._id), `${label}: reservation instance`);
  assert.equal(String(reservation.ownerId ?? ''), userId, `${label}: reservation owner`);
  assert.notEqual(String(reservation.status ?? ''), 'retired', `${label}: reservation must be active`);
  tracked.reservations.set(String(standee._id), { ownerId: userId, publicSlug });

  await assertCustomerCounts(email, userId, catalogId, {
    users: 1,
    profiles: 1,
    standees: 1,
    products: 1,
  });
  return userId;
}

async function runCustomerCrashScenario(
  checkpoint: CustomerCheckpoint,
  options?: { slowPair?: boolean }
): Promise<void> {
  const label = checkpoint;
  const key = opKey(label);
  tracked.operationKeys.add(key);
  const email = emailFor(label);
  const name = `${PREFIX}-${label}`;
  const env = (mode: string, extra?: Record<string, string>): NodeJS.ProcessEnv =>
    customerWorkerVars({
      scenario: checkpoint,
      mode,
      key,
      catalogId: twoCatalogId,
      name,
      email,
      extra,
    });
  const runWorker = async (mode: string, extra?: Record<string, string>): Promise<WorkerRun> => {
    const run = await spawnWorker(env(mode, extra));
    assertNoPasswordLeak(run, `${label}:${mode}`);
    return run;
  };

  const crashed = await runWorker('customer-crash');
  expectCrash(crashed, `${label}:crash`);
  const crashedOp = await readOp(key);
  if (crashedOp) {
    trackOperation(crashedOp);
  }
  await assertCustomerPartialState(checkpoint, crashedOp, email, twoCatalogId);

  let userSnapshot: Record<string, unknown> | null = null;
  if (crashedOp?.userId && mongoose.isValidObjectId(String(crashedOp.userId))) {
    const before = (await models.User.findById(crashedOp.userId).lean()) as any;
    if (before) {
      tracked.users.add(String(before._id));
      tracked.profiles.add(String(before._id));
      userSnapshot = {
        name: String(before.name ?? ''),
        email: String(before.email ?? '').toLowerCase(),
        role: String(before.role ?? ''),
        status: String(before.status ?? ''),
        passwordHash: String(before.passwordHash ?? ''),
        bizSlug: String(before.bizSlug ?? ''),
      };
    }
  }
  const staleOwner = crashedOp?.leaseOwner || `${PREFIX}-stale-owner`;
  await expireCustomerLease(crashedOp, key, label);

  let recovery: WorkerResult;
  if (options?.slowPair) {
    const [first, second] = await Promise.all([
      runWorker('customer-slow', { CRASH_SLOW_MS: String(SLOW_DELAY_MS) }),
      runWorker('customer-slow', { CRASH_SLOW_MS: String(SLOW_DELAY_MS) }),
    ]);
    const firstResult = expectResult(first, `${label}:slow-worker-1`);
    const secondResult = expectResult(second, `${label}:slow-worker-2`);
    const winners = [firstResult, secondResult].filter((entry) => entry.ok);
    const conflicts = [firstResult, secondResult].filter((entry) => entry.status === 409);
    assert.equal(winners.length, 1, `${label}: exactly one provisioning worker`);
    assert.equal(conflicts.length, 1, `${label}: exactly one claim conflict`);
    assert.ok(
      String(conflicts[0].error ?? '').includes('already in progress'),
      `${label}: conflict must be a claim conflict`
    );
    recovery = winners[0];
  } else {
    const single = expectResult(await runWorker('customer-recover'), `${label}:recover`);
    assert.equal(single.ok, true, `${label}: recovery failed: ${single.error ?? ''}`);
    assert.equal(single.status, 201, `${label}: recovery status`);
    recovery = single;
  }

  const replay = expectResult(await runWorker('customer-recover'), `${label}:replay`);
  const userId = await assertCompletedCustomerState(
    label,
    key,
    crashedOp,
    recovery,
    replay,
    twoCatalogId,
    checkpoint === 'customer-after-completion-before-response'
  );

  const conflict = expectResult(
    await runWorker('customer-recover', { CRASH_CONFLICT: '1' }),
    `${label}:payload-conflict`
  );
  assert.equal(conflict.ok, false, `${label}: conflicting payload must be rejected`);
  assert.equal(conflict.status, 409, `${label}: conflicting payload status`);

  const beforeStale = await readOp(key);
  assert.ok(beforeStale, `${label}: operation missing before stale check`);
  const modifiedCount = expectStale(
    await runWorker('stale', { CRASH_LEASE_OWNER: staleOwner }),
    `${label}:stale`
  );
  assert.equal(modifiedCount, 0, `${label}: stale owner must not modify the operation`);
  const afterStale = await readOp(key);
  assert.deepEqual(afterStale, beforeStale, `${label}: operation changed after stale update`);

  if (userSnapshot) {
    const after = (await models.User.findById(userId).lean()) as any;
    assert.ok(after, `${label}: customer missing after stale check`);
    assert.equal(String(after.name ?? ''), userSnapshot.name, `${label}: unrelated customer name change`);
    assert.equal(String(after.email ?? '').toLowerCase(), email, `${label}: unrelated customer email change`);
    assert.equal(String(after.role ?? ''), userSnapshot.role, `${label}: unrelated customer role change`);
    assert.equal(String(after.status ?? ''), userSnapshot.status, `${label}: unrelated customer status change`);
    assert.equal(
      String(after.passwordHash ?? ''),
      userSnapshot.passwordHash,
      `${label}: unrelated customer credential change`
    );
    if (userSnapshot.bizSlug) {
      assert.equal(
        String(after.bizSlug ?? ''),
        userSnapshot.bizSlug,
        `${label}: permanent bizSlug changed`
      );
    }
  }

  await assertCustomerCounts(email, userId, twoCatalogId, {
    users: 1,
    profiles: 1,
    standees: 1,
    products: 1,
  });
}

async function assertNoDuplicateQr(provisioning: Provisioning): Promise<void> {
  const ids = [provisioning.panelQrId, ...(provisioning.socialQrIds ?? [])]
    .filter(Boolean)
    .map(String);
  assert.equal(ids.length, 3, 'expected panel + two social QR ids');
  assert.equal(new Set(ids).size, 3, 'QR ids must be unique within the operation');
  const standeeId = new mongoose.Types.ObjectId(provisioning.standeeId);
  assert.equal(
    await models.Standee.countDocuments({
      'panelQr.qrId': { $in: ids },
      _id: { $ne: standeeId },
    }),
    0,
    'panel QR id was duplicated'
  );
  assert.equal(
    await models.Standee.countDocuments({
      'socialQrs.qrId': { $in: ids },
      _id: { $ne: standeeId },
    }),
    0,
    'social QR id was duplicated'
  );
}

async function assertReuse(
  completedOp: OpRecord,
  provisioning: Provisioning,
  result: WorkerResult,
  userId: string,
  catalogId: string
): Promise<void> {
  assert.ok(completedOp, 'operation record missing after recovery');
  assert.equal(completedOp.status, 'completed', 'operation must complete after recovery');
  const standee = (await models.Standee.findById(provisioning.standeeId).lean()) as any;
  const userProduct = (await models.UserProduct.findById(provisioning.userProductId).lean()) as any;
  trackStandee(standee);
  trackUserProduct(userProduct);
  assert.ok(standee, 'recovered standee missing');
  assert.ok(userProduct, 'recovered assignment missing');
  assert.equal(String(result.standeeId ?? ''), provisioning.standeeId, 'worker standee id');
  assert.equal(String(result.userProductId ?? ''), provisioning.userProductId, 'worker assignment id');
  assert.equal(String(completedOp.result?.standeeId ?? ''), provisioning.standeeId, 'result standee id');
  assert.equal(
    String(completedOp.result?.userProductId ?? ''),
    provisioning.userProductId,
    'result assignment id'
  );
  const publicSlug = String(standee.publicSlug ?? '');
  assert.ok(Boolean(publicSlug), 'standee publicSlug must be allocated');
  const workerPublicSlug = String(result.publicSlug ?? '');
  if (!workerPublicSlug) {
    responseMetadataGaps.push(`actual=${publicSlug}`);
  } else {
    assert.equal(workerPublicSlug, publicSlug, 'worker publicSlug');
  }
  if (
    !String(completedOp.result?.publicSlug ?? '') ||
    !String(completedOp.provisioning?.publicSlug ?? '')
  ) {
    idempotencyMetadataGaps.push(
      `result=${String(completedOp.result?.publicSlug ?? '') || 'empty'} provisioning=${String(completedOp.provisioning?.publicSlug ?? '') || 'empty'} actual=${publicSlug}`
    );
  }
  assert.equal(String(userProduct.status), 'active', 'assignment must be active');
  assert.equal(String(userProduct.standeeId), provisioning.standeeId, 'assignment standee link');

  const reservation = (await models.PublicUrlReservation.findOne({ path: publicSlug }).lean()) as any;
  assert.ok(reservation, 'public URL reservation missing for reused slug');
  assert.equal(String(reservation.instanceId ?? ''), String(standee._id), 'reservation instance');
  assert.equal(String(reservation.ownerId ?? ''), String(standee.userId ?? ''), 'reservation owner');
  assert.notEqual(String(reservation.status ?? ''), 'retired', 'reservation must not be retired');
  tracked.reservations.set(String(standee._id), {
    ownerId: String(standee.userId),
    publicSlug,
  });

  await assertCounts(userId, catalogId, 1);
  await assertNoDuplicateQr(provisioning);
}

async function runCrashScenario(
  checkpoint: Checkpoint,
  options?: { label?: string; slowPair?: boolean }
): Promise<void> {
  const label = options?.label ?? checkpoint;
  const user = await createUser(label);
  const key = opKey(label);
  tracked.operationKeys.add(key);
  const userId = String(user._id);
  const name = `${PREFIX}-${label}`;
  const email = emailFor(label);
  const env = (scenario: string, mode: string, extra?: Record<string, string>): NodeJS.ProcessEnv =>
    workerVars({
      scenario,
      mode,
      key,
      userId,
      catalogId: twoCatalogId,
      name,
      email,
      extra,
    });

  const crashed = await spawnWorker(env(checkpoint, 'crash'));
  expectCrash(crashed, `${label}:crash`);

  const crashedOp = await readOp(key);
  assert.ok(crashedOp, `${label}: operation record missing after crash`);
  trackOperation(crashedOp);
  await assertPartialState(checkpoint, crashedOp, userId, twoCatalogId);

  const provisioning: Provisioning = { ...crashedOp.provisioning };
  const staleOwner = crashedOp.leaseOwner || `${PREFIX}-stale-owner`;
  const expired = await models.AssignmentIdempotency.updateOne(
    { _id: crashedOp._id, key },
    { $set: { leaseExpiresAt: new Date(Date.now() - 1000) } }
  );
  assert.equal(expired.matchedCount, 1, `${label}: isolated lease match`);
  assert.equal(expired.modifiedCount, 1, `${label}: isolated lease expiry`);

  let recovered: WorkerResult;
  if (options?.slowPair) {
    const slowEnv = env('slow-recovery', 'slow', { CRASH_SLOW_MS: String(SLOW_DELAY_MS) });
    const [first, second] = await Promise.all([spawnWorker(slowEnv), spawnWorker(slowEnv)]);
    const firstResult = expectResult(first, `${label}:slow-worker-1`);
    const secondResult = expectResult(second, `${label}:slow-worker-2`);
    const winners = [firstResult, secondResult].filter((entry) => entry.ok);
    const conflicts = [firstResult, secondResult].filter((entry) => entry.status === 409);
    assert.equal(winners.length, 1, `${label}: exactly one provisioning worker`);
    assert.equal(conflicts.length, 1, `${label}: exactly one claim conflict`);
    assert.ok(
      String(conflicts[0].error ?? '').includes('already in progress'),
      `${label}: conflict must be a claim conflict`
    );
    recovered = winners[0];
  } else {
    const recovery = expectResult(await spawnWorker(env('recover', 'recover')), `${label}:recover`);
    assert.equal(recovery.ok, true, `${label}: recovery failed: ${recovery.error ?? ''}`);
    assert.ok(
      recovery.status === 200 || recovery.status === 201,
      `${label}: unexpected recovery status ${recovery.status}`
    );
    recovered = recovery;
  }

  const completedOp = await readOp(key);
  assert.ok(completedOp, `${label}: operation record missing after recovery`);
  trackOperation(completedOp);
  await assertReuse(completedOp, provisioning, recovered, userId, twoCatalogId);

  const replay = expectResult(await spawnWorker(env('replay', 'recover')), `${label}:replay`);
  assert.equal(replay.ok, true, `${label}: replay failed: ${replay.error ?? ''}`);
  assert.equal(replay.status, 200, `${label}: replay status`);
  assert.equal(replay.replayed, true, `${label}: replay flag`);
  assert.equal(String(replay.standeeId ?? ''), provisioning.standeeId, `${label}: replay standee id`);
  assert.equal(
    String(replay.userProductId ?? ''),
    provisioning.userProductId,
    `${label}: replay assignment id`
  );

  const conflict = expectResult(
    await spawnWorker(env('payload-conflict', 'recover', { CRASH_CONFLICT: '1' })),
    `${label}:payload-conflict`
  );
  assert.equal(conflict.ok, false, `${label}: conflicting payload must be rejected`);
  assert.equal(conflict.status, 409, `${label}: conflicting payload status`);

  const crossProduct = expectResult(
    await spawnWorker(
      env('cross-product', 'recover', { CRASH_CATALOG_ID: legacyCatalogId })
    ),
    `${label}:cross-product`
  );
  assert.equal(crossProduct.ok, false, `${label}: cross-product key reuse must be rejected`);
  assert.ok(
    crossProduct.status === 400 || crossProduct.status === 409,
    `${label}: cross-product status ${crossProduct.status}`
  );
  await assertCounts(userId, twoCatalogId, 1);

  const beforeStale = await readOp(key);
  assert.ok(beforeStale, `${label}: operation missing before stale check`);
  const modifiedCount = expectStale(
    await spawnWorker(env('stale', 'stale', { CRASH_LEASE_OWNER: staleOwner })),
    `${label}:stale`
  );
  assert.equal(modifiedCount, 0, `${label}: stale owner must not modify the operation`);
  const afterStale = await readOp(key);
  assert.deepEqual(afterStale, beforeStale, `${label}: operation changed after stale update`);
}

async function cleanup(): Promise<void> {
  if (!models) return;
  if (publicReservation) {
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
  }
  // Retire (never delete) any reservation still tied to a tracked standee.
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
        try {
          const updated = await models.PublicUrlReservation.updateOne(
            { _id: row._id, status: { $ne: 'retired' } },
            { $set: { status: 'retired', retiredAt: new Date() } }
          );
          cleanupNotes.retiredReservations += Number(updated.modifiedCount ?? 0);
        } catch {
          cleanupNotes.retireFailures += 1;
        }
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
      // Best-effort cleanup of test-owned records only.
    }
  };
  for (const key of tracked.operationKeys) {
    await remove(models.AssignmentIdempotency, { key }, 'operations');
  }
  tracked.rateKeys.add(hashRateKey(`${PREFIX}-rate`));
  for (const hash of tracked.rateKeys) await remove(models.RateCounter, { key: hash }, 'rateCounters');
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
    const db = await loadModules();
    const conn = await db.connectDB();
    assertLiveTarget(conn.connection);

    const twoCatalog = (await models.CatalogProduct.findOne({
      slug: twoModule.TWO_PROFILE_STANDEE_SLUG,
    }).lean()) as { _id?: unknown } | null;
    assert.ok(twoCatalog, 'TWO_PROFILE_STANDEE catalog product missing in approved DB');
    twoCatalogId = String(twoCatalog._id);
    const legacyCatalog = (await models.CatalogProduct.findOne({
      slug: { $ne: twoModule.TWO_PROFILE_STANDEE_SLUG },
    }).lean()) as { _id?: unknown } | null;
    assert.ok(legacyCatalog, 'legacy catalog product missing in approved DB');
    legacyCatalogId = String(legacyCatalog._id);
    assert.equal(
      await publicReservation.isPublicUrlReservationReady(),
      true,
      'public URL reservation registry is not ready'
    );

    for (const checkpoint of CHECKPOINTS) {
      try {
        await runCrashScenario(checkpoint);
        report(checkpoint, 'PASS');
      } catch (error) {
        report(checkpoint, 'FAIL', assertionMessage(error));
      }
    }
    for (const checkpoint of CUSTOMER_CHECKPOINTS) {
      try {
        await runCustomerCrashScenario(checkpoint, {
          slowPair: checkpoint === 'customer-simultaneous-recovery',
        });
        report(checkpoint, 'PASS');
      } catch (error) {
        report(checkpoint, 'FAIL', assertionMessage(error));
      }
    }
    try {
      await runCrashScenario('after-claim', { label: 'simultaneous-recovery', slowPair: true });
      report('simultaneous-recovery', 'PASS');
    } catch (error) {
      report('simultaneous-recovery', 'FAIL', assertionMessage(error));
    }
    try {
      assert.deepEqual(
        responseMetadataGaps,
        [],
        `assignment responses with empty publicSlug: ${responseMetadataGaps.length}`
      );
      assert.deepEqual(
        idempotencyMetadataGaps,
        [],
        `idempotency records with empty publicSlug metadata: ${idempotencyMetadataGaps.length}`
      );
      report('publicslug-metadata', 'PASS');
    } catch (error) {
      report('publicslug-metadata', 'FAIL', assertionMessage(error));
    }
  } catch (error) {
    const detail = `setup: ${assertionMessage(error)}`;
    for (const scenario of SCENARIOS) report(scenario, 'FAIL', detail);
  } finally {
    await cleanup();
    const passed = results.filter((row) => row.status === 'PASS').length;
    const failed = results.filter((row) => row.status === 'FAIL').length;
    const artifact = {
      prefix: PREFIX,
      generatedAt: new Date().toISOString(),
      target: target ? { host: APPROVED_HOST, port: APPROVED_PORT, db: APPROVED_DB } : null,
      counts: { passed, failed, total: results.length, expected: SCENARIOS.length },
      scenarios: results.map((row) => ({
        scenario: row.scenario,
        status: row.status,
        ...(row.detail ? { detail: redact(row.detail) } : {}),
      })),
      cleanup: cleanupNotes,
      responseMetadataGaps: responseMetadataGaps.map((entry) => redact(entry)),
      idempotencyMetadataGaps: idempotencyMetadataGaps.map((entry) => redact(entry)),
      notes: [
        'Real direct-assignment and customer-creation services were invoked in child processes; SIGKILL was injected at model hooks.',
        'Customer scenarios never pre-create a customer; each retry calls createCustomerWithProducts with the same operation key and payload.',
        'Test leases were expired explicitly; no 2-minute wait and no polling loops.',
        'Public URL reservations were retired, never deleted; permanent counters retained.',
        'Child workers received a local-only environment; no secrets, plaintext credentials, names, emails or URLs were emitted.',
        'No duplicate notification or external effects were observed: these isolated service calls do not invoke a notification service.',
      ],
    };
    const artifactPath = process.env.CRASH_RESULT_PATH
      ? path.resolve(process.env.CRASH_RESULT_PATH)
      : path.join(os.tmpdir(), `${PREFIX}-crash-result.json`);
    try {
      fs.writeFileSync(artifactPath, `${JSON.stringify(artifact, null, 2)}\n`, 'utf8');
      console.log(`ARTIFACT ${artifactPath}`);
    } catch (error) {
      console.log(`ARTIFACT_FAILED ${redact(assertionMessage(error))}`);
    }
    console.log(`RESULT: ${passed} passed, ${failed} failed`);
    process.exitCode = failed > 0 ? 1 : 0;
  }
}

void main();
