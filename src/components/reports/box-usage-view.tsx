'use client';

import Link from 'next/link';
import { ChevronLeft, ChevronRight, Download } from 'lucide-react';
import { useI18n } from '@/i18n';
import { cn } from '@/lib/utils';
import { Card, EmptyState } from '@/components/ui/primitives';
import { usePendingNav } from '@/components/ui/use-pending-nav';
import { shiftMonth, type BoxUsageReport } from '@/domain/orders/box-usage';
import { ReportHeader } from './report-shell';

/**
 * Informes › Cajas: one row per box type, one column per month (12 months
 * ending with `lastMonth`), total, average per full month and boxes on
 * orders not shipped yet. The arrows move the window by a year.
 */
export function BoxUsageView({
  report,
  lastMonth,
  currentMonth,
  canExport,
}: {
  report: BoxUsageReport;
  lastMonth: string;
  currentMonth: string;
  canExport: boolean;
}) {
  const { t, locale } = useI18n();
  const nav = usePendingNav();
  const href = (month: string) => `/admin/reports?tab=boxes&month=${month}`;
  const monthName = (m: string, withYear: boolean) =>
    new Date(`${m}-15T12:00:00Z`).toLocaleDateString(locale, withYear ? { month: 'short', year: '2-digit' } : { month: 'long', year: 'numeric' });
  const next = shiftMonth(lastMonth, 12);
  const latest = next > currentMonth ? currentMonth : next;
  const fmt = (n: number) => n.toLocaleString(locale);

  return (
    <>
      <ReportHeader
        tab="boxes"
        action={
          canExport && report.lines.length > 0 && report.months.length > 0 ? (
            <a
              href={`/admin/reports/boxes-export?month=${lastMonth}`}
              className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-surface px-2.5 py-1.5 text-[13px] font-medium text-muted transition-colors hover:text-fg"
            >
              <Download className="h-3.5 w-3.5" aria-hidden />
              {t('report.exportCsv')}
            </a>
          ) : undefined
        }
      />
      <p className="-mt-2 mb-3 text-[12.5px] text-muted">{t('report.boxesHint')}</p>

      <div className="mb-4 flex items-center gap-1">
        {report.firstMonth !== null && shiftMonth(lastMonth, -11) > report.firstMonth ? (
          <Link
            {...nav.linkProps(href(shiftMonth(lastMonth, -12)))}
            aria-label={t('calendar.prev')}
            className="inline-flex h-9 w-9 items-center justify-center rounded-lg text-muted hover:bg-surface-2 hover:text-fg"
          >
            <ChevronLeft className="h-4 w-4" aria-hidden />
          </Link>
        ) : (
          <span className="inline-flex h-9 w-9" aria-hidden />
        )}
        <span className="min-w-[230px] text-center text-[14px] font-semibold capitalize">
          {monthName(report.months[0] ?? lastMonth, false)} – {monthName(lastMonth, false)}
        </span>
        {lastMonth < currentMonth ? (
          <Link
            {...nav.linkProps(href(latest))}
            aria-label={t('calendar.next')}
            className="inline-flex h-9 w-9 items-center justify-center rounded-lg text-muted hover:bg-surface-2 hover:text-fg"
          >
            <ChevronRight className="h-4 w-4" aria-hidden />
          </Link>
        ) : (
          <span className="inline-flex h-9 w-9" aria-hidden />
        )}
      </div>

      <div className={cn('transition-opacity', nav.pending && 'pointer-events-none opacity-50')} aria-busy={nav.pending}>
        {report.lines.length === 0 || report.months.length === 0 ? (
          <EmptyState title={t('report.boxesEmpty')} body={t('report.boxesEmptyBody')} />
        ) : (
          <>
            <Card className="overflow-hidden">
              <div className="overflow-x-auto">
                <table className="w-full min-w-[720px] text-[13px]">
                  <thead>
                    <tr className="border-b border-border text-[11.5px] uppercase text-subtle">
                      <th className="sticky left-0 bg-surface px-3.5 py-2 text-left font-medium">{t('report.boxesBox')}</th>
                      {report.months.map((m) => (
                        <th key={m} className="whitespace-nowrap px-2 py-2 text-right font-medium">
                          {monthName(m, true)}
                        </th>
                      ))}
                      <th className="px-2 py-2 text-right font-medium">{t('report.boxesTotal')}</th>
                      <th className="px-2 py-2 text-right font-medium">{t('report.boxesAverage')}</th>
                      <th className="px-3.5 py-2 text-right font-medium">{t('report.boxesPending')}</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border">
                    {report.lines.map((l) => (
                      <tr key={l.boxTypeId}>
                        <td className="sticky left-0 max-w-[200px] truncate bg-surface px-3.5 py-2 font-medium">
                          {l.name}
                          {!l.isActive && <span className="ml-1.5 text-[11.5px] font-normal text-subtle">({t('report.boxesRetired')})</span>}
                        </td>
                        {l.perMonth.map((n, i) => (
                          <td key={report.months[i]} className={cn('px-2 py-2 text-right tabular', n === 0 ? 'text-subtle' : 'text-muted')}>
                            {fmt(n)}
                          </td>
                        ))}
                        <td className="px-2 py-2 text-right tabular font-medium">{fmt(l.total)}</td>
                        <td className="px-2 py-2 text-right tabular font-semibold">{l.average === null ? '—' : fmt(l.average)}</td>
                        <td className="px-3.5 py-2 text-right tabular text-muted">{l.pending ? fmt(l.pending) : '—'}</td>
                      </tr>
                    ))}
                    <tr className="bg-surface-2 font-semibold">
                      <td className="sticky left-0 bg-surface-2 px-3.5 py-2">{t('report.boxesAll')}</td>
                      {report.totals.perMonth.map((n, i) => (
                        <td key={report.months[i]} className="px-2 py-2 text-right tabular">{fmt(n)}</td>
                      ))}
                      <td className="px-2 py-2 text-right tabular">{fmt(report.totals.total)}</td>
                      <td className="px-2 py-2 text-right tabular">{report.totals.average === null ? '—' : fmt(report.totals.average)}</td>
                      <td className="px-3.5 py-2 text-right tabular">{report.totals.pending ? fmt(report.totals.pending) : '—'}</td>
                    </tr>
                  </tbody>
                </table>
              </div>
            </Card>
            <div className="mt-2 space-y-1 text-[12px] text-muted">
              <p>
                {report.fullMonths.length > 0
                  ? t('report.boxesAverageOver', { months: report.fullMonths.map((m) => monthName(m, true)).join(', ') })
                  : t('report.boxesNoAverage')}
              </p>
              {report.totals.pending > 0 && <p>{t('report.boxesPendingHint')}</p>}
            </div>
          </>
        )}
      </div>
    </>
  );
}
