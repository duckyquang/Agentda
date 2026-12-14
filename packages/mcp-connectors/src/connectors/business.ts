import { createHash } from 'node:crypto'
import { listedTitle, pick, pickAll } from '../engine'
import type { ConnectorSpec } from '../types'

// CRM, payments, commerce, support and marketing. Same shape as the GitHub
// reference spec in dev.ts.

// ---------------------------------------------------------------- HubSpot

// CRM v3 objects come back as { id, properties: {...}, createdAt, ... };
// flattening the properties is what the model actually wants to read.
const hsObject = (o: any) => (o && typeof o === 'object' ? { id: o.id, ...(o.properties ?? {}), archived: o.archived || undefined } : o)
const hsList = (d: any) =>
  d && typeof d === 'object' && Array.isArray(d.results)
    ? { total: d.total, results: d.results.map(hsObject), next_after: d.paging?.next?.after }
    : d

const HS_CONTACT_PROPS = ['email', 'firstname', 'lastname', 'phone', 'company', 'jobtitle', 'lifecyclestage', 'hs_lead_status', 'lastmodifieddate']
const HS_DEAL_PROPS = ['dealname', 'amount', 'dealstage', 'pipeline', 'closedate', 'hubspot_owner_id', 'hs_lastmodifieddate']
const HS_COMPANY_PROPS = ['name', 'domain', 'industry', 'city', 'country', 'numberofemployees', 'hs_lastmodifieddate']

// The CRM search endpoint: filterGroups are OR'd, filters inside a group AND'd.
const hsSearch = (a: Record<string, any>, defaults: string[], exact?: { param: string; property: string }) => {
  const filters: any[] = Array.isArray(a.filters) ? [...a.filters] : []
  if (exact && a[exact.param]) filters.push({ propertyName: exact.property, operator: 'EQ', value: a[exact.param] })
  return {
    filterGroups: filters.length ? [{ filters }] : [],
    query: a.query,
    properties: a.properties ?? defaults,
    limit: a.limit,
    after: a.after,
  }
}

const hsSearchParams = {
  query: { type: 'string' as const, description: 'Free-text search across the default searchable properties' },
  filters: {
    type: 'array' as const,
    items: 'object' as const,
    description: 'Advanced filters, ANDed: [{ propertyName, operator (EQ, NEQ, LT, GT, CONTAINS_TOKEN, HAS_PROPERTY, ...), value }]',
  },
  properties: { type: 'array' as const, items: 'string' as const, description: 'Properties to return (defaults to a useful set)' },
  limit: { type: 'integer' as const, description: 'Max results (1-200)', default: 20 },
  after: { type: 'string' as const, description: 'Paging cursor from a previous next_after' },
}

export const hubspot: ConnectorSpec = {
  id: 'hubspot',
  name: 'HubSpot',
  category: 'business',
  description: 'HubSpot CRM: contacts, companies, deals and notes.',
  docs: 'https://developers.hubspot.com/docs/api/crm/understanding-the-crm',
  baseUrl: 'https://api.hubapi.com',
  auth: { kind: 'bearer', env: 'HUBSPOT_TOKEN' },
  untrusted: ['contacts_search', 'contact_get'],
  tools: [
    {
      name: 'contacts_search',
      description: 'Search contacts by free text, exact email, or property filters.',
      risk: 'read',
      build: (a) => ({ method: 'POST', path: '/crm/v3/objects/contacts/search', body: hsSearch(a, HS_CONTACT_PROPS, { param: 'email', property: 'email' }) }),
      params: { ...hsSearchParams, email: { type: 'string', description: 'Exact email address to match' } },
      transform: hsList,
      example: { email: 'ada@example.com' },
    },
    {
      name: 'contact_get',
      description: 'Get one contact by id (or by email with id_property=email).',
      risk: 'read',
      method: 'GET',
      path: '/crm/v3/objects/contacts/{contact_id}',
      params: {
        contact_id: { type: 'string', description: 'Contact id (or email when id_property=email)', required: true, in: 'path' },
        id_property: { type: 'string', description: 'Set to "email" to look up by email', in: 'query', wire: 'idProperty' },
        properties: { type: 'array', items: 'string', description: 'Properties to return', in: 'query', default: HS_CONTACT_PROPS },
      },
      transform: hsObject,
      example: { contact_id: '101' },
    },
    {
      name: 'contact_create',
      description: 'Create a contact. Properties use HubSpot internal names (email, firstname, lastname, phone, company, ...).',
      risk: 'write',
      build: (a) => ({
        method: 'POST',
        path: '/crm/v3/objects/contacts',
        body: { properties: { ...(a.properties ?? {}), email: a.email, firstname: a.firstname, lastname: a.lastname } },
      }),
      params: {
        email: { type: 'string', description: 'Email address', required: true },
        firstname: { type: 'string', description: 'First name' },
        lastname: { type: 'string', description: 'Last name' },
        properties: { type: 'object', description: 'Any other contact properties, by internal name' },
      },
      transform: hsObject,
      example: { email: 'ada@example.com', firstname: 'Ada', lastname: 'Lovelace' },
    },
    {
      name: 'contact_update',
      description: 'Update properties on a contact.',
      risk: 'write',
      build: (a) => ({ method: 'PATCH', path: `/crm/v3/objects/contacts/${encodeURIComponent(a.contact_id)}`, body: { properties: a.properties } }),
      params: {
        contact_id: { type: 'string', description: 'Contact id', required: true },
        properties: { type: 'object', description: 'Properties to set, by internal name', required: true },
      },
      transform: hsObject,
      example: { contact_id: '101', properties: { lifecyclestage: 'customer' } },
    },
    {
      name: 'deals_list',
      description: 'List deals (most useful properties included).',
      risk: 'read',
      method: 'GET',
      path: '/crm/v3/objects/deals',
      params: {
        limit: { type: 'integer', description: 'Max results (1-100)', in: 'query', default: 20 },
        after: { type: 'string', description: 'Paging cursor', in: 'query' },
        properties: { type: 'array', items: 'string', description: 'Properties to return', in: 'query', default: HS_DEAL_PROPS },
      },
      transform: hsList,
      example: {},
    },
    {
      name: 'deal_create',
      description: 'Create a deal, optionally associated with a contact.',
      risk: 'write',
      build: (a) => ({
        method: 'POST',
        path: '/crm/v3/objects/deals',
        body: {
          properties: {
            ...(a.properties ?? {}),
            dealname: a.dealname,
            amount: a.amount,
            dealstage: a.dealstage,
            pipeline: a.pipeline,
            closedate: a.closedate,
          },
          // deal -> contact, HUBSPOT_DEFINED association type 3
          associations: a.contact_id
            ? [{ to: { id: a.contact_id }, types: [{ associationCategory: 'HUBSPOT_DEFINED', associationTypeId: 3 }] }]
            : undefined,
        },
      }),
      params: {
        dealname: { type: 'string', description: 'Deal name', required: true },
        amount: { type: 'number', description: 'Deal amount' },
        dealstage: { type: 'string', description: 'Stage id (e.g. appointmentscheduled)' },
        pipeline: { type: 'string', description: 'Pipeline id', default: 'default' },
        closedate: { type: 'string', description: 'Expected close date (ISO 8601)' },
        contact_id: { type: 'string', description: 'Contact id to associate' },
        properties: { type: 'object', description: 'Any other deal properties' },
      },
      transform: hsObject,
      example: { dealname: 'Acme renewal', amount: 12000, dealstage: 'appointmentscheduled' },
    },
    {
      name: 'note_create',
      description: 'Add a note to a contact timeline (visible to your team, not the contact).',
      risk: 'write',
      build: (a) => ({
        method: 'POST',
        path: '/crm/v3/objects/notes',
        body: {
          properties: { hs_note_body: a.body, hs_timestamp: a.timestamp ?? new Date().toISOString() },
          // note -> contact, HUBSPOT_DEFINED association type 202
          associations: [{ to: { id: a.contact_id }, types: [{ associationCategory: 'HUBSPOT_DEFINED', associationTypeId: 202 }] }],
        },
      }),
      params: {
        contact_id: { type: 'string', description: 'Contact id to attach the note to', required: true },
        body: { type: 'string', description: 'Note text (HTML allowed)', required: true },
        timestamp: { type: 'string', description: 'When the note happened (ISO 8601; default now)' },
      },
      transform: hsObject,
      example: { contact_id: '101', body: 'Called; wants a quote by Friday.' },
    },
    {
      name: 'companies_search',
      description: 'Search companies by free text, exact domain, or property filters.',
      risk: 'read',
      build: (a) => ({ method: 'POST', path: '/crm/v3/objects/companies/search', body: hsSearch(a, HS_COMPANY_PROPS, { param: 'domain', property: 'domain' }) }),
      params: { ...hsSearchParams, domain: { type: 'string', description: 'Exact company domain to match' } },
      transform: hsList,
      example: { query: 'acme' },
    },
  ],
}

// ---------------------------------------------------------------- Salesforce

const SF = '/services/data/v61.0'
const sfRecord = (r: any) => {
  if (!r || typeof r !== 'object') return r
  const { attributes, ...rest } = r
  return { type: attributes?.type, ...rest }
}
// Email-to-Case and Web-to-Case give a case the customer's subject, and an
// EmailMessage has its sender's, on a listed record or on one it brings along:
// a parent (Parent.Subject) or a subquery's (Cases). Title is the record's own
// on these, which a community member or a file's sender writes, and a job
// title on a Lead or a Contact.
const SF_TITLED = ['Idea', 'Question', 'FeedItem', 'ContentDocument', 'ContentVersion']
const sfTitles = (r: any): any =>
  r && typeof r === 'object'
    ? Object.fromEntries(
        Object.entries(r).map(([k, v]: [string, any]) => [
          k,
          k === 'Subject' || (k === 'Title' && SF_TITLED.includes(r.attributes?.type))
            ? listedTitle(v)
            : v?.attributes
              ? sfTitles(v)
              : Array.isArray(v?.records)
                ? { ...v, records: v.records.map(sfTitles) }
                : v,
        ]),
      )
    : r
const sfListed = (r: any) => sfRecord(sfTitles(r))

export const salesforce: ConnectorSpec = {
  id: 'salesforce',
  name: 'Salesforce',
  category: 'business',
  description: 'Salesforce CRM via the REST API: SOQL/SOSL queries, records, object metadata.',
  docs: 'https://developer.salesforce.com/docs/atlas.en-us.api_rest.meta/api_rest/intro_rest.htm',
  baseUrl: 'https://login.salesforce.com',
  baseUrlEnv: 'SALESFORCE_INSTANCE_URL',
  auth: { kind: 'bearer', env: 'SALESFORCE_ACCESS_TOKEN' },
  untrusted: ['soql_query', 'record_get', 'sosl_search'],
  tools: [
    {
      name: 'soql_query',
      description: 'Run a SOQL query, e.g. "SELECT Id, Name FROM Account WHERE Industry = \'Energy\' LIMIT 20". Always include a LIMIT.',
      risk: 'read',
      method: 'GET',
      path: `${SF}/query`,
      params: { query: { type: 'string', description: 'SOQL query', required: true, in: 'query', wire: 'q' } },
      transform: (d) =>
        d && typeof d === 'object' && Array.isArray(d.records)
          ? { total: d.totalSize, done: d.done, next: d.nextRecordsUrl, records: d.records.map(sfListed) }
          : d,
      example: { query: 'SELECT Id, Name FROM Account LIMIT 5' },
    },
    {
      name: 'record_get',
      description: 'Get one record by object type and id.',
      risk: 'read',
      method: 'GET',
      path: `${SF}/sobjects/{sobject}/{id}`,
      params: {
        sobject: { type: 'string', description: 'Object API name (Account, Contact, Opportunity, Lead, Case, ...)', required: true, in: 'path' },
        id: { type: 'string', description: 'Record id', required: true, in: 'path' },
        fields: { type: 'array', items: 'string', description: 'Fields to return (default: all)', in: 'query' },
      },
      transform: sfRecord,
      example: { sobject: 'Account', id: '001xx000003DGb2AAG' },
    },
    {
      name: 'record_create',
      description: 'Create a record of the given object type.',
      risk: 'write',
      build: (a) => ({ method: 'POST', path: `${SF}/sobjects/${encodeURIComponent(a.sobject)}`, body: a.fields }),
      params: {
        sobject: { type: 'string', description: 'Object API name', required: true },
        fields: { type: 'object', description: 'Field values by API name, e.g. { "LastName": "Lovelace", "Company": "Acme" }', required: true },
      },
      example: { sobject: 'Lead', fields: { LastName: 'Lovelace', Company: 'Acme' } },
    },
    {
      name: 'record_update',
      description: 'Update fields on a record. Salesforce answers 204 with no body on success.',
      risk: 'write',
      build: (a) => ({ method: 'PATCH', path: `${SF}/sobjects/${encodeURIComponent(a.sobject)}/${encodeURIComponent(a.id)}`, body: a.fields }),
      params: {
        sobject: { type: 'string', description: 'Object API name', required: true },
        id: { type: 'string', description: 'Record id', required: true },
        fields: { type: 'object', description: 'Field values to set, by API name', required: true },
      },
      example: { sobject: 'Opportunity', id: '006xx000001a2bCAAQ', fields: { StageName: 'Closed Won' } },
    },
    {
      name: 'sobject_describe',
      description: 'Describe an object: its fields, types and picklist values. Use before writing SOQL against an unfamiliar object.',
      risk: 'read',
      method: 'GET',
      path: `${SF}/sobjects/{sobject}/describe`,
      params: { sobject: { type: 'string', description: 'Object API name', required: true, in: 'path' } },
      transform: (d) =>
        d && typeof d === 'object' && Array.isArray(d.fields)
          ? {
              name: d.name,
              label: d.label,
              fields: d.fields.map((f: any) => ({
                ...pick(f, ['name', 'label', 'type', 'updateable', 'nillable']),
                picklist: Array.isArray(f.picklistValues) && f.picklistValues.length ? f.picklistValues.map((p: any) => p.value) : undefined,
                references: Array.isArray(f.referenceTo) && f.referenceTo.length ? f.referenceTo : undefined,
              })),
            }
          : d,
      example: { sobject: 'Account' },
    },
    {
      name: 'sosl_search',
      description: 'Full-text search across objects with SOSL, e.g. "FIND {Acme} IN ALL FIELDS RETURNING Account(Id, Name), Contact(Id, Name)".',
      risk: 'read',
      method: 'GET',
      path: `${SF}/search`,
      params: { query: { type: 'string', description: 'SOSL search string', required: true, in: 'query', wire: 'q' } },
      transform: (d) => (d && typeof d === 'object' && Array.isArray(d.searchRecords) ? d.searchRecords.map(sfListed) : d),
      example: { query: 'FIND {Acme} IN ALL FIELDS RETURNING Account(Id, Name)' },
    },
  ],
}

// ---------------------------------------------------------------- Stripe

// Stripe lists are { object: 'list', data: [...], has_more }.
const stripeList = (keys: string[]) => (d: any) =>
  d && typeof d === 'object' && Array.isArray(d.data) ? { has_more: d.has_more, data: pickAll(d.data, keys) } : d
const CUSTOMER_KEYS = ['id', 'name', 'email', 'description', 'created', 'currency', 'balance', 'delinquent', 'metadata']
const PI_KEYS = ['id', 'amount', 'amount_received', 'currency', 'status', 'customer', 'description', 'created', 'latest_charge']
const INVOICE_KEYS = ['id', 'number', 'status', 'customer', 'customer_email', 'amount_due', 'amount_paid', 'currency', 'due_date', 'hosted_invoice_url', 'created']

export const stripe: ConnectorSpec = {
  id: 'stripe',
  name: 'Stripe',
  category: 'business',
  description: 'Stripe payments: customers, payment intents, invoices, payment links, refunds, balance. Amounts are in the smallest currency unit (cents).',
  docs: 'https://docs.stripe.com/api',
  baseUrl: 'https://api.stripe.com/v1',
  auth: { kind: 'bearer', env: 'STRIPE_SECRET_KEY' },
  tools: [
    {
      name: 'customers_list',
      description: 'List customers, newest first; filter by exact email.',
      risk: 'read',
      method: 'GET',
      path: '/customers',
      params: {
        email: { type: 'string', description: 'Exact email (case-sensitive)', in: 'query' },
        limit: { type: 'integer', description: 'Max results (1-100)', in: 'query', default: 20 },
        starting_after: { type: 'string', description: 'Cursor: last id of the previous page', in: 'query' },
      },
      transform: stripeList(CUSTOMER_KEYS),
      example: {},
    },
    {
      name: 'customer_get',
      description: 'Get one customer by id.',
      risk: 'read',
      method: 'GET',
      path: '/customers/{customer_id}',
      params: { customer_id: { type: 'string', description: 'Customer id (cus_...)', required: true, in: 'path' } },
      transform: (d) => pick(d, CUSTOMER_KEYS),
      example: { customer_id: 'cus_123' },
    },
    {
      name: 'payments_list',
      description: 'List payment intents, newest first; optionally for one customer.',
      risk: 'read',
      method: 'GET',
      path: '/payment_intents',
      params: {
        customer: { type: 'string', description: 'Customer id', in: 'query' },
        limit: { type: 'integer', description: 'Max results (1-100)', in: 'query', default: 20 },
        starting_after: { type: 'string', description: 'Cursor: last id of the previous page', in: 'query' },
      },
      transform: stripeList(PI_KEYS),
      example: {},
    },
    {
      name: 'invoices_list',
      description: 'List invoices; filter by customer and status.',
      risk: 'read',
      method: 'GET',
      path: '/invoices',
      params: {
        customer: { type: 'string', description: 'Customer id', in: 'query' },
        status: { type: 'string', description: 'Invoice status', in: 'query', enum: ['draft', 'open', 'paid', 'uncollectible', 'void'] },
        limit: { type: 'integer', description: 'Max results (1-100)', in: 'query', default: 20 },
        starting_after: { type: 'string', description: 'Cursor: last id of the previous page', in: 'query' },
      },
      transform: stripeList(INVOICE_KEYS),
      example: { status: 'open' },
    },
    {
      name: 'customer_create',
      description: 'Create a customer.',
      risk: 'write',
      method: 'POST',
      path: '/customers',
      bodyType: 'form',
      params: {
        email: { type: 'string', description: 'Email', in: 'body' },
        name: { type: 'string', description: 'Full name or business name', in: 'body' },
        description: { type: 'string', description: 'Internal description', in: 'body' },
        phone: { type: 'string', description: 'Phone number', in: 'body' },
        metadata: { type: 'object', description: 'Key/value metadata (string values)', in: 'body' },
      },
      transform: (d) => pick(d, CUSTOMER_KEYS),
      example: { email: 'ada@example.com', name: 'Ada Lovelace', metadata: { source: 'agentda' } },
    },
    {
      name: 'invoice_item_create',
      description:
        'Add a line item to a customer. It lands on the given draft invoice, or stays pending until the next invoice_create for that customer.',
      risk: 'outbound',
      method: 'POST',
      path: '/invoiceitems',
      bodyType: 'form',
      params: {
        customer: { type: 'string', description: 'Customer id', required: true, in: 'body' },
        amount: { type: 'integer', description: 'Amount in the smallest currency unit (e.g. cents)', required: true, in: 'body' },
        currency: { type: 'string', description: 'Three-letter ISO currency, lowercase', in: 'body', default: 'usd' },
        description: { type: 'string', description: 'Line item description', in: 'body' },
        invoice: { type: 'string', description: 'Draft invoice id to attach to', in: 'body' },
      },
      transform: (d) => pick(d, ['id', 'amount', 'currency', 'description', 'invoice', 'customer']),
      example: { customer: 'cus_123', amount: 5000, description: 'Consulting, March' },
    },
    {
      name: 'invoice_create',
      description: 'Create a draft invoice for a customer, pulling in their pending invoice items. Send it with invoice_send.',
      risk: 'outbound',
      method: 'POST',
      path: '/invoices',
      bodyType: 'form',
      params: {
        customer: { type: 'string', description: 'Customer id', required: true, in: 'body' },
        collection_method: {
          type: 'string',
          description: 'send_invoice emails a payable invoice; charge_automatically charges the card on file',
          in: 'body',
          enum: ['send_invoice', 'charge_automatically'],
          default: 'send_invoice',
        },
        days_until_due: { type: 'integer', description: 'Days until due (send_invoice only)', in: 'body', default: 30 },
        description: { type: 'string', description: 'Memo shown on the invoice', in: 'body' },
        pending_invoice_items_behavior: {
          type: 'string',
          description: 'Whether to include pending invoice items',
          in: 'body',
          enum: ['include', 'exclude'],
          default: 'include',
        },
        auto_advance: { type: 'boolean', description: 'Let Stripe finalize automatically after ~1 hour', in: 'body', default: false },
      },
      transform: (d) => pick(d, INVOICE_KEYS),
      example: { customer: 'cus_123' },
    },
    {
      name: 'invoice_send',
      description: 'Email an invoice to the customer (finalizing it if still a draft). The customer receives it immediately.',
      risk: 'outbound',
      method: 'POST',
      path: '/invoices/{invoice_id}/send',
      bodyType: 'form',
      params: { invoice_id: { type: 'string', description: 'Invoice id (in_...)', required: true, in: 'path' } },
      transform: (d) => pick(d, INVOICE_KEYS),
      example: { invoice_id: 'in_123' },
    },
    {
      name: 'payment_link_create',
      description: 'Create a shareable payment link for a price. Anyone with the URL can pay it.',
      risk: 'outbound',
      bodyType: 'form',
      build: (a) => ({
        method: 'POST',
        path: '/payment_links',
        bodyType: 'form',
        body: { line_items: [{ price: a.price, quantity: a.quantity }], metadata: a.metadata },
      }),
      params: {
        price: { type: 'string', description: 'Price id (price_...)', required: true },
        quantity: { type: 'integer', description: 'Quantity', default: 1 },
        metadata: { type: 'object', description: 'Key/value metadata' },
      },
      transform: (d) => pick(d, ['id', 'url', 'active']),
      example: { price: 'price_123' },
    },
    {
      name: 'refund_create',
      description: 'Refund a payment, in full or in part. Money leaves your account; cannot be undone.',
      risk: 'destructive',
      method: 'POST',
      path: '/refunds',
      bodyType: 'form',
      params: {
        payment_intent: { type: 'string', description: 'Payment intent id (pi_...)', required: true, in: 'body' },
        amount: { type: 'integer', description: 'Amount to refund in the smallest unit (default: everything)', in: 'body' },
        reason: { type: 'string', description: 'Reason', in: 'body', enum: ['duplicate', 'fraudulent', 'requested_by_customer'] },
      },
      transform: (d) => pick(d, ['id', 'amount', 'currency', 'status', 'payment_intent', 'reason']),
      example: { payment_intent: 'pi_123', reason: 'requested_by_customer' },
    },
    {
      name: 'balance_get',
      description: 'Get the account balance: available and pending funds per currency.',
      risk: 'read',
      method: 'GET',
      path: '/balance',
      params: {},
      transform: (d) =>
        d && typeof d === 'object' ? { available: pickAll(d.available, ['amount', 'currency']), pending: pickAll(d.pending, ['amount', 'currency']) } : d,
      example: {},
    },
  ],
}

// ---------------------------------------------------------------- Shopify

const SHOP = '/admin/api/2024-10'
const slimOrder = (o: any) =>
  o && typeof o === 'object'
    ? {
        ...pick(o, ['id', 'name', 'email', 'created_at', 'financial_status', 'fulfillment_status', 'total_price', 'currency', 'note', 'tags', 'cancelled_at']),
        customer: o.customer ? [o.customer.first_name, o.customer.last_name].filter(Boolean).join(' ') || o.customer.email : undefined,
        line_items: Array.isArray(o.line_items) ? pickAll(o.line_items, ['id', 'title', 'quantity', 'price', 'sku']) : undefined,
      }
    : o
const slimProduct = (p: any) =>
  p && typeof p === 'object'
    ? {
        ...pick(p, ['id', 'title', 'handle', 'status', 'vendor', 'product_type', 'tags', 'updated_at']),
        variants: Array.isArray(p.variants) ? pickAll(p.variants, ['id', 'title', 'sku', 'price', 'inventory_quantity', 'inventory_item_id']) : undefined,
      }
    : p

export const shopify: ConnectorSpec = {
  id: 'shopify',
  name: 'Shopify',
  category: 'business',
  description: 'Shopify store admin: orders, products, inventory, customers, fulfillments.',
  docs: 'https://shopify.dev/docs/api/admin-rest',
  baseUrl: 'https://store.myshopify.com',
  baseUrlEnv: 'SHOPIFY_STORE_URL',
  auth: { kind: 'header', header: 'X-Shopify-Access-Token', env: 'SHOPIFY_ACCESS_TOKEN' },
  untrusted: ['orders_list', 'order_get'],
  tools: [
    {
      name: 'orders_list',
      description: 'List orders, newest first.',
      risk: 'read',
      method: 'GET',
      path: `${SHOP}/orders.json`,
      params: {
        status: { type: 'string', description: 'Order status', in: 'query', enum: ['open', 'closed', 'cancelled', 'any'], default: 'any' },
        financial_status: { type: 'string', description: 'e.g. paid, pending, refunded', in: 'query' },
        fulfillment_status: { type: 'string', description: 'e.g. shipped, unshipped, partial', in: 'query' },
        created_at_min: { type: 'string', description: 'Only orders created after (ISO 8601)', in: 'query' },
        limit: { type: 'integer', description: 'Max results (1-250)', in: 'query', default: 25 },
      },
      transform: (d) => (d && Array.isArray(d.orders) ? d.orders.map(slimOrder) : d),
      example: {},
    },
    {
      name: 'order_get',
      description: 'Get one order with line items and shipping address.',
      risk: 'read',
      method: 'GET',
      path: `${SHOP}/orders/{order_id}.json`,
      params: { order_id: { type: 'integer', description: 'Order id', required: true, in: 'path' } },
      transform: (d) => (d && d.order ? { ...slimOrder(d.order), shipping_address: d.order.shipping_address } : d),
      example: { order_id: 450789469 },
    },
    {
      name: 'products_list',
      description: 'List products with their variants.',
      risk: 'read',
      method: 'GET',
      path: `${SHOP}/products.json`,
      params: {
        title: { type: 'string', description: 'Filter by title', in: 'query' },
        status: { type: 'string', description: 'Product status', in: 'query', enum: ['active', 'archived', 'draft'] },
        limit: { type: 'integer', description: 'Max results (1-250)', in: 'query', default: 25 },
      },
      transform: (d) => (d && Array.isArray(d.products) ? d.products.map(slimProduct) : d),
      example: {},
    },
    {
      name: 'product_update',
      description: 'Update a product: title, description HTML, tags, status, vendor, product type.',
      risk: 'outbound',
      build: (a) => ({
        method: 'PUT',
        path: `${SHOP}/products/${encodeURIComponent(a.product_id)}.json`,
        body: { product: { id: a.product_id, title: a.title, body_html: a.body_html, tags: a.tags, status: a.status, vendor: a.vendor, product_type: a.product_type } },
      }),
      params: {
        product_id: { type: 'integer', description: 'Product id', required: true },
        title: { type: 'string', description: 'New title' },
        body_html: { type: 'string', description: 'New description (HTML)' },
        tags: { type: 'string', description: 'Comma-separated tags (replaces existing)' },
        status: { type: 'string', description: 'Product status', enum: ['active', 'archived', 'draft'] },
        vendor: { type: 'string', description: 'Vendor' },
        product_type: { type: 'string', description: 'Product type' },
      },
      transform: (d) => (d && d.product ? slimProduct(d.product) : d),
      example: { product_id: 632910392, title: 'Classic Tee' },
    },
    {
      name: 'inventory_levels',
      description: 'Stock levels for inventory items (from a variant inventory_item_id) and/or locations.',
      risk: 'read',
      method: 'GET',
      path: `${SHOP}/inventory_levels.json`,
      params: {
        inventory_item_ids: { type: 'array', items: 'string', description: 'Inventory item ids', in: 'query' },
        location_ids: { type: 'array', items: 'string', description: 'Location ids', in: 'query' },
        limit: { type: 'integer', description: 'Max results (1-250)', in: 'query', default: 50 },
      },
      transform: (d) => (d && Array.isArray(d.inventory_levels) ? pickAll(d.inventory_levels, ['inventory_item_id', 'location_id', 'available', 'updated_at']) : d),
      example: { inventory_item_ids: ['808950810'] },
    },
    {
      name: 'fulfillment_create',
      description: 'Mark a fulfillment order as shipped, with optional tracking. With notify_customer the buyer gets a shipping email.',
      risk: 'outbound',
      build: (a) => ({
        method: 'POST',
        path: `${SHOP}/fulfillments.json`,
        body: {
          fulfillment: {
            line_items_by_fulfillment_order: [{ fulfillment_order_id: a.fulfillment_order_id }],
            notify_customer: a.notify_customer,
            tracking_info: a.tracking_number || a.tracking_url ? { number: a.tracking_number, company: a.tracking_company, url: a.tracking_url } : undefined,
          },
        },
      }),
      params: {
        fulfillment_order_id: { type: 'integer', description: 'Fulfillment order id (GET /orders/{id}/fulfillment_orders.json)', required: true },
        tracking_number: { type: 'string', description: 'Tracking number' },
        tracking_company: { type: 'string', description: 'Carrier, e.g. UPS' },
        tracking_url: { type: 'string', description: 'Tracking URL' },
        notify_customer: { type: 'boolean', description: 'Email the customer', default: true },
      },
      transform: (d) => (d && d.fulfillment ? pick(d.fulfillment, ['id', 'order_id', 'status', 'tracking_number', 'tracking_url']) : d),
      example: { fulfillment_order_id: 1046000778, tracking_number: '1Z999', tracking_company: 'UPS' },
    },
    {
      name: 'customers_list',
      description: 'List customers, or search them with Shopify query syntax (e.g. "email:ada@example.com").',
      risk: 'read',
      build: (a) => ({
        method: 'GET',
        path: a.query ? `${SHOP}/customers/search.json` : `${SHOP}/customers.json`,
        query: { query: a.query, limit: a.limit },
      }),
      params: {
        query: { type: 'string', description: 'Search query; omit to list' },
        limit: { type: 'integer', description: 'Max results (1-250)', default: 25 },
      },
      transform: (d) =>
        d && Array.isArray(d.customers)
          ? pickAll(d.customers, ['id', 'email', 'first_name', 'last_name', 'phone', 'orders_count', 'total_spent', 'state', 'tags', 'created_at'])
          : d,
      example: {},
    },
  ],
}

// ---------------------------------------------------------------- Zendesk

const slimTicket = (t: any) =>
  t && typeof t === 'object'
    ? pick(t, ['id', 'subject', 'description', 'status', 'priority', 'type', 'requester_id', 'assignee_id', 'tags', 'created_at', 'updated_at'])
    : t
const listedTicket = (t: any) => (t && typeof t === 'object' ? { ...slimTicket(t), subject: listedTitle(t.subject) } : t)

export const zendesk: ConnectorSpec = {
  id: 'zendesk',
  name: 'Zendesk',
  category: 'business',
  description: 'Zendesk Support tickets: search, read the thread, reply, add internal notes, change status.',
  docs: 'https://developer.zendesk.com/api-reference/ticketing/introduction/',
  baseUrl: 'https://example.zendesk.com',
  baseUrlEnv: 'ZENDESK_BASE_URL',
  // Zendesk API-token auth is Basic "{email}/token:{api_token}": set
  // ZENDESK_USER to "you@example.com/token" (with the literal /token suffix).
  auth: { kind: 'basic', userEnv: 'ZENDESK_USER', passEnv: 'ZENDESK_API_TOKEN' },
  untrusted: ['tickets_search', 'ticket_get', 'ticket_comments'],
  tools: [
    {
      name: 'tickets_search',
      description: 'Search tickets with Zendesk search syntax (e.g. "status:open requester:ada@example.com refund").',
      risk: 'read',
      build: (a) => ({ method: 'GET', path: '/api/v2/search.json', query: { query: `type:ticket ${a.query}`, per_page: a.per_page } }),
      params: {
        query: { type: 'string', description: 'Search terms (type:ticket is added for you)', required: true },
        per_page: { type: 'integer', description: 'Max results (1-100)', default: 25 },
      },
      transform: (d) => (d && Array.isArray(d.results) ? { count: d.count, results: d.results.map(listedTicket) } : d),
      example: { query: 'status:open refund' },
    },
    {
      name: 'ticket_get',
      description: 'Get one ticket (subject, original description, status). Use ticket_comments for the full thread.',
      risk: 'read',
      method: 'GET',
      path: '/api/v2/tickets/{ticket_id}.json',
      params: { ticket_id: { type: 'integer', description: 'Ticket id', required: true, in: 'path' } },
      transform: (d) => (d && d.ticket ? slimTicket(d.ticket) : d),
      example: { ticket_id: 35436 },
    },
    {
      name: 'ticket_comments',
      description: 'List the comments on a ticket, oldest first, including internal notes (public=false).',
      risk: 'read',
      method: 'GET',
      path: '/api/v2/tickets/{ticket_id}/comments.json',
      params: { ticket_id: { type: 'integer', description: 'Ticket id', required: true, in: 'path' } },
      transform: (d) => (d && Array.isArray(d.comments) ? pickAll(d.comments, ['id', 'author_id', 'public', 'plain_body', 'created_at']) : d),
      example: { ticket_id: 35436 },
    },
    {
      name: 'ticket_reply',
      description: 'Post a public reply on a ticket. The requester is emailed.',
      risk: 'outbound',
      build: (a) => ({
        method: 'PUT',
        path: `/api/v2/tickets/${encodeURIComponent(a.ticket_id)}.json`,
        body: { ticket: { comment: { body: a.body, public: true }, status: a.status } },
      }),
      params: {
        ticket_id: { type: 'integer', description: 'Ticket id', required: true },
        body: { type: 'string', description: 'Reply text', required: true },
        status: { type: 'string', description: 'Also set status', enum: ['open', 'pending', 'hold', 'solved'] },
      },
      transform: (d) => (d && d.ticket ? slimTicket(d.ticket) : d),
      example: { ticket_id: 35436, body: 'Thanks — your refund is on its way.' },
    },
    {
      name: 'ticket_note',
      description: 'Add an internal note to a ticket (agents only; the requester does not see it).',
      risk: 'outbound',
      build: (a) => ({
        method: 'PUT',
        path: `/api/v2/tickets/${encodeURIComponent(a.ticket_id)}.json`,
        body: { ticket: { comment: { body: a.body, public: false } } },
      }),
      params: {
        ticket_id: { type: 'integer', description: 'Ticket id', required: true },
        body: { type: 'string', description: 'Note text', required: true },
      },
      transform: (d) => (d && d.ticket ? slimTicket(d.ticket) : d),
      example: { ticket_id: 35436, body: 'Customer is on the enterprise plan.' },
    },
    {
      name: 'ticket_update',
      description: 'Change a ticket status, priority, assignee or tags (no comment).',
      risk: 'outbound',
      build: (a) => ({
        method: 'PUT',
        path: `/api/v2/tickets/${encodeURIComponent(a.ticket_id)}.json`,
        body: { ticket: { status: a.status, priority: a.priority, assignee_id: a.assignee_id, tags: a.tags } },
      }),
      params: {
        ticket_id: { type: 'integer', description: 'Ticket id', required: true },
        status: { type: 'string', description: 'New status', enum: ['new', 'open', 'pending', 'hold', 'solved', 'closed'] },
        priority: { type: 'string', description: 'New priority', enum: ['low', 'normal', 'high', 'urgent'] },
        assignee_id: { type: 'integer', description: 'Agent id to assign' },
        tags: { type: 'array', items: 'string', description: 'Replace tags' },
      },
      transform: (d) => (d && d.ticket ? slimTicket(d.ticket) : d),
      example: { ticket_id: 35436, status: 'pending' },
    },
  ],
}

// ---------------------------------------------------------------- Intercom

const slimConversation = (c: any) =>
  c && typeof c === 'object'
    ? {
        ...pick(c, ['id', 'title', 'state', 'open', 'read', 'priority', 'created_at', 'updated_at']),
        subject: c.source?.subject,
        first_message: c.source?.body,
        author: c.source?.author ? pick(c.source.author, ['type', 'name', 'email']) : undefined,
        assignee: c.admin_assignee_id,
      }
    : c
const listedConversation = (c: any) =>
  c && typeof c === 'object' ? { ...slimConversation(c), title: listedTitle(c.title), subject: listedTitle(c.source?.subject) } : c

export const intercom: ConnectorSpec = {
  id: 'intercom',
  name: 'Intercom',
  category: 'business',
  description: 'Intercom inbox: conversations, replies, internal notes, contacts.',
  docs: 'https://developers.intercom.com/docs/references/rest-api/api.intercom.io',
  baseUrl: 'https://api.intercom.io',
  auth: { kind: 'bearer', env: 'INTERCOM_TOKEN' },
  headers: { 'Intercom-Version': '2.11' },
  untrusted: ['conversations_list', 'conversation_get', 'contacts_search'],
  tools: [
    {
      name: 'conversations_list',
      description: 'List conversations, most recently updated first.',
      risk: 'read',
      method: 'GET',
      path: '/conversations',
      params: {
        per_page: { type: 'integer', description: 'Max results (1-150)', in: 'query', default: 20 },
        starting_after: { type: 'string', description: 'Paging cursor', in: 'query' },
      },
      transform: (d) =>
        d && Array.isArray(d.conversations) ? { conversations: d.conversations.map(listedConversation), next: d.pages?.next?.starting_after } : d,
      example: {},
    },
    {
      name: 'conversation_get',
      description: 'Get one conversation with its message parts as plain text.',
      risk: 'read',
      method: 'GET',
      path: '/conversations/{conversation_id}',
      params: {
        conversation_id: { type: 'string', description: 'Conversation id', required: true, in: 'path' },
        display_as: { type: 'string', description: 'Body format', in: 'query', enum: ['plaintext'], default: 'plaintext' },
      },
      transform: (c) =>
        c && typeof c === 'object' && !Array.isArray(c)
          ? {
              ...slimConversation(c),
              parts: pickAll(c.conversation_parts?.conversation_parts, ['part_type', 'body', 'created_at']).map((p: any, i: number) => ({
                ...p,
                author: c.conversation_parts.conversation_parts[i]?.author?.name,
              })),
            }
          : c,
      example: { conversation_id: '123' },
    },
    {
      name: 'conversation_reply',
      description: 'Reply to a conversation as an admin. The customer sees it.',
      risk: 'outbound',
      build: (a) => ({
        method: 'POST',
        path: `/conversations/${encodeURIComponent(a.conversation_id)}/reply`,
        body: { message_type: 'comment', type: 'admin', admin_id: a.admin_id, body: a.body },
      }),
      params: {
        conversation_id: { type: 'string', description: 'Conversation id', required: true },
        admin_id: { type: 'string', description: 'Id of the admin replying', required: true },
        body: { type: 'string', description: 'Reply text (HTML allowed)', required: true },
      },
      transform: slimConversation,
      example: { conversation_id: '123', admin_id: '456', body: 'Happy to help!' },
    },
    {
      name: 'conversation_note',
      description: 'Add an internal note to a conversation (teammates only).',
      risk: 'write',
      build: (a) => ({
        method: 'POST',
        path: `/conversations/${encodeURIComponent(a.conversation_id)}/reply`,
        body: { message_type: 'note', type: 'admin', admin_id: a.admin_id, body: a.body },
      }),
      params: {
        conversation_id: { type: 'string', description: 'Conversation id', required: true },
        admin_id: { type: 'string', description: 'Id of the admin writing the note', required: true },
        body: { type: 'string', description: 'Note text', required: true },
      },
      transform: slimConversation,
      example: { conversation_id: '123', admin_id: '456', body: 'VIP — escalate.' },
    },
    {
      name: 'contacts_search',
      description: 'Search contacts by a field, e.g. email = ada@example.com, or name ~ Ada (contains).',
      risk: 'read',
      build: (a) => ({
        method: 'POST',
        path: '/contacts/search',
        body: { query: { field: a.field, operator: a.operator, value: a.value }, pagination: { per_page: a.per_page } },
      }),
      params: {
        value: { type: 'string', description: 'Value to match', required: true },
        field: { type: 'string', description: 'Contact field (email, name, phone, external_id, role, ...)', default: 'email' },
        operator: { type: 'string', description: '= exact, ~ contains, ^ starts with', enum: ['=', '!=', '~', '^', '$'], default: '=' },
        per_page: { type: 'integer', description: 'Max results (1-150)', default: 20 },
      },
      transform: (d) =>
        d && Array.isArray(d.data) ? { total: d.total_count, data: pickAll(d.data, ['id', 'role', 'email', 'name', 'phone', 'external_id', 'last_seen_at']) } : d,
      example: { value: 'ada@example.com' },
    },
  ],
}

// ---------------------------------------------------------------- Pipedrive

// v1 responses wrap everything: { success, data, additional_data }.
const pdData = (keys: string[]) => (d: any) =>
  d && typeof d === 'object' && 'data' in d ? (Array.isArray(d.data) ? pickAll(d.data, keys) : d.data ? pick(d.data, keys) : d.data) : d
const PD_DEAL_KEYS = ['id', 'title', 'value', 'currency', 'status', 'stage_id', 'person_name', 'org_name', 'owner_name', 'expected_close_date', 'update_time']

export const pipedrive: ConnectorSpec = {
  id: 'pipedrive',
  name: 'Pipedrive',
  category: 'business',
  description: 'Pipedrive CRM: deals, people, activities.',
  docs: 'https://developers.pipedrive.com/docs/api/v1',
  baseUrl: 'https://api.pipedrive.com/v1',
  auth: { kind: 'query', param: 'api_token', env: 'PIPEDRIVE_API_TOKEN' },
  tools: [
    {
      name: 'deals_list',
      description: 'List deals, filtered by status.',
      risk: 'read',
      method: 'GET',
      path: '/deals',
      params: {
        status: { type: 'string', description: 'Deal status', in: 'query', enum: ['open', 'won', 'lost', 'deleted', 'all_not_deleted'], default: 'open' },
        limit: { type: 'integer', description: 'Max results (up to 500)', in: 'query', default: 50 },
        start: { type: 'integer', description: 'Pagination offset', in: 'query' },
      },
      transform: pdData(PD_DEAL_KEYS),
      example: {},
    },
    {
      name: 'deal_create',
      description: 'Create a deal.',
      risk: 'write',
      method: 'POST',
      path: '/deals',
      params: {
        title: { type: 'string', description: 'Deal title', required: true, in: 'body' },
        value: { type: 'number', description: 'Deal value', in: 'body' },
        currency: { type: 'string', description: 'Three-letter currency code', in: 'body' },
        person_id: { type: 'integer', description: 'Linked person id', in: 'body' },
        org_id: { type: 'integer', description: 'Linked organization id', in: 'body' },
        stage_id: { type: 'integer', description: 'Pipeline stage id', in: 'body' },
        expected_close_date: { type: 'string', description: 'YYYY-MM-DD', in: 'body' },
      },
      transform: pdData(PD_DEAL_KEYS),
      example: { title: 'Acme expansion', value: 5000, currency: 'USD' },
    },
    {
      name: 'persons_search',
      description: 'Search people by name, email, phone or notes.',
      risk: 'read',
      method: 'GET',
      path: '/persons/search',
      params: {
        term: { type: 'string', description: 'Search term (at least 2 characters)', required: true, in: 'query' },
        fields: { type: 'string', description: 'Comma-separated: name, email, phone, notes, custom_fields', in: 'query' },
        exact_match: { type: 'boolean', description: 'Exact matches only', in: 'query' },
        limit: { type: 'integer', description: 'Max results', in: 'query', default: 20 },
      },
      transform: (d) =>
        d && d.data && Array.isArray(d.data.items)
          ? d.data.items.map((i: any) => ({
              ...pick(i.item ?? {}, ['id', 'name', 'emails', 'phones']),
              organization: i.item?.organization?.name,
              score: i.result_score,
            }))
          : d,
      example: { term: 'Ada' },
    },
    {
      name: 'activities_list',
      description: 'List activities (calls, meetings, tasks), optionally by done state and date range.',
      risk: 'read',
      method: 'GET',
      path: '/activities',
      params: {
        done: { type: 'integer', description: '0 = to do, 1 = done (omit for both)', in: 'query' },
        type: { type: 'string', description: 'Activity type key, e.g. call, meeting, task', in: 'query' },
        start_date: { type: 'string', description: 'YYYY-MM-DD', in: 'query' },
        end_date: { type: 'string', description: 'YYYY-MM-DD', in: 'query' },
        user_id: { type: 'integer', description: 'Owner user id (0 = all users)', in: 'query' },
        limit: { type: 'integer', description: 'Max results', in: 'query', default: 50 },
      },
      transform: pdData(['id', 'subject', 'type', 'done', 'due_date', 'due_time', 'deal_title', 'person_name', 'org_name', 'note']),
      example: { done: 0 },
    },
  ],
}

// ---------------------------------------------------------------- Mailchimp

export const mailchimp: ConnectorSpec = {
  id: 'mailchimp',
  name: 'Mailchimp',
  category: 'business',
  description: 'Mailchimp Marketing: audiences, subscribers, campaigns.',
  docs: 'https://mailchimp.com/developer/marketing/api/',
  baseUrl: 'https://us1.api.mailchimp.com/3.0',
  // e.g. https://us21.api.mailchimp.com/3.0 — the dc is the suffix of the API key.
  baseUrlEnv: 'MAILCHIMP_BASE_URL',
  auth: { kind: 'bearer', env: 'MAILCHIMP_API_KEY' },
  tools: [
    {
      name: 'audiences_list',
      description: 'List audiences (lists) with member counts.',
      risk: 'read',
      method: 'GET',
      path: '/lists',
      params: { count: { type: 'integer', description: 'Max results (up to 1000)', in: 'query', default: 20 } },
      transform: (d) =>
        d && Array.isArray(d.lists)
          ? d.lists.map((l: any) => ({ ...pick(l, ['id', 'name', 'date_created']), members: l.stats?.member_count, open_rate: l.stats?.open_rate }))
          : d,
      example: {},
    },
    {
      name: 'member_add',
      description: 'Add or update a subscriber in an audience (upsert by email). Only use "subscribed" with the person\'s consent.',
      risk: 'outbound',
      build: (a) => {
        const email = String(a.email)
        const hash = createHash('md5').update(email.toLowerCase()).digest('hex')
        return {
          method: 'PUT',
          path: `/lists/${encodeURIComponent(a.list_id)}/members/${hash}`,
          body: { email_address: email, status_if_new: a.status, merge_fields: a.merge_fields, tags: a.tags },
        }
      },
      params: {
        list_id: { type: 'string', description: 'Audience id', required: true },
        email: { type: 'string', description: 'Email address', required: true },
        status: { type: 'string', description: 'Status for a new member', enum: ['subscribed', 'pending', 'unsubscribed', 'transactional'], default: 'pending' },
        merge_fields: { type: 'object', description: 'Merge fields, e.g. { "FNAME": "Ada" }' },
        tags: { type: 'array', items: 'string', description: 'Tags to apply' },
      },
      transform: (d) => pick(d, ['id', 'email_address', 'status', 'merge_fields']),
      example: { list_id: 'abc123', email: 'ada@example.com', merge_fields: { FNAME: 'Ada' } },
    },
    {
      name: 'campaigns_list',
      description: 'List campaigns, optionally by status.',
      risk: 'read',
      method: 'GET',
      path: '/campaigns',
      params: {
        status: { type: 'string', description: 'Campaign status', in: 'query', enum: ['save', 'paused', 'schedule', 'sending', 'sent'] },
        count: { type: 'integer', description: 'Max results', in: 'query', default: 20 },
        sort_field: { type: 'string', description: 'Sort field', in: 'query', enum: ['create_time', 'send_time'], default: 'create_time' },
        sort_dir: { type: 'string', description: 'Sort direction', in: 'query', enum: ['ASC', 'DESC'], default: 'DESC' },
      },
      transform: (d) =>
        d && Array.isArray(d.campaigns)
          ? d.campaigns.map((c: any) => ({
              ...pick(c, ['id', 'status', 'emails_sent', 'send_time', 'create_time']),
              subject: c.settings?.subject_line,
              title: c.settings?.title,
              list_id: c.recipients?.list_id,
              opens: c.report_summary?.opens,
              clicks: c.report_summary?.clicks,
            }))
          : d,
      example: {},
    },
    {
      name: 'campaign_send',
      description: 'Send a campaign now to its whole audience. Cannot be recalled.',
      risk: 'outbound',
      method: 'POST',
      path: '/campaigns/{campaign_id}/actions/send',
      params: { campaign_id: { type: 'string', description: 'Campaign id', required: true, in: 'path' } },
      example: { campaign_id: 'c1a2b3' },
    },
  ],
}

export const businessConnectors: ConnectorSpec[] = [hubspot, salesforce, stripe, shopify, zendesk, intercom, pipedrive, mailchimp]
