import { ordersReadOnly, teamScope, type Permission, type Role, type Team } from '@/lib/authz';

/**
 * The report tabs, as plain values.
 *
 * Kept out of report-shell.tsx on purpose: that file is 'use client', and a
 * server page importing a value from it receives a client reference rather
 * than the array — `.filter()` on it throws at runtime (see src/i18n/config.ts).
 *
 * Every report lives on the one Informes screen. Incidents and Reception used
 * to be screens of their own next to it, which is how "the order report" came
 * to hold the activity and inventory reports while two other reports sat
 * elsewhere under a different word.
 */
export type ReportTab = 'orders' | 'preparation' | 'tasks' | 'inventory' | 'incidents' | 'reception' | 'boxes';

export const REPORT_TABS: ReportTab[] = ['orders', 'preparation', 'tasks', 'inventory', 'incidents', 'reception', 'boxes'];

/** The capability each tab asks for. Incidents follow the incident log, not reports. */
const TAB_PERMISSION: Record<ReportTab, Permission> = {
  orders: 'reports.view',
  preparation: 'reports.view',
  tasks: 'reports.view',
  inventory: 'reports.view',
  incidents: 'incidents.view_all',
  reception: 'reports.view',
  // Everyone with Informes, the production manager included (2026-12-16).
  boxes: 'reports.view',
};

/**
 * The tabs this viewer gets, in order. Empty means the screen is not theirs.
 *
 * The order report and Preparation are Operaciones' work, not for a read-only
 * order viewer (the production manager); and Activities adds up every team's
 * tasks, not for someone confined to one. The production manager keeps
 * Activities: what they read there is their own areas' only (RLS).
 */
export function allowedReportTabs(viewer: {
  role: Role;
  profile: { team: Team };
  can: (permission: Permission) => boolean;
}): ReportTab[] {
  return REPORT_TABS.filter(
    (tab) =>
      viewer.can(TAB_PERMISSION[tab])
      && !((tab === 'orders' || tab === 'preparation') && ordersReadOnly(viewer.role))
      && !(tab === 'tasks' && teamScope(viewer.role, viewer.profile.team) !== null),
  );
}
