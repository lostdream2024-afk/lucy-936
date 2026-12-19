import { NextResponse } from 'next/server';
import { checkApiKey } from '@/lib/auth';
import { refreshStored } from '@/lib/stock-connector';

export const dynamic = 'force-dynamic';

/**
 * تحديث أرقام المخزن للويدجت. Vercel cron بينده بـ
 * `Authorization: Bearer $CRON_SECRET`، والتشغيل اليدوي ممكن بـx-api-key.
 *
 * ده المكان الوحيد اللي بيجدّد جلسة دفتر المخزن تلقائيًا — مسار الويدجت
 * مابيلمسش الجلسة خالص.
 */
export async function GET(req: Request) {
  const bearer = req.headers.get('authorization') || '';
  const secret = process.env.CRON_SECRET || '';
  const okCron = Boolean(secret) && bearer === `Bearer ${secret}`;
  const okKey = checkApiKey(req.headers.get('x-api-key'));
  if (!okCron && !okKey) {
    return NextResponse.json({ error: 'unauthorized' }, { status: 401 });
  }
  const result = await refreshStored();
  return NextResponse.json(result, { headers: { 'cache-control': 'no-store' } });
}
