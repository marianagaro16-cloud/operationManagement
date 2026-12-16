-- ============================================================
-- Horario (2026-12-16): the production manager sees only published weeks
-- (live, changes included), never the usual week, and no Sunday planned
-- ahead by hand while its week is unpublished. Admin sees everything.
-- ============================================================

select pg_temp.person('sc_pm', 'production_manager', 'production');
select pg_temp.person('sc_admin', 'admin', 'operations');

-- Far-future Sundays nobody uses, so the test never meets a real week.
insert into public.schedule_people (external_name) values ('ZZ sched person');
insert into public.schedule_weeks (week_start, version) values
  ('2099-01-04', 0),   -- draft
  ('2099-01-11', 1);   -- published
insert into public.schedule_blocks (week_id, person_id, day, slot, start_time, end_time)
select w.id, p.id, 1, 1, '07:00', '15:00'
  from public.schedule_weeks w, public.schedule_people p
 where w.week_start in ('2099-01-04', '2099-01-11') and p.external_name = 'ZZ sched person';
insert into public.schedule_sunday_duty (duty_date, person_name, origin) values
  ('2099-01-04', 'ZZ planned draft', 'planned'),
  ('2099-01-11', 'ZZ planned published', 'planned');

select pg_temp.hidden('schedule: the production manager does not see a draft week', 'sc_pm',
  $$select 1 from public.schedule_weeks where week_start = '2099-01-04'$$);
select pg_temp.hidden('schedule: nor its blocks', 'sc_pm',
  $$select 1 from public.schedule_blocks b join public.schedule_weeks w on w.id = b.week_id where w.week_start = '2099-01-04'$$);
select pg_temp.hidden('schedule: nor a Sunday planned in it', 'sc_pm',
  $$select 1 from public.schedule_sunday_duty where person_name = 'ZZ planned draft'$$);
select pg_temp.sees('schedule: the production manager sees a published week', 'sc_pm',
  $$select 1 from public.schedule_weeks where week_start = '2099-01-11'$$);
select pg_temp.sees('schedule: and its blocks', 'sc_pm',
  $$select 1 from public.schedule_blocks b join public.schedule_weeks w on w.id = b.week_id where w.week_start = '2099-01-11'$$);
select pg_temp.sees('schedule: and a Sunday planned in it', 'sc_pm',
  $$select 1 from public.schedule_sunday_duty where person_name = 'ZZ planned published'$$);
select pg_temp.sees('schedule: admin sees the draft week', 'sc_admin',
  $$select 1 from public.schedule_blocks b join public.schedule_weeks w on w.id = b.week_id where w.week_start = '2099-01-04'$$);
select pg_temp.sees('schedule: admin sees the Sunday planned in a draft', 'sc_admin',
  $$select 1 from public.schedule_sunday_duty where person_name = 'ZZ planned draft'$$);

-- The usual week: only checked when there is one to hide.
select pg_temp.check('schedule: the production manager does not see the usual week',
  (select not exists (select 1 from public.schedule_weeks where is_pattern))
  or (select c = 0 from (select pg_temp.act_as('sc_pm')) a,
        lateral (select pg_temp.n('select 1 from public.schedule_weeks where is_pattern') c) b));
select pg_temp.as_system();
