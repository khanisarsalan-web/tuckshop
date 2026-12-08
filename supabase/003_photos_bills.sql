-- Phase 1.2: photos, bill amount + bill photo on stock in, new items reviewed by the owner.

-- Products: photo and "needs owner review" flag
alter table public.products add column if not exists photo_path text;
alter table public.products add column if not exists needs_review boolean not null default false;
alter table public.products add column if not exists created_by uuid references public.profiles(id);

-- Stock in: total paid on the bill for this item, and the bill photo
alter table public.stock_in add column if not exists bill_total numeric(12,2);
alter table public.stock_in add column if not exists bill_photo text;

create or replace function public.add_stock_bill(p_product uuid, p_qty int, p_bill_total numeric, p_bill_photo text, p_note text default '')
returns uuid language plpgsql security definer set search_path = public as $$
declare v uuid;
begin
  if my_role() is null or my_role() not in ('owner','manager') then raise exception 'Not allowed'; end if;
  if p_qty is null or p_qty <= 0 then raise exception 'Enter how many'; end if;
  if p_bill_total is null or p_bill_total < 0 then raise exception 'Enter the bill amount'; end if;
  if coalesce(p_bill_photo, '') = '' then raise exception 'Take a photo of the bill'; end if;
  insert into stock_in (product_id, qty, unit_cost, bill_total, bill_photo, note, created_by)
  values (p_product, p_qty, round(p_bill_total / p_qty, 2), p_bill_total, p_bill_photo, coalesce(p_note, ''), auth.uid())
  returning id into v;
  -- keep the product's cost price in line with the latest bill (not logged as a manual price change)
  perform set_config('ts.from_bill', '1', true);
  update products set cost = round(p_bill_total / p_qty, 2), updated_at = now() where id = p_product;
  return v;
end $$;
revoke all on function public.add_stock_bill(uuid, int, numeric, text, text) from anon, public;
grant execute on function public.add_stock_bill(uuid, int, numeric, text, text) to authenticated;

-- Log photo / review changes too
create or replace function public.log_product() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if tg_op = 'INSERT' then
    insert into product_log (product_id, action, changed_by, new)
    values (new.id, 'added', auth.uid(), jsonb_build_object('name', new.name, 'barcode', new.barcode, 'cost', new.cost, 'price', new.price, 'active', new.active));
  elsif (old.name, old.barcode, old.price, old.active) is distinct from (new.name, new.barcode, new.price, new.active)
     or (old.cost is distinct from new.cost and coalesce(current_setting('ts.from_bill', true), '') <> '1') then
    insert into product_log (product_id, action, changed_by, old, new)
    values (new.id, 'changed', auth.uid(),
      jsonb_build_object('name', old.name, 'barcode', old.barcode, 'cost', old.cost, 'price', old.price, 'active', old.active),
      jsonb_build_object('name', new.name, 'barcode', new.barcode, 'cost', new.cost, 'price', new.price, 'active', new.active));
  end if;
  return new;
end $$;

-- ---------- Photo storage (private bucket) ----------
insert into storage.buckets (id, name, public) values ('photos', 'photos', false)
on conflict (id) do nothing;

drop policy if exists photos_read on storage.objects;
create policy photos_read on storage.objects for select to authenticated
  using (bucket_id = 'photos' and public.my_role() in ('owner','manager','seller'));
drop policy if exists photos_write on storage.objects;
create policy photos_write on storage.objects for insert to authenticated
  with check (bucket_id = 'photos' and public.my_role() in ('owner','manager'));
