-- Tuck shop app, Phase 1 (water pilot)
-- Run once in Supabase: SQL Editor -> New query -> paste -> Run.
-- All money in PKR. Business day = calendar day in Asia/Karachi.

create extension if not exists pgcrypto;

-- ---------- People ----------
create table if not exists public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  name text not null default '',
  username text not null default '',
  role text not null default 'pending'
    check (role in ('owner','manager','seller','pending','disabled')),
  created_at timestamptz not null default now()
);

create or replace function public.my_role() returns text
language sql stable security definer set search_path = public as $$
  select role from public.profiles where id = auth.uid()
$$;

-- First person to sign up becomes the owner; everyone after waits for approval.
create or replace function public.handle_new_user() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  insert into public.profiles (id, name, username, role)
  values (
    new.id,
    coalesce(new.raw_user_meta_data->>'name', ''),
    coalesce(new.raw_user_meta_data->>'username', split_part(new.email, '@', 1)),
    case when exists (select 1 from public.profiles where role = 'owner')
         then 'pending' else 'owner' end
  );
  return new;
end $$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created after insert on auth.users
  for each row execute function public.handle_new_user();

-- ---------- Products ----------
create table if not exists public.products (
  id uuid primary key default gen_random_uuid(),
  name text not null check (length(trim(name)) > 0),
  barcode text unique,
  cost numeric(10,2) not null default 0 check (cost >= 0),
  price numeric(10,2) not null check (price >= 0),
  low_stock int not null default 12 check (low_stock >= 0),
  active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- ---------- Stock in (manager) ----------
create table if not exists public.stock_in (
  id uuid primary key default gen_random_uuid(),
  product_id uuid not null references public.products(id),
  qty int not null check (qty > 0 and qty <= 10000),
  unit_cost numeric(10,2) not null check (unit_cost >= 0),
  note text not null default '',
  created_by uuid not null references public.profiles(id),
  created_at timestamptz not null default now()
);

-- ---------- Sales (seller) ----------
create table if not exists public.sales (
  id uuid primary key default gen_random_uuid(),
  client_id uuid not null unique,           -- set by the phone, makes retries safe
  sold_at timestamptz not null,             -- when the seller tapped Done (phone clock, clamped)
  synced_at timestamptz not null default now(), -- when the server received it
  business_day date not null,
  total numeric(12,2) not null,
  cost_total numeric(12,2) not null,
  units int not null,
  after_close boolean not null default false, -- arrived after that day was closed
  created_by uuid not null references public.profiles(id),
  voided_at timestamptz,
  voided_by uuid references public.profiles(id),
  void_reason text
);
create index if not exists sales_day_idx on public.sales (business_day);

create table if not exists public.sale_items (
  id bigserial primary key,
  sale_id uuid not null references public.sales(id) on delete cascade,
  product_id uuid not null references public.products(id),
  qty int not null check (qty > 0),
  price numeric(10,2) not null,
  cost numeric(10,2) not null
);
create index if not exists sale_items_sale_idx on public.sale_items (sale_id);

-- ---------- Day closing ----------
create table if not exists public.closings (
  business_day date primary key,
  closed_at timestamptz not null default now(),
  closed_by uuid not null references public.profiles(id),
  sales_count int not null,
  units int not null,
  total numeric(12,2) not null
);

-- ---------- Random spot checks ----------
create table if not exists public.spot_checks (
  id uuid primary key default gen_random_uuid(),
  product_id uuid not null references public.products(id),
  expected int not null,
  counted int not null check (counted >= 0),
  created_by uuid not null references public.profiles(id),
  created_at timestamptz not null default now(),
  applied boolean not null default false,   -- owner accepted the count as the new stock
  applied_by uuid references public.profiles(id),
  applied_at timestamptz
);

-- ---------- Stock on hand ----------
create or replace function public.stock_of(p uuid) returns int
language sql stable security definer set search_path = public as $$
  select (
      coalesce((select sum(qty) from stock_in where product_id = p), 0)
    - coalesce((select sum(i.qty) from sale_items i join sales s on s.id = i.sale_id
                where i.product_id = p and s.voided_at is null), 0)
    + coalesce((select sum(counted - expected) from spot_checks
                where product_id = p and applied), 0)
  )::int
$$;

create or replace function public.today_pk() returns date
language sql stable as $$ select (now() at time zone 'Asia/Karachi')::date $$;

-- ---------- Actions (all writes go through these) ----------

create or replace function public.record_sale(p_client_id uuid, p_sold_at timestamptz, p_items jsonb)
returns json language plpgsql security definer set search_path = public as $$
declare
  r text := my_role();
  v_id uuid; v_sold timestamptz; v_day date;
  v_total numeric := 0; v_cost numeric := 0; v_units int := 0;
  it jsonb; pr products%rowtype; q int;
begin
  if r is null or r not in ('owner','manager','seller') then raise exception 'Not allowed'; end if;
  select id into v_id from sales where client_id = p_client_id;
  if found then return json_build_object('id', v_id, 'duplicate', true); end if;
  if jsonb_typeof(p_items) <> 'array' or jsonb_array_length(p_items) = 0 then
    raise exception 'Empty sale';
  end if;

  -- trust the phone clock only within a sane window
  v_sold := coalesce(p_sold_at, now());
  if v_sold > now() + interval '5 minutes' or v_sold < now() - interval '3 days' then v_sold := now(); end if;
  v_day := (v_sold at time zone 'Asia/Karachi')::date;

  v_id := gen_random_uuid();
  insert into sales (id, client_id, sold_at, business_day, total, cost_total, units, after_close, created_by)
  values (v_id, p_client_id, v_sold, v_day, 0, 0, 0,
          exists (select 1 from closings where business_day = v_day), auth.uid());

  for it in select * from jsonb_array_elements(p_items) loop
    q := (it->>'q')::int;
    if q is null or q <= 0 or q > 500 then raise exception 'Bad quantity'; end if;
    select * into pr from products where id = (it->>'p')::uuid;
    if not found then raise exception 'Unknown product'; end if;
    insert into sale_items (sale_id, product_id, qty, price, cost) values (v_id, pr.id, q, pr.price, pr.cost);
    v_total := v_total + q * pr.price; v_cost := v_cost + q * pr.cost; v_units := v_units + q;
  end loop;

  update sales set total = v_total, cost_total = v_cost, units = v_units where id = v_id;
  return json_build_object('id', v_id, 'total', v_total, 'business_day', v_day);
end $$;

create or replace function public.void_sale(p_sale uuid, p_reason text)
returns void language plpgsql security definer set search_path = public as $$
declare r text := my_role(); s sales%rowtype;
begin
  select * into s from sales where id = p_sale;
  if not found then raise exception 'Sale not found'; end if;
  if s.voided_at is not null then return; end if;
  if coalesce(trim(p_reason), '') = '' then raise exception 'Give a reason'; end if;
  if r = 'owner' then null;
  elsif r in ('seller','manager') then
    if s.created_by <> auth.uid() then raise exception 'You can only cancel your own sales'; end if;
    if exists (select 1 from closings where business_day = s.business_day) then
      raise exception 'This day is already closed';
    end if;
  else raise exception 'Not allowed'; end if;
  update sales set voided_at = now(), voided_by = auth.uid(), void_reason = trim(p_reason) where id = p_sale;
end $$;

create or replace function public.close_day(p_day date default null)
returns json language plpgsql security definer set search_path = public as $$
declare r text := my_role(); d date := coalesce(p_day, today_pk()); c closings%rowtype;
begin
  if r is null or r not in ('owner','manager','seller') then raise exception 'Not allowed'; end if;
  if d > today_pk() then raise exception 'Cannot close a future day'; end if;
  if exists (select 1 from closings where business_day = d) then raise exception 'Already closed'; end if;
  insert into closings (business_day, closed_by, sales_count, units, total)
  select d, auth.uid(), count(*), coalesce(sum(units),0), coalesce(sum(total),0)
  from sales where business_day = d and voided_at is null
  returning * into c;
  return row_to_json(c);
end $$;

create or replace function public.reopen_day(p_day date)
returns void language plpgsql security definer set search_path = public as $$
begin
  if my_role() is distinct from 'owner' then raise exception 'Only the owner can reopen a day'; end if;
  delete from closings where business_day = p_day;
end $$;

create or replace function public.add_stock(p_product uuid, p_qty int, p_unit_cost numeric, p_note text default '')
returns uuid language plpgsql security definer set search_path = public as $$
declare v uuid;
begin
  if my_role() is null or my_role() not in ('owner','manager') then raise exception 'Not allowed'; end if;
  insert into stock_in (product_id, qty, unit_cost, note, created_by)
  values (p_product, p_qty, p_unit_cost, coalesce(p_note,''), auth.uid()) returning id into v;
  return v;
end $$;

create or replace function public.spot_check(p_product uuid, p_counted int)
returns json language plpgsql security definer set search_path = public as $$
declare v spot_checks%rowtype;
begin
  if my_role() is null or my_role() not in ('owner','manager') then raise exception 'Not allowed'; end if;
  insert into spot_checks (product_id, expected, counted, created_by)
  values (p_product, stock_of(p_product), p_counted, auth.uid()) returning * into v;
  return row_to_json(v);
end $$;

create or replace function public.apply_spot_check(p_id uuid)
returns void language plpgsql security definer set search_path = public as $$
begin
  if my_role() is distinct from 'owner' then raise exception 'Only the owner can correct stock'; end if;
  update spot_checks set applied = true, applied_by = auth.uid(), applied_at = now()
  where id = p_id and not applied;
end $$;

create or replace function public.set_staff(p_user uuid, p_role text, p_name text)
returns void language plpgsql security definer set search_path = public as $$
begin
  if my_role() is distinct from 'owner' then raise exception 'Only the owner can change staff'; end if;
  if p_user = auth.uid() then raise exception 'You cannot change your own role'; end if;
  if p_role not in ('manager','seller','pending','disabled') then raise exception 'Bad role'; end if;
  update profiles set role = p_role, name = coalesce(nullif(trim(p_name),''), name) where id = p_user;
end $$;

-- Stock levels, owner only (manager counts blind)
create or replace function public.stock_levels()
returns table (product_id uuid, stock int)
language plpgsql stable security definer set search_path = public as $$
begin
  if my_role() is distinct from 'owner' then raise exception 'Not allowed'; end if;
  return query select p.id, stock_of(p.id) from products p;
end $$;

-- ---------- Row level security: reads only; writes go through the functions ----------
alter table public.profiles    enable row level security;
alter table public.products    enable row level security;
alter table public.stock_in    enable row level security;
alter table public.sales       enable row level security;
alter table public.sale_items  enable row level security;
alter table public.closings    enable row level security;
alter table public.spot_checks enable row level security;

drop policy if exists p_profiles_read on public.profiles;
create policy p_profiles_read on public.profiles for select to authenticated
  using (id = auth.uid() or my_role() = 'owner');

drop policy if exists p_products_read on public.products;
create policy p_products_read on public.products for select to authenticated
  using (my_role() in ('owner','manager','seller'));
drop policy if exists p_products_write on public.products;
create policy p_products_write on public.products for all to authenticated
  using (my_role() = 'owner') with check (my_role() = 'owner');

drop policy if exists p_stock_in_read on public.stock_in;
create policy p_stock_in_read on public.stock_in for select to authenticated
  using (my_role() = 'owner' or (my_role() = 'manager' and created_by = auth.uid()));

-- seller sees only today's sales (for the running total); owner sees everything
drop policy if exists p_sales_read on public.sales;
create policy p_sales_read on public.sales for select to authenticated
  using (my_role() = 'owner'
         or (my_role() in ('seller','manager') and business_day >= today_pk() - 1));
drop policy if exists p_items_read on public.sale_items;
create policy p_items_read on public.sale_items for select to authenticated
  using (exists (select 1 from public.sales s where s.id = sale_id));

drop policy if exists p_closings_read on public.closings;
create policy p_closings_read on public.closings for select to authenticated
  using (my_role() in ('owner','manager','seller'));

drop policy if exists p_spot_read on public.spot_checks;
create policy p_spot_read on public.spot_checks for select to authenticated
  using (my_role() = 'owner' or created_by = auth.uid());

-- Grants: signed-in users may read (row rules above decide what), only products is written directly
-- (and only by the owner, per its policy). Everything else is written through the functions.
grant usage on schema public to authenticated;
grant select on public.profiles, public.products, public.stock_in, public.sales,
  public.sale_items, public.closings, public.spot_checks to authenticated;
grant insert, update on public.products to authenticated;
revoke insert, update, delete on public.profiles, public.stock_in, public.sales,
  public.sale_items, public.closings, public.spot_checks from anon, authenticated;
revoke all on all tables in schema public from anon;
revoke all on all functions in schema public from anon, public;
grant execute on function public.my_role(), public.today_pk(), public.stock_of(uuid),
  public.record_sale(uuid, timestamptz, jsonb), public.void_sale(uuid, text), public.close_day(date),
  public.reopen_day(date), public.add_stock(uuid, int, numeric, text), public.spot_check(uuid, int),
  public.apply_spot_check(uuid), public.set_staff(uuid, text, text), public.stock_levels()
  to authenticated;
