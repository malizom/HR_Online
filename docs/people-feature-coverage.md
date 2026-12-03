# PeopleOS coverage against Zoho People

Review baseline: HR_Online, commit 1e82aac. Benchmark: Zoho People editions, including the Enterprise feature comparison at https://www.zoho.com/people/pricing-comparison.html. Comparison date: 2 December 2026. This register expands the original product scope. Delivery commitments and release dates require separate agreement.

The [MVR Attorneys concept and walkthrough](peopleos-concept.md) shows the added workflows in practice. The demo includes approved billable and non-billable entries for one fictional client matter, a pending attendance correction and a pending overnight shift change.

| Area | Present in the baseline or this branch | Remaining work and an acceptance example |
|---|---|---|
| Employee records and onboarding | Firm-scoped profiles, document review, employee self-service and acknowledgements | Candidate portal, configurable journeys and e-signature provider with verified callbacks. A candidate completes paperwork before an employee account exists. |
| Absence | Leave policies, accruals, balances, holidays, approvals, delegation and matter cover | Verify compensatory time, exceptional working days, absence metrics and attendance-led accrual against a reconciled attendance ledger. |
| Attendance | This branch routes manual correction requests for approval | Capture clock events, apply approved corrections to a ledger, support kiosk and mobile entry, overtime policies and exceptions. Device, location and network restrictions require deployment settings and hardware testing. |
| Rostering | Reception calendar and work arrangements; this branch adds shift change requests | Create shift patterns, assign rotas, detect clashes, send reminders and apply approved changes to the published roster. |
| Time and billing | This branch records dated client/matter work in whole minutes with approval and monthly billable totals | Project/client master data, timers, weekly sheet locking, scheduled submissions, job planning, rate cards, billing exports and accounting reconciliation. |
| Reviews and goals | Review cycles, probation outcomes and goals | Objectives with measurable key results, weighted ratings, peer and multi-rater feedback, competency matrices and appraisal calibration. |
| Compensation and benefits | Employee files and payroll-change reports | Restricted salary packages, revision approvals and letters, effective-dated benefit plans, dependent enrolment, eligibility and payroll reconciliation. |
| Learning | Training requests, course credentials and CPD records | Course authoring, enrolments, live sessions, trainer roles, content delivery, quizzes, gradebooks, discussions and completion evidence. |
| Engagement | Announcements and individual HR requests | Anonymous pulse, engagement and recommendation surveys with minimum reporting groups and authorised aggregate results. |
| HR service desk | HR queries and confidential case handling | Categorised queues, agent assignment, working-hours SLA clocks, escalation and resolution reporting. Keep confidential cases separately permissioned. |
| Reporting | Staff and leave reports, payroll CSV and branch time summary | Saved filters, custom report builder, analytical dashboards, governed exports, scheduled delivery and module-level permissions. |
| Workflow administration | Versioned state transitions, approval routing, templates, notifications | Configurable forms, services, workflow builder, checklists, template merge, event subscriptions and isolated extension execution. |
| Integrations | Per-tenant Microsoft identity, storage, mail and portal APIs | Scoped developer credentials, documented external API, connector management, widgets, integration jobs and audit trails. Implement the agreed Sage leave sync and reconciliation once the target edition is confirmed. |
| Environments and channels | Repository-backed Codespace, demo tenant, Azure infrastructure and restore runbook | Tenant-admin sandbox and promotion, mobile clients, retention controls, storage quotas, transfer adapters and provider-specific backup verification. |
| AI assistance | No equivalent established in this review | Permission-aware HR questions and suggested actions with human confirmation of sensitive updates. |
| Suite add-ons | Expense requests and limited employee credentials | Recruiting, comprehensive expenses, native payroll, collaboration and password management are adjacent People Plus products. Record each integration or build decision separately from the People editions. |
