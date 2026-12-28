-- =====================================================================
-- ITSM — the service desk, ported from Workora
--
-- Workora (the Greenware team's own support tool, http://…:8082) runs
-- tickets, SLA, AMC contracts, licences, OEM vendors and a knowledge base
-- for the technical teams. It keeps every list as one JSON blob that every
-- signed-in user downloads whole, so it cannot enforce per-record or
-- per-field permissions. This migration rebuilds that feature set on the
-- ERP's own tables, where the RBAC matrix, record scope and audit apply.
--
-- What is REUSED rather than duplicated, because the ERP already has it:
--   Workora customers / contacts  -> gw.customers, gw.customer_contacts
--   Workora departments           -> gw.sbus  (Infrastructure, Network -> SBU1;
--                                    Backup -> SBU2; PAM -> SBU3; SBU4 new)
--   Workora vendors (OEMs)        -> gw.manufacturers (+ support columns below)
--   Workora products              -> gw.products
--   Workora AMC contracts         -> gw.contracts (+ the columns below)
--   Workora SLA policies          -> gw.sla_priority_matrix (P1-P4, per
--                                    contract override already modelled)
--   Workora business calendar     -> gw.calendars / gw.holidays (Dubai)
--   Workora attachments           -> gw.documents (polymorphic)
--
-- What is NEW: tickets and everything that hangs off them, licences, and
-- knowledge-base articles.
--
-- Workora's priority names are kept as labels on the ERP's P-codes:
--   P1 Critical · P2 High · P3 Medium · P4 Low
--
-- Safe to re-run.
-- =====================================================================

SET search_path = gw, public;

-- ---------------------------------------------------------------------
-- OEM vendors: Workora records how to reach each vendor's support desk.
-- ---------------------------------------------------------------------
ALTER TABLE manufacturers ADD COLUMN IF NOT EXISTS category        short_text;
ALTER TABLE manufacturers ADD COLUMN IF NOT EXISTS website         short_text;
ALTER TABLE manufacturers ADD COLUMN IF NOT EXISTS support_portal  short_text;
ALTER TABLE manufacturers ADD COLUMN IF NOT EXISTS support_contact short_text;
ALTER TABLE manufacturers ADD COLUMN IF NOT EXISTS support_email   short_text;
ALTER TABLE manufacturers ADD COLUMN IF NOT EXISTS support_phone   short_text;
ALTER TABLE manufacturers ADD COLUMN IF NOT EXISTS notes           text;

ALTER TABLE products ADD COLUMN IF NOT EXISTS current_version   short_text;
ALTER TABLE products ADD COLUMN IF NOT EXISTS documentation_url short_text;

-- ---------------------------------------------------------------------
-- AMC and support contracts. gw.contracts already carries customer, SBU,
-- owner, dates, value, notice days and auto-renew; Workora adds the
-- descriptive fields an engineer reads when a call comes in.
-- ---------------------------------------------------------------------
ALTER TABLE contracts ADD COLUMN IF NOT EXISTS title             short_text;
ALTER TABLE contracts ADD COLUMN IF NOT EXISTS customer_reference short_text;   -- the customer's PO number as text
ALTER TABLE contracts ADD COLUMN IF NOT EXISTS coverage          text;          -- "24x7 phone + on-site within 4 hours"
ALTER TABLE contracts ADD COLUMN IF NOT EXISTS services          text[] NOT NULL DEFAULT '{}';
ALTER TABLE contracts ADD COLUMN IF NOT EXISTS products_covered  text[] NOT NULL DEFAULT '{}';
ALTER TABLE contracts ADD COLUMN IF NOT EXISTS billing_frequency varchar(16)
  CHECK (billing_frequency IN ('Monthly','Quarterly','Half-yearly','Annual','One-time'));
ALTER TABLE contracts ADD COLUMN IF NOT EXISTS payment_terms     short_text;
ALTER TABLE contracts ADD COLUMN IF NOT EXISTS notes             text;
ALTER TABLE contracts ADD COLUMN IF NOT EXISTS renewed_from_id   uuid REFERENCES contracts(id);
ALTER TABLE contracts ADD COLUMN IF NOT EXISTS created_at        timestamptz NOT NULL DEFAULT now();
ALTER TABLE contracts ADD COLUMN IF NOT EXISTS created_by        uuid REFERENCES users(id);
ALTER TABLE contracts ADD COLUMN IF NOT EXISTS updated_at        timestamptz NOT NULL DEFAULT now();
ALTER TABLE contracts ADD COLUMN IF NOT EXISTS row_version       int NOT NULL DEFAULT 1;
CREATE INDEX IF NOT EXISTS idx_contracts_customer ON contracts (customer_id);
CREATE INDEX IF NOT EXISTS idx_contracts_end      ON contracts (end_date);

-- ---------------------------------------------------------------------
-- Licences. A renewal is a NEW row linked to the old one (Workora's rule:
-- "the old record is kept with status Renewed and full history").
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS licences (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  licence_no       varchar(32) NOT NULL UNIQUE,
  company_id       uuid NOT NULL REFERENCES companies(id),
  customer_id      uuid NOT NULL REFERENCES customers(id),
  manufacturer_id  uuid REFERENCES manufacturers(id),
  product_id       uuid REFERENCES products(id),
  product_name     short_text NOT NULL,                     -- as written on the certificate
  edition          short_text,
  product_version  short_text,
  licence_model    varchar(24) NOT NULL DEFAULT 'Subscription'
                   CHECK (licence_model IN ('Subscription','Perpetual','Term License','Enterprise License',
                                            'Named User','Device Based','Capacity Based','Concurrent','Other')),
  licence_type     varchar(12) NOT NULL DEFAULT 'Paid' CHECK (licence_type IN ('Paid','Trial','NFR','Free')),
  quantity         numeric(14,3) NOT NULL DEFAULT 1,
  status           varchar(12) NOT NULL DEFAULT 'Active'
                   CHECK (status IN ('Active','Expired','Renewed','Cancelled','Suspended')),
  purchase_date    date,
  activation_date  date,
  start_date       date,
  expiry_date      date,
  renewal_date     date,
  contract_id      uuid REFERENCES contracts(id),
  purchase_order   short_text,
  invoice_reference short_text,
  cost             money_amt,                               -- supplier_cost group
  currency         ccy NOT NULL DEFAULT 'AED',
  licence_key      text,
  sbu_id           uuid REFERENCES sbus(id),
  owner_id         uuid REFERENCES employees(id),
  notes            text,
  renewed_from_id  uuid REFERENCES licences(id),
  created_at       timestamptz NOT NULL DEFAULT now(),
  created_by       uuid REFERENCES users(id),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  row_version      int NOT NULL DEFAULT 1,
  CHECK (expiry_date IS NULL OR start_date IS NULL OR expiry_date >= start_date)
);
CREATE INDEX IF NOT EXISTS idx_licences_customer ON licences (customer_id);
CREATE INDEX IF NOT EXISTS idx_licences_expiry   ON licences (expiry_date) WHERE status = 'Active';

-- ---------------------------------------------------------------------
-- Tickets.
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS tickets (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  ticket_no            varchar(32) NOT NULL UNIQUE,
  company_id           uuid NOT NULL REFERENCES companies(id),
  customer_id          uuid NOT NULL REFERENCES customers(id),
  contact_id           uuid REFERENCES customer_contacts(id),
  requester_name       short_text,                          -- when the caller is not a saved contact
  requester_email      short_text,
  requester_phone      short_text,
  contract_id          uuid REFERENCES contracts(id),
  licence_id           uuid REFERENCES licences(id),
  manufacturer_id      uuid REFERENCES manufacturers(id),
  product_id           uuid REFERENCES products(id),
  product_version      short_text,
  sbu_id               uuid NOT NULL REFERENCES sbus(id),   -- Workora's "department"
  technology_id        uuid REFERENCES technologies(id),
  ticket_type          varchar(32) NOT NULL DEFAULT 'Incident'
                       CHECK (ticket_type IN ('Incident','Technical Support','Service Request','Product Issue',
                                              'Configuration Support','Installation Support','Upgrade Support',
                                              'Migration Support','Maintenance Support','Other')),
  source               varchar(16) NOT NULL DEFAULT 'Email'
                       CHECK (source IN ('Email','Phone','Portal','Walk-in','Monitoring','Chat','Other')),
  category             varchar(16) NOT NULL DEFAULT 'Software'
                       CHECK (category IN ('Hardware','Software','Network','Access','Other')),
  subcategory          short_text,
  item                 short_text,
  support_type         varchar(16) NOT NULL DEFAULT 'Break-fix'
                       CHECK (support_type IN ('Break-fix','Consulting','Implementation','Training')),
  mode                 varchar(8) NOT NULL DEFAULT 'Remote' CHECK (mode IN ('Remote','On-site','Phone')),
  scope_type           varchar(16) NOT NULL DEFAULT 'In-scope'
                       CHECK (scope_type IN ('In-scope','Out-of-scope','Chargeable')),
  impact               varchar(16) NOT NULL DEFAULT 'Single user'
                       CHECK (impact IN ('Single user','Department','Site','Organization')),
  urgency              varchar(8) NOT NULL DEFAULT 'Medium' CHECK (urgency IN ('Low','Medium','High','Critical')),
  priority             varchar(2) NOT NULL DEFAULT 'P3' CHECK (priority IN ('P1','P2','P3','P4')),
  level                varchar(2) NOT NULL DEFAULT 'L2' CHECK (level IN ('L1','L2','L3')),
  status               varchar(24) NOT NULL DEFAULT 'New'
                       CHECK (status IN ('New','Open','Assigned','In Progress','On Hold','Pending Customer',
                                         'Pending Vendor','Pending Internal Team','Escalated','Reopened',
                                         'Resolved','Closed','Cancelled')),
  subject              short_text NOT NULL,
  description          text NOT NULL,
  internal_notes       text,
  primary_engineer_id  uuid REFERENCES employees(id),
  secondary_engineer_id uuid REFERENCES employees(id),
  due_date             date,
  planned_effort_hours numeric(9,2),
  parent_ticket_id     uuid REFERENCES tickets(id),
  vendor_case_ref      short_text,                          -- the OEM's case number while Pending Vendor
  resolution           text,
  resolution_code      varchar(32) CHECK (resolution_code IN ('Fixed','Workaround provided','Configuration change',
                                         'Replaced hardware','Vendor fix','No fault found','Duplicate',
                                         'Not reproducible','Other')),
  closure_code         varchar(32) CHECK (closure_code IN ('Resolved and confirmed','Auto-closed',
                                         'Customer approved','No response','Cancelled')),
  -- SLA. Targets are copied onto the ticket when it is raised (and again if
  -- the priority changes) so a later edit of the matrix cannot move the goal
  -- posts on a ticket already running.
  sla_matrix_id        uuid REFERENCES sla_priority_matrix(id),
  response_target_hours   numeric(9,2),
  resolution_target_hours numeric(9,2),
  sla_coverage         varchar(8) NOT NULL DEFAULT '8x5' CHECK (sla_coverage IN ('8x5','24x7')),
  first_response_at    timestamptz,
  resolved_at          timestamptz,
  closed_at            timestamptz,
  sla_paused_since     timestamptz,                         -- set while in a pause status
  sla_paused_hours     numeric(9,2) NOT NULL DEFAULT 0,     -- accumulated, in the SLA's own hours
  response_breached    boolean NOT NULL DEFAULT false,
  resolution_breached  boolean NOT NULL DEFAULT false,
  reported_at          timestamptz NOT NULL DEFAULT now(),
  created_at           timestamptz NOT NULL DEFAULT now(),
  created_by           uuid REFERENCES users(id),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  updated_by           uuid REFERENCES users(id),
  row_version          int NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS idx_tickets_status   ON tickets (status);
CREATE INDEX IF NOT EXISTS idx_tickets_sbu      ON tickets (sbu_id, status);
CREATE INDEX IF NOT EXISTS idx_tickets_engineer ON tickets (primary_engineer_id, status);
CREATE INDEX IF NOT EXISTS idx_tickets_customer ON tickets (customer_id);
CREATE INDEX IF NOT EXISTS idx_tickets_created  ON tickets (created_at DESC);

-- Any number of engineers on a ticket besides the primary one.
CREATE TABLE IF NOT EXISTS ticket_engineers (
  ticket_id    uuid NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  employee_id  uuid NOT NULL REFERENCES employees(id),
  added_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (ticket_id, employee_id)
);

-- People kept informed: a staff user, or an outside email address.
CREATE TABLE IF NOT EXISTS ticket_watchers (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  ticket_id  uuid NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  user_id    uuid REFERENCES users(id),
  email      short_text,
  CHECK ((user_id IS NULL) <> (email IS NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_ticket_watcher_user  ON ticket_watchers (ticket_id, user_id)  WHERE user_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_ticket_watcher_email ON ticket_watchers (ticket_id, lower(email)) WHERE email IS NOT NULL;

CREATE TABLE IF NOT EXISTS ticket_links (
  ticket_id        uuid NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  linked_ticket_id uuid NOT NULL REFERENCES tickets(id),
  created_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (ticket_id, linked_ticket_id),
  CHECK (ticket_id <> linked_ticket_id)
);

-- The conversation. Internal notes are never shown on a customer-facing
-- document. Append-only: a correction is a new comment.
CREATE TABLE IF NOT EXISTS ticket_comments (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  ticket_id   uuid NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  is_internal boolean NOT NULL DEFAULT false,
  body        text NOT NULL,
  author_id   uuid REFERENCES users(id),
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_ticket_comments ON ticket_comments (ticket_id, created_at);

-- Every status move, with who and why. Append-only; the SLA pause
-- accounting can be re-derived from it.
CREATE TABLE IF NOT EXISTS ticket_status_history (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  ticket_id   uuid NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  from_status varchar(24),
  to_status   varchar(24) NOT NULL,
  remarks     text,
  changed_by  uuid REFERENCES users(id),
  changed_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_ticket_history ON ticket_status_history (ticket_id, changed_at);

-- Sub-tasks split one ticket across engineers or SBUs.
CREATE TABLE IF NOT EXISTS ticket_tasks (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  ticket_id     uuid NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  title         short_text NOT NULL,
  description   text,
  assignee_id   uuid REFERENCES employees(id),
  sbu_id        uuid REFERENCES sbus(id),
  priority      varchar(2) NOT NULL DEFAULT 'P3' CHECK (priority IN ('P1','P2','P3','P4')),
  status        varchar(12) NOT NULL DEFAULT 'To Do' CHECK (status IN ('To Do','In Progress','Done','Cancelled')),
  due_date      date,
  estimated_hours numeric(9,2),
  created_at    timestamptz NOT NULL DEFAULT now(),
  created_by    uuid REFERENCES users(id),
  updated_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_ticket_tasks ON ticket_tasks (ticket_id);

-- Time booked against a ticket. Engineers' time is billable evidence for
-- chargeable and out-of-scope work, so entries are never edited in place:
-- a mistake is corrected by a new, negative-or-replacing entry.
CREATE TABLE IF NOT EXISTS ticket_worklogs (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  ticket_id     uuid NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  task_id       uuid REFERENCES ticket_tasks(id),
  employee_id   uuid NOT NULL REFERENCES employees(id),
  work_date     date NOT NULL,
  start_time    time,
  end_time      time,
  duration_hours numeric(6,2) NOT NULL CHECK (duration_hours <> 0 AND duration_hours BETWEEN -24 AND 24),
  work_type     varchar(16) NOT NULL DEFAULT 'Support'
                CHECK (work_type IN ('Support','Meeting','Travel','Documentation','Research','Correction')),
  billable      boolean NOT NULL DEFAULT true,
  description   text NOT NULL,
  corrects_id   uuid REFERENCES ticket_worklogs(id),
  created_at    timestamptz NOT NULL DEFAULT now(),
  created_by    uuid REFERENCES users(id)
);
CREATE INDEX IF NOT EXISTS idx_ticket_worklogs ON ticket_worklogs (ticket_id, work_date);

-- ---------------------------------------------------------------------
-- Knowledge base. Each save of a published article is a new version.
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS kb_articles (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  article_no    varchar(32) NOT NULL UNIQUE,
  title         short_text NOT NULL,
  summary       text,
  body          text NOT NULL,
  category      varchar(24) NOT NULL DEFAULT 'Technical Article'
                CHECK (category IN ('Technical Article','Troubleshooting Guide','SOP','Installation Procedure',
                                    'Upgrade Procedure','Vendor Documentation','Runbook','Security')),
  sbu_id        uuid REFERENCES sbus(id),
  manufacturer_id uuid REFERENCES manufacturers(id),
  product_id    uuid REFERENCES products(id),
  tags          text[] NOT NULL DEFAULT '{}',
  status        varchar(12) NOT NULL DEFAULT 'Draft' CHECK (status IN ('Draft','In Review','Published','Archived')),
  version_no    int NOT NULL DEFAULT 1,
  owner_id      uuid REFERENCES employees(id),
  review_due    date,
  published_at  timestamptz,
  published_by  uuid REFERENCES users(id),
  created_at    timestamptz NOT NULL DEFAULT now(),
  created_by    uuid REFERENCES users(id),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  row_version   int NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS idx_kb_status ON kb_articles (status, sbu_id);

CREATE TABLE IF NOT EXISTS kb_article_versions (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  article_id  uuid NOT NULL REFERENCES kb_articles(id) ON DELETE CASCADE,
  version_no  int NOT NULL,
  title       short_text NOT NULL,
  summary     text,
  body        text NOT NULL,
  saved_at    timestamptz NOT NULL DEFAULT now(),
  saved_by    uuid REFERENCES users(id),
  UNIQUE (article_id, version_no)
);

CREATE TABLE IF NOT EXISTS kb_article_tickets (
  article_id  uuid NOT NULL REFERENCES kb_articles(id) ON DELETE CASCADE,
  ticket_id   uuid NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  linked_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (article_id, ticket_id)
);

-- Full-text search over articles, the way engineers actually look things up.
DO $kbfts$
BEGIN
  CREATE INDEX IF NOT EXISTS idx_kb_fts ON kb_articles
    USING gin (to_tsvector('english', coalesce(title,'') || ' ' || coalesce(summary,'') || ' ' || coalesce(body,'')));
EXCEPTION WHEN others THEN
  RAISE NOTICE 'gw: kb full-text index skipped — %', SQLERRM;
END
$kbfts$;

-- ---------------------------------------------------------------------
-- The standard matrix has response targets only (OD-17). Workora also runs a
-- resolution clock. The columns exist; the VALUES are an open decision, so
-- they are left empty here rather than guessed — the SLA screen sets them.
-- ---------------------------------------------------------------------

-- ---------------------------------------------------------------------
-- Audit triggers on the new mutable tables (field-level change rows).
-- ---------------------------------------------------------------------
DO $trg$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['tickets','ticket_tasks','licences','contracts','kb_articles'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'trg_audit_' || t) THEN
      EXECUTE format('CREATE TRIGGER trg_audit_%1$s AFTER INSERT OR UPDATE ON gw.%1$s
                      FOR EACH ROW EXECUTE FUNCTION gw.fn_audit()', t);
    END IF;
  END LOOP;
END
$trg$;

-- ---------------------------------------------------------------------
-- History tables are append-only for the application role.
-- ---------------------------------------------------------------------
DO $priv$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'gw_app') THEN
    EXECUTE 'GRANT SELECT, INSERT, UPDATE ON ALL TABLES IN SCHEMA gw TO gw_app';
    EXECUTE 'GRANT SELECT ON ALL TABLES IN SCHEMA gw TO gw_report';
    EXECUTE 'REVOKE DELETE ON ALL TABLES IN SCHEMA gw FROM gw_app';
    EXECUTE 'REVOKE UPDATE ON ticket_comments, ticket_status_history, ticket_worklogs,
                              kb_article_versions FROM gw_app';
    -- ticket_engineers, ticket_watchers and ticket_links are membership
    -- lists: removing someone from a ticket is a real action, so those
    -- three keep DELETE. Their changes are audited by the API.
    EXECUTE 'GRANT DELETE ON ticket_engineers, ticket_watchers, ticket_links TO gw_app';
  END IF;
EXCEPTION WHEN insufficient_privilege THEN
  RAISE WARNING 'gw: skipped ITSM grants — % (the API layer still enforces RBAC)', SQLERRM;
END
$priv$;

-- ---------------------------------------------------------------------
-- Permissions for the four service-desk modules.
-- api/src/db/rbac-matrix.ts stays the single source of truth and the seed
-- re-asserts it; these rows are generated from it so that a database that is
-- never re-seeded (production) gets the service desk on deploy. Existing
-- grants are left alone: an administrator's later change is not undone.
-- ---------------------------------------------------------------------
INSERT INTO gw.permissions (key, module, entity, action) VALUES
  ('tickets.view', 'tickets', 'tickets', 'view'),
  ('tickets.create', 'tickets', 'tickets', 'create'),
  ('tickets.edit', 'tickets', 'tickets', 'edit'),
  ('tickets.approve', 'tickets', 'tickets', 'approve'),
  ('tickets.export', 'tickets', 'tickets', 'export'),
  ('tickets.delete', 'tickets', 'tickets', 'delete'),
  ('contracts.view', 'contracts', 'contracts', 'view'),
  ('contracts.create', 'contracts', 'contracts', 'create'),
  ('contracts.edit', 'contracts', 'contracts', 'edit'),
  ('contracts.approve', 'contracts', 'contracts', 'approve'),
  ('contracts.export', 'contracts', 'contracts', 'export'),
  ('contracts.delete', 'contracts', 'contracts', 'delete'),
  ('licences.view', 'licences', 'licences', 'view'),
  ('licences.create', 'licences', 'licences', 'create'),
  ('licences.edit', 'licences', 'licences', 'edit'),
  ('licences.approve', 'licences', 'licences', 'approve'),
  ('licences.export', 'licences', 'licences', 'export'),
  ('licences.delete', 'licences', 'licences', 'delete'),
  ('knowledge.view', 'knowledge', 'knowledge', 'view'),
  ('knowledge.create', 'knowledge', 'knowledge', 'create'),
  ('knowledge.edit', 'knowledge', 'knowledge', 'edit'),
  ('knowledge.approve', 'knowledge', 'knowledge', 'approve'),
  ('knowledge.export', 'knowledge', 'knowledge', 'export'),
  ('knowledge.delete', 'knowledge', 'knowledge', 'delete')
ON CONFLICT (key) DO NOTHING;

INSERT INTO gw.role_permissions (role_id, permission_id, scope)
SELECT ro.id, p.id, g.scope
  FROM (VALUES
  ('SUPER_ADMIN', 'tickets.view', 'A'),
  ('SUPER_ADMIN', 'tickets.create', 'A'),
  ('SUPER_ADMIN', 'tickets.edit', 'A'),
  ('SUPER_ADMIN', 'tickets.approve', 'A'),
  ('SUPER_ADMIN', 'tickets.export', 'A'),
  ('DIRECTOR', 'tickets.view', 'A'),
  ('DIRECTOR', 'tickets.export', 'A'),
  ('SALES_MGR', 'tickets.view', 'A'),
  ('SALES_MGR', 'tickets.export', 'A'),
  ('SALES', 'tickets.view', 'O'),
  ('SALES', 'tickets.export', 'O'),
  ('TECHNICAL', 'tickets.view', 'S'),
  ('TECHNICAL', 'tickets.create', 'S'),
  ('TECHNICAL', 'tickets.edit', 'S'),
  ('TECHNICAL', 'tickets.export', 'S'),
  ('SBU_HEAD', 'tickets.view', 'S'),
  ('SBU_HEAD', 'tickets.create', 'S'),
  ('SBU_HEAD', 'tickets.edit', 'S'),
  ('SBU_HEAD', 'tickets.approve', 'S'),
  ('SBU_HEAD', 'tickets.export', 'S'),
  ('PM', 'tickets.view', 'O'),
  ('PM', 'tickets.export', 'O'),
  ('ACCOUNTS', 'tickets.view', 'A'),
  ('ACCOUNTS', 'tickets.export', 'A'),
  ('ADMIN', 'tickets.view', 'A'),
  ('ADMIN', 'tickets.export', 'A'),
  ('SUPER_ADMIN', 'contracts.view', 'A'),
  ('SUPER_ADMIN', 'contracts.create', 'A'),
  ('SUPER_ADMIN', 'contracts.edit', 'A'),
  ('SUPER_ADMIN', 'contracts.approve', 'A'),
  ('SUPER_ADMIN', 'contracts.export', 'A'),
  ('DIRECTOR', 'contracts.view', 'A'),
  ('DIRECTOR', 'contracts.export', 'A'),
  ('SALES_MGR', 'contracts.view', 'A'),
  ('SALES_MGR', 'contracts.create', 'A'),
  ('SALES_MGR', 'contracts.edit', 'A'),
  ('SALES_MGR', 'contracts.export', 'A'),
  ('SALES', 'contracts.view', 'O'),
  ('SALES', 'contracts.create', 'O'),
  ('SALES', 'contracts.edit', 'O'),
  ('SALES', 'contracts.export', 'O'),
  ('PROCUREMENT', 'contracts.view', 'A'),
  ('PROCUREMENT', 'contracts.export', 'A'),
  ('TECHNICAL', 'contracts.view', 'A'),
  ('TECHNICAL', 'contracts.export', 'A'),
  ('SBU_HEAD', 'contracts.view', 'A'),
  ('SBU_HEAD', 'contracts.export', 'A'),
  ('PM', 'contracts.view', 'A'),
  ('PM', 'contracts.export', 'A'),
  ('ACCOUNTS', 'contracts.view', 'A'),
  ('ACCOUNTS', 'contracts.create', 'A'),
  ('ACCOUNTS', 'contracts.edit', 'A'),
  ('ACCOUNTS', 'contracts.export', 'A'),
  ('ADMIN', 'contracts.view', 'A'),
  ('ADMIN', 'contracts.export', 'A'),
  ('SUPER_ADMIN', 'licences.view', 'A'),
  ('SUPER_ADMIN', 'licences.create', 'A'),
  ('SUPER_ADMIN', 'licences.edit', 'A'),
  ('SUPER_ADMIN', 'licences.approve', 'A'),
  ('SUPER_ADMIN', 'licences.export', 'A'),
  ('DIRECTOR', 'licences.view', 'A'),
  ('DIRECTOR', 'licences.export', 'A'),
  ('SALES_MGR', 'licences.view', 'A'),
  ('SALES_MGR', 'licences.create', 'A'),
  ('SALES_MGR', 'licences.edit', 'A'),
  ('SALES_MGR', 'licences.export', 'A'),
  ('SALES', 'licences.view', 'O'),
  ('SALES', 'licences.create', 'O'),
  ('SALES', 'licences.edit', 'O'),
  ('SALES', 'licences.export', 'O'),
  ('PROCUREMENT', 'licences.view', 'A'),
  ('PROCUREMENT', 'licences.create', 'A'),
  ('PROCUREMENT', 'licences.edit', 'A'),
  ('PROCUREMENT', 'licences.export', 'A'),
  ('TECHNICAL', 'licences.view', 'A'),
  ('TECHNICAL', 'licences.export', 'A'),
  ('SBU_HEAD', 'licences.view', 'A'),
  ('SBU_HEAD', 'licences.create', 'A'),
  ('SBU_HEAD', 'licences.edit', 'A'),
  ('SBU_HEAD', 'licences.export', 'A'),
  ('PM', 'licences.view', 'A'),
  ('PM', 'licences.export', 'A'),
  ('ACCOUNTS', 'licences.view', 'A'),
  ('ACCOUNTS', 'licences.export', 'A'),
  ('ADMIN', 'licences.view', 'A'),
  ('ADMIN', 'licences.export', 'A'),
  ('SUPER_ADMIN', 'knowledge.view', 'A'),
  ('SUPER_ADMIN', 'knowledge.create', 'A'),
  ('SUPER_ADMIN', 'knowledge.edit', 'A'),
  ('SUPER_ADMIN', 'knowledge.approve', 'A'),
  ('SUPER_ADMIN', 'knowledge.export', 'A'),
  ('DIRECTOR', 'knowledge.view', 'A'),
  ('DIRECTOR', 'knowledge.export', 'A'),
  ('SALES_MGR', 'knowledge.view', 'A'),
  ('SALES_MGR', 'knowledge.export', 'A'),
  ('SALES', 'knowledge.view', 'A'),
  ('SALES', 'knowledge.export', 'A'),
  ('PROCUREMENT', 'knowledge.view', 'A'),
  ('PROCUREMENT', 'knowledge.export', 'A'),
  ('TECHNICAL', 'knowledge.view', 'A'),
  ('TECHNICAL', 'knowledge.create', 'A'),
  ('TECHNICAL', 'knowledge.edit', 'A'),
  ('TECHNICAL', 'knowledge.export', 'A'),
  ('SBU_HEAD', 'knowledge.view', 'A'),
  ('SBU_HEAD', 'knowledge.create', 'A'),
  ('SBU_HEAD', 'knowledge.edit', 'A'),
  ('SBU_HEAD', 'knowledge.approve', 'A'),
  ('SBU_HEAD', 'knowledge.export', 'A'),
  ('PM', 'knowledge.view', 'A'),
  ('PM', 'knowledge.export', 'A'),
  ('ACCOUNTS', 'knowledge.view', 'A'),
  ('ACCOUNTS', 'knowledge.export', 'A'),
  ('ADMIN', 'knowledge.view', 'A'),
  ('ADMIN', 'knowledge.export', 'A'),
  ('MARKETING', 'knowledge.view', 'A'),
  ('MARKETING', 'knowledge.export', 'A')
  ) AS g(role_code, perm_key, scope)
  JOIN gw.roles ro ON ro.code = g.role_code
  JOIN gw.permissions p ON p.key = g.perm_key
ON CONFLICT (role_id, permission_id) DO NOTHING;
