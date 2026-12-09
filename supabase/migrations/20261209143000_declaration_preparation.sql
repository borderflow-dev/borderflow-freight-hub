begin;

create table if not exists public.bf_customs_declarations (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  company_id uuid,
  shipment_ref text not null,
  declaration_type text not null default 'Import',
  origin_country text,
  destination_country text,
  customs_office text,
  exporter_name text,
  importer_name text,
  consignee_name text,
  clearing_agent_name text,
  invoice_number text,
  bill_of_lading_number text,
  container_number text,
  vehicle_registration text,
  port_of_loading text,
  port_of_discharge text,
  goods_description text,
  hs_code text,
  hs_code_verified boolean not null default false,
  quantity text,
  unit_of_measure text,
  package_count numeric,
  gross_weight_kg numeric,
  net_weight_kg numeric,
  currency text,
  goods_value numeric,
  notes text,
  country_profile text not null default 'Zimbabwe',
  target_interface text,
  submission_status text not null default 'NOT_SUBMITTED',
  approval_status text not null default 'needs_review',
  status text not null default 'Draft',
  source_document_ids uuid[] not null default '{}'::uuid[],
  missing_fields jsonb not null default '[]'::jsonb,
  review_flags jsonb not null default '[]'::jsonb,
  draft_data jsonb not null default '{}'::jsonb,
  version integer not null default 1,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.bf_customs_declarations
  add column if not exists company_id uuid,
  add column if not exists exporter_name text,
  add column if not exists importer_name text,
  add column if not exists consignee_name text,
  add column if not exists clearing_agent_name text,
  add column if not exists invoice_number text,
  add column if not exists bill_of_lading_number text,
  add column if not exists container_number text,
  add column if not exists vehicle_registration text,
  add column if not exists port_of_loading text,
  add column if not exists port_of_discharge text,
  add column if not exists quantity text,
  add column if not exists unit_of_measure text,
  add column if not exists country_profile text,
  add column if not exists target_interface text,
  add column if not exists submission_status text,
  add column if not exists approval_status text,
  add column if not exists source_document_ids uuid[] not null default '{}'::uuid[],
  add column if not exists missing_fields jsonb not null default '[]'::jsonb,
  add column if not exists review_flags jsonb not null default '[]'::jsonb,
  add column if not exists draft_data jsonb not null default '{}'::jsonb,
  add column if not exists version integer not null default 1,
  add column if not exists updated_at timestamptz not null default now();

update public.bf_customs_declarations declaration
   set company_id = coalesce(declaration.company_id, (
     select cm.company_id
       from public.company_members cm
      where cm.user_id = declaration.user_id
      limit 1
   ))
 where declaration.company_id is null;

create unique index if not exists bf_customs_declarations_company_shipment_idx
  on public.bf_customs_declarations (company_id, shipment_ref)
  where company_id is not null;
create index if not exists bf_customs_declarations_company_updated_idx
  on public.bf_customs_declarations (company_id, updated_at desc);

alter table public.bf_customs_declarations enable row level security;

drop policy if exists bf_customs_declarations_company_select
  on public.bf_customs_declarations;
create policy bf_customs_declarations_company_select
  on public.bf_customs_declarations for select to authenticated
  using (company_id is not null and exists (
    select 1
      from public.company_members cm
     where cm.user_id = auth.uid()
       and cm.company_id = bf_customs_declarations.company_id
  ));

drop policy if exists bf_customs_declarations_company_insert
  on public.bf_customs_declarations;
create policy bf_customs_declarations_company_insert
  on public.bf_customs_declarations for insert to authenticated
  with check (company_id is not null
    and user_id = auth.uid()
    and exists (
      select 1
        from public.company_members cm
       where cm.user_id = auth.uid()
         and cm.company_id = bf_customs_declarations.company_id
    ));

drop policy if exists bf_customs_declarations_company_update
  on public.bf_customs_declarations;
create policy bf_customs_declarations_company_update
  on public.bf_customs_declarations for update to authenticated
  using (company_id is not null and exists (
    select 1
      from public.company_members cm
     where cm.user_id = auth.uid()
       and cm.company_id = bf_customs_declarations.company_id
  ))
  with check (company_id is not null
    and user_id = auth.uid()
    and exists (
      select 1
        from public.company_members cm
       where cm.user_id = auth.uid()
         and cm.company_id = bf_customs_declarations.company_id
    ));

revoke all on public.bf_customs_declarations from public, anon;
grant select, insert, update on public.bf_customs_declarations to authenticated;

commit;
