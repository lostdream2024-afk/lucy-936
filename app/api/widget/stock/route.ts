import { NextResponse } from 'next/server';
import { timingSafeEqual } from 'node:crypto';
import { mongoDb } from '@/lib/store-mongo';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

/**
 * مسار الويدجت: بيرجّع أرقام المخزن بس — كام صنف تحت حد الطلب، وكام على صفر،
 * وإجمالي الأصناف، وأول كام صنف محتاجين طلب. مفيش أسعار ولا موردين ولا أي حاجة
 * تانية. التوكن في اللينك هو الحاجة الوحيدة اللي بتحمي المسار: من غيره المسار
 * بيرجع 404 ومش بيقول حاجة.
 *
 * الأرقام بتيجي من دفتر المخزن (stock-cycle) عن طريق جلسته: التوكن بتاع الجلسة
 * محفوظ في نفس مستند اللوحة على Mongo، والمسار بيجدّده لوحده كل ما تدخل عليه
 * بعد ما الأرقام تقدم. لو التجديد فشل، بيرجّع آخر أرقام معروفة ومعاها وقتها.
 */

const ID = 'widget-stock';
const COLL = 'state';
const SB_URL =
  process.env.STOCK_SUPABASE_URL || 'https://c--91fba8ac-a588-4c5a-8d0a-eced1e9e081f-prod.lovable.cloud';
const SB_KEY = process.env.STOCK_SUPABASE_KEY || 'sb_publishable_OVsPf8IHCeTDPvEcXUaXyQ_58vNbDxf';

const FRESH_MS = 10 * 60 * 1000; // الأرقام تعتبر طرية ١٠ دقايق
const LOCK_MS = 60 * 1000; // قفل التجديد
const TOP = 4; // عدد الأصناف اللي بترجع في القايمة

type Row = { name?: unknown; unit?: unknown; min_qty?: unknown; stock?: unknown; is_active?: unknown };
type Session = { access_token?: string; refresh_token?: string; expires_at?: number };

function num(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function same(a: string, b: string): boolean {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
}

function notFound() {
  return new NextResponse('Not found', { status: 404, headers: { 'cache-control': 'no-store' } });
}

/** الأرقام اللي الويدجت بتعرضها، ومفيش غيرها. */
function buildPayload(rows: Row[], at: string) {
  const active = rows.filter((r) => r.is_active !== false);
  const low: { n: string; s: number; u: string; m: number; ratio: number }[] = [];
  let zero = 0;
  for (const r of active) {
    const s = num(r.stock);
    const m = num(r.min_qty);
    if (s <= 0) zero += 1;
    if (m > 0 && s <= m) {
      low.push({ n: String(r.name ?? '').trim(), s, u: String(r.unit ?? '').trim(), m, ratio: s / m });
    }
  }
  low.sort((a, b) => a.ratio - b.ratio || b.m - a.m);
  return {
    total: active.length,
    low: low.length,
    zero,
    items: low.slice(0, TOP).map((x) => ({ n: x.n, s: x.s, u: x.u, m: x.m })),
    at,
  };
}

async function newSession(session: Session): Promise<Session> {
  const res = await fetch(`${SB_URL}/auth/v1/token?grant_type=refresh_token`, {
    method: 'POST',
    headers: { apikey: SB_KEY, 'content-type': 'application/json' },
    body: JSON.stringify({ refresh_token: session.refresh_token }),
    cache: 'no-store',
  });
  if (!res.ok) throw new Error(`refresh ${res.status}`);
  const j: any = await res.json();
  if (!j?.access_token) throw new Error('no access token');
  return {
    access_token: String(j.access_token),
    refresh_token: String(j.refresh_token || session.refresh_token),
    expires_at: num(j.expires_at) || Math.floor(Date.now() / 1000) + num(j.expires_in || 3600),
  };
}

async function readRows(accessToken: string): Promise<Row[]> {
  const url = `${SB_URL}/rest/v1/product_stock?select=code,name,unit,min_qty,is_active,stock&order=code.asc&limit=5000`;
  const res = await fetch(url, {
    headers: { apikey: SB_KEY, authorization: `Bearer ${accessToken}` },
    cache: 'no-store',
  });
  if (!res.ok) throw new Error(`stock ${res.status}`);
  const rows = await res.json();
  if (!Array.isArray(rows)) throw new Error('bad rows');
  return rows as Row[];
}

/** بيجدّد الأرقام من دفتر المخزن. قفل بسيط على المستند عشان طلبين ما يجدّدوش مع بعض. */
async function refresh(coll: any, doc: any): Promise<any> {
  const now = Date.now();
  const lockAt = doc?.lockAt ? new Date(doc.lockAt).getTime() : 0;
  if (lockAt && now - lockAt < LOCK_MS) return doc;
  const claim = await coll.updateOne(
    { _id: ID, lockAt: doc?.lockAt ?? null },
    { $set: { lockAt: new Date() } },
  );
  if (claim?.matchedCount !== 1) return doc;
  try {
    let session: Session = doc?.session || {};
    if (!session.refresh_token) throw new Error('no session');
    if (!session.expires_at || num(session.expires_at) * 1000 < now + 120000) {
      session = await newSession(session);
    }
    let rows: Row[];
    try {
      rows = await readRows(String(session.access_token || ''));
    } catch {
      session = await newSession(session);
      rows = await readRows(String(session.access_token || ''));
    }
    const payload = buildPayload(rows, new Date().toISOString());
    await coll.updateOne(
      { _id: ID },
      { $set: { payload, session, updatedAt: new Date(), ok: true, lastError: null, lockAt: null } },
    );
    return await coll.findOne({ _id: ID });
  } catch (err: any) {
    await coll.updateOne(
      { _id: ID },
      { $set: { lockAt: null, ok: false, lastError: String(err?.message || err).slice(0, 200) }, $inc: { fails: 1 } },
    );
    return doc;
  }
}

export async function GET(req: Request) {
  const token = new URL(req.url).searchParams.get('k') || '';
  if (token.length < 24) return notFound();
  const coll = (await mongoDb()).collection(COLL);
  let doc: any = await coll.findOne({ _id: ID as any });
  if (!doc || !doc.token || !same(String(doc.token), token)) return notFound();
  const age = doc.updatedAt ? Date.now() - new Date(doc.updatedAt).getTime() : Infinity;
  if (age > FRESH_MS && doc.session?.refresh_token) doc = (await refresh(coll, doc)) || doc;
  const payload = doc.payload || { total: 0, low: 0, zero: 0, items: [], at: null };
  return NextResponse.json(payload, { headers: { 'cache-control': 'no-store' } });
}

/**
 * تركيب أول مرة (أو تصليح الجلسة): لازم نفس التوكن. من غيره 404 زي القراءة.
 * الجسم: { token, session: { access_token, refresh_token, expires_at } }
 */
export async function POST(req: Request) {
  let body: any;
  try {
    body = JSON.parse(await req.text());
  } catch {
    return notFound();
  }
  const token = String(body?.token || '');
  if (token.length < 24) return notFound();
  const session: Session = body?.session || {};
  if (!session.refresh_token) return notFound();
  const coll = (await mongoDb()).collection(COLL);
  const existing: any = await coll.findOne({ _id: ID as any });
  if (existing && !same(String(existing.token || ''), token)) return notFound();
  let payload: any = null;
  try {
    const rows = await readRows(String(session.access_token || ''));
    payload = buildPayload(rows, new Date().toISOString());
  } catch {
    payload = null;
  }
  const next: any = {
    token,
    session,
    payload: payload || existing?.payload || null,
    updatedAt: payload ? new Date() : existing?.updatedAt || null,
    ok: Boolean(payload),
    lockAt: null,
  };
  if (existing) await coll.updateOne({ _id: ID as any }, { $set: next });
  else await coll.insertOne({ _id: ID as any, ...next, createdAt: new Date() });
  return NextResponse.json({ ok: true, seeded: Boolean(payload) }, { headers: { 'cache-control': 'no-store' } });
}

export async function OPTIONS() {
  return new NextResponse(null, {
    status: 204,
    headers: {
      'access-control-allow-origin': '*',
      'access-control-allow-methods': 'GET,POST,OPTIONS',
      'access-control-allow-headers': 'content-type',
      'cache-control': 'no-store',
    },
  });
}
