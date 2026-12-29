# Odoo as a design reference for increments 2–8

Source studied: `github.com/odoo/odoo` master at `4159e0a` (29 Dec 2026), Community edition, LGPLv3.
We take **patterns, not code**: Odoo is Python on its own ORM and the ERP is Node + Postgres, and
copying LGPL code into this repo would bring licence obligations we do not need. Helpdesk,
subscriptions and the accounting reports are Odoo Enterprise and are not in that repo.

Modules read: `account`, `sale`, `sale_margin`, `sale_project`, `project`, `hr_timesheet`,
`purchase`, `stock_account`, `analytic`.

## The patterns worth taking

### 1. Keep document state and payment state apart
Odoo's `account.move` has `state` (draft / posted / cancel) and a separate, **computed**
`payment_state` (not_paid / partial / in_payment / paid / reversed), derived from reconciliations.
Nobody types "Paid".

**Our schema mixes them.** `invoice_status` includes `PartPaid`, `Paid` and `Credited`, and
`receivable_status` repeats `PartiallyPaid` and `Paid`. Two stored copies of one fact will disagree.
Change before building increment 6: `invoice_status` = Draft, PendingApproval, Issued, Cancelled;
paid / part-paid / credited computed from `receipt_allocations` and `credit_notes`.

### 2. Posted documents are never edited; they are reversed
A posted Odoo invoice cannot be changed. A mistake becomes a credit note (`_reverse_moves`), and a
**lock date** stops anyone posting into a closed month (`_check_fiscal_lock_dates`). An optional
hash chain (`inalterable_hash`) makes tampering detectable.
For us: issued invoices immutable at the database level (as worklogs are now), credit notes for
corrections, and a month-close lock date that Sangeetha sets.

### 3. Number on issue, not on draft
Odoo gives an invoice its number when it is posted, so drafts that die leave no gaps.
UAE tax invoices need a continuous sequence. Our `customer_invoices.invoice_no` is NOT NULL at
draft. Make it nullable until issue and assign it in the issuing transaction.

### 4. Quantities drive what can be invoiced
Every Odoo order line tracks `qty_delivered`, `qty_invoiced` and the computed `qty_to_invoice`,
under an invoicing policy: **ordered** (bill on order) or **delivered** (bill what was delivered).
Over-invoicing becomes impossible rather than a matter of care.
Our `customer_invoice_lines.customer_po_line_id` already links back; add delivered and invoiced
quantities on `customer_po_lines`, and refuse an invoice line beyond what is invoiceable.

Policy by Greenware business type:

| Business type | Odoo policy | Invoiceable when |
| --- | --- | --- |
| Products, licences, renewals | delivered | delivery note / licence issued |
| Fixed-price services | milestones | milestone reached and signed off |
| T&M, dedicated L2/L3 engineers | timesheets | hours approved |
| AMC, SLA, managed services | ordered (scheduled) | schedule date (recurring billing is Enterprise in Odoo; ours is `invoice_schedule`) |

### 5. Milestones deliver a percentage of a line
In `sale_project` a milestone points at an order line with a `quantity_percentage`. Reaching it marks
that share delivered, which makes it invoiceable. Our `milestones.billing_pct` plus `invoice_schedule`
is the same idea. Tie it to sign-off (our §25 gate) instead of a checkbox.

### 6. Advances are deducted, not forgotten
Odoo's down payment is a percentage or fixed amount, invoiced first and **deducted as a negative line**
on later invoices. 30–50% advances are common in our deals; without this the customer gets billed
twice or someone deducts by hand.

### 7. Vendor bills are matched to what was received
`purchase_method` = `purchase` (bill up to the ordered quantity) or `receive` (bill up to the
received quantity). That is the three-way match. Our `supplier_invoices.match_status` is a
header-level label typed by a person. Add bill lines linked to `supplier_po_lines`, and compute the
match from goods receipts.

### 8. Payment terms can split
Odoo terms have several lines ("50% now, 50% at 30 days end of month") and an optional early-payment
discount. We store one `payment_terms_days`. Fine for most customers; add a terms table only if
split terms are real at Greenware.

### 9. Margin: booked versus actual
`sale_margin` freezes a cost on each order line (booked margin). `sale_project` shows project
profitability from actual revenue and actual costs (timesheets × cost rate, vendor bills, expenses),
all tagged to the project's analytic account.
We have booked cost on `customer_pos`. Show booked against actual on every project, with every
cost row carrying `project_id`. This is where the deferred **engineer day rate** stops being optional:
without it, timesheet cost is zero and every services project looks perfect.

### 10. Projects
Tasks carry allocated hours; timesheets roll up to effective and remaining hours. A periodic
project update records On track / At risk / Off track with a note. Workora has the same health idea.

## What not to take

**The general ledger.** Odoo is a full double-entry accounting system. Greenware already keeps its
books in QuickBooks. Building a second ledger means two sets of books that never agree. The ERP should
be the operational sub-ledger (invoices, receipts, bills, payments, margin) and post summaries to
QuickBooks. **Open decision** for Siva and Sangeetha.

**Inventory valuation** (`stock_account`): drop-ship was decided, so no stock layers.

## Changes this implies to the existing schema

1. Split `invoice_status` from payment status (pattern 1).
2. `customer_invoices.invoice_no` nullable until issue (pattern 3).
3. `customer_po_lines`: invoicing policy, delivered and invoiced quantities (pattern 4).
4. Down-payment lines and their deduction (pattern 6).
5. `supplier_invoice_lines` linked to `supplier_po_lines`; computed match (pattern 7).
6. A lock date per company (pattern 2).
