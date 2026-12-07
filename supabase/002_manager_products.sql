-- Phase 1.1: the manager can add and edit products; every change is logged for the owner.
create table if not exists public.product_log (
  id bigserial primary key,
  product_id uuid not null references public.products(id),
  action text not null,               -- 'added' or 'changed'
  changed_by uuid references public.profiles(id),
  changed_at timestamptz not null default now(),
  old jsonb,
  new jsonb not null
);
alter table public.product_log enable row level security;
drop policy if exists p_log_read on public.product_log;
create policy p_log_read on public.product_log for select to authenticated using (my_role() = 'owner');
grant select on public.product_log to authenticated;
revoke insert, update, delete on public.product_log from anon, authenticated;

create or replace function public.log_product() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if tg_op = 'INSERT' then
    insert into product_log (product_id, action, changed_by, new)
    values (new.id, 'added', auth.uid(), jsonb_build_object('name', new.name, 'barcode', new.barcode, 'cost', new.cost, 'price', new.price, 'active', new.active));
  elsif (old.name, old.barcode, old.cost, old.price, old.active) is distinct from (new.name, new.barcode, new.cost, new.price, new.active) then
    insert into product_log (product_id, action, changed_by, old, new)
    values (new.id, 'changed', auth.uid(),
      jsonb_build_object('name', old.name, 'barcode', old.barcode, 'cost', old.cost, 'price', old.price, 'active', old.active),
      jsonb_build_object('name', new.name, 'barcode', new.barcode, 'cost', new.cost, 'price', new.price, 'active', new.active));
  end if;
  return new;
end $$;
drop trigger if exists products_log on public.products;
create trigger products_log after insert or update on public.products
  for each row execute function public.log_product();

drop policy if exists p_products_write on public.products;
create policy p_products_write on public.products for all to authenticated
  using (my_role() in ('owner','manager')) with check (my_role() in ('owner','manager'));
