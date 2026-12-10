begin;

alter table public.bf_documents
  add column if not exists company_id uuid;

alter table public.bf_document_checks
  add column if not exists company_id uuid;

alter table public.bf_shipments
  add column if not exists company_id uuid;

alter table public.bf_customers
  add column if not exists company_id uuid;

alter table public.bf_invoices
  add column if not exists company_id uuid;

alter table public.bf_financial_payments
  add column if not exists company_id uuid;

alter table public.bf_financial_expenses
  add column if not exists company_id uuid;

alter table public.bf_customs_declarations
  add column if not exists company_id uuid;

alter table public.agent_tasks
  add column if not exists company_id uuid;

do $$
declare
  v_table text;
  v_section text;
  policy_name text;
begin
  foreach v_table in array array[
    'bf_documents',
    'bf_document_checks',
    'bf_shipments',
    'bf_customers',
    'bf_invoices',
    'bf_financial_payments',
    'bf_financial_expenses',
    'bf_customs_declarations',
    'agent_tasks'
  ]
  loop
    v_section := case v_table
      when 'bf_documents' then 'document_checker'
      when 'bf_document_checks' then 'document_checker'
      when 'bf_shipments' then 'shipments'
      when 'bf_customers' then 'customers_partners'
      when 'bf_invoices' then 'invoices_payments'
      when 'bf_financial_payments' then 'invoices_payments'
      when 'bf_financial_expenses' then 'invoices_payments'
      when 'bf_customs_declarations' then 'customs_management'
      when 'agent_tasks' then 'ai_agents'
    end;

    execute format(
      'alter table public.%I enable row level security',
      v_table
    );

    for policy_name in
      select p.policyname
        from pg_policies p
       where p.schemaname = 'public'
         and p.tablename = v_table
    loop
      execute format(
        'drop policy %I on public.%I',
        policy_name,
        v_table
      );
    end loop;

    execute format(
      'create policy %I on public.%I for select to authenticated using (
        (company_id is not null and exists (
          select 1 from public.company_members cm
           where cm.user_id = auth.uid()
             and cm.company_id = %I.company_id
        ))
        or (company_id is null and user_id = auth.uid())
      )',
      v_table || '_company_select',
      v_table,
      v_table
    );

    execute format(
      'create policy %I on public.%I for insert to authenticated with check (
        user_id = auth.uid()
        and (
          company_id is null
          or exists (
            select 1
              from public.company_members cm
              join public.borderflow_permissions bp
                on bp.role = cm.role
               and bp.section = %L
               and bp.access_level = ''full''
             where cm.user_id = auth.uid()
               and cm.company_id = %I.company_id
          )
        )
      )',
      v_table || '_company_insert',
      v_table,
      v_section,
      v_table
    );

    execute format(
      'create policy %I on public.%I for update to authenticated using (
        (company_id is not null and exists (
          select 1
            from public.company_members cm
            join public.borderflow_permissions bp
              on bp.role = cm.role
             and bp.section = %L
             and bp.access_level = ''full''
           where cm.user_id = auth.uid()
             and cm.company_id = %I.company_id
        ))
        or (company_id is null and user_id = auth.uid())
      ) with check (
        (company_id is not null and exists (
          select 1
            from public.company_members cm
            join public.borderflow_permissions bp
              on bp.role = cm.role
             and bp.section = %L
             and bp.access_level = ''full''
           where cm.user_id = auth.uid()
             and cm.company_id = %I.company_id
        ))
        or (company_id is null and user_id = auth.uid())
      )',
      v_table || '_company_update',
      v_table,
      v_section,
      v_table,
      v_section,
      v_table
    );

    execute format(
      'create policy %I on public.%I for delete to authenticated using (
        (company_id is not null and exists (
          select 1
            from public.company_members cm
            join public.borderflow_permissions bp
              on bp.role = cm.role
             and bp.section = %L
             and bp.access_level = ''full''
           where cm.user_id = auth.uid()
             and cm.company_id = %I.company_id
        ))
        or (company_id is null and user_id = auth.uid())
      )',
      v_table || '_company_delete',
      v_table,
      v_section,
      v_table
    );

    execute format(
      'grant select, insert, update, delete on public.%I to authenticated',
      v_table
    );
  end loop;
end
$$;

create index if not exists bf_documents_company_created_idx
  on public.bf_documents (company_id, created_at desc);
create index if not exists bf_document_checks_company_created_idx
  on public.bf_document_checks (company_id, created_at desc);
create index if not exists bf_shipments_company_created_idx
  on public.bf_shipments (company_id, created_at desc);
create index if not exists bf_customers_company_created_idx
  on public.bf_customers (company_id, created_at desc);
create index if not exists bf_invoices_company_created_idx
  on public.bf_invoices (company_id, created_at desc);
create index if not exists bf_financial_payments_company_created_idx
  on public.bf_financial_payments (company_id, created_at desc);
create index if not exists bf_financial_expenses_company_created_idx
  on public.bf_financial_expenses (company_id, created_at desc);
create index if not exists bf_customs_declarations_company_updated_idx
  on public.bf_customs_declarations (company_id, updated_at desc);
create index if not exists agent_tasks_company_created_idx
  on public.agent_tasks (company_id, created_at desc);

commit;
