/** Service desk types — the shapes the tickets, service-assets and knowledge routes return. */

export type TicketSlaState = 'Within' | 'Approaching' | 'Breached' | 'Stopped' | 'Paused' | 'None';
export interface TicketSlaClock {
  state: TicketSlaState;
  elapsedHours: number;
  targetHours: number | null;
  dueAt: string | null;
  met: boolean | null;
}
export interface TicketSla { response: TicketSlaClock; resolution: TicketSlaClock; coverage: '8x5' | '24x7'; paused: boolean }

export interface TicketRow {
  id: string;
  ticket_no: string;
  subject: string;
  status: string;
  priority: 'P1' | 'P2' | 'P3' | 'P4';
  level: string;
  ticket_type: string;
  category: string;
  source: string;
  customer_id: string;
  customer_name: string;
  customer_code: string;
  sbu_id: string;
  sbu_code: string;
  primary_engineer_id: string | null;
  primary_engineer_name: string | null;
  contract_id: string | null;
  contract_no: string | null;
  scope_type: string;
  due_date: string | null;
  reported_at: string;
  created_at: string;
  updated_at: string;
  first_response_at: string | null;
  resolved_at: string | null;
  closed_at: string | null;
  comment_count: number;
  sla: TicketSla;
}

export interface TicketDetail extends TicketRow {
  row_version: number;
  contact_id: string | null;
  contact_name: string | null;
  contact_email: string | null;
  contact_phone: string | null;
  requester_name: string | null;
  requester_email: string | null;
  requester_phone: string | null;
  account_manager_name: string | null;
  sbu_name: string;
  secondary_engineer_id: string | null;
  secondary_engineer_name: string | null;
  contract_title: string | null;
  contract_end_date: string | null;
  contract_status: string | null;
  contract_coverage: string | null;
  licence_id: string | null;
  licence_no: string | null;
  licence_product: string | null;
  licence_expiry: string | null;
  manufacturer_id: string | null;
  manufacturer_name: string | null;
  support_portal: string | null;
  support_phone: string | null;
  support_email: string | null;
  product_id: string | null;
  product_name: string | null;
  product_version: string | null;
  technology_id: string | null;
  technology_name: string | null;
  subcategory: string | null;
  item: string | null;
  support_type: string;
  mode: string;
  impact: string;
  urgency: string;
  description: string;
  internal_notes: string | null;
  planned_effort_hours: number | null;
  parent_ticket_id: string | null;
  parent_ticket_no: string | null;
  vendor_case_ref: string | null;
  resolution: string | null;
  resolution_code: string | null;
  closure_code: string | null;
  response_breached: boolean;
  resolution_breached: boolean;
  created_by_name: string | null;
  engineers: { id: string; full_name: string }[];
  watchers: { id: string; user_id: string | null; email: string | null; display_name: string | null }[];
  links: { id: string; ticket_no: string; subject: string; status: string }[];
  children: { id: string; ticket_no: string; subject: string; status: string }[];
  comments: { id: string; body: string; is_internal: boolean; created_at: string; author_name: string | null }[];
  history: { id: string; from_status: string | null; to_status: string; remarks: string | null; changed_at: string; changed_by_name: string | null }[];
  tasks: {
    id: string; title: string; description: string | null; assignee_id: string | null; assignee_name: string | null;
    sbu_code: string | null; priority: string; status: string; due_date: string | null; estimated_hours: number | null; logged_hours: number;
  }[];
  worklogs: {
    id: string; task_id: string | null; employee_id: string; employee_name: string; work_date: string; start_time: string | null;
    end_time: string | null; duration_hours: number; work_type: string; billable: boolean; description: string;
    corrects_id: string | null; corrected: boolean; created_at: string;
  }[];
  articles: { id: string; article_no: string; title: string; status: string }[];
  hours: { total: number; billable: number };
}

export interface TicketSummary {
  open: number; unassigned: number; waiting: number; p1_open: number; mine: number;
  resolved_today: number; raised_today: number; breached: number; approaching: number;
  bySbu: { code: string; open: number }[];
}

export interface TicketMeta {
  statuses: string[]; pauseStatuses: string[]; closedStatuses: string[];
  ticketTypes: string[]; sources: string[]; categories: string[]; supportTypes: string[]; modes: string[];
  scopeTypes: string[]; impacts: string[]; urgencies: string[];
  priorities: { code: string; label: string }[];
  levels: string[]; resolutionCodes: string[]; closureCodes: string[]; workTypes: string[]; taskStatuses: string[];
}

export interface Entitlement {
  contacts: { id: string; full_name: string; designation: string | null; email: string | null; phone: string | null; is_primary: boolean }[];
  contracts: { id: string; contract_no: string; title: string | null; start_date: string; end_date: string; status: string;
    coverage: string | null; business_type: string | null; sbu_code: string | null; in_force: boolean }[];
  licences: { id: string; licence_no: string; product_name: string; edition: string | null; expiry_date: string | null; status: string;
    manufacturer_id: string | null; product_id: string | null; manufacturer_name: string | null }[];
  openTickets: { id: string; ticket_no: string; subject: string; status: string; priority: string }[];
}

export interface ContractRow {
  id: string; contract_no: string; title: string | null; customer_id: string; customer_name: string; customer_code: string;
  business_type_id: string | null; business_type_code: string | null; business_type_name: string | null;
  sbu_id: string | null; sbu_code: string | null; owner_id: string | null; owner_name: string | null;
  start_date: string; end_date: string; days_to_expiry: number; renewal_notice_days: number;
  annual_value?: number | null; currency: string; auto_renew: boolean; billing_frequency: string | null; payment_terms: string | null;
  customer_reference: string | null; coverage: string | null; services: string[]; products_covered: string[]; notes: string | null;
  stored_status: string; status: string; renewed_from_id: string | null; row_version: number;
  open_tickets: number; licence_count: number;
}
export interface ContractDetail extends ContractRow {
  licences: LicenceRow[];
  tickets: { id: string; ticket_no: string; subject: string; status: string; priority: string; created_at: string }[] | null;
  slaOverrides: { id: string; priority: string; response_hours: number; resolution_hours: number | null; coverage: string; effective_from: string }[];
  previous: { id: string; contract_no: string; start_date: string; end_date: string; status: string }[];
  renewedBy: { id: string; contract_no: string } | null;
}

export interface LicenceRow {
  id: string; licence_no: string; customer_id: string; customer_name: string; manufacturer_id: string | null; manufacturer_name: string | null;
  product_id: string | null; product_name: string; edition: string | null; product_version: string | null;
  licence_model: string; licence_type: string; quantity: number; stored_status: string; status: string;
  purchase_date: string | null; activation_date: string | null; start_date: string | null; expiry_date: string | null;
  renewal_date: string | null; days_to_expiry: number | null; contract_id: string | null; contract_no: string | null;
  purchase_order: string | null; invoice_reference: string | null; cost?: number | null; currency: string; licence_key: string | null;
  sbu_id: string | null; sbu_code: string | null; owner_id: string | null; owner_name: string | null; notes: string | null;
  renewed_from_id: string | null; row_version: number;
}

export interface VendorRow {
  id: string; name: string; country: string | null; category: string | null; website: string | null;
  support_portal: string | null; support_contact: string | null; support_email: string | null; support_phone: string | null;
  deal_reg_portal: string | null; notes: string | null; is_active: boolean;
  product_count: number; active_licences: number; open_tickets: number;
}

export interface KbRow {
  id: string; article_no: string; title: string; summary: string | null; category: string;
  sbu_id: string | null; sbu_code: string | null; manufacturer_id: string | null; manufacturer_name: string | null;
  product_id: string | null; product_name: string | null; tags: string[]; status: string; version_no: number;
  owner_id: string | null; owner_name: string | null; review_due: string | null; published_at: string | null;
  created_at: string; updated_at: string; row_version: number; review_overdue: boolean;
}
export interface KbDetail extends KbRow {
  body: string;
  published_by_name: string | null;
  created_by_name: string | null;
  versions: { id: string; version_no: number; title: string; saved_at: string; saved_by_name: string | null }[];
  tickets: { id: string; ticket_no: string; subject: string; status: string }[] | null;
}

export interface SlaMatrixRow {
  id: string; contract_id: string | null; contract_no: string | null; priority: string;
  response_hours: number; resolution_hours: number | null; coverage: string; effective_from: string; calendar_name: string | null;
}

export const PRIORITY_LABEL: Record<string, string> = { P1: 'Critical', P2: 'High', P3: 'Medium', P4: 'Low' };
