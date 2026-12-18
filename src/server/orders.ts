import 'server-only';
import { createClient } from '@/lib/supabase/server';
import { orderProgress } from '@/domain/orders/progress';
import { computeBoxUsage, monthWindow } from '@/domain/orders/box-usage';
import { weekDays } from '@/domain/orders/scheduling';
import { OVERDUE_LOOKBACK_DAYS } from '@/domain/buckets';
import { addDays, BUSINESS_TZ, type BusinessDate } from '@/lib/datetime';
import { DateTime } from 'luxon';
import { fold } from '@/lib/search';
import { productLabel } from '@/types/orders';
import type {
  CustomerDetails,
  BoxType,
  Brand,
  Customer,
  CustomerSpecification,
  CustomerType,
  DeliveryMethod,
  Order,
  OrderWithProgress,
  Product,
  ProductCategory,
  ProductSubcategory,
  RecurringTemplate,
  SpecificationType,
} from '@/types/orders';

/**
 * Orders data access.
 *
 * Order Control and Lotnummerkontrol read the SAME rows — they differ only in
 * which date column they filter on (delivery vs preparation) and how they
 * group. There is deliberately no second copy of order data anywhere.
 */

const ORDER_SELECT = `
  id, reference, customer_id, order_date, delivery_date, delivery_time, preparation_date,
  delivery_method_id, status, order_type, note, generated_from_template_id, import_source, created_by, updated_by,
  created_at, updated_at, in_advance,
  customer:customers!inner ( id, name, is_active, prepay_required, customer_type_id, customer_type:customer_types ( id, slug, name, sort_order, is_active ) ),
  ready_at, ready_by, shipped_at, shipped_by,
  creator:profiles!orders_created_by_fkey ( name, email ),
  ready_by_profile:profiles!orders_ready_by_fkey ( name, email ),
  shipped_by_profile:profiles!orders_shipped_by_fkey ( name, email ),
  delivery_method:delivery_methods ( id, slug, name, sort_order, is_active ),
  lines:order_lines (
    id, order_id, product_id, ordered_quantity, generated_quantity, note, source_text, shortfall_code, shortfall_reason, position,
    shortfall_incident:incidents!order_lines_shortfall_incident_id_fkey ( id, incident_number ),
    product:products ( id, code, name, family, presentation, category, notes, units_per_box, net_weight_kg, net_weight_suggested, gross_weight_kg, gross_weight_suggested, brand_id, category_id, subcategory_id, needs_review, is_active, brand:brands ( id, name, sort_order, is_active ) ),
    allocations:lot_allocations (
      id, order_line_id, lot_number, quantity, note, created_by, created_at, updated_at,
      author:profiles!lot_allocations_created_by_fkey ( name, email )
    )
  ),
  boxes:order_boxes (
    id, order_id, box_type_id, quantity,
    box_type:box_types ( id, name, empty_weight_kg, length_cm, width_cm, height_cm, sort_order, is_active )
  ),
  merch:merch_campaign_customers (
    id, quantity, packing, not_sent_reason, not_sent_note, packed_at,
    campaign:merch_campaigns ( id, week_start, item:merch_items ( id, name ) ),
    packer:profiles!merch_campaign_customers_packed_by_fkey ( name, email )
  )
`;

function sortLines(orders: Order[]): Order[] {
  for (const o of orders) {
    o.lines?.sort((a, b) => a.position - b.position || a.product.family.localeCompare(b.product.family));
    for (const l of o.lines ?? []) {
      l.allocations?.sort((a, b) => a.created_at.localeCompare(b.created_at));
    }
  }
  return orders;
}

/**
 * Attach preparation progress once, here, where the rows already are.
 *
 * Every consumer reads `order.progress` instead of calling orderProgress()
 * itself, so the rule has one call site and a change to it — "a cancelled
 * line does not count", say — cannot land in three of five places.
 */
function withProgress(orders: Order[]): OrderWithProgress[] {
  return orders.map((o) => ({
    ...o,
    progress: orderProgress(
      (o.lines ?? []).map((l) => ({
        ordered_quantity: l.ordered_quantity,
        shortfall_code: l.shortfall_code,
        shortfall_reason: l.shortfall_reason,
        allocations: l.allocations ?? [],
      })),
    ),
  }));
}

type DeliveryFilters = {
  from: BusinessDate;
  to: BusinessDate;
  customerId?: string;
  deliveryMethodId?: string;
  status?: string;
  /** 'sale', 'consignment', 'sample', 'replacement' or 'sponsorship'. */
  orderType?: string;
  /** Only these orders — the matches of a text search. */
  ids?: string[];
};

/** Order Control: filtered by DELIVERY date. */
export async function getOrdersByDelivery(filters: DeliveryFilters): Promise<OrderWithProgress[]> {
  const supabase = createClient();
  let q = supabase
    .from('orders')
    .select(ORDER_SELECT)
    .gte('delivery_date', filters.from)
    .lte('delivery_date', filters.to)
    .order('delivery_date', { ascending: true })
    .order('reference', { ascending: true });

  if (filters.ids) q = q.in('id', filters.ids);
  if (filters.customerId) q = q.eq('customer_id', filters.customerId);
  if (filters.orderType) q = q.eq('order_type', filters.orderType);
  // 'none': orders with no shipping method recorded.
  if (filters.deliveryMethodId === 'none') q = q.is('delivery_method_id', null);
  else if (filters.deliveryMethodId) q = q.eq('delivery_method_id', filters.deliveryMethodId);
  // Ready and Shipped are milestones on a confirmed order, not status values
  // (see migration 20261001090000), so they filter on their own columns.
  if (filters.status === 'ready') q = q.eq('status', 'confirmed').not('ready_at', 'is', null).is('shipped_at', null);
  else if (filters.status === 'shipped') q = q.not('shipped_at', 'is', null);
  else if (filters.status) q = q.eq('status', filters.status);

  const { data, error } = await q;
  if (error) throw new Error(error.message);
  return withProgress(sortLines((data ?? []) as unknown as Order[]));
}

/** Ids per request when fetching search matches; keeps the URL short. */
const SEARCH_ID_CHUNK = 100;

/**
 * Order Control's free-text search: customer, reference or product, every
 * term required, accents ignored.
 *
 * The matching happens in the database (search_order_ids) so only the
 * matching orders are fetched — fetching the whole history and filtering
 * here was slow and, past the row cap, silently missed older orders. The
 * accent folding stays here: each term is matched against the customer and
 * product lists, inactive ones included since old orders still carry them,
 * and the database gets the ids.
 */
export async function searchOrdersByDelivery(
  filters: Omit<DeliveryFilters, 'ids'> & { query: string },
): Promise<OrderWithProgress[]> {
  const { query, ...rest } = filters;
  const [customers, products] = await Promise.all([getCustomers(true), getProducts(true)]);
  const customerText = customers.map((c) => ({ id: c.id, text: fold(c.name) }));
  const productText = products.map((p) => ({ id: p.id, text: fold(`${p.code ?? ''} ${productLabel(p)}`) }));

  const terms = fold(query.trim())
    .split(/\s+/)
    // A bare "#" is in every order's "#1001", so it narrows nothing.
    .filter((term) => term && term !== '#')
    .map((term) => {
      const digits = term.replace(/^#/, '');
      return {
        c: customerText.filter((c) => c.text.includes(term)).map((c) => c.id),
        p: productText.filter((p) => p.text.includes(term)).map((p) => p.id),
        r: /^\d+$/.test(digits) ? digits : null,
      };
    });

  const supabase = createClient();
  const { data, error } = await supabase.rpc('search_order_ids', {
    p_from: rest.from,
    p_to: rest.to,
    p_terms: terms,
  });
  if (error) throw new Error(error.message);
  const ids = (data ?? []) as string[];
  if (ids.length === 0) return [];

  const chunks: string[][] = [];
  for (let i = 0; i < ids.length; i += SEARCH_ID_CHUNK) chunks.push(ids.slice(i, i + SEARCH_ID_CHUNK));
  const found = (await Promise.all(chunks.map((chunk) => getOrdersByDelivery({ ...rest, ids: chunk })))).flat();
  return found.sort(
    (a, b) => a.delivery_date.localeCompare(b.delivery_date) || Number(a.reference) - Number(b.reference),
  );
}

/**
 * The preparation report: every non-cancelled order whose PREPARATION date
 * falls in the range, with its lots and their authors. The same rows the
 * preparation screen reads, over a period instead of a day.
 */
export async function getOrdersByPreparation(from: BusinessDate, to: BusinessDate): Promise<OrderWithProgress[]> {
  const supabase = createClient();
  const { data, error } = await supabase
    .from('orders')
    .select(ORDER_SELECT)
    .gte('preparation_date', from)
    .lte('preparation_date', to)
    .eq('status', 'confirmed')
    .order('preparation_date', { ascending: true })
    .order('reference', { ascending: true });

  if (error) throw new Error(error.message);
  return withProgress(sortLines((data ?? []) as unknown as Order[]));
}

/**
 * Lotnummerkontrol: filtered by PREPARATION date.
 * Cancelled orders are excluded — there is nothing to prepare.
 */
export async function getOrdersForPreparation(date: BusinessDate): Promise<OrderWithProgress[]> {
  const supabase = createClient();
  const { data, error } = await supabase
    .from('orders')
    .select(ORDER_SELECT)
    .eq('preparation_date', date)
    .eq('status', 'confirmed')
    .order('reference', { ascending: true });

  if (error) throw new Error(error.message);
  return withProgress(sortLines((data ?? []) as unknown as Order[]));
}

export interface PreparationDay {
  /** Orders whose preparation date IS the selected day. */
  due: OrderWithProgress[];
  /**
   * Started on an earlier day and still not complete.
   *
   * Preparation used to be an exact match on the date, so an order left half
   * prepared simply stopped existing at midnight: it was on no list anyone
   * opened, and the dashboard's urgent alert — which reads the same set —
   * could not warn about it either. Unfinished work does not become finished
   * by the day ending.
   */
  carriedOver: OrderWithProgress[];
  /**
   * Days in the visible week that still hold unfinished orders, so the weekday
   * strip can say where the open work is instead of showing seven bare numbers.
   */
  openDays: BusinessDate[];
}

/**
 * Everything the preparation screen needs for one day, in one round trip.
 *
 * The window spans the lookback for carried-over work through the end of the
 * visible week, so the day's own orders, the overdue ones and the per-weekday
 * markers all come from a single query rather than nine.
 */
export async function getPreparationDay(
  date: BusinessDate,
  lookbackDays = OVERDUE_LOOKBACK_DAYS,
): Promise<PreparationDay> {
  return getOrderDay(date, 'preparation_date', lookbackDays);
}

/**
 * The same day, keyed on either date an order carries. Preparation is the
 * floor's view; delivery is what leaves that day. Only confirmed orders — a
 * draft has not been agreed.
 */
async function getOrderDay(
  date: BusinessDate,
  column: 'preparation_date' | 'delivery_date',
  lookbackDays = OVERDUE_LOOKBACK_DAYS,
): Promise<PreparationDay> {
  const week = weekDays(date);
  // Carried-over work can predate the visible week; the week can extend past
  // the selected day. Take whichever bound is further out on each side.
  const from = addDays(date, -lookbackDays) < week[0] ? addDays(date, -lookbackDays) : week[0];
  const to = week[6] > date ? week[6] : date;

  const supabase = createClient();
  const { data, error } = await supabase
    .from('orders')
    .select(ORDER_SELECT)
    .gte(column, from)
    .lte(column, to)
    .eq('status', 'confirmed')
    // The selected day in full, and from the rest of the window only what is
    // not ready — all that carried-over work and the weekday markers read.
    // Ready and shipped orders stay 'confirmed', so without this the window
    // returned every order of the last 60 days with its lines and lots:
    // 318 orders and 2.4 MB on 2026-10-09, to show five.
    .or(`${column}.eq.${date},ready_at.is.null`)
    .order(column, { ascending: true })
    .order('reference', { ascending: true });

  if (error) throw new Error(error.message);

  const all =withProgress(sortLines((data ?? []) as unknown as Order[]));

  const due = all.filter((o) => o[column] === date);
  const carriedOver = all.filter(
    // Not ready yet: an order is carried over until somebody confirms it is
    // prepared, not until its lines happen to add up.
    (o) => o[column] < date && !o.ready_at,
  );

  // A weekday is "open" when something scheduled for it is unfinished. The
  // selected day's own carry-over is not attributed to the days it came from
  // twice — each order marks the day it was scheduled on.
  const openDays = week.filter((d) =>
    all.some((o) => o[column] === d && !o.ready_at),
  );

  return { due, carriedOver, openDays };
}

export type BoardTab = 'to_prepare' | 'ready' | 'shipped';
export type BoardMode = 'preparation' | 'delivery';

export interface OrdersBoard {
  /** The day's own orders still to prepare (not ready). */
  toPrepare: OrderWithProgress[];
  /** Not ready, from an earlier day. */
  carriedOver: OrderWithProgress[];
  /** Ready and not shipped. */
  ready: OrderWithProgress[];
  /** Shipped during the day. */
  shipped: OrderWithProgress[];
  openDays: BusinessDate[];
}

/**
 * Everything the Orders section shows for one day, in three reads.
 *
 * - the day, by preparation or delivery date, with carried-over work;
 * - ready-but-not-shipped: on TODAY, every such order whatever its date —
 *   something prepared on Monday that has still not left is exactly what
 *   the person at the door needs to see on Wednesday; on any other day, only
 *   that day's own;
 * - what was shipped during the day, by when it shipped.
 */
export async function getOrdersBoard(date: BusinessDate, mode: BoardMode, isToday: boolean): Promise<OrdersBoard> {
  const column = mode === 'delivery' ? 'delivery_date' : 'preparation_date';
  const supabase = createClient();
  const start = DateTime.fromISO(date, { zone: BUSINESS_TZ }).startOf('day');

  const [day, backlog, shippedRes] = await Promise.all([
    getOrderDay(date, column),
    isToday
      ? supabase
          .from('orders')
          .select(ORDER_SELECT)
          .eq('status', 'confirmed')
          .not('ready_at', 'is', null)
          .is('shipped_at', null)
          .order('delivery_date', { ascending: true })
          .order('reference', { ascending: true })
          .limit(300)
      : null,
    supabase
      .from('orders')
      .select(ORDER_SELECT)
      .gte('shipped_at', start.toUTC().toISO()!)
      .lt('shipped_at', start.plus({ days: 1 }).toUTC().toISO()!)
      .order('shipped_at', { ascending: false })
      .limit(300),
  ]);
  if (backlog?.error) throw new Error(backlog.error.message);
  if (shippedRes.error) throw new Error(shippedRes.error.message);

  const ready = backlog
    ? withProgress(sortLines((backlog.data ?? []) as unknown as Order[]))
    : day.due.filter((o) => o.ready_at && !o.shipped_at);

  return {
    toPrepare: day.due.filter((o) => !o.ready_at),
    carriedOver: day.carriedOver,
    ready,
    shipped: withProgress(sortLines((shippedRes.data ?? []) as unknown as Order[])),
    openDays: day.openDays,
  };
}

export async function getOrder(id: string): Promise<OrderWithProgress | null> {
  const supabase = createClient();
  const { data, error } = await supabase.from('orders').select(ORDER_SELECT).eq('id', id).maybeSingle();
  if (error) throw new Error(error.message);
  if (!data) return null;
  return withProgress(sortLines([data as unknown as Order]))[0];
}

/* ------------------------------ master data ----------------------------- */

const DETAILS_COLUMNS =
  'customer_id, bexio_no, email, email2, phone, phone2, mobile, language, billing_address, billing_postal_code, billing_city, billing_country, vat_no, uid_no, bexio_remarks';

/** One customer's contact, billing and tax details; null when none were ever kept (or for the external account). */
export async function getCustomerDetails(customerId: string): Promise<CustomerDetails | null> {
  const supabase = createClient();
  const { data } = await supabase.from('customer_details').select(DETAILS_COLUMNS).eq('customer_id', customerId).maybeSingle();
  return (data as CustomerDetails | null) ?? null;
}

/** A customer's website: kept on the customer, so the external account may see it too. */
export async function getCustomerWebsite(customerId: string): Promise<string | null> {
  const supabase = createClient();
  const { data } = await supabase.from('customers').select('website').eq('id', customerId).maybeSingle();
  return (data as { website: string | null } | null)?.website ?? null;
}

/** Everyone's, by customer: for the customer master. */
export async function getCustomerDetailsMap(): Promise<Record<string, CustomerDetails>> {
  const supabase = createClient();
  const { data, error } = await supabase.from('customer_details').select(DETAILS_COLUMNS);
  if (error) throw new Error(error.message);
  return Object.fromEntries(((data ?? []) as CustomerDetails[]).map((d) => [d.customer_id, d]));
}

export async function getCustomers(includeInactive = false): Promise<Customer[]> {
  const supabase = createClient();
  let q = supabase
    .from('customers')
    .select('*, customer_type:customer_types ( id, slug, name, sort_order, is_active )')
    .order('name');
  if (!includeInactive) q = q.eq('is_active', true);
  const { data, error } = await q;
  if (error) throw new Error(error.message);
  return (data ?? []) as Customer[];
}

/**
 * The commercial segments a customer can belong to.
 *
 * Inactive ones are included by default so an existing customer keeps showing
 * the segment it was classified under even after that segment is retired —
 * the picker filters them out for NEW classifications, which is a different
 * question.
 */
export async function getCustomerTypes(): Promise<CustomerType[]> {
  const supabase = createClient();
  const { data, error } = await supabase
    .from('customer_types')
    .select('id, slug, name, sort_order, is_active')
    .order('sort_order');
  if (error) throw new Error(error.message);
  return (data ?? []) as CustomerType[];
}

export async function getProducts(includeInactive = false): Promise<Product[]> {
  const supabase = createClient();
  // Imported name is the display order; legacy rows fall back to family.
  let q = supabase
    .from('products')
    .select('*, brand:brands ( id, name, sort_order, is_active ), category_info:product_categories ( name )')
    .order('name', { nullsFirst: false })
    .order('family');
  if (!includeInactive) q = q.eq('is_active', true);
  const { data, error } = await q;
  if (error) throw new Error(error.message);
  return (data ?? []) as Product[];
}

/** Our own brands. Three of them, so the whole list is always fetched. */
export async function getBrands(includeInactive = false): Promise<Brand[]> {
  const supabase = createClient();
  let q = supabase.from('brands').select('*').order('sort_order').order('name');
  if (!includeInactive) q = q.eq('is_active', true);
  const { data, error } = await q;
  if (error) throw new Error(error.message);
  return (data ?? []) as Brand[];
}

/** Product categories, in their own order. A handful, so always fetched whole. */
export async function getProductCategories(includeInactive = false): Promise<ProductCategory[]> {
  const supabase = createClient();
  let q = supabase.from('product_categories').select('*').order('sort_order').order('name');
  if (!includeInactive) q = q.eq('is_active', true);
  const { data, error } = await q;
  if (error) throw new Error(error.message);
  return (data ?? []) as ProductCategory[];
}

/** Subcategories of every category; callers pick by category_id. */
export async function getProductSubcategories(includeInactive = false): Promise<ProductSubcategory[]> {
  const supabase = createClient();
  let q = supabase.from('product_subcategories').select('*').order('sort_order').order('name');
  if (!includeInactive) q = q.eq('is_active', true);
  const { data, error } = await q;
  if (error) throw new Error(error.message);
  return (data ?? []) as ProductSubcategory[];
}

export async function getBoxTypes(includeInactive = false): Promise<BoxType[]> {
  const supabase = createClient();
  let q = supabase.from('box_types').select('*').order('sort_order').order('name');
  if (!includeInactive) q = q.eq('is_active', true);
  const { data, error } = await q;
  if (error) throw new Error(error.message);
  return (data ?? []) as BoxType[];
}

export async function getDeliveryMethods(includeInactive = false): Promise<DeliveryMethod[]> {
  const supabase = createClient();
  let q = supabase.from('delivery_methods').select('*').order('sort_order');
  if (!includeInactive) q = q.eq('is_active', true);
  const { data, error } = await q;
  if (error) throw new Error(error.message);
  return (data ?? []) as DeliveryMethod[];
}

export async function getRecurringTemplates(): Promise<RecurringTemplate[]> {
  const supabase = createClient();
  const { data, error } = await supabase
    .from('recurring_order_templates')
    .select(`
      *, customer:customers!inner ( id, company_name, company_name_addition, name, is_active, created_at, updated_at ),
      lines:recurring_order_template_lines (
        id, product_id, default_quantity,
        product:products ( id, code, name, family, presentation, category, notes, units_per_box, net_weight_kg, net_weight_suggested, gross_weight_kg, gross_weight_suggested, brand_id, category_id, subcategory_id, needs_review, is_active, brand:brands ( id, name, sort_order, is_active ) )
      )
    `)
    .order('delivery_weekday')
    .order('is_active', { ascending: false });
  if (error) throw new Error(error.message);
  return (data ?? []) as unknown as RecurringTemplate[];
}

/** Dashboard: what is being prepared today and what still needs attention. */
export async function getOrderDashboardSummary(today: BusinessDate) {
  const [day, deliveringAll] = await Promise.all([
    getPreparationDay(today),
    getOrdersByDelivery({ from: today, to: today }),
  ]);
  // A cancelled order is not going anywhere today, so it is not counted as
  // delivering. getOrdersByDelivery keeps them on purpose — Order Control
  // filters by status itself — so they are removed here, for the tile.
  const delivering = deliveringAll.filter((o) => o.status !== 'cancelled');
  return {
    toPrepare: day.due,
    // Kept separate from today's own work so the tile still counts the day,
    // while the urgent alert can consider both — an order left short
    // yesterday and delivering this morning is exactly what that alert is for.
    carriedOver: day.carriedOver,
    delivering,
  };
}

/* ------------------------ customer specifications ----------------------- */

/**
 * Every standing reminder, newest kinds first.
 *
 * One query for the whole screen rather than one per customer: the list is
 * read as a working checklist — every transport reminder on a Monday morning
 * — so it is grouped by TYPE in the UI, not fetched per customer.
 *
 * RLS returns nothing at all to a plain user, so this needs no permission
 * check of its own to be safe; the page checks anyway, to redirect rather
 * than render an empty screen.
 */
export async function getCustomerSpecifications(
  includeInactive = false,
): Promise<CustomerSpecification[]> {
  const supabase = createClient();
  let q = supabase
    .from('customer_specifications')
    .select(`
      id, customer_id, type_id, body, is_active, created_at, updated_at,
      customer:customers ( id, company_name, company_name_addition, name, is_active, created_at, updated_at ),
      type:customer_specification_types ( id, slug, name, sort_order, is_active )
    `);

  if (!includeInactive) q = q.eq('is_active', true);

  const { data, error } = await q.order('created_at', { ascending: false });
  if (error) throw new Error(error.message);
  return (data ?? []) as unknown as CustomerSpecification[];
}

export async function getSpecificationTypes(): Promise<SpecificationType[]> {
  const supabase = createClient();
  const { data, error } = await supabase
    .from('customer_specification_types')
    .select('id, slug, name, sort_order, is_active')
    .order('sort_order');
  if (error) throw new Error(error.message);
  return (data ?? []) as SpecificationType[];
}

/**
 * Informes › Cajas: boxes per type per month, for the `count` months ending
 * with `lastMonth` (YYYY-MM). See box_usage_by_month() for the rules.
 */
export async function getBoxUsage(lastMonth: string, count: number, currentMonth: string) {
  const months = monthWindow(lastMonth, count);
  const supabase = createClient();
  const [usage, boxTypes] = await Promise.all([
    supabase.rpc('box_usage_by_month', { p_from: `${months[0]}-01`, p_to: `${lastMonth}-01` }),
    getBoxTypes(true),
  ]);
  if (usage.error) throw new Error(usage.error.message);
  const payload = usage.data as unknown as {
    first_month: string | null;
    rows: { box_type_id: string; month: string | null; boxes: number; orders: number }[];
  };
  return computeBoxUsage({ months, rows: payload.rows, boxTypes, currentMonth, firstMonth: payload.first_month });
}
