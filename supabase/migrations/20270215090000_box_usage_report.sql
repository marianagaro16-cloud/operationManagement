-- ============================================================
-- Box usage per month (2026-12-16) — Informes › Cajas
--
-- How many boxes of each type left per month, so Freddy knows how many to
-- order. Decisions:
--   * a box counts in the month its order was SHIPPED (Europe/Zurich);
--   * boxes on orders packed but not shipped yet are returned apart
--     (month null), not counted in any month;
--   * cancelled orders never count;
--   * everyone with Informes (reports.view) sees it.
--
-- Security invoker: RLS on orders and order_boxes still applies on top of
-- the permission check.
-- ============================================================

create or replace function public.box_usage_by_month(p_from date, p_to date)
returns jsonb
language plpgsql
stable
security invoker
set search_path = ''
as $$
declare
  v_rows  jsonb;
  v_first date;
begin
  if not public.has_permission('reports.view') then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  if p_from is null or p_to is null or p_to < p_from or p_to > p_from + interval '3 years' then
    raise exception 'invalid_range';
  end if;

  -- The first month any box was shipped: recording started mid-month, so the
  -- screen leaves that month out of the average.
  select date_trunc('month', min(o.shipped_at at time zone 'Europe/Zurich'))::date
    into v_first
    from public.order_boxes ob
    join public.orders o on o.id = ob.order_id
   where o.status <> 'cancelled' and o.shipped_at is not null;

  with used as (
    select ob.box_type_id,
           case when o.shipped_at is null then null
                else date_trunc('month', o.shipped_at at time zone 'Europe/Zurich')::date end as month,
           ob.quantity,
           o.id as order_id
      from public.order_boxes ob
      join public.orders o on o.id = ob.order_id
     where o.status <> 'cancelled'
       and (o.shipped_at is null
            or (o.shipped_at at time zone 'Europe/Zurich')::date
               between date_trunc('month', p_from)::date
                   and (date_trunc('month', p_to) + interval '1 month - 1 day')::date)
  )
  select coalesce(jsonb_agg(jsonb_build_object(
           'box_type_id', box_type_id,
           'month', to_char(month, 'YYYY-MM'),
           'boxes', boxes,
           'orders', orders) order by month nulls last), '[]'::jsonb)
    into v_rows
    from (select box_type_id, month, sum(quantity)::int as boxes, count(distinct order_id)::int as orders
            from used group by box_type_id, month) g;

  return jsonb_build_object('first_month', to_char(v_first, 'YYYY-MM'), 'rows', v_rows);
end;
$$;

revoke all on function public.box_usage_by_month(date, date) from public;
grant execute on function public.box_usage_by_month(date, date) to authenticated;
