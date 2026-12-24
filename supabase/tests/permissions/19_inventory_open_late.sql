-- ============================================================
-- "Abrir de nuevo" (20270217090000): past 18:00, whoever may grant
-- temporary access opens an unfinished inventory for its assignees until
-- the end of the day — and nobody else can.
-- ============================================================

select pg_temp.person('admin', 'admin');
select pg_temp.person('counter', 'user', 'production');  -- assigned
select pg_temp.person('other', 'user', 'production');    -- not assigned
select pg_temp.person('coverer', 'user', 'production');  -- covers the counter today

create temp table _inv as
  select i.id from public.inventory_instances i
   where i.inventory_date < (now() at time zone 'Europe/Zurich')::date - 7  -- never one being counted now
     and i.completed_at is not null
     and exists (select 1 from public.inventory_entries e where e.instance_id = i.id)
   order by i.inventory_date desc limit 1;
grant select on _inv to authenticated;

delete from public.inventory_edit_grants where instance_id = (select id from _inv);
delete from public.inventory_assignments where instance_id = (select id from _inv);
update public.inventory_instances set completed_at = null, completed_by = null where id = (select id from _inv);

select pg_temp.cannot('nobody assigned: nothing to open', 'admin',
  $$select public.inventory_open_late((select id from _inv))$$);

insert into public.inventory_assignments (instance_id, user_id)
  values ((select id from _inv), pg_temp.id('counter'));

-- An approved absence, set up the way 07_guides.sql does it.
select set_config('app.absence_rpc', 'on', true);
alter table public.absences disable trigger absences_log;
alter table public.coverage_assignments disable trigger coverage_assignments_log;
insert into public.absences (profile_id, type_id, start_date, end_date, status)
  select pg_temp.id('counter'), (select id from public.absence_types limit 1), d, d, 'approved'
    from (select (now() at time zone 'Europe/Zurich')::date as d) x;
insert into public.coverage_assignments (absence_id, coverer_id, cover_date, start_time, end_time)
  select a.id, pg_temp.id('coverer'), a.start_date, time '00:00', time '23:59'
    from public.absences a where a.profile_id = pg_temp.id('counter');
alter table public.absences enable trigger absences_log;
alter table public.coverage_assignments enable trigger coverage_assignments_log;
select set_config('app.absence_rpc', '', true);

select pg_temp.cannot('late: the counter cannot change it', 'counter',
  $$update public.inventory_entries set quantity = quantity where instance_id = (select id from _inv)$$);
select pg_temp.cannot('counter: cannot open it themselves', 'counter',
  $$select public.inventory_open_late((select id from _inv))$$);
select pg_temp.cannot('not assigned: cannot open it', 'other',
  $$select public.inventory_open_late((select id from _inv))$$);

select pg_temp.can('admin: opens it', 'admin',
  $$select public.inventory_open_late((select id from _inv))$$);
select pg_temp.can('counter: can change it now', 'counter',
  $$update public.inventory_entries set quantity = quantity where instance_id = (select id from _inv)$$);
select pg_temp.can('whoever covers today: can change it now', 'coverer',
  $$update public.inventory_entries set quantity = quantity where instance_id = (select id from _inv)$$);
select pg_temp.cannot('not assigned: still cannot change it', 'other',
  $$update public.inventory_entries set quantity = quantity where instance_id = (select id from _inv)$$);
select pg_temp.check('open until the end of today, given by the admin',
  (select bool_and((ends_at at time zone 'Europe/Zurich')::date = (now() at time zone 'Europe/Zurich')::date
                   and (ends_at at time zone 'Europe/Zurich')::time >= time '23:30'
                   and granted_by = pg_temp.id('admin'))
     from public.inventory_edit_grants where instance_id = (select id from _inv)));

select pg_temp.act_as('admin');
select pg_temp.check('a second tap adds nothing',
  pg_temp.n($$select public.inventory_open_late((select id from _inv))$$) = 0);
select pg_temp.as_system();

update public.inventory_instances set completed_at = now(), completed_by = pg_temp.id('admin') where id = (select id from _inv);
select pg_temp.cannot('completed: not opened this way', 'admin',
  $$select public.inventory_open_late((select id from _inv))$$);

update public.inventory_instances
   set completed_at = null, completed_by = null, inventory_date = (now() at time zone 'Europe/Zurich')::date + 1
 where id = (select id from _inv);
select pg_temp.cannot('before its 18:00: nothing to open', 'admin',
  $$select public.inventory_open_late((select id from _inv))$$);
