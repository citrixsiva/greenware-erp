-- =====================================================================
-- ORDERS (customer PO / OPR) AND PROJECTS — increments 2 and 3
--
-- customer_pos, sow_versions, projects, milestones, project_tasks,
-- timesheet_entries and signoffs have existed since 001 with no screens.
-- This adds what the workflow needs on top of them:
--
--   * An OPR lifecycle on the customer PO: Draft -> Submitted -> Approved,
--     or Returned for correction, or Cancelled. The PO is checked against
--     the quotation it answers, and what the approver saw is frozen at
--     submission (check_result), so "it looked fine when I approved it"
--     can always be verified.
--   * The GT number (the team's existing OPR series, e.g. GT26-0085) is
--     kept and continued, alongside the internal CPO reference.
--   * Booked cost per PO line, taken from the quotation line it answers,
--     so booked margin is provable and never re-typed.
--   * Project status history, RAG updates, and timesheet approval /
--     rejection. Status history and updates are append-only.
--
-- Safe to re-run.
-- =====================================================================

SET search_path = gw, public;

-- ---------------------------------------------------------------------
-- Customer PO: the OPR
-- ---------------------------------------------------------------------
ALTER TABLE gw.customer_pos
  ADD COLUMN IF NOT EXISTS status            varchar(16) NOT NULL DEFAULT 'Draft',
  ADD COLUMN IF NOT EXISTS gt_number         varchar(16),
  ADD COLUMN IF NOT EXISTS expected_delivery date,
  ADD COLUMN IF NOT EXISTS notes             text,
  ADD COLUMN IF NOT EXISTS check_result      jsonb,
  ADD COLUMN IF NOT EXISTS submitted_at      timestamptz,
  ADD COLUMN IF NOT EXISTS submitted_by      uuid REFERENCES gw.users(id),
  ADD COLUMN IF NOT EXISTS decided_at        timestamptz,
  ADD COLUMN IF NOT EXISTS decided_by        uuid REFERENCES gw.users(id),
  ADD COLUMN IF NOT EXISTS decision_remarks  text,
  ADD COLUMN IF NOT EXISTS accounts_actioned_at timestamptz,
  ADD COLUMN IF NOT EXISTS accounts_actioned_by uuid REFERENCES gw.users(id),
  ADD COLUMN IF NOT EXISTS accounts_note     text,
  ADD COLUMN IF NOT EXISTS updated_at        timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS updated_by        uuid REFERENCES gw.users(id);

DO $c$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'cpo_status_chk') THEN
    ALTER TABLE gw.customer_pos ADD CONSTRAINT cpo_status_chk
      CHECK (status IN ('Draft','Submitted','Returned','Approved','Cancelled','Closed'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'cpo_gt_format_chk') THEN
    ALTER TABLE gw.customer_pos ADD CONSTRAINT cpo_gt_format_chk
      CHECK (gt_number IS NULL OR gt_number ~ '^GT[0-9]{2}-[0-9]{4,5}$');
  END IF;
  -- A submitted OPR always carries its GT number and what the approver saw.
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'cpo_submitted_chk') THEN
    ALTER TABLE gw.customer_pos ADD CONSTRAINT cpo_submitted_chk
      CHECK (status IN ('Draft','Cancelled') OR (gt_number IS NOT NULL AND check_result IS NOT NULL AND submitted_at IS NOT NULL));
  END IF;
END
$c$;

CREATE UNIQUE INDEX IF NOT EXISTS cpo_gt_number_uq ON gw.customer_pos (gt_number) WHERE gt_number IS NOT NULL;
CREATE INDEX IF NOT EXISTS cpo_status_idx ON gw.customer_pos (status);
CREATE INDEX IF NOT EXISTS cpo_enquiry_idx ON gw.customer_pos (enquiry_id);

ALTER TABLE gw.customer_po_lines
  ADD COLUMN IF NOT EXISTS line_type         varchar(12) NOT NULL DEFAULT 'Product',
  ADD COLUMN IF NOT EXISTS quoted_quantity   numeric(14,3),
  ADD COLUMN IF NOT EXISTS quoted_unit_price money_amt,
  ADD COLUMN IF NOT EXISTS unit_cost         money_amt NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS part_number       short_text,
  ADD COLUMN IF NOT EXISTS sbu_id            uuid REFERENCES gw.sbus(id),
  ADD COLUMN IF NOT EXISTS tax_code_id       uuid REFERENCES gw.tax_codes(id);

DO $c$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'cpol_type_chk') THEN
    ALTER TABLE gw.customer_po_lines ADD CONSTRAINT cpol_type_chk CHECK (line_type IN ('Product','Service'));
  END IF;
  -- A line can drop to zero (not ordered) but never go negative.
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'cpol_qty_chk') THEN
    ALTER TABLE gw.customer_po_lines ADD CONSTRAINT cpol_qty_chk CHECK (quantity >= 0 AND unit_price >= 0);
  END IF;
END
$c$;

CREATE TABLE IF NOT EXISTS gw.customer_po_history (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_po_id uuid NOT NULL REFERENCES gw.customer_pos(id),
  from_status    varchar(16),
  to_status      varchar(16) NOT NULL,
  remarks        text,
  changed_by     uuid REFERENCES gw.users(id),
  changed_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS cpoh_po_idx ON gw.customer_po_history (customer_po_id, changed_at);

-- ---------------------------------------------------------------------
-- Projects
-- ---------------------------------------------------------------------
ALTER TABLE gw.projects
  ADD COLUMN IF NOT EXISTS rag_status  varchar(8) NOT NULL DEFAULT 'Green',
  ADD COLUMN IF NOT EXISTS description text,
  ADD COLUMN IF NOT EXISTS created_by  uuid REFERENCES gw.users(id),
  ADD COLUMN IF NOT EXISTS updated_at  timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS updated_by  uuid REFERENCES gw.users(id);

DO $c$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'prj_rag_chk') THEN
    ALTER TABLE gw.projects ADD CONSTRAINT prj_rag_chk CHECK (rag_status IN ('Green','Amber','Red'));
  END IF;
END
$c$;
CREATE INDEX IF NOT EXISTS prj_po_idx ON gw.projects (customer_po_id);
CREATE INDEX IF NOT EXISTS prj_pm_idx ON gw.projects (project_manager_id);

ALTER TABLE gw.milestones
  ADD COLUMN IF NOT EXISTS description  text,
  ADD COLUMN IF NOT EXISTS completed_by uuid REFERENCES gw.users(id);

ALTER TABLE gw.project_tasks
  ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS created_by uuid REFERENCES gw.users(id),
  ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();

ALTER TABLE gw.timesheet_entries
  ADD COLUMN IF NOT EXISTS rejected_at   timestamptz,
  ADD COLUMN IF NOT EXISTS rejected_by   uuid REFERENCES gw.users(id),
  ADD COLUMN IF NOT EXISTS reject_reason text,
  ADD COLUMN IF NOT EXISTS withdrawn_at  timestamptz,
  ADD COLUMN IF NOT EXISTS updated_at    timestamptz NOT NULL DEFAULT now();
CREATE INDEX IF NOT EXISTS ts_project_idx ON gw.timesheet_entries (project_id, work_date);
CREATE INDEX IF NOT EXISTS ts_employee_idx ON gw.timesheet_entries (employee_id, work_date);

CREATE TABLE IF NOT EXISTS gw.project_status_history (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id  uuid NOT NULL REFERENCES gw.projects(id),
  from_status gw.project_status,
  to_status   gw.project_status NOT NULL,
  remarks     text,
  changed_by  uuid REFERENCES gw.users(id),
  changed_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS psh_project_idx ON gw.project_status_history (project_id, changed_at);

CREATE TABLE IF NOT EXISTS gw.project_updates (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id  uuid NOT NULL REFERENCES gw.projects(id),
  rag_status  varchar(8) NOT NULL CHECK (rag_status IN ('Green','Amber','Red')),
  summary     text NOT NULL,
  next_steps  text,
  risks       text,
  created_by  uuid REFERENCES gw.users(id),
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS pu_project_idx ON gw.project_updates (project_id, created_at);

-- ---------------------------------------------------------------------
-- Audit triggers and append-only history
-- ---------------------------------------------------------------------
DO $trg$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['customer_pos','customer_po_lines','projects','milestones','project_tasks','timesheet_entries'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'trg_audit_' || t) THEN
      EXECUTE format('CREATE TRIGGER trg_audit_%1$s AFTER INSERT OR UPDATE ON gw.%1$s
                      FOR EACH ROW EXECUTE FUNCTION gw.fn_audit()', t);
    END IF;
  END LOOP;
END
$trg$;

DO $priv$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'gw_app') THEN
    EXECUTE 'GRANT SELECT, INSERT, UPDATE ON gw.customer_po_history, gw.project_status_history, gw.project_updates TO gw_app';
    EXECUTE 'REVOKE UPDATE, DELETE ON gw.customer_po_history, gw.project_status_history, gw.project_updates, gw.signoffs FROM gw_app';
    -- A person may leave a project team: membership is a list, not history.
    EXECUTE 'GRANT DELETE ON gw.project_resources TO gw_app';
  END IF;
EXCEPTION WHEN insufficient_privilege THEN
  RAISE WARNING 'gw: skipped order/project grants — % (the API layer still enforces RBAC)', SQLERRM;
END
$priv$;


-- ---------------------------------------------------------------------
-- Permissions for the four order/project modules, generated from
-- api/src/db/rbac-matrix.ts (the single source of truth). Unlike 005
-- these modules already had rows, and this migration changes some:
--   customer_pos: procurement can record POs (Bineesh prepares OPRs);
--                 the sales manager reads all of them; approve = OPR decision.
--   projects:     the sales manager reads all of them.
--   signoff:      approve = closing without sign-off, which the decision
--                 of 14 Sep 2026 gives to Siva or Chockas only — so the
--                 sales manager gains it and SBU heads lose it.
-- So rows here are brought exactly into line: inserted, re-scoped, and
-- any grant the matrix no longer gives is removed.
-- ---------------------------------------------------------------------
INSERT INTO gw.permissions (key, module, entity, action) VALUES
  ('customer_pos.view', 'customer_pos', 'customer_pos', 'view'),
  ('customer_pos.create', 'customer_pos', 'customer_pos', 'create'),
  ('customer_pos.edit', 'customer_pos', 'customer_pos', 'edit'),
  ('customer_pos.approve', 'customer_pos', 'customer_pos', 'approve'),
  ('customer_pos.export', 'customer_pos', 'customer_pos', 'export'),
  ('customer_pos.delete', 'customer_pos', 'customer_pos', 'delete'),
  ('projects.view', 'projects', 'projects', 'view'),
  ('projects.create', 'projects', 'projects', 'create'),
  ('projects.edit', 'projects', 'projects', 'edit'),
  ('projects.approve', 'projects', 'projects', 'approve'),
  ('projects.export', 'projects', 'projects', 'export'),
  ('projects.delete', 'projects', 'projects', 'delete'),
  ('project_tasks.view', 'project_tasks', 'project_tasks', 'view'),
  ('project_tasks.create', 'project_tasks', 'project_tasks', 'create'),
  ('project_tasks.edit', 'project_tasks', 'project_tasks', 'edit'),
  ('project_tasks.approve', 'project_tasks', 'project_tasks', 'approve'),
  ('project_tasks.export', 'project_tasks', 'project_tasks', 'export'),
  ('project_tasks.delete', 'project_tasks', 'project_tasks', 'delete'),
  ('signoff.view', 'signoff', 'signoff', 'view'),
  ('signoff.create', 'signoff', 'signoff', 'create'),
  ('signoff.edit', 'signoff', 'signoff', 'edit'),
  ('signoff.approve', 'signoff', 'signoff', 'approve'),
  ('signoff.export', 'signoff', 'signoff', 'export'),
  ('signoff.delete', 'signoff', 'signoff', 'delete')
ON CONFLICT (key) DO NOTHING;

CREATE TEMP TABLE _gw_007_grants (role_code text, perm_key text, scope text) ON COMMIT DROP;
INSERT INTO _gw_007_grants VALUES
  ('SUPER_ADMIN', 'customer_pos.view', 'A'),
  ('SUPER_ADMIN', 'customer_pos.create', 'A'),
  ('SUPER_ADMIN', 'customer_pos.edit', 'A'),
  ('SUPER_ADMIN', 'customer_pos.approve', 'A'),
  ('SUPER_ADMIN', 'customer_pos.export', 'A'),
  ('DIRECTOR', 'customer_pos.view', 'A'),
  ('DIRECTOR', 'customer_pos.approve', 'A'),
  ('DIRECTOR', 'customer_pos.export', 'A'),
  ('SALES_MGR', 'customer_pos.view', 'A'),
  ('SALES_MGR', 'customer_pos.export', 'A'),
  ('SALES', 'customer_pos.view', 'O'),
  ('SALES', 'customer_pos.create', 'O'),
  ('SALES', 'customer_pos.edit', 'O'),
  ('SALES', 'customer_pos.export', 'O'),
  ('PROCUREMENT', 'customer_pos.view', 'A'),
  ('PROCUREMENT', 'customer_pos.create', 'A'),
  ('PROCUREMENT', 'customer_pos.edit', 'A'),
  ('PROCUREMENT', 'customer_pos.export', 'A'),
  ('TECHNICAL', 'customer_pos.view', 'S'),
  ('TECHNICAL', 'customer_pos.export', 'S'),
  ('SBU_HEAD', 'customer_pos.view', 'S'),
  ('SBU_HEAD', 'customer_pos.export', 'S'),
  ('PM', 'customer_pos.view', 'O'),
  ('PM', 'customer_pos.export', 'O'),
  ('ACCOUNTS', 'customer_pos.view', 'A'),
  ('ACCOUNTS', 'customer_pos.export', 'A'),
  ('SUPER_ADMIN', 'projects.view', 'A'),
  ('SUPER_ADMIN', 'projects.create', 'A'),
  ('SUPER_ADMIN', 'projects.edit', 'A'),
  ('SUPER_ADMIN', 'projects.approve', 'A'),
  ('SUPER_ADMIN', 'projects.export', 'A'),
  ('DIRECTOR', 'projects.view', 'A'),
  ('DIRECTOR', 'projects.export', 'A'),
  ('SALES_MGR', 'projects.view', 'A'),
  ('SALES_MGR', 'projects.export', 'A'),
  ('SALES', 'projects.view', 'O'),
  ('SALES', 'projects.export', 'O'),
  ('PROCUREMENT', 'projects.view', 'A'),
  ('PROCUREMENT', 'projects.export', 'A'),
  ('TECHNICAL', 'projects.view', 'O'),
  ('TECHNICAL', 'projects.create', 'O'),
  ('TECHNICAL', 'projects.edit', 'O'),
  ('TECHNICAL', 'projects.export', 'O'),
  ('SBU_HEAD', 'projects.view', 'S'),
  ('SBU_HEAD', 'projects.create', 'S'),
  ('SBU_HEAD', 'projects.edit', 'S'),
  ('SBU_HEAD', 'projects.approve', 'S'),
  ('SBU_HEAD', 'projects.export', 'S'),
  ('PM', 'projects.view', 'O'),
  ('PM', 'projects.create', 'O'),
  ('PM', 'projects.edit', 'O'),
  ('PM', 'projects.approve', 'O'),
  ('PM', 'projects.export', 'O'),
  ('ACCOUNTS', 'projects.view', 'A'),
  ('ACCOUNTS', 'projects.export', 'A'),
  ('SUPER_ADMIN', 'project_tasks.view', 'A'),
  ('SUPER_ADMIN', 'project_tasks.create', 'A'),
  ('SUPER_ADMIN', 'project_tasks.edit', 'A'),
  ('SUPER_ADMIN', 'project_tasks.approve', 'A'),
  ('SUPER_ADMIN', 'project_tasks.export', 'A'),
  ('DIRECTOR', 'project_tasks.view', 'A'),
  ('DIRECTOR', 'project_tasks.export', 'A'),
  ('SALES', 'project_tasks.view', 'O'),
  ('SALES', 'project_tasks.export', 'O'),
  ('TECHNICAL', 'project_tasks.view', 'O'),
  ('TECHNICAL', 'project_tasks.create', 'O'),
  ('TECHNICAL', 'project_tasks.edit', 'O'),
  ('TECHNICAL', 'project_tasks.export', 'O'),
  ('SBU_HEAD', 'project_tasks.view', 'S'),
  ('SBU_HEAD', 'project_tasks.create', 'S'),
  ('SBU_HEAD', 'project_tasks.edit', 'S'),
  ('SBU_HEAD', 'project_tasks.approve', 'S'),
  ('SBU_HEAD', 'project_tasks.export', 'S'),
  ('PM', 'project_tasks.view', 'O'),
  ('PM', 'project_tasks.create', 'O'),
  ('PM', 'project_tasks.edit', 'O'),
  ('PM', 'project_tasks.approve', 'O'),
  ('PM', 'project_tasks.export', 'O'),
  ('ACCOUNTS', 'project_tasks.view', 'A'),
  ('ACCOUNTS', 'project_tasks.export', 'A'),
  ('SUPER_ADMIN', 'signoff.view', 'A'),
  ('SUPER_ADMIN', 'signoff.create', 'A'),
  ('SUPER_ADMIN', 'signoff.edit', 'A'),
  ('SUPER_ADMIN', 'signoff.approve', 'A'),
  ('SUPER_ADMIN', 'signoff.export', 'A'),
  ('DIRECTOR', 'signoff.view', 'A'),
  ('DIRECTOR', 'signoff.approve', 'A'),
  ('DIRECTOR', 'signoff.export', 'A'),
  ('SALES_MGR', 'signoff.view', 'A'),
  ('SALES_MGR', 'signoff.approve', 'A'),
  ('SALES_MGR', 'signoff.export', 'A'),
  ('SALES', 'signoff.view', 'O'),
  ('SALES', 'signoff.export', 'O'),
  ('TECHNICAL', 'signoff.view', 'O'),
  ('TECHNICAL', 'signoff.create', 'O'),
  ('TECHNICAL', 'signoff.edit', 'O'),
  ('TECHNICAL', 'signoff.export', 'O'),
  ('SBU_HEAD', 'signoff.view', 'S'),
  ('SBU_HEAD', 'signoff.export', 'S'),
  ('PM', 'signoff.view', 'O'),
  ('PM', 'signoff.create', 'O'),
  ('PM', 'signoff.edit', 'O'),
  ('PM', 'signoff.export', 'O'),
  ('ACCOUNTS', 'signoff.view', 'A'),
  ('ACCOUNTS', 'signoff.export', 'A');

INSERT INTO gw.role_permissions (role_id, permission_id, scope)
SELECT ro.id, p.id, g.scope
  FROM _gw_007_grants g
  JOIN gw.roles ro ON ro.code = g.role_code
  JOIN gw.permissions p ON p.key = g.perm_key
ON CONFLICT (role_id, permission_id) DO UPDATE SET scope = EXCLUDED.scope;

DELETE FROM gw.role_permissions rp
 USING gw.permissions p, gw.roles ro
 WHERE p.id = rp.permission_id AND ro.id = rp.role_id
   AND p.module IN ('customer_pos','projects','project_tasks','signoff')
   AND NOT EXISTS (SELECT 1 FROM _gw_007_grants g WHERE g.role_code = ro.code AND g.perm_key = p.key);
