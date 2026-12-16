import { NextResponse, type NextRequest } from 'next/server';
import { DateTime } from 'luxon';
import { getViewer } from '@/server/data';
import { getBoxUsage } from '@/server/orders';
import { boxUsageToCsv } from '@/domain/orders/box-usage';
import { BUSINESS_TZ, businessToday } from '@/lib/datetime';

export const dynamic = 'force-dynamic';

/**
 * Informes › Cajas as a spreadsheet: the same 12 months as the screen.
 * Takes the capability every export takes; the database function checks
 * reports.view and RLS still decides rows.
 */
export async function GET(request: NextRequest) {
  const viewer = await getViewer();
  if (!viewer || viewer.profile.status !== 'approved' || !viewer.can('reports.export')) {
    return new NextResponse('Not authorized', { status: 403 });
  }

  const current = DateTime.fromISO(businessToday(), { zone: BUSINESS_TZ }).toFormat('yyyy-MM');
  const asked = request.nextUrl.searchParams.get('month') ?? '';
  const month = /^\d{4}-(0[1-9]|1[0-2])$/.test(asked) && asked <= current ? asked : current;

  const report = await getBoxUsage(month, 12, current);
  const csv = boxUsageToCsv(report, {
    box: 'Caja',
    total: 'Total',
    average: 'Promedio al mes',
    pending: 'Sin enviar aún',
    all: 'Todas las cajas',
  });

  return new NextResponse(`\uFEFF${csv}`, {
    headers: {
      // The BOM makes Excel read UTF-8.
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="cajas-por-mes-hasta-${month}.csv"`,
    },
  });
}
