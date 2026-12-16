/**
 * Informes › Cajas: how many boxes of each type left per month.
 *
 * A box counts in the month its order was shipped. Boxes on orders packed but
 * not shipped yet are kept apart ("pending"). The average per month uses only
 * full months: not the month still running, and not the first month boxes
 * were ever recorded (recording started mid-month).
 *
 * Pure, so the table and the CSV are built from the same numbers.
 */

export interface BoxUsageRow {
  box_type_id: string;
  /** YYYY-MM, or null for boxes on orders not shipped yet. */
  month: string | null;
  boxes: number;
  orders: number;
}

export interface BoxTypeInfo {
  id: string;
  name: string;
  sort_order: number;
  is_active: boolean;
}

export interface BoxUsageLine {
  boxTypeId: string;
  name: string;
  isActive: boolean;
  /** Boxes per month, aligned with BoxUsageReport.months. */
  perMonth: number[];
  total: number;
  /** Average over the full months; null when there is none. */
  average: number | null;
  pending: number;
}

export interface BoxUsageReport {
  /** The window's months, without those before boxes were first shipped. */
  months: string[];
  /** The first month any box was shipped, or null. */
  firstMonth: string | null;
  /** Months that count for the average (subset of months). */
  fullMonths: string[];
  lines: BoxUsageLine[];
  totals: { perMonth: number[]; total: number; average: number | null; pending: number };
}

/** YYYY-MM shifted by n months. */
export function shiftMonth(month: string, n: number): string {
  const [y, m] = month.split('-').map(Number);
  const i = y * 12 + (m - 1) + n;
  return `${Math.floor(i / 12)}-${String((i % 12) + 1).padStart(2, '0')}`;
}

/** The `count` months ending with `last`, oldest first. */
export function monthWindow(last: string, count: number): string[] {
  return Array.from({ length: count }, (_, k) => shiftMonth(last, k - count + 1));
}

export function computeBoxUsage(input: {
  months: string[];
  rows: BoxUsageRow[];
  boxTypes: BoxTypeInfo[];
  /** The month running today (YYYY-MM). */
  currentMonth: string;
  /** The first month any box was shipped, or null if none ever was. */
  firstMonth: string | null;
}): BoxUsageReport {
  const { rows, boxTypes, currentMonth, firstMonth } = input;
  // Months before anything was recorded would only be columns of zeros.
  const months = input.months.filter((m) => firstMonth !== null && m >= firstMonth);
  const index = new Map(months.map((m, i) => [m, i]));
  const fullMonths = months.filter((m) => m < currentMonth && firstMonth !== null && m > firstMonth);
  const fullIdx = fullMonths.map((m) => index.get(m)!);

  const byType = new Map<string, { perMonth: number[]; pending: number }>();
  const slot = (id: string) => {
    let s = byType.get(id);
    if (!s) byType.set(id, (s = { perMonth: months.map(() => 0), pending: 0 }));
    return s;
  };
  for (const r of rows) {
    if (r.month === null) slot(r.box_type_id).pending += r.boxes;
    else if (index.has(r.month)) slot(r.box_type_id).perMonth[index.get(r.month)!] += r.boxes;
  }

  const average = (perMonth: number[]) =>
    fullIdx.length === 0 ? null : Math.round(fullIdx.reduce((s, i) => s + perMonth[i], 0) / fullIdx.length);

  // Active types always show; a retired one only when it has boxes here.
  const lines: BoxUsageLine[] = [...boxTypes]
    .sort((a, b) => a.sort_order - b.sort_order || a.name.localeCompare(b.name))
    .filter((t) => t.is_active || byType.has(t.id))
    .map((t) => {
      const s = byType.get(t.id) ?? { perMonth: months.map(() => 0), pending: 0 };
      return {
        boxTypeId: t.id,
        name: t.name,
        isActive: t.is_active,
        perMonth: s.perMonth,
        total: s.perMonth.reduce((a, b) => a + b, 0),
        average: average(s.perMonth),
        pending: s.pending,
      };
    });

  const perMonth = months.map((_, i) => lines.reduce((s, l) => s + l.perMonth[i], 0));
  return {
    months,
    firstMonth,
    fullMonths,
    lines,
    totals: {
      perMonth,
      total: perMonth.reduce((a, b) => a + b, 0),
      average: average(perMonth),
      pending: lines.reduce((s, l) => s + l.pending, 0),
    },
  };
}

function escape(value: string | number | null): string {
  const s = value === null ? '' : String(value);
  return /[",\n;]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** Semicolon CSV, the app's one spreadsheet convention (opens in Swiss Excel). */
export function boxUsageToCsv(report: BoxUsageReport, labels: { box: string; total: string; average: string; pending: string; all: string }): string {
  const header = [labels.box, ...report.months, labels.total, labels.average, labels.pending];
  const line = (name: string, perMonth: number[], total: number, avg: number | null, pending: number) =>
    [name, ...perMonth, total, avg, pending];
  const rows = [
    header,
    ...report.lines.map((l) => line(l.name, l.perMonth, l.total, l.average, l.pending)),
    line(labels.all, report.totals.perMonth, report.totals.total, report.totals.average, report.totals.pending),
  ];
  return rows.map((r) => r.map(escape).join(';')).join('\n');
}
