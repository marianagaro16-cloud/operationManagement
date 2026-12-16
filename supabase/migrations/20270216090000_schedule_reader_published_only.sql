-- ============================================================
-- Horario: the production manager sees only published weeks (2026-12-16)
--
-- Mariana did not want Freddy seeing schedules she has not published.
-- Her answers:
--   * a week never published (draft, version 0) is hidden from him;
--   * once published he sees the week live, later changes included;
--   * the usual week (pattern) is hidden from him;
--   * Sundays/holidays planned ahead by hand are hidden from him while
--     their week is not published; past ones stay (they are the record).
-- Admin and Owners keep seeing everything.
-- ============================================================

create or replace function public.schedule_week_shown(p_week_start date)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.schedule_weeks w
     where w.week_start = p_week_start and not w.is_pattern and w.version >= 1
  );
$$;

revoke all on function public.schedule_week_shown(date) from public, anon;
grant execute on function public.schedule_week_shown(date) to authenticated;

drop policy if exists "schedule_weeks: read" on public.schedule_weeks;
create policy "schedule_weeks: read" on public.schedule_weeks
  for select to authenticated
  using ((select public.schedule_can_read())
         and ((select public.is_admin()) or (not is_pattern and version >= 1)));

drop policy if exists "schedule_blocks: read" on public.schedule_blocks;
create policy "schedule_blocks: read" on public.schedule_blocks
  for select to authenticated
  using ((select public.schedule_can_read())
         and ((select public.is_admin())
              or exists (select 1 from public.schedule_weeks w
                          where w.id = week_id and not w.is_pattern and w.version >= 1)));

drop policy if exists "schedule_sunday_duty: read" on public.schedule_sunday_duty;
create policy "schedule_sunday_duty: read" on public.schedule_sunday_duty
  for select to authenticated
  using ((select public.schedule_can_read())
         and ((select public.is_admin())
              or origin <> 'planned'
              or duty_date <= (now() at time zone 'Europe/Zurich')::date
              or public.schedule_week_shown(duty_date - extract(dow from duty_date)::int)));
