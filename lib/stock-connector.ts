import { createHash, timingSafeEqual } from 'node:crypto';
import { mongoDb } from '@/lib/store-mongo';

/**
 * موصل دفتر المخزن (stock-cycle) — **قراءة بس**.
 *
 * الجلسة المحفوظة بتقرا من الـREST API بتاع دفتر المخزن، والقراءة الوحيدة
 * المسموحة هي عرض `product_stock`. مفيش هنا أي كتابة على دفتر المخزن: مفيش
 * insert ولا update ولا delete ولا rpc — لو حاولت تضيف واحدة، هتكون في الملف
 * ده وبتبان. العملية الوحيدة اللي بتغيّر حاجة هي تجديد الجلسة نفسها (Supabase
 * بيدوّر الـrefresh token كل مرة)، وده بيحصل من مسار الكرون أو مسار الإدارة —
 * **مش** من مسار الويدجت.
 *
 * التوكن اللي في لينك الويدجت بيتخزن كـsha256 في مستند اللوحة، ومش بيقدر
 * يعمل أي حاجة غير إنه يقرا الأرقام الخمسة.
 */

export const WIDGET_DOC = 'widget-stock';
const COLL = 'state';

const SB_URL =
  process.env.STOCK_SUPABASE_URL || 'https://c--91fba8ac-a588-4c5a-8d0a-eced1e9e081f-prod.lovable.cloud';
const SB_KEY = process.env.STOCK_SUPABASE_KEY || 'sb_publishable_OVsPf8IHCeTDPvEcXUaXyQ_58vNbDxf';

const FRESH_MS = 10 * 60 * 1000; // الأرقام تعتبر طرية ١٠ دقايق
const LOCK_MS = 60 * 1000; // قفل التجديد
const TOP = 4; // عدد الأصناف اللي بترجع في القايمة

export type StockRow = {
  name?: unknown;
  unit?: unknown;
  min_qty?: unknown;
  stock?: unknown;
  is_active?: unknown;
};

export type Session = { access_token?: string; refresh_token?: string; expires_at?: number };

export type WidgetItem = { n: string; s: number; u: string; m: number };

export type WidgetPayload = {
  total: number;
  low: number;
  zero: number;
  items: WidgetItem[];
  at: string | null;
};

function num(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

/** بصمة التوكن. اللي بيتخزن في الداتابيز هي البصمة، مش التوكن نفسه. */
export function hashToken(token: string): string {
  return createHash('sha256').update(String(token)).digest('hex');
}

/** مقارنة بوقت ثابت بين بصمة مخزنة وتوكن جاي من الطلب. */
export function tokenMatches(storedHash: unknown, token: string): boolean {
  const a = Buffer.from(String(storedHash || ''), 'utf8');
  const b = Buffer.from(hashToken(token), 'utf8');
  return a.length === b.length && a.length > 0 && timingSafeEqual(a, b);
}

/** الأرقام اللي الويدجت بتعرضها، ومفيش غيرها. */
export function buildPayload(rows: StockRow[], at: string | null): WidgetPayload {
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

/** بيعيد بناء الشكل الخمسة بالحروف اللي الويدجت بيعرفها، ومش بيسرّب أي حقل تاني. */
function pickPayload(raw: any): WidgetPayload {
  const items: WidgetItem[] = Array.isArray(raw?.items)
    ? raw.items.slice(0, TOP).map((x: any) => ({
        n: String(x?.n ?? ''),
        s: num(x?.s),
        u: String(x?.u ?? ''),
        m: num(x?.m),
      }))
    : [];
  return {
    total: num(raw?.total),
    low: num(raw?.low),
    zero: num(raw?.zero),
    items,
    at: typeof raw?.at === 'string' ? raw.at : null,
  };
}

/* ---------- مسار الويدجت: قراءة بس ---------- */

/**
 * القراءة الوحيدة اللي مسار الويدجت بيعملها: بيقرا المستند، بيقارن بصمة
 * التوكن، بيرجّع الأرقام الخمسة. مفيش كتابة هنا خالص — لا جلسة، لا قفل،
 * لا تحديث وقت. التوكن ما بيقدرش يغيّر أي حاجة في المستند.
 */
export async function readWidgetPayload(token: string): Promise<WidgetPayload | null> {
  if (!token || token.length < 24) return null;
  const coll = (await mongoDb()).collection(COLL);
  const doc: any = await coll.findOne(
    { _id: WIDGET_DOC as any },
    { projection: { tokenHash: 1, payload: 1 } },
  );
  if (!doc?.tokenHash || !tokenMatches(doc.tokenHash, token)) return null;
  return pickPayload(doc.payload);
}

/* ---------- موصل المخزن: قراءة من دفتر المخزن + تجديد جلسته ---------- */

/** العملية الوحيدة على دفتر المخزن: قراءة عرض product_stock. GET وبس. */
export async function readStockRows(accessToken: string): Promise<StockRow[]> {
  const url = `${SB_URL}/rest/v1/product_stock?select=code,name,unit,min_qty,is_active,stock&order=code.asc&limit=5000`;
  const res = await fetch(url, {
    method: 'GET',
    headers: { apikey: SB_KEY, authorization: `Bearer ${accessToken}` },
    cache: 'no-store',
  });
  if (!res.ok) throw new Error(`stock ${res.status}`);
  const rows = await res.json();
  if (!Array.isArray(rows)) throw new Error('bad rows');
  return rows as StockRow[];
}

/** تجديد الجلسة المحفوظة بالـrefresh token اللي جوّاها. */
export async function refreshSession(session: Session): Promise<Session> {
  if (!session.refresh_token) throw new Error('no session');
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

export type RefreshResult = { refreshed: boolean; reason?: string; at?: string | null; total?: number };

/**
 * بيجدّد الأرقام من دفتر المخزن ويحفظها في المستند. بيتنادى من مسار الكرون
 * ومسار الإدارة بس — مش من مسار الويدجت. قفل بسيط عشان طلبين ما يجدّدوش مع بعض.
 */
export async function refreshStored(force = false): Promise<RefreshResult> {
  const coll = (await mongoDb()).collection(COLL);
  let doc: any = await coll.findOne({ _id: WIDGET_DOC as any });
  if (!doc) return { refreshed: false, reason: 'no widget doc' };
  const age = doc.updatedAt ? Date.now() - new Date(doc.updatedAt).getTime() : Infinity;
  if (!force && age <= FRESH_MS) return { refreshed: false, reason: 'fresh', at: doc.payload?.at ?? null };

  const now = Date.now();
  const lockAt = doc?.lockAt ? new Date(doc.lockAt).getTime() : 0;
  if (lockAt && now - lockAt < LOCK_MS) return { refreshed: false, reason: 'locked', at: doc.payload?.at ?? null };
  const claim = await coll.updateOne(
    { _id: WIDGET_DOC as any, lockAt: doc?.lockAt ?? null },
    { $set: { lockAt: new Date() } },
  );
  if (claim?.matchedCount !== 1) return { refreshed: false, reason: 'locked', at: doc.payload?.at ?? null };

  try {
    let session: Session = doc?.session || {};
    if (!session.refresh_token) throw new Error('no session');
    if (!session.expires_at || num(session.expires_at) * 1000 < Date.now() + 120000) {
      session = await refreshSession(session);
    }
    let rows: StockRow[];
    try {
      rows = await readStockRows(String(session.access_token || ''));
    } catch {
      session = await refreshSession(session);
      rows = await readStockRows(String(session.access_token || ''));
    }
    const payload = buildPayload(rows, new Date().toISOString());
    await coll.updateOne(
      { _id: WIDGET_DOC as any },
      { $set: { payload, session, updatedAt: new Date(), ok: true, lastError: null, lockAt: null } },
    );
    return { refreshed: true, at: payload.at, total: payload.total };
  } catch (err: any) {
    await coll.updateOne(
      { _id: WIDGET_DOC as any },
      {
        $set: { lockAt: null, ok: false, lastError: String(err?.message || err).slice(0, 200) },
        $inc: { fails: 1 },
      },
    );
    return { refreshed: false, reason: String(err?.message || err).slice(0, 200) };
  }
}

/* ---------- الإدارة: بتتنادى من مسار الإدارة بس ---------- */

/** توكن قراءة جديد للويدجت. القديم بيموت في نفس اللحظة (البصمة بتتغيّر). */
export async function rotateReadToken(token: string): Promise<void> {
  const coll = (await mongoDb()).collection(COLL);
  await coll.updateOne(
    { _id: WIDGET_DOC as any },
    { $set: { tokenHash: hashToken(token), rotatedAt: new Date() }, $unset: { token: '' } },
    { upsert: true },
  );
}

/** تركيب جلسة دفتر المخزن أو استبدالها. من مسار الإدارة بس. */
export async function seedSession(session: Session): Promise<boolean> {
  if (!session?.refresh_token) return false;
  const coll = (await mongoDb()).collection(COLL);
  const clean: Session = {
    access_token: String(session.access_token || ''),
    refresh_token: String(session.refresh_token),
    expires_at: num(session.expires_at),
  };
  await coll.updateOne(
    { _id: WIDGET_DOC as any },
    { $set: { session: clean, updatedAt: new Date(0), lockAt: null, ok: false, lastError: null } },
    { upsert: true },
  );
  return true;
}

export type WidgetStatus = {
  hasToken: boolean;
  hasSession: boolean;
  at: string | null;
  updatedAt: string | null;
  ok: boolean | null;
  lastError: string | null;
  rotatedAt: string | null;
};

export async function widgetStatus(): Promise<WidgetStatus | null> {
  const coll = (await mongoDb()).collection(COLL);
  const doc: any = await coll.findOne({ _id: WIDGET_DOC as any });
  if (!doc) return null;
  return {
    hasToken: Boolean(doc.tokenHash),
    hasSession: Boolean(doc.session?.refresh_token),
    at: typeof doc.payload?.at === 'string' ? doc.payload.at : null,
    updatedAt: doc.updatedAt ? new Date(doc.updatedAt).toISOString() : null,
    ok: typeof doc.ok === 'boolean' ? doc.ok : null,
    lastError: doc.lastError ? String(doc.lastError).slice(0, 200) : null,
    rotatedAt: doc.rotatedAt ? new Date(doc.rotatedAt).toISOString() : null,
  };
}
