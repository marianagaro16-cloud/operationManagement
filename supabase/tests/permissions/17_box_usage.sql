-- ============================================================
-- Informes › Cajas (2026-12-16): box usage per month is for everyone with
-- Informes (reports.view), the production manager included; not for a plain
-- user or the external Marketing account.
-- ============================================================

select pg_temp.person('bx_pm', 'production_manager', 'production');
select pg_temp.person('bx_power', 'power_user', 'operations');
select pg_temp.person('bx_user', 'user', 'operations');

select pg_temp.act_as('bx_pm');
select pg_temp.check('box usage: the production manager reads it',
  pg_temp.try('select public.box_usage_by_month(current_date - 365, current_date)') like 'ok:%');
select pg_temp.act_as('bx_power');
select pg_temp.check('box usage: a power user reads it',
  pg_temp.try('select public.box_usage_by_month(current_date - 365, current_date)') like 'ok:%');
select pg_temp.act_as('bx_user');
select pg_temp.check('box usage: a plain user is refused',
  pg_temp.try('select public.box_usage_by_month(current_date - 365, current_date)') like 'error:%');
select pg_temp.as_system();

-- Security invoker: the production manager must get the same figures as a
-- power user, or RLS on orders would be hiding boxes from them.
create temp table _bx (who text, v jsonb);
grant all on _bx to authenticated;
select pg_temp.act_as('bx_power');
insert into _bx select 'power', public.box_usage_by_month(current_date - 365, current_date) -> 'rows';
select pg_temp.act_as('bx_pm');
insert into _bx select 'pm', public.box_usage_by_month(current_date - 365, current_date) -> 'rows';
select pg_temp.as_system();
select pg_temp.check('box usage: the production manager sees every box the power user sees',
  (select v from _bx where who = 'pm') = (select v from _bx where who = 'power'));
