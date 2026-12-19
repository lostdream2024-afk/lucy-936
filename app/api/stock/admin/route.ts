import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { NextResponse } from 'next/server';
import { refreshStored, rotateReadToken, seedSession, widgetStatus } from '@/lib/stock-connector';

export const dynamic = 'force-dynamic';

/**
 * مسار الإدارة بتاع الويدجت — توقيع مختلف تمامًا عن توكن القراءة.
 *
 * التوقيع: هيدر `x-admin-key` بيتقارن بـ`WIDGET_ADMIN_KEY` (متغير بيئة على
 * Vercel). لو المتغير مش متظبط، المسار مش موجود أصلًا (404) — مش بيفتح.
 *
 * الأفعال: status | rotate | seed | refresh.
 * مفيش أي فعل هنا بيترجّع من مسار الويدجت: مسار الويدجت بيرفض أي POST.
 */

function json(body: unknown, status = 200) {
  return NextResponse.json(body, { status, headers: { 'cache-control': 'no-store' } });
}

function digest(v: string): Buffer {
  return createHash('sha256').update(String(v)).digest();
}

function same(a: string, b: string): boolean {
  const x = digest(a);
  const y = digest(b);
  return timingSafeEqual(x, y);
}

export async function POST(req: Request) {
  const admin = process.env.WIDGET_ADMIN_KEY || '';
  const given = req.headers.get('x-admin-key') || '';
  if (admin.length < 32 || !given || !same(admin, given)) {
    return json({ error: 'Not found' }, 404);
  }

  let body: any = {};
  try {
    body = JSON.parse((await req.text()) || '{}');
  } catch {
    return json({ error: 'bad json' }, 400);
  }
  const action = String(body?.action || 'status');

  if (action === 'status') {
    return json({ ok: true, widget: await widgetStatus() });
  }

  if (action === 'rotate') {
    const token = String(body?.token || '') || randomBytes(32).toString('hex');
    if (token.length < 32) return json({ error: 'token too short' }, 400);
    await rotateReadToken(token);
    return json({ ok: true, token, widget: await widgetStatus() });
  }

  if (action === 'seed') {
    const session = body?.session || {};
    if (!session?.refresh_token) return json({ error: 'session.refresh_token required' }, 400);
    await seedSession(session);
    const refreshed = await refreshStored(true);
    return json({ ok: true, refreshed, widget: await widgetStatus() });
  }

  if (action === 'refresh') {
    const refreshed = await refreshStored(true);
    return json({ ok: true, refreshed, widget: await widgetStatus() });
  }

  return json({ error: 'unknown action' }, 400);
}
