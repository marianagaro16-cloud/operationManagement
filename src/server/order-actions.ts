'use server';

import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { createClient } from '@/lib/supabase/server';
import { isValidSchedule } from '@/domain/orders/scheduling';
import { SHORTFALL_CODES, type Customer, type OrderType, type Product } from '@/types/orders';
import { getViewer } from './data';
import { geocodeAddress } from './geocode';
import { getCustomers, getProducts } from './orders';
import type { ActionResult } from './actions';

/**
 * Orders mutations.
 *
 * Admin-only writes go straight to the tables and are gated by RLS. The one
 * thing a USER may write on an order line — the shortfall reason — goes
 * through a SECURITY DEFINER RPC, because RLS cannot express column-level
 * permission. Lot allocations are written directly: the over-allocation
 * trigger and CHECK constraints already enforce every rule server-side.
 */

function fail(error: unknown): { ok: false; error: string } {
  const message = error && typeof error === 'object' && 'message' in error ? String(error.message) : String(error);
  if (message.includes('over_allocation')) return { ok: false, error: 'over_allocation' };
  if (message.includes('reason_required')) return { ok: false, error: 'reason_required' };
  if (message.includes('not_authorized')) return { ok: false, error: 'not_authorized' };
  if (message.includes('order_ready_locked')) return { ok: false, error: 'order_ready_locked' };
  if (message.includes('order_shipped_locked')) return { ok: false, error: 'order_shipped_locked' };
  if (message.includes('order_not_confirmed')) return { ok: false, error: 'order_not_confirmed' };
  if (message.includes('line_not_short')) return { ok: false, error: 'line_not_short' };
  if (message.includes('products_gross_not_below_net')) return { ok: false, error: 'gross_below_net' };
  if (message.includes('row-level security')) return { ok: false, error: 'not_authorized' };
  return { ok: false, error: message };
}

function revalidateOrders() {
  revalidatePath('/orders');
  revalidatePath('/preparation');
  revalidatePath('/dashboard');
}

/* ------------------------------- orders -------------------------------- */

const orderInputSchema = z.object({
  customer_id: z.string().uuid(),
  delivery_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  // "HH:MM" from an <input type="time">. Optional as well as nullable: an
  // omitted key means "no hour committed", so a caller that predates the
  // field (a browser tab cached from an earlier deploy, for instance) still
  // saves successfully instead of failing validation.
  delivery_time: z.string().regex(/^\d{2}:\d{2}(:\d{2})?$/).nullable().optional(),
  preparation_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  // NOT NULL in the database. Validated here as well so a missing method is
  // a translatable refusal rather than a constraint violation surfaced raw.
  delivery_method_id: z.string().uuid(),
  status: z.enum(['draft', 'confirmed', 'cancelled']),
  order_type: z.enum(['sale', 'consignment', 'sample', 'replacement', 'sponsorship', 'event']),
  note: z.string().trim().nullable(),
  /**
   * How the order arrived. Omitted means what it has always meant — entered
   * by hand — so a caller that predates the importer still saves.
   */
  import_source: z.enum(['excel', 'email']).nullable().optional(),
  /**
   * One key per import session, minted by the client.
   *
   * The unique index on orders.import_key is what actually prevents a double
   * submission from becoming two real orders; this carries the value to it.
   */
  import_key: z.string().trim().min(8).max(100).nullable().optional(),
  lines: z
    .array(
      z.object({
        id: z.string().uuid().optional(),
        product_id: z.string().uuid(),
        ordered_quantity: z.number().positive(),
        note: z.string().trim().nullable().optional(),
        /** Verbatim customer text this line came from. Traceability only. */
        source_text: z.string().trim().max(500).nullable().optional(),
      }),
    )
    .min(1),
});

export type OrderInput = z.infer<typeof orderInputSchema>;

export async function saveOrder(
  input: OrderInput,
  orderId?: string,
): Promise<ActionResult<{ id: string }>> {
  const parsed = orderInputSchema.safeParse(input);
  if (!parsed.success) {
    return { ok: false, error: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') };
  }
  const data = parsed.data;

  // An order carries exactly one delivery date; preparation cannot follow it.
  if (!isValidSchedule(data.delivery_date, data.preparation_date)) {
    return { ok: false, error: 'preparation_after_delivery' };
  }

  const supabase = createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return { ok: false, error: 'not_authorized' };

  // Inactive customers and products may not be used on NEW orders, but
  // historical orders keep displaying them.
  const { data: customer } = await supabase
    .from('customers').select('is_active').eq('id', data.customer_id).maybeSingle();
  if (!customer) return { ok: false, error: 'customer_not_found' };
  if (!customer.is_active && !orderId) return { ok: false, error: 'customer_inactive' };

  const productIds = [...new Set(data.lines.map((l) => l.product_id))];
  const { data: products } = await supabase
    .from('products').select('id, is_active').in('id', productIds);
  if ((products?.length ?? 0) !== productIds.length) return { ok: false, error: 'product_not_found' };

  const header = {
    customer_id: data.customer_id,
    delivery_date: data.delivery_date,
    delivery_time: data.delivery_time ?? null,
    preparation_date: data.preparation_date,
    delivery_method_id: data.delivery_method_id,
    status: data.status,
    order_type: data.order_type,
    note: data.note,
    updated_by: user.id,
  };

  let id = orderId;
  if (id) {
    const { error } = await supabase.from('orders').update(header).eq('id', id);
    if (error) return fail(error);
  } else {
    // Only block inactive products when they are newly introduced.
    if (products?.some((p) => !p.is_active)) return { ok: false, error: 'product_inactive' };

    // An import that is submitted twice — a double tap, a retried request on a
    // flaky warehouse connection — must not become two deliveries. The second
    // insert collides with the partial unique index on import_key, and the
    // order that already exists is returned as the successful result, because
    // from the user's side it IS the successful result.
    const { data: created, error } = await supabase
      .from('orders')
      .insert({
        ...header,
        import_source: data.import_source ?? null,
        import_key: data.import_key ?? null,
        created_by: user.id,
      })
      .select('id')
      .single();

    if (error) {
      if (data.import_key && error.message.includes('orders_import_key_key')) {
        const { data: existing } = await supabase
          .from('orders')
          .select('id, lines:order_lines ( id )')
          .eq('import_key', data.import_key)
          .maybeSingle();
        if (!existing) return fail(error);

        const found = existing as { id: string; lines: { id: string }[] | null };
        // The order already has its products, so the earlier submission got
        // all the way through and this one is the duplicate it was meant to
        // stop. Return what exists; touching it again could only undo work.
        if ((found.lines ?? []).length > 0) return { ok: true, data: { id: found.id } };

        // The header landed and the lines did not — the earlier attempt died
        // between the two writes, which are not one transaction. Adopting the
        // id and carrying on FINISHES that order instead of reporting success
        // on an empty one. Safe because an order with no lines has no
        // preparation history to lose.
        id = found.id;
      } else {
        return fail(error);
      }
    } else {
      id = (created as { id: string }).id;
    }
  }

  // Reconcile lines. Removing a line cascades its allocations, so lines that
  // carry preparation history are only deleted when the admin truly drops
  // them from the order.
  const { data: existing } = await supabase.from('order_lines').select('id').eq('order_id', id);
  const keep = new Set(data.lines.map((l) => l.id).filter(Boolean) as string[]);
  const toDelete = (existing ?? []).map((l) => l.id).filter((x) => !keep.has(x));
  if (toDelete.length) {
    const { error } = await supabase.from('order_lines').delete().in('id', toDelete);
    if (error) return fail(error);
  }

  for (const [i, line] of data.lines.entries()) {
    const row = {
      order_id: id,
      product_id: line.product_id,
      ordered_quantity: line.ordered_quantity,
      note: line.note ?? null,
      position: i,
    };
    const { error } = line.id
      ? await supabase.from('order_lines').update(row).eq('id', line.id)
      // source_text is written once, on the line's creation. An edit must not
      // clear it — the text the customer sent does not change because somebody
      // corrected the quantity — and must not overwrite it either.
      : await supabase.from('order_lines').insert({ ...row, source_text: line.source_text ?? null });
    if (error) return fail(error);
  }

  revalidateOrders();
  return { ok: true, data: { id: id as string } };
}

export async function setOrderStatus(
  orderId: string,
  status: 'draft' | 'confirmed' | 'cancelled',
): Promise<ActionResult> {
  const supabase = createClient();
  const { data: { user } } = await supabase.auth.getUser();
  const { error } = await supabase
    .from('orders')
    .update({ status, updated_by: user?.id ?? null })
    .eq('id', orderId);
  if (error) return fail(error);
  revalidateOrders();
  return { ok: true, data: undefined };
}

/* --------------------------- ready / shipped ---------------------------- */

/**
 * Ready and Shipped are marked by whoever prepares — any approved user. The
 * order_set_* functions hold every rule (confirmed only, prepared first,
 * shipped only once ready, reopen in order) and write the audit trail.
 */
export async function setOrderReady(orderId: string, ready: boolean): Promise<ActionResult> {
  const supabase = createClient();
  const { error } = await supabase.rpc('order_set_ready', { p_order_id: orderId, p_ready: ready });
  if (error) return fulfilmentFail(error);
  revalidateOrders();
  return { ok: true, data: undefined };
}

/**
 * How many boxes of one type an order uses; 0 removes that type. Anyone who
 * prepares may record them, until the order is Shipped — the database checks.
 */
export async function setOrderBoxQuantity(orderId: string, boxTypeId: string, quantity: number): Promise<ActionResult> {
  if (!parsedUuid(orderId) || !parsedUuid(boxTypeId) || !Number.isInteger(quantity) || quantity < 0 || quantity > 999) {
    return { ok: false, error: 'invalid_box_quantity' };
  }
  const supabase = createClient();
  const { error } = await supabase.rpc('order_set_box_quantity', {
    p_order_id: orderId,
    p_box_type_id: boxTypeId,
    p_quantity: quantity,
  });
  if (error) return fulfilmentFail(error);
  revalidateOrders();
  return { ok: true, data: undefined };
}

/** One order or many — the day's DHL orders in one press. All or nothing. */
export async function setOrdersShipped(orderIds: string[], shipped: boolean): Promise<ActionResult<{ changed: number }>> {
  if (orderIds.length === 0) return { ok: true, data: { changed: 0 } };
  const supabase = createClient();
  const { data, error } = await supabase.rpc('order_set_shipped', { p_order_ids: orderIds, p_shipped: shipped });
  if (error) return fulfilmentFail(error);
  revalidateOrders();
  return { ok: true, data: { changed: Number(data ?? 0) } };
}

function fulfilmentFail(error: unknown): { ok: false; error: string } {
  const message = error instanceof Error ? error.message : (error as { message?: string })?.message ?? String(error);
  const codes = [
    'order_not_prepared', 'order_not_confirmed', 'order_already_shipped', 'order_not_ready',
    'order_ready_locked', 'order_shipped_locked', 'order_not_found', 'too_many_orders', 'not_authorized',
    'order_needs_boxes', 'box_type_inactive', 'invalid_box_quantity',
  ];
  const code = codes.find((c) => message.includes(c));
  return { ok: false, error: code ?? message };
}

/* --------------------------- lot allocations ---------------------------- */

const allocationSchema = z.object({
  order_line_id: z.string().uuid(),
  lot_number: z.string().trim().min(1),
  quantity: z.number().positive(),
  note: z.string().trim().nullable().optional(),
});

/** The main USER action. Customer/product/quantity are never re-entered. */
export async function saveLotAllocation(
  input: z.infer<typeof allocationSchema>,
  allocationId?: string,
): Promise<ActionResult> {
  const parsed = allocationSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: 'invalid_allocation' };

  const supabase = createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return { ok: false, error: 'not_authorized' };

  const row = {
    order_line_id: parsed.data.order_line_id,
    lot_number: parsed.data.lot_number,
    quantity: parsed.data.quantity,
    note: parsed.data.note ?? null,
    updated_by: user.id,
  };

  // The database trigger is what actually blocks over-allocation.
  const { error } = allocationId
    ? await supabase.from('lot_allocations').update(row).eq('id', allocationId)
    : await supabase.from('lot_allocations').insert({ ...row, created_by: user.id });

  if (error) return fail(error);
  revalidateOrders();
  return { ok: true, data: undefined };
}

export async function deleteLotAllocation(allocationId: string): Promise<ActionResult> {
  const supabase = createClient();
  const { error } = await supabase.from('lot_allocations').delete().eq('id', allocationId);
  if (error) return fail(error);
  revalidateOrders();
  return { ok: true, data: undefined };
}

const shortfallSchema = z.object({
  order_line_id: z.string().uuid(),
  /** Null clears the reason. */
  code: z.enum(SHORTFALL_CODES).nullable(),
  note: z.string().trim().max(500).nullable(),
  /** Also raise a Missing-product incident about this line (once per line). */
  report_incident: z.boolean(),
  /** Composed by the client in the reporter's language. */
  incident_description: z.string().trim().max(4000).nullable(),
});

/**
 * Why a line is short or not sent — a code and a note — and, if asked, an
 * incident about it. Any approved user: the person preparing is the one who
 * knows. One RPC so the reason and the incident land together or not at all.
 */
export async function setLineShortfall(
  input: z.infer<typeof shortfallSchema>,
): Promise<ActionResult<{ incident_id: string; incident_number: string } | null>> {
  const parsed = shortfallSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: 'reason_required' };
  const d = parsed.data;
  if (d.code === 'other' && !d.note) return { ok: false, error: 'reason_required' };

  const supabase = createClient();
  const { data, error } = await supabase.rpc('set_line_shortfall', {
    p_order_line_id: d.order_line_id,
    p_code: d.code,
    p_note: d.note,
    p_report_incident: d.report_incident,
    p_incident_description: d.incident_description,
  });
  if (error) return fail(error);

  revalidateOrders();
  const incident = data as { incident_id: string; incident_number: string } | null;
  if (incident && d.report_incident) {
    revalidatePath('/incidents');
    revalidatePath(`/incidents/${incident.incident_id}`);
  }
  return { ok: true, data: incident };
}

/* ------------------------------ master data ----------------------------- */

const customerSchema = z.object({
  company_name: z.string().trim().min(1),
  // Kept separate from the company name on purpose; never merged away.
  company_name_addition: z.string().trim().nullable(),
  // The delivery address. Optional throughout: most customers are shipped by
  // a carrier and nobody needs to know where they are.
  street: z.string().trim().max(200).nullable().optional(),
  postal_code: z.string().trim().max(20).nullable().optional(),
  city: z.string().trim().max(120).nullable().optional(),
  country: z.string().trim().length(2).optional(),
  delivery_notes: z.string().trim().max(1000).nullable().optional(),
  /** Commercial segment, or null while unclassified. Optional so an older
   *  caller that never sent it does not silently wipe an existing one.
   *  Required when creating a customer: see saveCustomer. */
  customer_type_id: z.string().uuid().nullable().optional(),
  is_active: z.boolean(),
  /** First N sale orders paid in advance. Set on creation only; afterwards the collections team changes it. */
  prepay_first_orders: z.number().int().min(0).max(99).optional(),
  /** Public: the external account sees it too. Optional so older callers leave it alone. */
  website: z.string().trim().max(300).nullable().optional(),
  /** Contact, billing and tax details (customer_details). Absent leaves them alone. */
  details: z
    .object({
      email: z.string().trim().max(200).nullable(),
      email2: z.string().trim().max(200).nullable(),
      phone: z.string().trim().max(60).nullable(),
      phone2: z.string().trim().max(60).nullable(),
      mobile: z.string().trim().max(60).nullable(),
      language: z.enum(['de', 'fr', 'it', 'en', 'es']).nullable(),
      billing_address: z.string().trim().max(500).nullable(),
      billing_postal_code: z.string().trim().max(20).nullable(),
      billing_city: z.string().trim().max(100).nullable(),
      billing_country: z.string().trim().length(2).nullable(),
      vat_no: z.string().trim().max(60).nullable(),
      uid_no: z.string().trim().max(60).nullable(),
    })
    .optional(),
});

export async function saveCustomer(
  input: z.infer<typeof customerSchema>,
  id?: string,
): Promise<ActionResult> {
  const parsed = customerSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: 'name_required' };
  // A new customer is created classified. Existing customers without a type
  // can still be saved, so this applies to inserts only.
  if (!id && !parsed.data.customer_type_id) return { ok: false, error: 'customer_type_required' };
  const supabase = createClient();

  /*
   * The address is geocoded when it CHANGES, and only then: Nominatim is a
   * free service used politely, and a customer's street does not move when
   * somebody edits their trading name.
   */
  const address = {
    street: parsed.data.street ?? null,
    postal_code: parsed.data.postal_code ?? null,
    city: parsed.data.city ?? null,
    country: parsed.data.country ?? 'CH',
  };
  const previous = id
    ? ((await supabase
      .from('customers')
      .select('street, postal_code, city, country')
      .eq('id', id)
      .maybeSingle()).data as typeof address | null)
    : null;
  const addressChanged =
    !previous
    || previous.street !== address.street
    || previous.postal_code !== address.postal_code
    || previous.city !== address.city
    || previous.country !== address.country;
  const coordinates = addressChanged ? await geocodeAddress(address) : undefined;

  // `name` is a generated column — derived by Postgres, never written here.
  const row = {
    company_name: parsed.data.company_name,
    company_name_addition: parsed.data.company_name_addition || null,
    ...address,
    delivery_notes: parsed.data.delivery_notes || null,
    // Only when the address moved: an unchanged customer keeps the
    // coordinates it already had, geocoder outage or not.
    ...(coordinates === undefined
      ? {}
      : {
        latitude: coordinates?.latitude ?? null,
        longitude: coordinates?.longitude ?? null,
        location_precision: coordinates?.precision ?? null,
        geocoded_at: coordinates ? new Date().toISOString() : null,
      }),
    // undefined leaves the column alone; null clears it deliberately.
    ...(parsed.data.customer_type_id === undefined
      ? {}
      : { customer_type_id: parsed.data.customer_type_id }),
    is_active: parsed.data.is_active,
    ...(id ? {} : { prepay_first_orders: parsed.data.prepay_first_orders ?? 0 }),
    ...(parsed.data.website === undefined ? {} : { website: parsed.data.website || null }),
  };
  const { data: saved, error } = id
    ? await supabase.from('customers').update(row).eq('id', id).select('id').single()
    : await supabase.from('customers').insert(row).select('id').single();
  if (error) return fail(error);

  if (parsed.data.details) {
    // Empty fields saved as empty, not as ''.
    const details = Object.fromEntries(Object.entries(parsed.data.details).map(([k, v]) => [k, v || null]));
    const { error: detailsError } = await supabase
      .from('customer_details')
      .upsert({ customer_id: (saved as { id: string }).id, ...details }, { onConflict: 'customer_id' });
    if (detailsError) return fail(detailsError);
  }
  revalidatePath('/admin/customers');
  revalidatePath('/sales', 'layout');
  return { ok: true, data: undefined };
}

/**
 * "I have looked at this address and it is right."
 *
 * Its own action rather than a field in the dialog: checking 214 addresses is
 * done from the list, one tick at a time, and opening a dialog for each would
 * make the job twice as long. Changing the address clears the tick — that
 * rule lives in the database, where it cannot be forgotten.
 */
export async function setAddressChecked(
  customerId: string,
  checked: boolean,
): Promise<ActionResult> {
  const viewer = await getViewer();
  if (!viewer?.can('customers.manage')) return { ok: false, error: 'not_authorized' };

  const supabase = createClient();
  const { error } = await supabase
    .from('customers')
    .update({
      address_checked_at: checked ? new Date().toISOString() : null,
      address_checked_by: checked ? viewer.profile.id : null,
    })
    .eq('id', customerId);

  if (error) return fail(error);
  revalidatePath('/admin/customers');
  return { ok: true, data: undefined };
}

/**
 * Classify one customer, without opening the edit dialog.
 *
 * 221 customers arrived unclassified when the segment was introduced, and
 * working through that backlog through a modal per customer is the kind of
 * chore nobody finishes. This is the same write saveCustomer performs,
 * reached from a dropdown in the list row.
 *
 * Deliberately does NOT touch any other column: classifying is not editing,
 * and a fast control that quietly re-saved the name would be a trap.
 */
export async function setCustomerType(
  customerId: string,
  customerTypeId: string | null,
): Promise<ActionResult> {
  if (!z.string().uuid().safeParse(customerId).success) return { ok: false, error: 'name_required' };
  if (customerTypeId !== null && !z.string().uuid().safeParse(customerTypeId).success) {
    return { ok: false, error: 'name_required' };
  }

  const supabase = createClient();
  const { error } = await supabase
    .from('customers')
    .update({ customer_type_id: customerTypeId })
    .eq('id', customerId);

  if (error) return fail(error);
  revalidatePath('/admin/customers');
  return { ok: true, data: undefined };
}

const productSchema = z.object({
  code: z.string().trim().nullable(),
  // Stored verbatim. Never parsed into category, weight, size or packaging.
  name: z.string().trim().min(1),
  family: z.string().trim().min(1),
  presentation: z.string().trim().min(1),
  category: z.string().trim().nullable(),
  notes: z.string().trim().nullable(),
  description: z.string().trim().max(4000).nullable().optional(),
  /**
   * Order units per shipping box. NULL means the conversion is unknown, and
   * the importer must then ask rather than assume — so an empty field here is
   * a meaningful answer, not a missing one.
   */
  units_per_box: z.number().positive().nullable().optional(),
  /** Net kg of one unit as ordered. NULL means unknown. */
  net_weight_kg: z.number().positive().nullable().optional(),
  /**
   * Still "to review" after this save. A suggested weight is only confirmed
   * by its own tick in the dialog, never by saving the product for another
   * reason.
   */
  net_weight_suggested: z.boolean().optional(),
  /**
   * Gross kg of one unit as ordered, packaging included; never below the net.
   * Left empty while a net weight exists, the database copies the net in and
   * marks it to review.
   */
  gross_weight_kg: z.number().positive().nullable().optional(),
  gross_weight_suggested: z.boolean().optional(),
  /** One of our brands, or null while the product is unclassified. */
  brand_id: z.string().uuid().nullable().optional(),
  /** Category and a subcategory of it, or null while unclassified. */
  category_id: z.string().uuid().nullable().optional(),
  subcategory_id: z.string().uuid().nullable().optional(),
  is_active: z.boolean(),
  needs_review: z.boolean(),
});

export async function saveProduct(
  input: z.infer<typeof productSchema>,
  id?: string,
): Promise<ActionResult> {
  const parsed = productSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: 'invalid_product' };
  const { net_weight_kg: net = null, gross_weight_kg: gross = null } = parsed.data;
  if (net !== null && gross !== null && gross < net) return { ok: false, error: 'gross_below_net' };
  const supabase = createClient();
  // An omitted units_per_box means "not stated"; an explicit null means "no
  // reliable conversion exists". Both store NULL, which is the honest value.
  const row = {
    ...parsed.data,
    units_per_box: parsed.data.units_per_box ?? null,
    net_weight_kg: net,
    net_weight_suggested: net !== null && (parsed.data.net_weight_suggested ?? false),
    gross_weight_kg: gross,
    gross_weight_suggested: gross !== null && (parsed.data.gross_weight_suggested ?? false),
    brand_id: parsed.data.brand_id ?? null,
    category_id: parsed.data.category_id ?? null,
    // No subcategory without its category; the database refuses one that
    // belongs to another.
    subcategory_id: parsed.data.category_id ? parsed.data.subcategory_id ?? null : null,
  };
  const { error } = id
    ? await supabase.from('products').update(row).eq('id', id)
    : await supabase.from('products').insert(row);
  if (error) return fail(error);
  revalidatePath('/admin/products');
  return { ok: true, data: undefined };
}

/**
 * A brand.
 *
 * Never deleted — the products table references it with ON DELETE RESTRICT,
 * so retiring one is a matter of clearing is_active while every product that
 * names it goes on naming it.
 */
export async function saveBrand(
  name: string,
  isActive: boolean,
  id?: string,
): Promise<ActionResult> {
  if (!name.trim()) return { ok: false, error: 'name_required' };
  const supabase = createClient();
  const row = { name: name.trim(), is_active: isActive };
  const { error } = id
    ? await supabase.from('brands').update(row).eq('id', id)
    : await supabase.from('brands').insert(row);
  if (error) return fail(error);
  revalidatePath('/admin/brands');
  revalidatePath('/admin/products');
  return { ok: true, data: undefined };
}

/** English (required, the fallback) plus optional Spanish and German. */
type CategoryNames = { name: string; name_es: string; name_de: string };

/** Trimmed, with an empty translation stored as NULL so the English shows instead. */
function categoryNames(input: CategoryNames) {
  return {
    name: input.name.trim(),
    name_es: input.name_es.trim() || null,
    name_de: input.name_de.trim() || null,
  };
}

/**
 * A product category. Never deleted, like a brand: products reference it
 * with ON DELETE RESTRICT, so retiring one is clearing is_active.
 */
export async function saveProductCategory(
  input: CategoryNames & { is_active: boolean },
  id?: string,
): Promise<ActionResult> {
  if (!input.name.trim()) return { ok: false, error: 'name_required' };
  const supabase = createClient();
  const row = { ...categoryNames(input), is_active: input.is_active };
  const { error } = id
    ? await supabase.from('product_categories').update(row).eq('id', id)
    : await supabase.from('product_categories').insert(row);
  if (error) return fail(error);
  revalidatePath('/admin/product-categories');
  revalidatePath('/admin/products');
  return { ok: true, data: undefined };
}

/**
 * A subcategory. Its category is fixed once created: moving it would move
 * every product that names it into another category behind their backs.
 */
export async function saveProductSubcategory(
  input: CategoryNames & { category_id: string; is_active: boolean },
  id?: string,
): Promise<ActionResult> {
  if (!input.name.trim()) return { ok: false, error: 'name_required' };
  const supabase = createClient();
  const row = { ...categoryNames(input), is_active: input.is_active };
  const { error } = id
    ? await supabase.from('product_subcategories').update(row).eq('id', id)
    : await supabase.from('product_subcategories').insert({ ...row, category_id: input.category_id });
  if (error) return fail(error);
  revalidatePath('/admin/product-categories');
  revalidatePath('/admin/products');
  return { ok: true, data: undefined };
}

export async function saveDeliveryMethod(
  name: string,
  slug: string,
  isActive: boolean,
  id?: string,
): Promise<ActionResult> {
  if (!name.trim() || !slug.trim()) return { ok: false, error: 'name_required' };
  const supabase = createClient();
  const row = { name: name.trim(), slug: slug.trim().toLowerCase(), is_active: isActive };
  const { error } = id
    ? await supabase.from('delivery_methods').update(row).eq('id', id)
    : await supabase.from('delivery_methods').insert(row);
  if (error) return fail(error);
  revalidatePath('/admin/delivery-methods');
  return { ok: true, data: undefined };
}

const boxTypeSchema = z.object({
  name: z.string().trim().min(1),
  /** Weight of the empty box, added to an order's gross weight per box. */
  empty_weight_kg: z.number().min(0),
  /** Outside size in cm; each may be unknown. */
  length_cm: z.number().positive().nullable(),
  width_cm: z.number().positive().nullable(),
  height_cm: z.number().positive().nullable(),
  is_active: z.boolean(),
});

export async function saveBoxType(
  input: z.infer<typeof boxTypeSchema>,
  id?: string,
): Promise<ActionResult> {
  const parsed = boxTypeSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: 'invalid_box_type' };
  const supabase = createClient();
  const { error } = id
    ? await supabase.from('box_types').update(parsed.data).eq('id', id)
    : await supabase.from('box_types').insert(parsed.data);
  if (error) return fail(error);
  revalidatePath('/admin/box-types');
  revalidateOrders();
  return { ok: true, data: undefined };
}

/* --------------------------- recurring templates ------------------------ */

/** A uuid, or nothing. Used where a missing id must be a message, not a throw. */
function parsedUuid(value: string | null | undefined): boolean {
  return z.string().uuid().safeParse(value).success;
}

export async function setTemplateActive(id: string, isActive: boolean): Promise<ActionResult> {
  const supabase = createClient();
  const { error } = await supabase
    .from('recurring_order_templates')
    .update({ is_active: isActive })
    .eq('id', id);
  if (error) return fail(error);
  revalidatePath('/admin/recurring');
  return { ok: true, data: undefined };
}

export async function saveTemplate(
  input: {
    customer_id: string;
    delivery_weekday: number;
    interval_weeks: number;
    anchor_date: string | null;
    preparation_lead_days: number;
    delivery_method_id: string;
    order_type: OrderType;
    note: string | null;
    is_active: boolean;
    lines: { product_id: string; default_quantity: number }[];
  },
  id?: string,
): Promise<ActionResult<{ id: string }>> {
  /*
   * A standing order with no delivery method cannot produce an order — the
   * column is NOT NULL on both tables since
   * 20260926090000_delivery_method_required. Refused here so the caller gets
   * a translatable message; refused again by the database, which is what
   * makes it true. saveTemplate had no runtime validation at all, so a stale
   * browser tab posting the old shape would have surfaced a raw constraint
   * violation.
   */
  if (!parsedUuid(input.delivery_method_id)) {
    return { ok: false, error: 'delivery_method_required' };
  }

  const supabase = createClient();
  const header = {
    customer_id: input.customer_id,
    delivery_weekday: input.delivery_weekday,
    interval_weeks: input.interval_weeks,
    // Cleared at interval 1, where it means nothing and would only mislead
    // whoever read the row later. The CHECK constraint requires it above 1.
    anchor_date: input.interval_weeks > 1 ? input.anchor_date : null,
    preparation_lead_days: input.preparation_lead_days,
    delivery_method_id: input.delivery_method_id,
    order_type: input.order_type,
    note: input.note,
    is_active: input.is_active,
  };

  let templateId = id;
  if (templateId) {
    const { error } = await supabase.from('recurring_order_templates').update(header).eq('id', templateId);
    if (error) return fail(error);
    await supabase.from('recurring_order_template_lines').delete().eq('template_id', templateId);
  } else {
    const { data, error } = await supabase
      .from('recurring_order_templates').insert(header).select('id').single();
    if (error) return fail(error);
    templateId = (data as { id: string }).id;
  }

  if (input.lines.length) {
    const { error } = await supabase.from('recurring_order_template_lines').insert(
      input.lines.map((l, i) => ({
        template_id: templateId,
        product_id: l.product_id,
        default_quantity: l.default_quantity,
        position: i,
      })),
    );
    if (error) return fail(error);
  }

  revalidatePath('/admin/recurring');
  // A template change alters what tomorrow's drafts will contain, and the
  // order book is where anybody would look for the consequence.
  revalidatePath('/orders');
  return { ok: true, data: { id: templateId as string } };
}

/**
 * Materialise a DRAFT order from a template for admin review.
 * Never produces a confirmed order.
 */
export async function generateOrderFromTemplate(
  templateId: string,
  deliveryDate: string,
): Promise<ActionResult<{ id: string }>> {
  const supabase = createClient();
  const { data, error } = await supabase.rpc('generate_order_from_template', {
    p_template_id: templateId,
    p_delivery_date: deliveryDate,
  });
  if (error) return fail(error);
  revalidateOrders();
  return { ok: true, data: { id: (data as { id: string }).id } };
}

/* ------------------------ customer specifications ----------------------- */

const specificationSchema = z.object({
  customer_id: z.string().uuid(),
  type_id: z.string().uuid(),
  body: z.string().trim().min(1).max(1000),
  is_active: z.boolean(),
});

/**
 * Record or correct a standing reminder for a customer.
 *
 * The capability check is customers.manage, which Manager and Power User hold
 * and a plain user does not — the line asked for, expressed with a key that
 * already means "may look after customer master data" rather than a new one
 * invented for four reminders. RLS enforces the same rule on the table, so
 * this check exists to produce a message rather than to be the boundary.
 */
export async function saveCustomerSpecification(
  input: z.infer<typeof specificationSchema>,
  id?: string,
): Promise<ActionResult<{ id: string }>> {
  const parsed = specificationSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: 'specification_incomplete' };

  const viewer = await getViewer();
  if (!viewer?.can('customers.manage')) return { ok: false, error: 'not_authorized' };

  const supabase = createClient();
  const row = { ...parsed.data, updated_by: viewer.profile.id };

  if (id) {
    const { error } = await supabase.from('customer_specifications').update(row).eq('id', id);
    if (error) return fail(error);
    revalidatePath('/admin/specifications');
    return { ok: true, data: { id } };
  }

  const { data, error } = await supabase
    .from('customer_specifications')
    .insert({ ...row, created_by: viewer.profile.id })
    .select('id')
    .single();

  if (error) return fail(error);
  revalidatePath('/admin/specifications');
  return { ok: true, data: { id: (data as { id: string }).id } };
}

/**
 * Retire a reminder, or bring it back.
 *
 * Never a delete: "we used to invoice them monthly" is a real answer to a
 * question about an old invoice, and deleting the reminder deletes the answer.
 */
export async function setSpecificationActive(
  id: string,
  isActive: boolean,
): Promise<ActionResult> {
  const viewer = await getViewer();
  if (!viewer?.can('customers.manage')) return { ok: false, error: 'not_authorized' };

  const supabase = createClient();
  const { error } = await supabase
    .from('customer_specifications')
    .update({ is_active: isActive, updated_by: viewer.profile.id })
    .eq('id', id);

  if (error) return fail(error);
  revalidatePath('/admin/specifications');
  return { ok: true, data: undefined };
}

/* ------------------------- order form lists, on demand ------------------------- */

/**
 * The full customer and product lists the order and incident dialogs need.
 *
 * The order book used to send both with the page — over half a megabyte for
 * 270 customers and 300 products — to every visit, though most visits open
 * no dialog. The page now carries only what its customer filter shows and
 * fetches these in the background once it is on screen. Read under RLS like
 * any page read.
 */
export async function loadOrderFormLists(): Promise<
  ActionResult<{ customers: Customer[]; products: Product[] }>
> {
  try {
    const [customers, products] = await Promise.all([getCustomers(), getProducts()]);
    return { ok: true, data: { customers, products } };
  } catch (error) {
    return fail(error);
  }
}
