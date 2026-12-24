import { notFound, redirect } from 'next/navigation';
import { businessToday } from '@/lib/datetime';
import { getUsers, getViewer } from '@/server/data';
import { getInventoryDetail, getInventoryLocations, getLateAccess } from '@/server/inventory';
import { InventoryDetailView } from '@/components/inventory/inventory-detail';
import { canUseReminders } from '@/lib/authz';

// Never cached: two people may be counting the same inventory at once, and
// the 18:00 lock has to be evaluated against the real clock on every load.
export const dynamic = 'force-dynamic';

export default async function InventoryDetailPage({ params }: { params: { id: string } }) {
  const viewer = await getViewer();
  const canManage = viewer?.can('inventory.manage_instances') ?? false;

  const [detail, locations] = await Promise.all([
    getInventoryDetail(params.id),
    // Only needed for packaging counts, but fetching it unconditionally keeps
    // the component contract simple and the list is two rows.
    getInventoryLocations(),
  ]);

  if (!detail) notFound();

  // A future inventory is not opened by somebody who only counts, even from a
  // saved link: the list no longer shows it, and the URL must not be the way
  // round that. Planners still open it to assign people ahead of time.
  if (!canManage && detail.inventory_date > businessToday()) redirect('/inventory');

  // The assign dialog is the only consumer, so anyone who cannot manage
  // instances never pays for the query.
  const [users, lateAccess] = await Promise.all([
    canManage ? getUsers() : [],
    viewer?.can('inventory.grant_temporary_edit') ? getLateAccess(detail) : null,
  ]);

  return (
    <InventoryDetailView
      detail={detail}
      locations={locations}
      users={users}
      canManage={canManage}
      lateAccess={lateAccess}
      reminderViewerId={viewer && canUseReminders(viewer) ? viewer.profile.id : null}
    />
  );
}
