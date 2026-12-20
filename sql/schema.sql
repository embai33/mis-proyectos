-- Esquema de la app "Mis proyectos" (uso personal, un único usuario)
-- La dirección del propietario NO se guarda en este archivo: se inserta aparte en app_owner.

-- ── Propietario único ──────────────────────────────────────────────
create table if not exists public.app_owner (
  email text primary key
);
alter table public.app_owner enable row level security;
-- Sin políticas: nadie la lee ni la escribe desde la API.

create or replace function public.is_owner()
returns boolean
language sql stable security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.app_owner o
    where lower(o.email) = lower(coalesce(auth.jwt() ->> 'email', ''))
  );
$$;

-- Bloquea cualquier registro que no sea el del propietario
create or replace function public.only_owner_signup()
returns trigger
language plpgsql security definer
set search_path = ''
as $$
begin
  if not exists (select 1 from public.app_owner o where lower(o.email) = lower(new.email)) then
    raise exception 'Registro cerrado: aplicación de uso personal';
  end if;
  return new;
end;
$$;

drop trigger if exists only_owner_signup on auth.users;
create trigger only_owner_signup
  before insert on auth.users
  for each row execute function public.only_owner_signup();

-- ── updated_at automático ─────────────────────────────────────────
create or replace function public.touch_updated_at()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

-- ── Tablas ────────────────────────────────────────────────────────
create table if not exists public.areas (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  name text not null check (length(trim(name)) > 0),
  color text not null default '#2980b9',
  sort int not null default 0,
  deleted boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.projects (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  title text not null check (length(trim(title)) > 0),
  area_id uuid references public.areas(id) on delete set null,
  status text not null default 'activo' check (status in ('activo','en_pausa','cerrado')),
  next_action text not null check (length(trim(next_action)) > 0),
  next_action_due date,
  focus boolean not null default false,
  notes text not null default '',
  links jsonb not null default '[]'::jsonb,
  last_reviewed_at timestamptz,
  closed_at timestamptz,
  deleted boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.project_log (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  project_id uuid not null references public.projects(id) on delete cascade,
  kind text not null default 'nota' check (kind in ('accion','nota','estado')),
  text text not null,
  at timestamptz not null default now(),
  deleted boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.inbox (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  text text not null check (length(trim(text)) > 0),
  processed boolean not null default false,
  deleted boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.reviews (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  done_at timestamptz not null default now(),
  summary jsonb not null default '{}'::jsonb,
  deleted boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists projects_user_upd on public.projects(user_id, updated_at);
create index if not exists projects_area on public.projects(area_id);
create index if not exists log_project on public.project_log(project_id);
create index if not exists log_user_upd on public.project_log(user_id, updated_at);
create index if not exists areas_user_upd on public.areas(user_id, updated_at);
create index if not exists inbox_user_upd on public.inbox(user_id, updated_at);
create index if not exists reviews_user_upd on public.reviews(user_id, updated_at);

-- ── Triggers y RLS por tabla ──────────────────────────────────────
do $$
declare t text;
begin
  foreach t in array array['areas','projects','project_log','inbox','reviews'] loop
    execute format('drop trigger if exists touch on public.%I', t);
    execute format('create trigger touch before insert or update on public.%I for each row execute function public.touch_updated_at()', t);
    execute format('alter table public.%I enable row level security', t);
    execute format('drop policy if exists owner_all on public.%I', t);
    execute format($p$create policy owner_all on public.%I for all to authenticated
                     using ((select auth.uid()) = user_id and (select public.is_owner()))
                     with check ((select auth.uid()) = user_id and (select public.is_owner()))$p$, t);
  end loop;
end $$;

-- ── Consulta mínima para evitar la pausa del plan gratuito ────────
create table if not exists public.keepalive (
  id int primary key default 1 check (id = 1),
  last_ping timestamptz not null default now()
);
alter table public.keepalive enable row level security;
insert into public.keepalive (id) values (1) on conflict do nothing;

create or replace function public.ping()
returns timestamptz
language sql volatile security definer
set search_path = ''
as $$
  update public.keepalive set last_ping = now() where id = 1 returning last_ping;
$$;

revoke all on function public.ping() from public;
grant execute on function public.ping() to anon, authenticated;
revoke all on function public.only_owner_signup() from public, anon, authenticated;
