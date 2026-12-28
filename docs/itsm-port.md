# Service desk — the Workora port

Workora (the team's ITSM app at 122.165.62.183:8082) was rebuilt inside the ERP rather than cloned.
No Workora source was available; the spec was taken from its compiled front-end bundle. The ERP stays
the master for customers, contacts, SBUs, employees and products. Workora's behaviour (statuses, codes,
SLA pause rules, renewal-keeps-history) was kept; its storage model was not.

## Why not clone it

Workora stores each collection as one JSON document. Every user downloads every collection at sign-in
(`/api/data/bootstrap`) and saves by replacing a whole collection (`PUT /api/data/:collection`). That
means no per-record access control, no field masking, and a last-writer-wins risk on busy queues.
In the ERP every ticket, contract and licence is a row, scoped by RBAC and audited.

## What maps where

| Workora | ERP |
| --- | --- |
| Tickets (13 statuses, types, categories, impact/urgency, L1–L3, scope) | `gw.tickets` + comments, status history, tasks, worklogs, engineers, watchers, links |
| SLA Management | `gw.sla_priority_matrix` (standard rows + per-contract overrides), Dubai calendar |
| AMC Contracts | `gw.contracts` (extended), renewals keep the old row as Renewed |
| Licenses | `gw.licences`, renewal makes a new row, old kept as Renewed |
| Vendors & Products | `gw.manufacturers` / `gw.products` (extended with support details) |
| Knowledge Base | `gw.kb_articles` + frozen versions + ticket links |
| Expiry Reminders | `GET /service/expiring` (90/60/30/15/7/0 steps) — no emails yet |
| Departments: Infrastructure, Network / Backup / PAM | SBU1 / SBU2 / SBU3. SBU4 (Cybersecurity) has no Workora department |

## Rules worth knowing

- Priority is derived from impact + urgency unless someone sets it.
- Response clock: reported → first public reply, or the ticket moving to In Progress / Escalated / Resolved. Never paused.
- Resolution clock: reported → resolved, minus time in On Hold, Pending Customer, Pending Vendor, Pending Internal Team.
- 8x5 counts Dubai working hours; 24x7 counts clock hours. Targets are copied onto the ticket when raised, so a later matrix change never rewrites history.
- A contract gives SLA only while it covers today. After an early renewal the old contract keeps covering until its end date; the new one is Upcoming until it starts.
- Pending Vendor needs a vendor case number. Resolved needs the fix and a resolution code. Closed needs a closure code. A closed ticket only reopens. Cancel needs `tickets.approve` and a reason.
- Worklogs, comments and status history are append-only (the `gw_app` role has no UPDATE on them). A wrong time entry is reversed with an equal negative entry.
- Editing a published KB article sends it back to In Review; readers keep the last published version until a head publishes again.
- Engineers find customers through `/service/customers`, which returns identifying fields only, because their customer-master scope is "own".

## RBAC

Four modules: `tickets`, `contracts`, `licences`, `knowledge` (see `api/src/db/rbac-matrix.ts`).
Contract value is masked behind `sell_price`, licence cost behind `supplier_cost`. Migration 005 inserts
the permission rows so production gets them without re-running the seed.

## Not built in this batch

Email rules and templates, notifications, Template Studio (form builder), customer portal,
Project Export Studio, Workora's document store and backup/recycle-bin admin.

## Open decisions

1. **Resolution targets.** The ERP matrix ships with response targets only (P1 4h, P2 8h 24x7; P3 48h, P4 72h 8x5).
   Workora used Critical 30m/4h, High 1h/8h, Medium 4h/24h, Low 8h/48h. Set the real numbers in SLA targets.
2. **Pending Internal Team pauses the clock** (Workora behaviour). Arguably it should not: the customer is still waiting on us.
3. **Licence keys** are visible to anyone who can open licences. Mask them if that is too wide.
4. **Migrating Workora data** needs an export of `/api/data/bootstrap` from an admin session; an importer can then map it.
