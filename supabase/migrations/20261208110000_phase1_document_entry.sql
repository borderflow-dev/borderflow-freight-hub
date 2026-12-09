begin;

alter table public.bf_documents
  add column if not exists content_sha256 text;

do $$
begin
  if not exists (
    select 1
    from pg_constraint
    where conname = 'bf_documents_content_sha256_format'
      and conrelid = 'public.bf_documents'::regclass
  ) then
    alter table public.bf_documents
      add constraint bf_documents_content_sha256_format
      check (content_sha256 is null or content_sha256 ~ '^[0-9a-f]{64}$');
  end if;
end
$$;

create index if not exists bf_documents_user_content_sha256_idx
  on public.bf_documents (user_id, content_sha256)
  where content_sha256 is not null;

alter table public.bf_document_checks
  add column if not exists request_id uuid;

create unique index if not exists bf_document_checks_user_request_id_idx
  on public.bf_document_checks (user_id, request_id)
  where request_id is not null;

alter table public.bf_data_entry_drafts
  add column if not exists source_document_id uuid,
  add column if not exists human_reviewed_by uuid references auth.users(id) on delete set null,
  add column if not exists approved_data jsonb;

do $$
begin
  if not exists (
    select 1
    from pg_constraint
    where conname = 'bf_data_entry_drafts_source_document_id_fkey'
      and conrelid = 'public.bf_data_entry_drafts'::regclass
  ) then
    alter table public.bf_data_entry_drafts
      add constraint bf_data_entry_drafts_source_document_id_fkey
      foreign key (source_document_id)
      references public.bf_documents(id)
      on delete set null;
  end if;
end
$$;

do $$
begin
  if exists (
    select 1
      from public.bf_data_entry_drafts d
      left join public.bf_documents doc
        on doc.id = d.source_document_id
     where d.source_document_id is not null
       and (doc.id is null or doc.user_id is distinct from d.user_id)
  ) then
    raise exception 'Existing draft source documents must belong to the same user';
  end if;
end
$$;

-- Backfill only drafts with one source document owned by the same user.
update public.bf_data_entry_drafts d
   set source_document_id = d.document_ids[1]
 where d.source_document_id is null
   and cardinality(d.document_ids) = 1
   and exists (
     select 1
       from public.bf_documents doc
      where doc.id = d.document_ids[1]
        and doc.user_id = d.user_id
   );

do $$
begin
  if exists (
    select 1
      from public.bf_data_entry_drafts d
     where d.source_document_id is null
       and cardinality(d.document_ids) = 1
       and not exists (
         select 1
           from public.bf_documents doc
          where doc.id = d.document_ids[1]
            and doc.user_id = d.user_id
       )
  ) then
    raise exception 'A single-document draft has no source document owned by the same user';
  end if;

  if exists (
    select 1
      from public.bf_data_entry_drafts
     where source_document_id is not null
     group by user_id, source_document_id
    having count(*) > 1
  ) then
    raise exception 'Duplicate draft source documents must be resolved before indexing';
  end if;
end
$$;

create unique index if not exists bf_data_entry_drafts_user_source_document_idx
  on public.bf_data_entry_drafts (user_id, source_document_id)
  where source_document_id is not null;

create or replace function public.bf_enforce_data_entry_approval()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, public, auth
as $$
begin
  if new.source_document_id is not null
     and not exists (
       select 1
         from public.bf_documents doc
        where doc.id = new.source_document_id
          and doc.user_id = new.user_id
     ) then
    raise exception 'Draft source document must belong to the same user'
      using errcode = '42501';
  end if;

  if tg_op = 'INSERT' then
    if new.review_status = 'approved' then
      raise exception 'A new draft cannot be inserted as approved' using errcode = '42501';
    end if;
    new.approved_data := null;
    return new;
  end if;

  if old.edited_data is distinct from new.edited_data
     or old.extracted_data is distinct from new.extracted_data
     or old.document_ids is distinct from new.document_ids
     or old.source_document_id is distinct from new.source_document_id
     or old.shipment_ref is distinct from new.shipment_ref
     or old.document_type is distinct from new.document_type then
    new.review_status := 'in_review';
    new.human_reviewed_at := null;
    new.human_reviewed_by := null;
    new.approved_data := null;
    return new;
  end if;

  if new.review_status = 'approved' then
    if new.human_reviewed_by is distinct from auth.uid()
       or new.human_reviewed_at is null then
      raise exception 'Approval must be recorded by the current authenticated reviewer'
        using errcode = '42501';
    end if;
    new.approved_data := new.edited_data;
  else
    new.human_reviewed_at := null;
    new.human_reviewed_by := null;
    new.approved_data := null;
  end if;
  return new;
end;
$$;

revoke all on function public.bf_enforce_data_entry_approval() from public, anon, authenticated;

drop trigger if exists bf_data_entry_drafts_enforce_approval
  on public.bf_data_entry_drafts;
create trigger bf_data_entry_drafts_enforce_approval
  before insert or update on public.bf_data_entry_drafts
  for each row execute function public.bf_enforce_data_entry_approval();

create table if not exists public.bf_data_entry_actions (
  id uuid primary key default gen_random_uuid(),
  draft_id uuid not null references public.bf_data_entry_drafts(id) on delete restrict,
  user_id uuid not null references auth.users(id) on delete cascade,
  actor_user_id uuid references auth.users(id) on delete set null,
  action_type text not null check (
    action_type in (
      'draft_created',
      'draft_edited',
      'approved',
      'approval_invalidated',
      'records_saved'
    )
  ),
  previous_data jsonb,
  updated_data jsonb,
  document_ids uuid[] not null default '{}'::uuid[],
  created_at timestamptz not null default now()
);

alter table public.bf_data_entry_actions
  drop constraint if exists bf_data_entry_actions_action_type_check;
alter table public.bf_data_entry_actions
  add constraint bf_data_entry_actions_action_type_check
  check (
    action_type in (
      'draft_created',
      'draft_edited',
      'approved',
      'approval_invalidated',
      'records_saved'
    )
  );

alter table public.bf_data_entry_actions enable row level security;

drop policy if exists bf_data_entry_actions_select_own
  on public.bf_data_entry_actions;
create policy bf_data_entry_actions_select_own
  on public.bf_data_entry_actions
  for select
  to authenticated
  using (user_id = auth.uid());

revoke all on public.bf_data_entry_actions from public, anon, authenticated;
grant select on public.bf_data_entry_actions to authenticated;

create index if not exists bf_data_entry_actions_user_draft_created_idx
  on public.bf_data_entry_actions (user_id, draft_id, created_at desc);

create or replace function public.bf_audit_data_entry_draft()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, public, auth
as $$
declare
  v_action_type text;
  v_previous jsonb;
  v_updated jsonb;
begin
  if tg_op = 'INSERT' then
    insert into public.bf_data_entry_actions (
      draft_id, user_id, actor_user_id, action_type, updated_data, document_ids
    ) values (
      new.id, new.user_id, auth.uid(), 'draft_created',
      jsonb_build_object(
        'extracted_data', new.extracted_data,
        'edited_data', new.edited_data,
        'approved_data', new.approved_data,
        'source_document_id', new.source_document_id,
        'document_ids', new.document_ids,
        'review_status', new.review_status
      ),
      new.document_ids
    );
    return new;
  end if;

  if old.edited_data is distinct from new.edited_data then
    v_action_type := 'draft_edited';
  elsif old.review_status = 'approved'
        and new.review_status = 'in_review' then
    v_action_type := 'approval_invalidated';
  elsif old.review_status is distinct from new.review_status
        and new.review_status = 'approved' then
    v_action_type := 'approved';
  elsif new.review_status = 'approved'
        and old.human_reviewed_by is distinct from new.human_reviewed_by then
    v_action_type := 'approved';
  elsif old.extracted_data is distinct from new.extracted_data
        or old.document_ids is distinct from new.document_ids
        or old.source_document_id is distinct from new.source_document_id
        or old.shipment_ref is distinct from new.shipment_ref
        or old.document_type is distinct from new.document_type then
    v_action_type := 'draft_edited';
  else
    return new;
  end if;

  v_previous := jsonb_build_object(
    'extracted_data', old.extracted_data,
    'edited_data', old.edited_data,
    'approved_data', old.approved_data,
    'review_status', old.review_status,
    'human_reviewed_by', old.human_reviewed_by,
    'human_reviewed_at', old.human_reviewed_at,
    'source_document_id', old.source_document_id,
    'document_ids', old.document_ids,
    'shipment_ref', old.shipment_ref,
    'document_type', old.document_type
  );
  v_updated := jsonb_build_object(
    'extracted_data', new.extracted_data,
    'edited_data', new.edited_data,
    'approved_data', new.approved_data,
    'review_status', new.review_status,
    'human_reviewed_by', new.human_reviewed_by,
    'human_reviewed_at', new.human_reviewed_at,
    'source_document_id', new.source_document_id,
    'document_ids', new.document_ids,
    'shipment_ref', new.shipment_ref,
    'document_type', new.document_type
  );

  insert into public.bf_data_entry_actions (
    draft_id, user_id, actor_user_id, action_type,
    previous_data, updated_data, document_ids
  ) values (
    new.id, new.user_id, auth.uid(), v_action_type,
    v_previous, v_updated, new.document_ids
  );

  return new;
end;
$$;

drop trigger if exists bf_data_entry_drafts_audit
  on public.bf_data_entry_drafts;
create trigger bf_data_entry_drafts_audit
  after insert or update on public.bf_data_entry_drafts
  for each row execute function public.bf_audit_data_entry_draft();

update public.bf_data_entry_drafts
   set review_status = 'in_review',
       human_reviewed_at = null,
       human_reviewed_by = null,
       approved_data = null
 where review_status = 'approved'
   and (
     human_reviewed_by is null
     or human_reviewed_at is null
     or approved_data is null
     or approved_data is distinct from edited_data
   );

create or replace function public.bf_save_approved_data_entry(
  p_draft_id uuid,
  p_selection jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public, auth
as $$
declare
  v_user_id uuid := auth.uid();
  v_draft public.bf_data_entry_drafts%rowtype;
  v_data jsonb;
  v_shipment_ref text;
  v_invoice_number text;
  v_customer_name text;
  v_customer_email text;
  v_selected_customer_name text;
  v_selected_customer_email text;
  v_customer_contact text;
  v_customer_phone text;
  v_customer_address text;
  v_customer_id uuid;
  v_shipment_id uuid;
  v_invoice_id uuid;
  v_existing_id uuid;
  v_customer_mode text;
  v_shipment_mode text;
  v_invoice_mode text;
  v_total_text text;
  v_total numeric;
  v_currency text;
  v_due_date date;
  v_origin text;
  v_destination text;
  v_cargo text;
  v_truck text;
  v_border_post text;
  v_customer_before jsonb;
  v_customer_after jsonb;
  v_shipment_before jsonb;
  v_shipment_after jsonb;
  v_invoice_before jsonb;
  v_invoice_after jsonb;
  v_existing_invoice_total numeric;
  v_existing_invoice_currency text;
begin
  if v_user_id is null then
    raise exception 'Authentication required' using errcode = '28000';
  end if;
  if jsonb_typeof(p_selection) is distinct from 'object' then
    raise exception 'Save selections must be a JSON object' using errcode = '22023';
  end if;

  select *
    into v_draft
    from public.bf_data_entry_drafts
   where id = p_draft_id
     and user_id = v_user_id
   for update;
  if not found then
    raise exception 'Draft not found or access denied' using errcode = 'P0002';
  end if;
  if v_draft.review_status <> 'approved'
     or v_draft.human_reviewed_by is distinct from v_user_id
     or v_draft.human_reviewed_at is null
     or v_draft.approved_data is null
     or v_draft.approved_data is distinct from v_draft.edited_data then
    raise exception 'The draft must be approved by the current user before saving'
      using errcode = '42501';
  end if;

  v_data := coalesce(nullif(v_draft.edited_data, '{}'::jsonb), v_draft.extracted_data, '{}'::jsonb);
  v_shipment_ref := coalesce(
    nullif(v_draft.shipment_ref, ''),
    nullif(v_data ->> 'shipment_reference', ''),
    nullif(v_data ->> 'shipment_ref', '')
  );
  v_invoice_number := coalesce(
    nullif(v_data ->> 'invoice_number', ''),
    nullif(v_data ->> 'invoice_no', '')
  );
  v_customer_name := coalesce(
    nullif(v_data ->> 'importer_name', ''),
    nullif(v_data ->> 'importer', ''),
    nullif(v_data ->> 'buyer_name', ''),
    nullif(v_data ->> 'customer_name', '')
  );
  v_customer_email := coalesce(
    nullif(v_data ->> 'importer_email', ''),
    nullif(v_data ->> 'buyer_email', ''),
    nullif(v_data ->> 'customer_email', '')
  );
  v_customer_contact := coalesce(
    nullif(v_data ->> 'importer_contact_name', ''),
    nullif(v_data ->> 'buyer_contact_name', '')
  );
  v_customer_phone := coalesce(
    nullif(v_data ->> 'importer_phone', ''),
    nullif(v_data ->> 'buyer_phone', '')
  );
  v_customer_address := coalesce(
    nullif(v_data ->> 'importer_address', ''),
    nullif(v_data ->> 'buyer_address', '')
  );
  v_origin := nullif(v_data ->> 'origin_city', '');
  v_destination := nullif(v_data ->> 'destination_city', '');
  v_cargo := coalesce(nullif(v_data ->> 'goods_description', ''), nullif(v_data ->> 'cargo_description', ''));
  v_truck := nullif(v_data ->> 'truck_registration', '');
  v_border_post := nullif(v_data ->> 'border_post', '');
  v_customer_mode := coalesce(p_selection ->> 'customer_mode', 'skip');
  v_shipment_mode := coalesce(p_selection ->> 'shipment_mode', 'skip');
  v_invoice_mode := coalesce(p_selection ->> 'invoice_mode', 'skip');

  if v_customer_mode = 'skip'
     and v_shipment_mode = 'skip'
     and v_invoice_mode = 'skip' then
    raise exception 'Select at least one approved record to save' using errcode = '22023';
  end if;

  if v_customer_mode not in ('skip', 'existing', 'create') then
    raise exception 'Invalid customer save mode' using errcode = '22023';
  end if;
  if v_shipment_mode not in ('skip', 'create', 'update') then
    raise exception 'Invalid shipment save mode' using errcode = '22023';
  end if;
  if v_invoice_mode not in ('skip', 'create', 'existing') then
    raise exception 'Invalid invoice save mode' using errcode = '22023';
  end if;

  if v_customer_mode = 'existing' then
    begin
      v_customer_id := (p_selection ->> 'customer_id')::uuid;
    exception when invalid_text_representation then
      raise exception 'A valid customer selection is required' using errcode = '22023';
    end;
    select to_jsonb(c), c.id, c.company_name, c.email
      into v_customer_before, v_customer_id, v_selected_customer_name, v_selected_customer_email
      from public.bf_customers c
     where c.id = v_customer_id
       and c.user_id = v_user_id
     for update;
    if not found then
      raise exception 'Selected customer not found or access denied' using errcode = 'P0002';
    end if;
    if (v_customer_name is null or lower(trim(v_selected_customer_name)) <> lower(trim(v_customer_name)))
       and (v_customer_email is null or lower(trim(coalesce(v_selected_customer_email, ''))) <> lower(trim(v_customer_email))) then
      raise exception 'Selected customer does not match the reviewed importer name or email'
        using errcode = '22023';
    end if;
    if v_customer_name is not null
       and lower(trim(v_selected_customer_name)) = lower(trim(v_customer_name))
       and v_customer_email is not null
       and v_selected_customer_email is not null
       and lower(trim(v_selected_customer_email)) <> lower(trim(v_customer_email)) then
      raise exception 'Customer email conflicts with the reviewed draft; clarify before saving'
        using errcode = '22023';
    end if;
    update public.bf_customers c
       set contact_name = coalesce(nullif(c.contact_name, ''), v_customer_contact),
           email = coalesce(nullif(c.email, ''), v_customer_email),
           phone = coalesce(nullif(c.phone, ''), v_customer_phone),
           address = coalesce(nullif(c.address, ''), v_customer_address),
           updated_at = now()
     where c.id = v_customer_id
       and c.user_id = v_user_id
    returning to_jsonb(c) into v_customer_after;
  elsif v_customer_mode = 'create' then
    if coalesce((p_selection ->> 'customer_confirmed')::boolean, false) is not true then
      raise exception 'Explicit confirmation is required to create a customer'
        using errcode = '42501';
    end if;
    if v_customer_name is null then
      raise exception 'Customer name is missing from the reviewed draft'
        using errcode = '22023';
    end if;
    perform pg_advisory_xact_lock(
      hashtext(v_user_id::text || ':' || lower(trim(v_customer_name)))
    );
    if v_customer_email is not null then
      perform pg_advisory_xact_lock(
        hashtext(v_user_id::text || ':email:' || lower(trim(v_customer_email)))
      );
    end if;
    if exists (
      select 1
        from public.bf_customers c
       where c.user_id = v_user_id
         and (
           lower(trim(c.company_name)) = lower(trim(v_customer_name))
           or (v_customer_email is not null and lower(trim(c.email)) = lower(trim(v_customer_email)))
         )
    ) then
      raise exception 'A matching customer already exists; select that customer instead'
        using errcode = '23505';
    end if;
    insert into public.bf_customers as inserted_customer (
      user_id, company_name, contact_name, email, phone, address
    )
    values (
      v_user_id, v_customer_name, v_customer_contact, v_customer_email,
      v_customer_phone, v_customer_address
    )
    returning inserted_customer.id, to_jsonb(inserted_customer)
      into v_customer_id, v_customer_after;
  end if;

  if v_shipment_mode <> 'skip' then
    if v_shipment_ref is null then
      raise exception 'Shipment reference is missing from the reviewed draft'
        using errcode = '22023';
    end if;
    select id, to_jsonb(s)
      into v_existing_id, v_shipment_before
      from public.bf_shipments s
     where s.user_id = v_user_id
       and s.shipment_ref = v_shipment_ref
     for update;

    if v_shipment_mode = 'create' then
      if v_existing_id is not null then
        raise exception 'A shipment with this reference already exists; review and select it instead'
          using errcode = '23505';
      end if;
      insert into public.bf_shipments as inserted_shipment (
        user_id, shipment_ref, truck_registration, origin_city,
        destination_city, border_post, cargo_description, customer_id
      ) values (
        v_user_id, v_shipment_ref, v_truck, v_origin,
        v_destination, v_border_post, v_cargo, v_customer_id
      )
      returning inserted_shipment.id, to_jsonb(inserted_shipment)
        into v_shipment_id, v_shipment_after;
    else
      begin
        v_shipment_id := (p_selection ->> 'shipment_id')::uuid;
      exception when invalid_text_representation then
        raise exception 'A valid shipment selection is required' using errcode = '22023';
      end;
      if v_existing_id is distinct from v_shipment_id then
        raise exception 'Selected shipment does not match the reviewed shipment reference'
          using errcode = '23505';
      end if;
      update public.bf_shipments s
         set truck_registration = coalesce(nullif(s.truck_registration, ''), v_truck),
             origin_city = coalesce(nullif(s.origin_city, ''), v_origin),
             destination_city = coalesce(nullif(s.destination_city, ''), v_destination),
             border_post = coalesce(nullif(s.border_post, ''), v_border_post),
             cargo_description = coalesce(nullif(s.cargo_description, ''), v_cargo),
             customer_id = coalesce(s.customer_id, v_customer_id),
             updated_at = now()
       where s.id = v_shipment_id
         and s.user_id = v_user_id
      returning to_jsonb(s) into v_shipment_after;
    end if;
  end if;

  if v_invoice_mode <> 'skip' then
    if v_invoice_number is null or v_customer_name is null then
      raise exception 'Invoice number or customer name is missing from the reviewed draft'
        using errcode = '22023';
    end if;
    v_total_text := coalesce(
      nullif(v_data ->> 'total_invoice_value', ''),
      nullif(v_data ->> 'total_amount', ''),
      nullif(v_data ->> 'invoice_total', '')
    );
    v_currency := upper(coalesce(
      nullif(v_data ->> 'currency', ''),
      nullif(v_data ->> 'currency_code', '')
    ));
    if v_total_text is null
       or v_total_text !~ '^[+-]?[0-9]+([.][0-9]+)?$'
       or v_currency is null
       or v_currency !~ '^[A-Z]{3}$' then
      raise exception 'A clearly parsed invoice total and explicit currency are required'
        using errcode = '22023';
    end if;
    v_total := v_total_text::numeric;
    if v_total < 0 then
      raise exception 'Negative invoice totals are not supported; keep credit notes in the reviewed draft until a supported credit-note representation exists'
        using errcode = '22023';
    end if;
    v_due_date := null;
    if coalesce(nullif(v_data ->> 'due_date', ''), nullif(v_data ->> 'invoice_due_date', '')) is not null then
      begin
        v_due_date := coalesce(
          nullif(v_data ->> 'due_date', ''),
          nullif(v_data ->> 'invoice_due_date', '')
        )::date;
      exception when invalid_datetime_format or datetime_field_overflow then
        raise exception 'Invoice due date is not a valid date' using errcode = '22007';
      end;
    end if;

    if v_invoice_mode = 'existing' then
      begin
        v_invoice_id := (p_selection ->> 'invoice_id')::uuid;
      exception when invalid_text_representation then
        raise exception 'A valid invoice selection is required' using errcode = '22023';
      end;
      select to_jsonb(i), i.total, upper(i.currency)
        into v_invoice_before, v_existing_invoice_total, v_existing_invoice_currency
        from public.bf_invoices i
       where i.id = v_invoice_id
         and i.user_id = v_user_id
         and i.invoice_number = v_invoice_number
         and lower(trim(i.customer_name)) = lower(trim(v_customer_name))
         and (i.customer_id is null or v_customer_id is null or i.customer_id = v_customer_id)
       for update;
      if not found then
        raise exception 'Selected invoice not found or does not match the reviewed invoice number'
          using errcode = 'P0002';
      end if;
      if v_existing_invoice_total is distinct from v_total
         or v_existing_invoice_currency is distinct from v_currency then
        raise exception 'Selected invoice total or currency does not match the approved draft'
          using errcode = '22023';
      end if;
      v_invoice_after := v_invoice_before;
    else
      if v_customer_id is null then
        raise exception 'Match or create a customer before creating its invoice'
          using errcode = '22023';
      end if;
      if exists (
        select 1 from public.bf_invoices i
         where i.user_id = v_user_id
           and i.invoice_number = v_invoice_number
      ) then
        raise exception 'An invoice with this number already exists; select it instead'
          using errcode = '23505';
      end if;
      insert into public.bf_invoices as inserted_invoice (
        user_id, invoice_number, customer_name, total, currency,
        due_date, status, customer_id
      ) values (
        v_user_id, v_invoice_number, v_customer_name, v_total, v_currency,
        v_due_date, 'Draft', v_customer_id
      )
      returning inserted_invoice.id, to_jsonb(inserted_invoice)
        into v_invoice_id, v_invoice_after;
    end if;
  end if;

  insert into public.bf_data_entry_actions (
    draft_id, user_id, actor_user_id, action_type,
    previous_data, updated_data, document_ids
  ) values (
    v_draft.id, v_user_id, v_user_id, 'records_saved',
    jsonb_build_object(
      'customer', v_customer_before,
      'shipment', v_shipment_before,
      'invoice', v_invoice_before
    ),
    jsonb_build_object(
      'customer', v_customer_after,
      'shipment', v_shipment_after,
      'invoice', v_invoice_after
    ),
    v_draft.document_ids
  );

  return jsonb_build_object(
    'success', true,
    'customer_id', v_customer_id,
    'shipment_id', v_shipment_id,
    'invoice_id', v_invoice_id
  );
end;
$$;

revoke all on function public.bf_save_approved_data_entry(uuid, jsonb) from public, anon, authenticated;
grant execute on function public.bf_save_approved_data_entry(uuid, jsonb) to authenticated;

commit;
