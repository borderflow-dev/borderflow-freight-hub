begin;

create table if not exists public.bf_whatsapp_conversations (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null,
  sender_number text not null,
  sender_name text,
  authorised_user_id uuid references auth.users(id) on delete set null,
  last_message_at timestamptz,
  active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create unique index if not exists bf_whatsapp_conversations_company_sender_idx
  on public.bf_whatsapp_conversations (company_id, sender_number);

create table if not exists public.bf_whatsapp_sender_registrations (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null,
  whatsapp_number text not null,
  authorised_user_id uuid references auth.users(id) on delete set null,
  display_name text,
  role text,
  active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create unique index if not exists bf_whatsapp_sender_company_number_idx
  on public.bf_whatsapp_sender_registrations (company_id, whatsapp_number);

create table if not exists public.bf_whatsapp_messages (
  id uuid primary key default gen_random_uuid(),
  company_id uuid,
  conversation_id uuid references public.bf_whatsapp_conversations(id) on delete set null,
  sender_number text not null,
  direction text not null check (direction in ('inbound', 'outbound')),
  message_type text not null,
  external_message_id text,
  text_content text,
  meta_message_id text,
  delivery_status text not null default 'received',
  raw_metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create unique index if not exists bf_whatsapp_messages_external_id_idx
  on public.bf_whatsapp_messages (external_message_id)
  where external_message_id is not null;
create index if not exists bf_whatsapp_messages_company_created_idx
  on public.bf_whatsapp_messages (company_id, created_at desc);

create table if not exists public.bf_whatsapp_webhook_events (
  id uuid primary key default gen_random_uuid(),
  event_fingerprint text not null,
  event_id text,
  payload jsonb not null,
  signature_valid boolean not null,
  processing_status text not null default 'received'
    check (processing_status in ('received', 'processing', 'completed', 'failed')),
  error_message text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create unique index if not exists bf_whatsapp_webhook_event_fingerprint_idx
  on public.bf_whatsapp_webhook_events (event_fingerprint);

create table if not exists public.bf_whatsapp_jobs (
  id uuid primary key default gen_random_uuid(),
  company_id uuid,
  conversation_id uuid references public.bf_whatsapp_conversations(id) on delete set null,
  webhook_event_id uuid references public.bf_whatsapp_webhook_events(id) on delete cascade,
  message_id uuid references public.bf_whatsapp_messages(id) on delete set null,
  document_id uuid references public.bf_documents(id) on delete set null,
  job_type text not null check (job_type in ('text_message', 'document_received', 'document_check', 'assistant_reply')),
  status text not null default 'Queued'
    check (status in ('Queued', 'Processing', 'Completed', 'Needs Review', 'Failed')),
  attempts integer not null default 0,
  max_attempts integer not null default 3,
  payload jsonb not null default '{}'::jsonb,
  result jsonb,
  error_message text,
  next_retry_at timestamptz,
  started_at timestamptz,
  completed_at timestamptz,
  created_at timestamptz not null default now()
);

create index if not exists bf_whatsapp_jobs_status_retry_idx
  on public.bf_whatsapp_jobs (status, next_retry_at, created_at);
create index if not exists bf_whatsapp_jobs_company_created_idx
  on public.bf_whatsapp_jobs (company_id, created_at desc);

alter table public.bf_documents
  add column if not exists company_id uuid,
  add column if not exists source_channel text not null default 'manual',
  add column if not exists source_external_id text,
  add column if not exists source_metadata jsonb not null default '{}'::jsonb;

alter table public.bf_document_checks
  add column if not exists company_id uuid;

update public.bf_documents doc
   set company_id = coalesce(doc.company_id, (
     select cm.company_id
       from public.company_members cm
      where cm.user_id = doc.user_id
      limit 1
   ))
 where doc.company_id is null;

update public.bf_document_checks checks
   set company_id = documents.company_id
  from public.bf_documents documents
 where checks.document_id = documents.id
   and checks.company_id is null
   and documents.company_id is not null;

create index if not exists bf_documents_company_created_idx
  on public.bf_documents (company_id, created_at desc);
create index if not exists bf_document_checks_company_created_idx
  on public.bf_document_checks (company_id, created_at desc);
create unique index if not exists bf_documents_source_external_id_idx
  on public.bf_documents (source_external_id)
  where source_external_id is not null;

alter table public.bf_whatsapp_conversations enable row level security;
alter table public.bf_whatsapp_sender_registrations enable row level security;
alter table public.bf_whatsapp_messages enable row level security;
alter table public.bf_whatsapp_jobs enable row level security;

drop policy if exists bf_whatsapp_conversations_company_select on public.bf_whatsapp_conversations;
create policy bf_whatsapp_conversations_company_select
  on public.bf_whatsapp_conversations for select to authenticated
  using (exists (
    select 1 from public.company_members cm
    where cm.user_id = auth.uid()
      and cm.company_id = bf_whatsapp_conversations.company_id
  ));

drop policy if exists bf_whatsapp_senders_company_select on public.bf_whatsapp_sender_registrations;
create policy bf_whatsapp_senders_company_select
  on public.bf_whatsapp_sender_registrations for select to authenticated
  using (exists (
    select 1 from public.company_members cm
    where cm.user_id = auth.uid()
      and cm.company_id = bf_whatsapp_sender_registrations.company_id
  ));

drop policy if exists bf_whatsapp_messages_company_select on public.bf_whatsapp_messages;
create policy bf_whatsapp_messages_company_select
  on public.bf_whatsapp_messages for select to authenticated
  using (company_id is not null and exists (
    select 1 from public.company_members cm
    where cm.user_id = auth.uid()
      and cm.company_id = bf_whatsapp_messages.company_id
  ));

drop policy if exists bf_whatsapp_jobs_company_select on public.bf_whatsapp_jobs;
create policy bf_whatsapp_jobs_company_select
  on public.bf_whatsapp_jobs for select to authenticated
  using (company_id is not null and exists (
    select 1 from public.company_members cm
    where cm.user_id = auth.uid()
      and cm.company_id = bf_whatsapp_jobs.company_id
  ));

drop policy if exists bf_whatsapp_senders_company_admin_insert on public.bf_whatsapp_sender_registrations;
create policy bf_whatsapp_senders_company_admin_insert
  on public.bf_whatsapp_sender_registrations for insert to authenticated
  with check (exists (
    select 1 from public.company_members cm
    where cm.user_id = auth.uid()
      and cm.company_id = bf_whatsapp_sender_registrations.company_id
      and lower(cm.role) in ('owner', 'admin', 'administrator')
  ));

drop policy if exists bf_whatsapp_senders_company_admin_update on public.bf_whatsapp_sender_registrations;
create policy bf_whatsapp_senders_company_admin_update
  on public.bf_whatsapp_sender_registrations for update to authenticated
  using (exists (
    select 1 from public.company_members cm
    where cm.user_id = auth.uid()
      and cm.company_id = bf_whatsapp_sender_registrations.company_id
      and lower(cm.role) in ('owner', 'admin', 'administrator')
  ))
  with check (exists (
    select 1 from public.company_members cm
    where cm.user_id = auth.uid()
      and cm.company_id = bf_whatsapp_sender_registrations.company_id
      and lower(cm.role) in ('owner', 'admin', 'administrator')
  ));

do $$
begin
  if to_regclass('public.borderflow_permissions') is not null then
    insert into public.borderflow_permissions (role, section, access_level)
    select role_name, 'whatsapp_operations', 'admin'
      from (values ('owner'), ('admin'), ('administrator')) as roles(role_name)
    where not exists (
      select 1
        from public.borderflow_permissions bp
       where bp.role = role_name
         and bp.section = 'whatsapp_operations'
    );
  end if;
end
$$;

revoke all on public.bf_whatsapp_conversations,
  public.bf_whatsapp_sender_registrations,
  public.bf_whatsapp_messages,
  public.bf_whatsapp_webhook_events,
  public.bf_whatsapp_jobs from anon, public;

grant select on public.bf_whatsapp_conversations,
  public.bf_whatsapp_sender_registrations,
  public.bf_whatsapp_messages,
  public.bf_whatsapp_jobs to authenticated;
grant insert, update on public.bf_whatsapp_sender_registrations to authenticated;

commit;
