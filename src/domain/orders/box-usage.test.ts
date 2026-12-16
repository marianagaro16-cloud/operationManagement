import { describe, expect, it } from 'vitest';
import { boxUsageToCsv, computeBoxUsage, monthWindow, shiftMonth } from './box-usage';

const types = [
  { id: 'b', name: 'Emmi', sort_order: 20, is_active: true },
  { id: 'a', name: 'Masamor', sort_order: 10, is_active: true },
  { id: 'old', name: 'Vieja', sort_order: 5, is_active: false },
  { id: 'gone', name: 'Retirada sin uso', sort_order: 1, is_active: false },
];

describe('months', () => {
  it('shifts across years', () => {
    expect(shiftMonth('2026-12', 1)).toBe('2027-01');
    expect(shiftMonth('2027-01', -1)).toBe('2026-12');
    expect(monthWindow('2027-02', 4)).toEqual(['2026-11', '2026-12', '2027-01', '2027-02']);
  });
});

describe('computeBoxUsage', () => {
  const report = computeBoxUsage({
    months: ['2026-09', '2026-10', '2026-11', '2026-12'],
    currentMonth: '2026-12',
    firstMonth: '2026-09',
    boxTypes: types,
    rows: [
      { box_type_id: 'a', month: '2026-09', boxes: 200, orders: 60 },
      { box_type_id: 'a', month: '2026-10', boxes: 526, orders: 133 },
      { box_type_id: 'a', month: '2026-11', boxes: 588, orders: 173 },
      { box_type_id: 'a', month: '2026-12', boxes: 340, orders: 91 },
      { box_type_id: 'a', month: null, boxes: 30, orders: 14 },
      { box_type_id: 'old', month: '2026-10', boxes: 3, orders: 1 },
    ],
  });

  it('averages only full months: not the first recorded, not the running one', () => {
    expect(report.fullMonths).toEqual(['2026-10', '2026-11']);
    expect(report.lines.find((l) => l.name === 'Masamor')!.average).toBe(557);
  });

  it('keeps unshipped boxes apart', () => {
    const m = report.lines.find((l) => l.name === 'Masamor')!;
    expect(m.pending).toBe(30);
    expect(m.total).toBe(200 + 526 + 588 + 340);
  });

  it('shows active types even unused, retired ones only when used', () => {
    expect(report.lines.map((l) => l.name)).toEqual(['Vieja', 'Masamor', 'Emmi']);
    expect(report.lines.find((l) => l.name === 'Emmi')!.perMonth).toEqual([0, 0, 0, 0]);
  });

  it('totals per month', () => {
    expect(report.totals.perMonth).toEqual([200, 529, 588, 340]);
    expect(report.totals.pending).toBe(30);
  });

  it('exports a semicolon CSV with a totals row', () => {
    const csv = boxUsageToCsv(report, { box: 'Caja', total: 'Total', average: 'Promedio', pending: 'Pendientes', all: 'Todas' });
    const lines = csv.split('\n');
    expect(lines[0]).toBe('Caja;2026-09;2026-10;2026-11;2026-12;Total;Promedio;Pendientes');
    expect(lines.at(-1)).toBe('Todas;200;529;588;340;1657;559;30');
  });

  it('drops months before the first shipped box', () => {
    const r = computeBoxUsage({ months: ['2026-08', '2026-09', '2026-10'], currentMonth: '2026-12', firstMonth: '2026-09', boxTypes: types, rows: [] });
    expect(r.months).toEqual(['2026-09', '2026-10']);
    expect(r.fullMonths).toEqual(['2026-10']);
  });

  it('has no average before any full month exists', () => {
    const r = computeBoxUsage({ months: ['2026-09'], currentMonth: '2026-09', firstMonth: '2026-09', boxTypes: types, rows: [] });
    expect(r.totals.average).toBeNull();
  });
});
