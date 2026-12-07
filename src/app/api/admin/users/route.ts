import { NextRequest, NextResponse } from 'next/server';
import { connectDB } from '@/lib/db';
import { requireAdminStrict } from '@/lib/auth';
import { fail, rateLimitFailure } from '@/lib/api';
import User from '@/models/User';
import Profile from '@/models/Profile';
import Card from '@/models/Card';
import CatalogProduct from '@/models/CatalogProduct';
import { check } from '@/lib/rate-limit';
import { TWO_PROFILE_STANDEE_SLUG } from '@/lib/services/two-profile-standee';
import { createCustomerSchema } from '@/lib/validation/catalog';
import { createCustomerWithProducts } from '@/lib/services/customer-creation';
import { literalSearchRegExp, normalizeSearchInput } from '@/lib/search';

export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest) {
  try {
const admin = await requireAdminStrict(request);
    if (admin.kind === 'unauthorized') return fail(401, 'UNAUTHORIZED', 'Unauthorized');
    if (admin.kind === 'forbidden') return fail(403, 'FORBIDDEN', 'Forbidden');

    await connectDB();
    const { search, sort = 'createdAt', order = 'desc' } = Object.fromEntries(
      new URL(request.url).searchParams
    );

    const normalizedSearch = normalizeSearchInput(typeof search === 'string' ? search : null);
    if (!normalizedSearch.ok) {
      return fail(400, 'VALIDATION_ERROR', 'Search term is too long');
    }
    const query: Record<string, unknown> = { role: 'customer' };
    if (normalizedSearch.value) {
      const regex = literalSearchRegExp(normalizedSearch.value);
      query.$or = [
        { name: { $regex: regex } },
        { email: { $regex: regex } },
      ];
    }

    const sortOptions: Record<string, 1 | -1> = { [sort as string]: order === 'desc' ? -1 : 1 };

    const users = await User.find(query)
      .select('-passwordHash')
      .sort(sortOptions)
      .lean();

    const userIds = users.map((u) => u._id);

    const [profiles, cards] = await Promise.all([
      Profile.find({ userId: { $in: userIds } }).lean(),
      Card.find({ assignedUserId: { $in: userIds } }).lean(),
    ]);

    const profileMap = new Map(profiles.map((p) => [p.userId.toString(), p]));
    const cardGroups = new Map<string, Record<string, unknown>[]>();
    for (const c of cards) {
      const owner = c.assignedUserId?.toString();
      if (!owner) continue;
      const list = cardGroups.get(owner) ?? [];
      list.push(c);
      cardGroups.set(owner, list);
    }

    const enrichedUsers = users.map((u: Record<string, unknown>) => {
      const userCards = cardGroups.get((u._id as { toString(): string }).toString()) ?? [];
      return {
        ...u,
        profile: profileMap.get((u._id as { toString(): string }).toString()) || null,
        cards: userCards,
        card: userCards[0] ?? null,
      };
    });

    return NextResponse.json({ users: enrichedUsers });
  } catch (error) {
    console.error('Admin users error:', error);
    return fail(500, 'INTERNAL_ERROR', 'Internal server error');
  }
}

export async function POST(request: NextRequest) {
  try {
    const admin = await requireAdminStrict(request);
    if (admin.kind === 'unauthorized') return fail(401, 'UNAUTHORIZED', 'Unauthorized');
    if (admin.kind === 'forbidden') return fail(403, 'FORBIDDEN', 'Forbidden');

    await connectDB();

    const body = await request.json().catch(() => null);
    const parsed = createCustomerSchema.safeParse(body);
    if (!parsed.success) {
      return fail(400, 'VALIDATION_ERROR', 'Invalid input', parsed.error.flatten().fieldErrors);
    }

    const requestedProducts = await CatalogProduct.find({
      _id: { $in: parsed.data.products.map((product) => product.catalogProductId) },
    })
      .select('slug')
      .lean<{ slug?: string }[]>();
    if (requestedProducts.some((product) => product.slug === TWO_PROFILE_STANDEE_SLUG)) {
      const limit = await check(`admin-two-profile-assign:${admin.user._id}`, 10, 60_000);
      const limited = rateLimitFailure(limit, 'Too many two-profile standee assignments');
      if (limited) return limited;
    }

    const result = await createCustomerWithProducts({
      name: parsed.data.name,
      email: parsed.data.email,
      password: parsed.data.password,
      urlSlug: parsed.data.urlSlug,
      products: parsed.data.products,
      assignedBy: admin.user._id,
    });

    if (!result.ok) {
      const code =
        result.status === 404 ? 'NOT_FOUND' : result.status === 409 ? 'CONFLICT' : 'BAD_REQUEST';
      return fail(result.status as 400 | 404 | 409, code, result.error);
    }

    return NextResponse.json(result.data, { status: 201 });
  } catch (error) {
    console.error('Admin create user error:', error);
    return fail(500, 'INTERNAL_ERROR', 'Internal server error');
  }
}
