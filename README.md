# BorderFlow Freight Hub

BorderFlow uses the existing Supabase project and `freight-documents` storage bucket. The dashboard uses a public Supabase publishable key; privileged keys and AI/Meta credentials must remain in Supabase Edge Function secrets.

## Local checks

- `npm test` runs the automated document-check, WhatsApp, and declaration-preparation tests.
- `npm run dev` serves the static dashboard locally.

## WhatsApp activation

The WhatsApp dashboard only reports **API verified** after the authenticated `whatsapp-processor` `connection_status` action checks the configured phone-number ID against Meta's Graph API. Only company administrators can inspect setup status. Sender registrations alone do not indicate a working connection. The status check does not verify that Meta has subscribed the app to webhook events; confirm that separately in the Meta developer console.

Configure these values as Supabase Edge Function secrets, never in the browser:

- `WHATSAPP_ACCESS_TOKEN`
- `WHATSAPP_PHONE_NUMBER_ID`
- `WHATSAPP_BUSINESS_ACCOUNT_ID`
- `META_APP_SECRET`
- `WHATSAPP_VERIFY_TOKEN`
- `WHATSAPP_INTERNAL_SECRET`
- `GROQ_API_KEY`
- `WHATSAPP_GRAPH_API_VERSION` (optional; defaults to the same API version used by the webhook functions)

The Edge Functions also require the existing Supabase URL, service-role key and anon/publishable key as appropriate. Register the deployed `whatsapp-webhook` URL and verify token in Meta, subscribe the WhatsApp Business Account to message events, and test inbound/outbound delivery using a verified business number. No Meta credentials, business number, or live webhook subscription are provisioned by this repository.

The locally prepared migrations `20261209120000_whatsapp_operations.sql`, `20261209143000_declaration_preparation.sql`, and `20261209150000_company_scoped_records.sql` have not been applied to production. Review and apply them in order only after approval. The company-scoped migration replaces policies on its listed `bf_*` and `agent_tasks` tables: members can read their company's assigned records, while company writes require `full` access for that section in `borderflow_permissions`. Legacy rows remain unassigned and owner-only; an administrator must verify and assign them before other company members can access them. Deploy the updated Edge Functions in coordination with the schema changes, then test authenticated writes and cross-company isolation. The test command does not deploy functions or migrations.