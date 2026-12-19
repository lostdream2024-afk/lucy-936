import { NextResponse } from 'next/server';
import { readWidgetPayload } from '@/lib/stock-connector';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

/**
 * مسار الويدجت — **قراءة بس**.
 *
 * بيرجّع خمس حاجات وبس: total، low، zero، items، at. مفيش أسعار ولا موردين
 * ولا أي بيانات تانية من اللوحة.
 *
 * التوكن اللي في اللينك (`?k=`) توكن قراءة: بيتقارن ببصمة sha256 محفوظة في
 * مستند اللوحة، ومالوش أي سلطة تانية. المسار ده **مابيكتبش حاجة** في الداتابيز:
 * مابيغيّرش الجلسة، مابيزرعش جلسة، مابيدوّرش توكن، ومابيقفلش قفل. التركيب
 * والتصليح والتدوير كلهم في مسار الإدارة بتوقيع مختلف، وأي طريقة غير GET هنا
 * بترجع 404 زي التوكن الغلط بالظبط.
 */

function gone() {
  return new NextResponse('Not found', { status: 404, headers: { 'cache-control': 'no-store' } });
}

export async function GET(req: Request) {
  const token = new URL(req.url).searchParams.get('k') || '';
  let payload;
  try {
    payload = await readWidgetPayload(token);
  } catch {
    return gone();
  }
  if (!payload) return gone();
  return NextResponse.json(payload, {
    headers: { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' },
  });
}

/** أي كتابة على مسار الويدجت مرفوضة تمامًا — مفيش تركيب ولا تصليح جلسة من هنا. */
export async function POST() {
  return gone();
}
export async function PUT() {
  return gone();
}
export async function PATCH() {
  return gone();
}
export async function DELETE() {
  return gone();
}

export async function OPTIONS() {
  return new NextResponse(null, {
    status: 204,
    headers: {
      'access-control-allow-origin': '*',
      'access-control-allow-methods': 'GET,OPTIONS',
      'access-control-allow-headers': 'content-type',
      'cache-control': 'no-store',
    },
  });
}
