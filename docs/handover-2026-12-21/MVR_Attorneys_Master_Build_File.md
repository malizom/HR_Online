# MVR Attorneys — HR & Leave System
## Consolidated build handover

**Prepared:** 21 December 2026 (Africa/Johannesburg)  
**Purpose:** Give the next developer or delivery team the requirements, source code, implementation status and build instructions needed to continue this project.  
**Portal:** https://firm-people-hr-leave.malizo-magangane.chatgpt.site  
**Status:** A published onboarding-and-leave baseline, plus unpublished backend drafts for the broader staff lifecycle.

## 1. Start here

The ZIP accompanying this document is the complete development handover. It contains the exact committed source used for the published baseline, the additional draft source that exists locally, the dependency lockfile, database migration, existing automated tests, API documentation, acceptance criteria and a prioritised backlog.

Begin with `source/`. It represents commit `a72c4bbd967ecb7d5c4bda7efe596e0a091968aa`, the commit recorded during the successful first publication. Review `drafts/post-onboarding/` separately before copying those files into the application. The drafts are not part of the current user interface or published version.

This is a source and specification handover, not a backup of employee information. It excludes live database records, uploaded documents, access tokens, local test databases, dependency folders, temporary preview tools and generated deployment archives. Hosted access and storage remain associated with the existing Site account.

## 2. User requirements and decisions already made

The firm is **MVR Attorneys**. The user journey must begin with **staff onboarding**. Every staff level must submit:

1. A full personal CV.
2. A clear copy of their ID.
3. Proof of banking details.
4. Clear copies of all qualifications, including admission documentation where applicable.
5. LPC registration for already admitted attorneys.

Authorised users must be able to see who is currently on leave and who has leave coming up. Some users need availability viewing without access to private HR documents or leave reasons.

The user subsequently requested the full post-onboarding scope described in section 6. That request approved the feature scope; it did not provide leave-policy values, specific managers, staff lists, payroll integration details or notification recipients. Those items remain configuration and discovery work.

Implementation choices already made:

- The application is branded for MVR Attorneys, using a restrained green/sage and white interface.
- The existing Site was published privately with ChatGPT sign-in.
- Application roles are `admin`, `staff`, `approver` and `viewer`.
- The initial HR administrator is pinned to the existing Site owner's email in server code. That email is an initial bootstrap allowlist, not a password.
- A staff profile is invited by sign-in email and then bound to the stable authenticated user ID.
- HR administration and Site sharing are separate: adding a staff profile does not itself grant access to the hosted Site.
- PDF, JPG and PNG uploads are supported, with a 10 MB limit per file.
- Records use Cloudflare D1. Uploaded files use private R2 storage and authorised download routes.
- Onboarding completion is required before requesting leave.
- Leave approval must be performed by a different authorised person; self-approval is rejected.

## 3. What is complete, drafted and still to build

| Area | Evidence/status | What remains |
|---|---|---|
| Branding and responsive portal shell | Published baseline | Further refinement as modules are added |
| Staff profiles and basic employment details | Published baseline | Current-profile editing, richer records and employment history integration |
| Onboarding checklist and conditional LPC requirement | Published baseline | Firm-specific document policies, if required |
| Private document uploads/downloads and HR verification | Published baseline | Lifecycle, retention and operational document controls |
| Onboarding submission and HR completion | Published baseline | Optional onboarding assignments and reminders |
| Leave request, approve, decline and cancel | Published baseline | Policy calculations, delegated routing, balances and handover linkage |
| Month calendar, current leave and upcoming leave | Published baseline | Optional department or team filters |
| Role-restricted staff directory and document review | Published baseline | Manage existing roles, deactivate staff and scoped manager access |
| Post-onboarding module definitions | Local draft: `lib/modules.ts` | Review and integrate forms and navigation |
| Post-onboarding record and attachment API | Local draft: `app/api/workspace/route.ts` | Dedicated tests, fixes, UI integration and release |
| Leave balance/accrual engine | Planned; no implementation file found | Entire policy model, calculation logic, UI and tests |
| Post-onboarding screens | Planned; no implementation file found | Workspace panel, tables, forms, detail view and reminders |
| Payroll exports/integrations and email notifications | Planned | Export functions, integration selection, recipients and delivery |

The Site metadata checked during compilation reports **version 1**, active, with the original live URL. The local backend drafts have not been published. No claim of a completed HR suite should be inferred from their presence in the ZIP.

## 4. Current staff journey

### 4.1 Access and onboarding

1. HR creates a staff profile with the correct sign-in email and application role.
2. The Site owner separately grants the person access to the private Site.
3. Staff sign in. The application claims their unbound profile using that email, then uses their stable sign-in ID for subsequent access.
4. Staff provide full name, phone, job title, department, employment start date and admitted-attorney status.
5. Staff upload their required documents. LPC registration is included when admitted-attorney status is selected.
6. Staff submit their completed onboarding file for review.
7. HR verifies the current upload in each required document category, then completes onboarding.
8. The completed staff member can request leave.

Only the newest upload in a category counts toward completion. A replacement upload or rejection returns onboarding to Draft. Saving profile details also currently returns the profile to Draft. A future profile-management screen should distinguish routine contact changes from changes requiring full re-review.

### 4.2 Leave and team visibility

- Leave types: Annual, Sick, Family responsibility, Unpaid and Other.
- Staff choose inclusive start/end dates and may add a private approver note.
- An incomplete onboarding profile cannot submit a request.
- Pending and approved requests cannot overlap for the same person.
- HR administrators and leave approvers can decide pending requests, except their own.
- Staff can cancel their own pending or approved requests.
- Only approved leave appears in the team calendar and availability view.
- Calendar entries expose name and dates, not leave type, medical information or private reasons.

The current system records date ranges and decisions. It does not deduct working days from balances or calculate entitlements, accruals, public holidays or carry-over.

## 5. Roles and access

| Capability | Staff | Leave approver | HR administrator | Calendar viewer |
|---|---|---|---|---|
| Own onboarding, files and leave | Yes | Yes | Yes | No |
| Approved team leave names and dates | Yes | Yes | Yes | Yes |
| Other staff's private HR documents | No | No | Yes | No |
| Add staff profiles and verify onboarding | No | No | Yes | No |
| Review other staff's leave requests and notes | No | Yes, currently firm-wide | Yes | No |
| Self-approve leave | No | No | No | No |

The broader design needs team/reporting-line scope for managers. That scope is not implemented: the current `approver` role can review all staff leave. The lifecycle draft does not grant approvers general access to others' performance, personnel or matter records.

Confidential HR cases have a narrower draft rule: access is limited to the HR creator and an explicitly assigned HR handler. The staff subject of the case and unrelated HR users do not automatically receive access. This rule requires dedicated regression tests before release.

## 6. Agreed post-onboarding build scope

### Staff profiles, emergency contacts and employment history

Maintain contact information, emergency contacts, job title, department, reporting manager, promotions, transfers and contract changes. Record effective dates and preserve historical entries. Separate an account's access status from employment status and onboarding status. Add administrative role changes, deactivation and reactivation with audit records.

**Draft present:** personal/emergency contacts and employment-change records.  
**Still needed:** screens, current-profile synchronisation, scoped reporting lines and account lifecycle controls.

### Leave balances, entitlements and approval routing

Configure opening balances, accrual rates, carry-over, manual adjustments, cycle dates, work schedules, holiday exclusions and designated approvers. Present accrued, taken, reserved/pending and available amounts. Prevent concurrent requests from reserving more than the available balance. Approval and cancellation must update the balance consistently without duplicate deductions.

A proposed model is: opening balance + permitted carry-over + accrued leave + adjustments − approved charge − pending reservation = available balance. This is a design proposal, not an implemented formula or a statement of employment law. The firm must confirm calculation rules, rounding, applicable leave types, half-days, cycle boundaries and whether pending leave reserves a balance.

**Draft present:** no leave balance source found.  
**Still needed:** configuration, calculation and storage model; UI; effective-date semantics; concurrency tests; routing/delegation and adjustment audit.

### Attendance and working arrangements

Record office attendance, court duty, remote-working requests and overtime, including date, hours and status. Require appropriate independent approval for overtime and working-arrangement requests. Provide payroll-ready summaries once export rules are agreed.

**Draft present:** record types, hour validation and status transitions.  
**Still needed:** UI, reporting, reviewer scope and the requested approval flow across managers.

### Professional credentials and renewals

Track LPC registration, applicable practising certificates, qualifications and other credentials with reference numbers, supporting files, issue dates, expiry/renewal dates and verification status. Show approaching and overdue renewals to authorised people.

**Draft present:** credential records with issue and due dates.  
**Still needed:** UI, reminders, evidence review and renewal history presentation. External email/SMS delivery is not implemented.

### Contracts, confidentiality agreements and policies

Assign versioned employment contracts, amendments, confidentiality agreements and firm policies. Store attachments and acknowledgement timestamps. Distinguish acknowledgement of receipt from legally binding electronic signature; an e-signature service has not been chosen.

**Draft present:** assigned document records and acknowledgement transition requiring an attachment.  
**Still needed:** UI, version/reissue behaviour, acknowledgement reporting and any separately requested signing integration.

### Probation, performance and development

Schedule probation reviews, performance reviews and goal check-ins. Record agreed goals, reviewer, feedback, development plans, due dates and completion status. Define who can see draft feedback and how staff acknowledgement or comments will work.

**Draft present:** review records, goals, feedback and status fields.  
**Still needed:** UI, manager-specific permissions and review/acknowledgement process.

### Training

Record induction, internal training, external courses and professional development with provider, dates, learning hours and evidence. Support request, approval, completion and reporting.

**Draft present:** training records and transitions.  
**Still needed:** screens, proof-of-completion rules, reminders and reporting.

### Equipment and account access

Track laptops, phones, access cards, software accounts and other allocated items. Include references, allocation dates, review/return dates and return status. Link outstanding items to offboarding.

**Draft present:** allocation/return records.  
**Still needed:** UI, assignment acknowledgement, links to offboarding and any integrations for actual account provisioning or revocation.

### Expenses and payroll inputs

Submit expenses in ZAR with dated receipts; require independent approval before marking payment recorded. Maintain separate HR payroll inputs for overtime, allowances, deductions, salary changes and unpaid-leave adjustments. Export reviewed inputs for the payroll team once the target format is agreed.

**Draft present:** expense and payroll-input records and status fields.  
**Still needed:** UI, monetary validation hardening, exports, payroll mapping and independent-review rules. Marking a record Paid or Exported does not make a payment or transmit payroll data.

### Confidential HR cases

Maintain restricted grievances, disciplinary matters and HR support records. Assign an authorised HR handler, next review date, notes and evidence. Record actions without disclosing cases through general dashboards, searches or notifications.

**Draft present:** narrowly scoped case access and audit history.  
**Still needed:** UI, permissions tests, appropriate retention settings and internal case procedure.

### Staff requests, announcements and reminders

Allow requests for employment letters, HR assistance or record corrections. Publish internal announcements and track outstanding requests. Introduce a dashboard for tasks due soon, overdue credentials, scheduled reviews, pending acknowledgements and unanswered requests.

**Draft present:** requests and announcements; due-date fields on several modules.  
**Still needed:** UI, notification centre, dashboard aggregation and any authorised email/integration channel. No scheduled background reminders have been created.

### Matter coverage during leave

A staff member nominates a covering colleague, records the internal matter reference, coverage dates, deadlines/court dates and handover instructions. The covering colleague accepts responsibility. Access is limited to participants and HR. The shared leave calendar continues to show availability only.

**Draft present:** handover records, non-self cover validation and acceptance/completion transitions.  
**Still needed:** UI, linkage to a specific leave request, deadline reminders, and a firm decision on whether accepted handover is required before leave approval.

### Offboarding

Record notice received, last working day, matter handover, equipment returns, account/access closure and exit interview status. Require the checklist to be complete before closing the offboarding record.

**Draft present:** checklist fields and completion guard.  
**Still needed:** UI, linkage to assets and handovers, actual account deactivation, final leave/payroll handling and internal retention procedures. A completed checklist does not automatically revoke access in this or another system.

## 7. Technical architecture

| Layer | Existing implementation |
|---|---|
| Front end | React 19, TypeScript, Vinext app-router structure; `app/page.tsx` contains the current portal |
| Styling | Custom CSS, sage/green and white palette; Google Fonts for DM Sans/Manrope with fallbacks |
| API | Worker-hosted request handlers: `/api/hr`; draft `/api/workspace` |
| Runtime/build | Node >=22.13, Vite 8, Vinext beta, Cloudflare Workers |
| Database | Cloudflare D1, Drizzle schema/migration |
| Files | R2 binding `BUCKET`, accessed only server-side |
| Authentication | Sites-owned ChatGPT authentication, server helper `app/chatgpt-auth.ts` |
| Authorisation | Application membership, stable person IDs, role and ownership checks |
| Hosting | Existing private/custom-audience ChatGPT Site |
| Tests | Node test runner, in-memory SQLite D1 adapter and mocked identity/R2 |

The dependency versions are pinned by the included `package-lock.json`. Use the lockfile rather than replacing versions from memory. The build's static route classifier labels `/` as unknown; this was an informational build message, not a build failure.

### Data model

The current database uses one `records` table with `id`, `kind`, `owner` and JSON `data` columns. Baseline kinds are `person`, `document` and `leave`. The draft introduces `workspace` and `workspace-file`.

For internal person records, `owner` holds the invited email. Once claimed, `data.userId` stores the stable authenticated identity. For document, leave and workspace records, `owner` holds the stable person record ID. Person objects returned to the client expose `owner` as the person ID and omit `userId`. This distinction is essential when extending permissions or migrating the schema.

The baseline migration is `drizzle/0000_sharp_crusher_hogan.sql`. Applied migrations must be preserved; add migrations for future schema changes rather than rewriting this file. A more explicit relational model and indexes may become appropriate as reporting and balance calculations grow.

### Important source files

- `app/page.tsx`: current onboarding, leave, directory and document-review UI.
- `app/team-calendar.tsx`: month navigation and approved-leave display.
- `app/api/hr/route.ts`: baseline identity binding, file permissions, onboarding and leave operations.
- `app/chatgpt-auth.ts`: server-only hosted identity/sign-in helpers.
- `app/globals.css`, `app/layout.tsx`, `public/favicon.svg`: visual identity and layout.
- `db/schema.ts`, `drizzle/`: D1 schema and migration history.
- `scripts/test-hr.mjs`: existing behavioural tests.
- `.openai/hosting.json`: existing Site ID and `DB`/`BUCKET` declarations.
- `worker/index.ts`, `vite.config.ts`, `scripts/`: runtime and build support.
- `drafts/post-onboarding/lib/modules.ts`: draft fields and workflows for 15 lifecycle modules.
- `drafts/post-onboarding/app/api/workspace/route.ts`: draft lifecycle endpoint and file permissions.

## 8. Validation and limits

On 21 December 2026, the current local tree, including the two draft files, passed TypeScript checking and a production build. The five existing baseline integration tests also passed.

These tests cover owner-only initialisation, stable identity binding, same-origin writes, required documents and conditional LPC registration, current-document review, file privacy, viewer restrictions, date validation, self-approval rejection, overlapping leave, cancellation and concurrent update handling.

The tests do **not** cover the new lifecycle API or leave balances. A successful build proves compilation, not that unfinished business workflows are ready for production. The first release was visually checked during its original publication; this handover did not repeat a signed-in production browser test or export live staff data.

The original published-source commit and the current local source are separated in the package so a developer can reproduce the baseline while reviewing the drafts independently.

## 9. Recommended implementation sequence

1. Reproduce the baseline build and existing tests from the supplied source.
2. Confirm the leave policy and designated approver/reporting-line model.
3. Implement leave accounts, calculation rules and working-day charging, with balance and concurrency tests.
4. Review/harden the lifecycle API draft, then add role-aware navigation, forms, lists and details.
5. Integrate personal contacts, employment history, credentials, policies, requests and in-app reminders.
6. Add manager-scoped performance, training and attendance workflows.
7. Integrate assets, expenses and payroll-input export, preserving independent approval and audit history.
8. Link matter handovers to leave and offboarding; add account deactivation and record retention processes.
9. Complete staff/HR/approver/viewer acceptance testing on a private test environment, then publish the reviewed version.

The detailed backlog and test checklist in `docs/` define completion criteria for each stage. The order is a delivery recommendation, not a reduction of the user's requested scope.

## 10. Decisions needed from MVR before operational rollout

- Staff list, application roles, departments, reporting lines and authorised HR case handlers.
- Leave cycle, entitlement rules, accrual timing, carry-over, expiry, opening balances and adjustments.
- Work schedules, holiday calendar, half-day rules, negative-balance policy and medical-evidence process.
- Approval routing, absence cover/delegation and the handover-before-leave rule.
- Probation/review schedules, competency criteria and manager visibility.
- Credential types, renewal requirements and reminder intervals.
- Contract/policy versions and whether acknowledgement or a separate signing process is required.
- Expense approval rules, payroll software/export format and payroll review responsibilities.
- Asset register and staff offboarding procedure, including who actually closes accounts.
- Retention, access review, backup/recovery and document replacement/deletion policies.
- Which reminders remain in-app and which, if any, should send external messages.

No legal entitlement values have been invented. No payroll service, email provider or electronic-signature service has been integrated.

## 11. Handover boundaries

The source package contains implementation material, not secrets or an independently hosted environment. A new developer needs authorised access to the existing hosting account to update the existing Site. A move to a different host requires a supported authentication boundary, database/storage provisioning and deployment configuration; the received identity headers must not be trusted on a directly exposed origin.

Use `docs/BUILD_AND_DEPLOY.md` for reproduction, `docs/API_REFERENCE.md` for the handlers and `docs/ACCEPTANCE_TESTS.md` for release checks. Start by preserving the known baseline and completing the explicitly marked drafts.


---

# Appendix A — Build and deployment

# Build and deployment guide

These commands refer to the `source/` directory in the ZIP. Its files reproduce the committed first release. Dependencies and hosted resources are not bundled.

## Prerequisites

- Node.js >=22.13.0 and npm; the existing tests use `node:sqlite`.
- Network access to install the exact dependencies in `package-lock.json`.
- For hosted publication, authorised access to the existing ChatGPT Site and the installed Sites workflow.

A clean checkout defaults to the portable execution profile. The starter README contains additional details; this guide supplies the MVR-specific context missing from that generic README.

## Install, check and build

```sh
cd source
npm run install:ci
node node_modules/typescript/bin/tsc --noEmit
node --test scripts/test-hr.mjs
npm run build
```

The existing test suite uses isolated in-memory SQLite and mocked identity/file storage. It does not contact the live Site or modify employee data.

If the npm cache is unwritable, set `npm_config_cache` to a writable development folder for installation. Do not change the lockfile or run simultaneous installers to work around an interrupted install.

## Create a local database

After the build produces `dist/server/wrangler.json`, apply the supplied migration to a fresh local database:

```sh
node --import ./scripts/sites-env.mjs ./node_modules/wrangler/bin/wrangler.js d1 execute DB --local --config dist/server/wrangler.json --persist-to .wrangler/state --file drizzle/0000_sharp_crusher_hogan.sql
```

Apply each migration only once to its intended database. Local `.wrangler/state` and hosted D1 are separate. Do not edit the migration already applied to the published Site.

## Preview and authentication

```sh
npm run dev
```

The portable development server normally starts at localhost port 5173 and supports the starter's loopback-only mock sign-in. The starter mock identity is `local_seedy`, email `seedy@sites.test`; the MVR application will reject that identity until it has a matching local staff membership. The application does not automatically treat an arbitrary development login as HR.

For an isolated local test database, seed a synthetic membership using `tools/local-preview-person.sql` in this package, after applying the schema:

```sh
node --import ./scripts/sites-env.mjs ./node_modules/wrangler/bin/wrangler.js d1 execute DB --local --config dist/server/wrangler.json --persist-to .wrangler/state --file ../tools/local-preview-person.sql
```

Use the local sign-in route `/signin-with-chatgpt?return_to=/`. The fixture is for local preview only; it is not a migration or a production staff account. Production authentication remains owned by Sites.

Alternatively:

```sh
npm run start
```

This serves the built Worker locally, generally at `http://127.0.0.1:8787`. It does not simulate hosted sign-in. A page may render while protected API requests reject an unauthenticated browser; that is expected. Use the included API tests or a configured local development identity for functional testing.

On the original Mac, two preview issues were resolved by selecting a writable `XDG_CONFIG_HOME` and enabling `CHOKIDAR_USEPOLLING=1`. Apply these only if the same permission/file-watcher issue occurs; no machine-specific runtime folder is included in the package.

## Review and integrate the draft extension

The published source deliberately excludes the two unfinished files. To inspect the extension, copy these paths from `drafts/post-onboarding/` into a separate development copy of `source/`:

- `lib/modules.ts`
- `app/api/workspace/route.ts`

They add a compiling draft backend route and metadata, but no visible module screens. Fix the issues in `KNOWN_GAPS.md`, add draft-specific tests and UI, then build again. Never equate the draft compiling with a completed business workflow.

The planned `app/workspace-panel.tsx`, `app/workspace.css` and `lib/leave-policy.ts` are not present. Their names were proposed during planning; do not search for them as finished deliverables.

## Existing Site identity

The baseline `.openai/hosting.json` contains:

```json
{
  "d1": "DB",
  "r2": "BUCKET",
  "project_id": "appgprj_6ae9d4d33dc081918a46b2f8a32bb21f"
}
```

This is an existing Site, not a request to create a replacement. Preserve its identity when updating it. Obtain fresh repository credentials through the authorised Sites tools; credentials are not in this handover. Use the current installed Sites skill and hosting capabilities for source synchronisation, archive creation and publication. Preserve the audience unless the owner explicitly changes it.

Original successful publication evidence:

- Source commit: `a72c4bbd967ecb7d5c4bda7efe596e0a091968aa`.
- Saved version: `appgprj_6ae9d4d33dc081918a46b2f8a32bb21f~appgver_e157ab12351c8191b04645c2f1621224`.
- Deployment: `appgdep_6ae9d947489081918b07b218eafc9094`.
- Live URL: https://firm-people-hr-leave.malizo-magangane.chatgpt.site.

These are references, not credentials. The handover preparation made no new publication or Site-access change.

For a new independent environment, provision a separate Site rather than pointing a new deployment at this identity. Cloudflare bindings, authenticated identity and data migration require explicit setup. Existing production D1 rows and R2 objects were not exported.


---

# Appendix B — API contracts

# API reference

All protected actions require the authenticated Sites identity and application membership. POST requires the request's Origin to match the portal origin. Responses are not cached. The IDs below are opaque values returned by the server, not names or email addresses.

## Published baseline: `/api/hr`

### GET

Returns `{me, people, documents, leave, calendar, today}`.

- `me`: current membership without `userId`; `id`/`owner` are the stable person-record ID.
- `people`: all staff only for HR; empty for other roles.
- `documents`: newest upload per category, limited to self/HR; storage keys omitted.
- `leave`: own requests for staff; all requests for HR and approvers.
- `calendar`: approved leave as `{id, name, start, end}`, available to calendar viewers.
- `today`: date in Africa/Johannesburg.

`GET /api/hr?file=<document-id>` downloads an attachment only for its owner or HR.

### POST JSON

| action | Payload fields beyond action | Behaviour |
|---|---|---|
| `profile` | name, phone, title, department, start, admitted | Save own details; status becomes Draft |
| `add` | name, email, role | HR creates invited profile; role staff/admin/approver/viewer |
| `submit` | none | Submit own profile for review; required current documents must exist |
| `onboard` | id | HR completes a profile in review, with required current files verified |
| `document` | id, status | HR sets Verified or Rejected on the current upload |
| `leave` | type, start, end, note | Create own Pending request after completed onboarding |
| `decision` | id, status | Approve/Decline another person's pending request, or cancel own pending/approved request |

Dates use `YYYY-MM-DD`. Leave ranges are inclusive. Dates must be real and ordered. This endpoint has no balance-account or leave-settings actions.

Multipart POST fields `file` and `category` upload a document. Categories are `CV`, `ID`, `Banking`, `Qualifications`, `LPC`. Accepted MIME types: application/pdf, image/jpeg, image/png; nonempty, maximum 10 MB. Each upload creates a new document record and resets onboarding to Draft. Historic files remain stored, although only the newest per category counts toward completion.

Successful mutations return `{ok:true}`. Error bodies use `{error:message}`. Current baseline handlers use 403 for GET authentication/access errors and 400 for most mutation failures, with same-origin rejection returning 403. Do not rely on 400 versus 403 alone to infer authorisation; use the role model and returned error.

## Unpublished draft: `/api/workspace`

Requires a claimed membership, rejects calendar viewers and profiles with `active:false`. It does not currently enforce onboarding status Complete. The baseline has no account-deactivation action, so the draft's active check is not a complete account lifecycle.

### GET

Returns `{items, directory, me, creatableModules, today}`.

- `items`: records filtered using module-specific access rules.
- `directory`: active staff IDs, names and roles for selection; no authentication IDs.
- `me`: `{id,role}`.
- `creatableModules`: permitted module IDs for the current role.
- Each item includes `id, module, owner, title, values, status, revision, createdAt, updatedAt, createdBy, attachments, history, canEdit, canAttach, allowedStatuses`.
- `attachments`: list of `{id,name}`.
- `history`: list of `{at,by,action}`; actor identifiers are person IDs.

Use permission hints to show UI controls, while retaining server checks as the authority.

`GET /api/workspace?file=<file-id>` checks access to the parent record before downloading the file.

### POST JSON — save

```json
{
  "action": "save",
  "module": "credentials",
  "owner": "<person-id>",
  "values": {
    "title": "LPC registration renewal",
    "credential": "LPC registration",
    "reference": "<registration-reference>",
    "issued": "2026-01-01",
    "due": "2026-12-31",
    "notes": "<optional-notes>"
  }
}
```

Only fields defined in `lib/modules.ts` are accepted. For editing include `id` and the current numeric `revision`. Module and owner cannot be changed during editing. HR may create records for a selected staff member; staff may create only their own records in permitted modules. The initial status is the module's first defined status. Saves currently return `{ok:true}`; refresh GET to retrieve the new record/revision.

### POST JSON — status transition

```json
{"action":"transition","id":"<record-id>","revision":1,"status":"Verified"}
```

The status must be in the current user's server-computed allowed statuses. Stale revisions are rejected. Expense approval requires an attachment; policy acknowledgement requires an attachment; offboarding completion requires its checklist; covering colleagues accept handovers. These draft behaviours need dedicated tests.

### Multipart attachments

POST `file` and `itemId`. The current user must be allowed to edit the record. PDF/JPG/PNG up to 10 MB are accepted. The attachment is stored in R2 and described by a `workspace-file` record. The parent record revision and history change.

## Draft data structure

`workspace` record: `owner` is the subject staff ID. JSON data contains module, title, module-specific values, status, revision, creator, timestamps, attachment references and history. `workspace-file` data contains itemId, private storage key, original filename and MIME type.

The exact field names, types, options and statuses for all 15 modules are included in `MODULE_CATALOG.md`, `module-definitions.json`, and the original draft TypeScript. No live values or employee files are included.


---

# Appendix C — Exact draft module fields

# Post-onboarding module catalogue

These are exact field definitions from the unpublished backend draft. They are not integrated screens. All 15 modules still require dedicated validation and user-interface work.

## Personal & emergency contacts (`contacts`)

Keep your contact details and emergency contact current. Visible to you and HR.

Creation: staff may create own records; HR may create for staff. Statuses defined: Current → Archived. These are available status names, not a promise that every transition is valid.

| Field | Label | Type | Required | Options |
|---|---|---|---|---|
| `title` | Record title | text | Yes |  |
| `phone` | Your contact number | text | Yes |  |
| `address` | Residential address | text | No |  |
| `emergencyName` | Emergency contact name | text | Yes |  |
| `relationship` | Relationship | text | Yes |  |
| `emergencyPhone` | Emergency contact number | text | Yes |  |
| `notes` | Notes | textarea | No |  |

## Employment history (`employment`)

Record promotions, transfers and changes to employment terms.

Creation: HR only. Statuses defined: Recorded → Archived. These are available status names, not a promise that every transition is valid.

| Field | Label | Type | Required | Options |
|---|---|---|---|---|
| `title` | Record title | text | Yes |  |
| `change` | Change type | select | Yes | Appointment, Promotion, Transfer, Contract amendment, Reporting line |
| `effective` | Effective date | date | Yes |  |
| `jobTitle` | Job title | text | Yes |  |
| `department` | Department | text | No |  |
| `manager` | Reporting manager | person | No |  |
| `notes` | Notes | textarea | No |  |

## Attendance & working arrangements (`attendance`)

Record attendance and request remote work or overtime.

Creation: staff may create own records; HR may create for staff. Statuses defined: Pending → Approved → Declined → Cancelled. These are available status names, not a promise that every transition is valid.

| Field | Label | Type | Required | Options |
|---|---|---|---|---|
| `title` | Record title | text | Yes |  |
| `arrangement` | Arrangement | select | Yes | Office attendance, Remote work, Court duty, Overtime |
| `date` | Date | date | Yes |  |
| `hours` | Hours | number | Yes |  |
| `notes` | Notes | textarea | No |  |

## Professional credentials (`credentials`)

Track registrations, certificates and renewal dates. Due dates appear in your workspace.

Creation: staff may create own records; HR may create for staff. Statuses defined: Submitted → Verified → Needs update → Archived. These are available status names, not a promise that every transition is valid.

| Field | Label | Type | Required | Options |
|---|---|---|---|---|
| `title` | Record title | text | Yes |  |
| `credential` | Credential | select | Yes | LPC registration, Practising certificate, Qualification, Other |
| `reference` | Registration / certificate reference | text | No |  |
| `issued` | Issue date | date | No |  |
| `due` | Renewal / expiry date | date | Yes |  |
| `notes` | Notes | textarea | No |  |

## Contracts & policies (`policies`)

Assign contracts, amendments and policy documents for staff acknowledgement.

Creation: HR only. Statuses defined: Issued → Acknowledged → Archived. These are available status names, not a promise that every transition is valid.

| Field | Label | Type | Required | Options |
|---|---|---|---|---|
| `title` | Record title | text | Yes |  |
| `category` | Document type | select | Yes | Employment contract, Contract amendment, Confidentiality agreement, Firm policy |
| `version` | Version | text | Yes |  |
| `due` | Acknowledgement due | date | Yes |  |
| `notes` | Notes | textarea | No |  |

## Probation & performance (`performance`)

Schedule reviews, record agreed goals and support development.

Creation: HR only. Statuses defined: Scheduled → In progress → Completed → Archived. These are available status names, not a promise that every transition is valid.

| Field | Label | Type | Required | Options |
|---|---|---|---|---|
| `title` | Record title | text | Yes |  |
| `reviewType` | Review type | select | Yes | Probation, Performance review, Development plan, Goal check-in |
| `due` | Review date | date | Yes |  |
| `manager` | Review manager | person | No |  |
| `goals` | Agreed goals | textarea | Yes |  |
| `feedback` | Review feedback | textarea | No |  |
| `notes` | Notes | textarea | No |  |

## Training & development (`training`)

Request courses and maintain induction and professional development records.

Creation: staff may create own records; HR may create for staff. Statuses defined: Requested → Approved → Declined → Completed → Cancelled. These are available status names, not a promise that every transition is valid.

| Field | Label | Type | Required | Options |
|---|---|---|---|---|
| `title` | Record title | text | Yes |  |
| `category` | Training type | select | Yes | Induction, Professional development, Internal training, External course |
| `provider` | Provider | text | No |  |
| `due` | Training / completion date | date | Yes |  |
| `hours` | Learning hours | number | No |  |
| `notes` | Notes | textarea | No |  |

## Equipment & access (`assets`)

Track allocated equipment, account access and returns.

Creation: HR only. Statuses defined: Allocated → Return due → Returned → Archived. These are available status names, not a promise that every transition is valid.

| Field | Label | Type | Required | Options |
|---|---|---|---|---|
| `title` | Record title | text | Yes |  |
| `assetType` | Type | select | Yes | Laptop, Phone, Access card, Software account, Other |
| `reference` | Asset / account reference | text | Yes |  |
| `issued` | Allocation date | date | Yes |  |
| `due` | Return / review date | date | No |  |
| `notes` | Notes | textarea | No |  |

## Expenses (`expenses`)

Submit expense claims with receipts for independent HR approval.

Creation: staff may create own records; HR may create for staff. Statuses defined: Submitted → Approved → Declined → Paid → Cancelled. These are available status names, not a promise that every transition is valid.

| Field | Label | Type | Required | Options |
|---|---|---|---|---|
| `title` | Record title | text | Yes |  |
| `category` | Expense category | select | Yes | Travel, Accommodation, Training, Office supplies, Other |
| `date` | Expense date | date | Yes |  |
| `amount` | Amount (ZAR) | number | Yes |  |
| `reference` | Receipt / invoice reference | text | No |  |
| `notes` | Notes | textarea | No |  |

## Payroll inputs (`payroll`)

Prepare reviewed payroll changes and supporting records. This does not run payroll or make payments.

Creation: HR only. Restricted module. Statuses defined: Draft → Approved → Exported → Archived. These are available status names, not a promise that every transition is valid.

| Field | Label | Type | Required | Options |
|---|---|---|---|---|
| `title` | Record title | text | Yes |  |
| `change` | Input type | select | Yes | Overtime, Allowance, Deduction, Salary change, Unpaid leave adjustment |
| `effective` | Effective date | date | Yes |  |
| `amount` | Amount (ZAR) | number | Yes |  |
| `reference` | Payroll period / reference | text | Yes |  |
| `notes` | Notes | textarea | No |  |

## Confidential HR cases (`cases`)

Restricted to the HR creator and an explicitly assigned HR handler.

Creation: HR only. Restricted module. Statuses defined: Open → In progress → Closed. These are available status names, not a promise that every transition is valid.

| Field | Label | Type | Required | Options |
|---|---|---|---|---|
| `title` | Record title | text | Yes |  |
| `caseType` | Case type | select | Yes | Grievance, Disciplinary matter, HR support |
| `handler` | Assigned HR handler | person | Yes |  |
| `due` | Next review date | date | No |  |
| `notes` | Notes | textarea | No |  |

## Staff requests (`requests`)

Request employment letters, HR assistance or updates to your staff record.

Creation: staff may create own records; HR may create for staff. Statuses defined: Open → In progress → Resolved → Cancelled. These are available status names, not a promise that every transition is valid.

| Field | Label | Type | Required | Options |
|---|---|---|---|---|
| `title` | Record title | text | Yes |  |
| `requestType` | Request type | select | Yes | Employment letter, HR query, Record update, Other |
| `due` | Requested by | date | No |  |
| `notes` | Notes | textarea | No |  |

## Announcements (`announcements`)

Publish internal updates and important reminders for staff.

Creation: HR only. Statuses defined: Published → Archived. These are available status names, not a promise that every transition is valid.

| Field | Label | Type | Required | Options |
|---|---|---|---|---|
| `title` | Record title | text | Yes |  |
| `message` | Announcement | textarea | Yes |  |
| `due` | Relevant date | date | No |  |

## Matter handovers (`handovers`)

Assign a covering colleague and record deadlines before leave. Only participants and HR see matter details.

Creation: staff may create own records; HR may create for staff. Statuses defined: Awaiting acceptance → Accepted → Completed → Cancelled. These are available status names, not a promise that every transition is valid.

| Field | Label | Type | Required | Options |
|---|---|---|---|---|
| `title` | Record title | text | Yes |  |
| `reference` | Internal matter reference | text | Yes |  |
| `cover` | Covering colleague | person | Yes |  |
| `from` | Coverage from | date | Yes |  |
| `to` | Coverage until | date | Yes |  |
| `due` | Next court date / deadline | date | No |  |
| `instructions` | Handover instructions | textarea | Yes |  |
| `notes` | Notes | textarea | No |  |

## Offboarding (`offboarding`)

Manage notice periods, handovers, equipment returns, access closure and exit interviews.

Creation: HR only. Statuses defined: In progress → Completed → Cancelled. These are available status names, not a promise that every transition is valid.

| Field | Label | Type | Required | Options |
|---|---|---|---|---|
| `title` | Record title | text | Yes |  |
| `notice` | Notice received | date | Yes |  |
| `due` | Last working day | date | Yes |  |
| `handover` | Matter handover | select | Yes | Pending, Done |
| `equipment` | Equipment returned | select | Yes | Pending, Done |
| `access` | Accounts and access closed | select | Yes | Pending, Done |
| `interview` | Exit interview | select | Yes | Pending, Done, Not applicable |
| `notes` | Notes | textarea | No |  |


---

# Appendix D — Known gaps and backlog

# Known gaps and build backlog

## Priority 1 — make the next release coherent

- Build and connect post-onboarding navigation, forms, lists, detail views, uploads and status actions. No workspace-panel or workspace CSS was delivered.
- Implement leave balances and approval routing. No leave-policy engine was delivered. Existing leave accepts date ranges without charging balances or excluding weekends/holidays.
- Agree whether all lifecycle modules require completed onboarding; the workspace draft currently allows any admitted application member except viewer/inactive.
- Fix attendance reviewer access. The draft permits approver status transitions in one function but its read rules prevent an approver seeing another person's attendance record.
- Correct currency precision validation: `Math.round(n * 100) !== n * 100` may reject legitimate two-decimal values because of binary floating-point representation. Use validated decimal input/integer minor units.
- Define attachment re-review: an HR user can attach additional files to an acknowledged/approved record without resetting that status. Decide which document changes require renewed acknowledgement or approval, then enforce it atomically.
- Write dedicated workspace API tests before enabling this endpoint in a release. Existing tests cover only the baseline HR handler.

## Priority 2 — operational completeness

- Add staff role editing and deactivation/reactivation. The baseline does not enforce an `active:false` switch, while the workspace draft does; make account status consistent across all routes and file downloads.
- Implement team-scoped manager/reporting-line permissions. Current leave approvers have firm-wide leave visibility.
- Apply employment changes to the current staff profile explicitly while preserving history.
- Link accepted matter handovers to leave, assets to offboarding and offboarding completion to authorised account revocation.
- Add overdue/due-soon views, notification acknowledgements and reminder scheduling. Due dates alone do not produce reminders.
- Add payroll CSV export, input validation, safe spreadsheet escaping and export audit. An Exported status currently does not generate a file.
- Design review cycles, feedback visibility and acknowledgement rules for performance and probation.
- Add search, filtering, pagination and indexes as records grow; current handlers load record sets for filtering.

## Priority 3 — rollout and maintainability

- Confirm retention, deletion, historic document version access and replacement policies.
- Add operational monitoring, backup/restore verification, access reviews and an incident contact.
- Define file content inspection and malicious-file handling if required by the firm. Current checks validate declared MIME type and size; they do not perform a full document safety or clarity assessment.
- Harden finite-state transitions where needed. Some draft HR statuses are broadly selectable; approvals and payments should retain a meaningful audit trail.
- Review independent approval across expenses, attendance and payroll, including when HR creates a record for someone else. Check the decision maker against both subject and creator where the policy requires it.
- Audit user-provided date, text and monetary inputs at both server and client boundaries. Review maximum date spans, backdated leave and editing completed records.
- Clean up generic starter documentation/package naming and unused UI scaffolding after the new feature set stabilises.

## Explicitly not implemented

Automatic leave accrual, entitlements, holiday exclusions, half-day charging, external payroll processing, payments, electronic signatures, email/SMS notifications, external credential verification and account provisioning/revocation integrations. No legal compliance certification or production audit has been performed.


---

# Appendix E — Acceptance tests

# Acceptance and release checklist

## Existing automated regression suite

`node --test scripts/test-hr.mjs` passes five integration tests using a local SQLite D1 adapter and mocked identity/R2. They cover:

1. Owner initialisation, one-time email invitation claim, stable identity and same-origin writes.
2. Core document requirements, conditional LPC registration and current-document verification/rejection.
3. File privacy, staff/approver/viewer restrictions and calendar redaction of leave reasons.
4. Onboarding/date validation, independent approval, overlap prevention and cancellation.
5. Concurrent conflicting requests/decisions and rejected uploads.

Preserve these tests while extending the system. Tests that use fixed 2026 dates currently reflect date-validation/overlap behaviour, not a ban on past leave. If backdated-request rules change, update fixtures deliberately rather than weakening assertions.

## Expanded-module tests still required

### Membership and privacy

- Test staff, HR, approver and viewer access for every module and attachment route.
- Test uninvited, inactive and unclaimed identities; verify onboarding gates match policy.
- Ensure no private case or file can be obtained by changing a record ID.
- Only HR case creator and assigned HR handler may see a confidential case. Reassignment must revoke prior handler access.
- Verify unrelated HR users cannot see case titles in lists, searches, counts or reminders.
- Verify calendar-only users see approved availability without private reasons or matter details.

### Record integrity

- Create/read/update each module with valid values; reject unknown fields, invalid dates and negative/oversized amounts.
- Reject stale revisions and concurrent conflicting edits; preserve audit history.
- Test valid two-decimal currency values, decimal rounding boundaries and very large amounts.
- Test private attachments, size/type rejection, concurrent uploads and failed storage/database writes.
- Confirm edits or attachment changes invalidate prior approval/acknowledgement where policy requires it.

### Workflows

- Policies: assigned staff acknowledge the correct attached version; other staff cannot acknowledge it.
- Credentials: expiry/renewal alerts are correct around month/year boundaries.
- Attendance: nominated approver can see/review intended staff without gaining private-document access.
- Performance: manager/staff visibility, draft feedback and final acknowledgement follow policy.
- Expenses/payroll: independent approval, receipts, Paid/Exported transitions and immutable export history.
- Training: request, decision, evidence and completion behave as agreed.
- Handovers: non-self cover, valid dates, participant-only access, cover acceptance and leave linkage.
- Offboarding: incomplete checklists cannot close; access deactivation actually blocks every protected route.

### Leave balances

- Initial balances and all configured leave types; cycle start/end and leap years.
- Monthly anniversary or daily accrual rules, rounding, work schedules, weekends and configured holidays.
- Pending reservations, approvals, declines and cancellations without double charging.
- Concurrent non-overlapping requests cannot overdraw the same account.
- Carry-over limits/expiry, manual adjustments, negative balances and partial days according to policy.
- Recompute or preserve historic charges correctly after policy changes; define the chosen behaviour.
- Designated/delegated approver restrictions and no self-approval.

### End-to-end user acceptance

- HR adds a staff member; the staff member completes onboarding and receives HR completion.
- Staff request leave, arrange matter coverage and receive an independent decision.
- A calendar viewer sees availability and no confidential data.
- HR uses each enabled lifecycle module from its screen, with understandable errors and empty states.
- Test desktop/mobile layout, keyboard navigation, labels, loading/error states, uploads and downloads.
- Confirm data persists after refresh and across authorised devices.
- Confirm external messages/payroll exports occur only when the selected feature is configured and explicitly used.

## Release evidence to retain

Record source commit, test results, build result, migrations, publication version/deployment ID, access audience, acceptance sign-off and rollback/recovery procedure. Do not publish drafts solely because they compile.


---

# Appendix F — Validation record

# Validation record — 21 December 2026

## Source provenance

- Published source commit: `a72c4bbd967ecb7d5c4bda7efe596e0a091968aa`.
- Tracked source files: 120; no tracked modifications were present at compilation.
- Additional local files: `app/api/workspace/route.ts`, `lib/modules.ts`.
- Draft module definitions: 15.
- Published Site metadata checked: active, version 1, existing live URL returned, custom access mode.
- No Site update, deployment, sharing change or live data export was performed during handover preparation.

## Checks rerun on the current local source tree

| Check | Result | Scope |
|---|---|---|
| `node node_modules/typescript/bin/tsc --noEmit` | Passed | Existing baseline plus both draft source files |
| `node --test scripts/test-hr.mjs` | 5 passed, 0 failed | Baseline HR handler with in-memory D1 and mocked identity/R2 |
| `npm run build` | Passed | Compiles `/`, `/api/hr`, and draft `/api/workspace` |

The build reported informational static-route classification uncertainty for `/`. No compilation failure occurred.

## What these checks do not establish

- No expanded-module business-flow tests exist yet.
- No clean dependency reinstall was performed for this handover; commands used the already installed lockfile-based environment.
- No signed-in production browser test was rerun on the handover date.
- Live D1 contents, uploaded documents, staff membership and operational permissions were not audited.
- The baseline's earlier visual QA and successful deployment were recorded in the original build conversation.
- A passing build does not complete missing screens, leave balance rules, payroll exports or reminders.

The ZIP is verified separately for safe paths, complete file inventory and matching file digests. Those checks cover packaging integrity, not production application security certification.
