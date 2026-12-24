-- ============================================================
-- "Abrir de nuevo": one tap on a late inventory lets its people count on.
--
-- Decided 2026-12-24:
--   * when: past 18:00 of its day and not completed;
--   * who:  everyone assigned, plus whoever covers one of them today;
--   * until: 23:30 of the day the button is pressed (23:59 if later still);
--   * by:   whoever may grant temporary access (same permission as
--           Administración > Permisos temporales, where it is listed and
--           can be revoked).
--
-- Writes ordinary rows in inventory_edit_grants, so nothing about who may
-- edit changes. Returns the people it opened it for, for the notice.
-- ============================================================

create or replace function public.inventory_open_late(p_instance_id uuid)
returns setof uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid       uuid := (select auth.uid());
  v_date      date;
  v_completed timestamptz;
  v_today     date := (now() at time zone 'Europe/Zurich')::date;
  v_end       timestamptz;
begin
  if not public.has_permission('inventory.grant_temporary_edit') then
    raise exception 'not_authorized' using errcode = '42501';
  end if;

  -- Locked so two taps at once cannot both open it.
  select i.inventory_date, i.completed_at into v_date, v_completed
    from public.inventory_instances i
   where i.id = p_instance_id
   for update;

  if not found then
    raise exception 'inventory_not_found' using errcode = 'P0002';
  end if;
  if v_completed is not null then
    raise exception 'inventory_already_completed' using errcode = '22023';
  end if;
  if now() <= public.inventory_edit_deadline(v_date) then
    raise exception 'invalid_window' using errcode = '22023';
  end if;
  if not exists (select 1 from public.inventory_assignments a where a.instance_id = p_instance_id) then
    raise exception 'nobody_assigned' using errcode = '22023';
  end if;

  v_end := (v_today + time '23:30') at time zone 'Europe/Zurich';
  if now() >= v_end then
    v_end := (v_today + time '23:59:59') at time zone 'Europe/Zurich';
  end if;

  return query
  with people as (
    select a.user_id
      from public.inventory_assignments a
     where a.instance_id = p_instance_id
    union
    select c.coverer_id
      from public.inventory_assignments a
      join public.absences ab on ab.profile_id = a.user_id and ab.status = 'approved'
      join public.coverage_assignments c on c.absence_id = ab.id
     where a.instance_id = p_instance_id
       and c.removed_at is null
       and c.cover_date = v_today
  )
  insert into public.inventory_edit_grants (user_id, scope, instance_id, starts_at, ends_at, reason, granted_by)
  select p.user_id, 'instance', p_instance_id, now(), v_end, 'Abierto de nuevo desde el inventario', v_uid
    from people p
   -- Already open for them until then: nothing to add.
   where not exists (
     select 1 from public.inventory_edit_grants g
      where g.user_id = p.user_id
        and g.revoked_at is null
        and g.starts_at <= now()
        and g.ends_at >= v_end
        and (g.scope = 'all' or g.instance_id = p_instance_id)
   )
  returning user_id;
end;
$$;

revoke all on function public.inventory_open_late(uuid) from public, anon;
grant execute on function public.inventory_open_late(uuid) to authenticated;
