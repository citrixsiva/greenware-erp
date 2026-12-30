/** Customer PO / OPR and project shapes as the API returns them. Masked fields are optional: absent means not allowed. */

export type Severity = 'block' | 'hold' | 'info';
export interface PoFlag { code: string; severity: Severity; message: string; lineId?: string }
export interface PoCheck {
  flags: PoFlag[];
  totals: {
    poTotal: number; quoteTotal: number; difference: number; cost?: number; grossProfit?: number; marginPct?: number | null;
    productSell: number; productMarginPct?: number | null; serviceSell: number; serviceMarginPct?: number | null;
  };
  floors: { hardFloorPct: number | null; holdProductPct: number; holdServicePct: number };
}

export interface PoRow {
  id: string; po_ref: string; gt_number: string | null; customer_po_number: string; status: string;
  customer_id: string; customer_name: string; customer_code: string; end_customer_name: string | null;
  enquiry_id: string; enquiry_no: string; enquiry_title: string; enquiry_stage: string;
  quotation_version_id: string; quotation_no: string; quotation_version_no: number; quotation_status: string;
  account_manager_id: string | null; account_manager_name: string | null;
  po_date: string; po_received_date: string; expected_delivery: string | null; currency: string;
  po_amount: number; tax_amount: number; net_value: number; payment_terms_days: number; delivery_terms: string | null; notes: string | null;
  booked_cost?: number | null; booked_gross_profit?: number | null; booked_margin_pct?: number | null;
  submitted_at: string | null; submitted_by_name: string | null; decided_at: string | null; decided_by_name: string | null; decision_remarks: string | null;
  accounts_actioned_at: string | null; accounts_actioned_by_name: string | null; accounts_note: string | null;
  created_at: string; created_by_name: string | null; row_version: number;
  flag_count: number; block_count: number; hold_count: number; project_count: number;
}
export interface PoLine {
  id: string; line_no: number; description: string; part_number: string | null; line_type: 'Product' | 'Service';
  quotation_line_id: string | null; quantity: number; unit_price: number; line_total: number;
  quoted_quantity: number | null; quoted_unit_price: number | null;
  unit_cost?: number; line_cost?: number; line_gp?: number; line_margin_pct?: number | null; sbu_code: string | null;
}
export interface PoDetail extends PoRow {
  lines: PoLine[]; check: PoCheck; checkIsFrozen: boolean;
  history: { id: string; from_status: string | null; to_status: string; remarks: string | null; changed_at: string; changed_by_name: string | null }[];
  sow: { id: string; version_no: number; scope: string; exclusions: string | null; assumptions: string | null } | null;
  projects: { id: string; project_no: string; name: string; status: string; project_manager_name: string | null }[] | null;
  can: { edit: boolean; approve: boolean; accounts: boolean; createProject: boolean };
}
export interface PoSummary { drafts: number; awaiting: number; accounts_pending: number; approved_this_month: number; approved_aed_this_month: number }
export interface Quotable {
  quotation_version_id: string; quotation_no: string; version_no: number; status: string; currency: string; total_sell: number;
  valid_until: string | null; payment_terms: string | null; enquiry_id: string; enquiry_no: string; title: string; stage: string;
  customer_id: string; customer_name: string; po_count: number;
}

export interface ProjectRow {
  id: string; project_no: string; gt_number: string | null; name: string; status: string; rag_status: 'Green' | 'Amber' | 'Red';
  customer_id: string; customer_name: string; customer_po_id: string; po_ref: string; opr_number: string | null; customer_po_number: string;
  sbu_id: string | null; sbu_code: string | null; project_manager_id: string | null; project_manager_name: string | null;
  account_manager_name: string | null; actual_start_date: string | null; actual_end_date: string | null;
  planned_start: string | null; planned_end: string | null; agreed_days: number | null; baseline_version: number | null;
  pct_complete: number; consumed_days: number; pending_days: number; overdue_tasks: number;
  next_milestone: { name: string; due_date: string | null } | null; overdue: boolean; created_at: string; row_version: number;
}
export interface ProjectTask {
  id: string; task_no: string; name: string; description: string | null; milestone_id: string | null; assigned_to: string | null;
  assignee_name: string | null; sbu_code: string | null; start_date: string | null; due_date: string | null; completed_date: string | null;
  estimated_days: number | null; weight: number; pct_complete: number; priority: string | null; status: string; remarks: string | null;
  consumed_days: number; overdue: boolean;
}
export interface ProjectDetail extends ProjectRow {
  description: string | null; sales_remarks: string | null; technical_remarks: string | null; pm_remarks: string | null;
  project_coordinator_id: string | null; project_coordinator_name: string | null; team_lead_id: string | null; team_lead_name: string | null;
  escalation_manager_id: string | null; escalation_manager_name: string | null; signoff_id: string | null; closure_override_id: string | null;
  currency: string; order_value: number; booked_margin_pct?: number | null;
  baselines: { id: string; version_no: number; start_date: string; end_date: string; agreed_days: number; is_current: boolean; created_at: string; created_by_name: string | null }[];
  team: { id: string; employee_id: string; full_name: string; role_name: string | null; allocated_days: number | null; allocated_from: string | null; allocated_to: string | null; consumed_days: number }[];
  milestones: { id: string; name: string; description: string | null; due_date: string | null; completed_date: string | null; is_billing_milestone: boolean; billing_pct: number | null; task_count: number; done_count: number }[];
  tasks: ProjectTask[];
  timesheetByPerson: { employee_id: string; full_name: string; days: number; approved_days: number | null; billable_days: number | null }[];
  recentTime: { id: string; full_name: string; task_no: string | null; work_date: string; hours: number; is_billable: boolean; notes: string | null; approved_at: string | null; rejected_at: string | null; reject_reason: string | null }[];
  updates: { id: string; rag_status: string; summary: string; next_steps: string | null; risks: string | null; created_at: string; created_by_name: string | null }[];
  history: { id: string; from_status: string | null; to_status: string; remarks: string | null; changed_at: string; changed_by_name: string | null }[];
  signoff: { id: string; signoff_date: string; signed_by_name: string; remarks: string | null; recorded_at: string; recorded_by_name: string | null } | null;
  sow: { id: string; version_no: number; scope: string; exclusions: string | null; assumptions: string | null } | null;
  can: { edit: boolean; approveTime: boolean; signoff: boolean; override: boolean; logTime: boolean };
}
export interface ProjectSummary { active: number; red: number; overdue: number; awaiting_signoff: number; orders_without_project: number }
export interface TimeEntry {
  id: string; employee_id: string; full_name: string; project_id: string; project_no: string; project_name: string;
  task_id: string | null; task_no: string | null; task_name: string | null; work_date: string; hours: number; is_billable: boolean;
  mode: string | null; notes: string | null; approved_at: string | null; rejected_at: string | null; reject_reason: string | null;
}

export const PROJECT_STATUS_LABEL: Record<string, string> = {
  Created: 'Created', Planning: 'Planning', ReadyToStart: 'Ready to start', InProgress: 'In progress', OnHold: 'On hold',
  Delayed: 'Delayed', ReadyForSignoff: 'Ready for sign-off', SignedOff: 'Signed off', Completed: 'Completed', Cancelled: 'Cancelled',
};
export const TASK_STATUS_LABEL: Record<string, string> = {
  NotStarted: 'Not started', Planned: 'Planned', InProgress: 'In progress', OnHold: 'On hold', Completed: 'Completed', Delayed: 'Delayed', Cancelled: 'Cancelled',
};
