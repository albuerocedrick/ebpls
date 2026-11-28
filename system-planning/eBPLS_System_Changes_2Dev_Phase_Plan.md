# eBPLS System Changes — Sequential 2-Developer Phase Plan

**Electronic Business Permits and Licensing System — BOSS & E-Resibo | Municipality of Liliw**

The [Phase 9 follow-up](#part-3--phase-9-follow-up-revisions) assigns the six new requests (items #8–#13) to Dev 1 and Dev 2 using the latest request numbering.

This document defines a **sequential, phase-by-phase implementation plan** splitting the 9 requested system changes equally between two full-stack developers:

- **Developer 1 (Phases 1–4)**: Owns the first half (**Items #1–#4**) across Database, Backend, Frontend, and QA, then hands off a verified branch.
- **Developer 2 (Phases 5–8)**: Starts **after Phase 4 handoff** and owns the second half (**Items #5–#9**) across Database, Backend, Frontend, and Final QA.

Because Developer 2 begins after Developer 1 completes Phases 1–4, both developers work equally across **Database**, **Backend**, **Frontend**, and **Testing** with zero parallel merge conflicts on shared files.

---

## Scope & Before/After Overview (9 Changes)

| # | Owner | Feature / Fix | Before (Current Codebase) | After (Target State) |
|---|---|---|---|---|
| **1** | Dev 1 | **PSIC for Business Line / Activity** | `business_activities` & `application_activities` only store activity names without PSIC codes; `Step3_Activities` has no PSIC display or code field. | Every activity maps to a PSIC code (searchable & optionally refinable in Step 3), stored in DB and displayed in Review, BPLO, and Admin Master Data. |
| **2** | Dev 1 | **Penalty in Receipt & Treasury** | `assessments` has no penalty field; Treasury fee items are read-only (`410`); `generateEResiboPDF` has no `Penalty` line. | Treasury can set/clear a Penalty (with reason) on unpaid assessments; Official Receipt (E-Resibo) & TOP always include a `Penalty` row (`PHP 0.00` when 0) plus `AMOUNT IN WORDS`. |
| **3** | Dev 1 | **Monthly Rental When Rented** | Selecting `Rented` only triggers Lease Contract / Lessor's Permit uploads in Step 4; no rental amount or lessor fields exist. | Selecting `Rented` in Step 2 requires `Monthly Rental (₱)` (plus optional lessor details), persisted in DB and shown in BPLO review. |
| **4** | Dev 1 | **Applicant Gender (Boy/Girl) & Employees (Health Permit)** | No applicant gender (`Male`/`Female`) or employee headcount fields exist; MHO queue lacks employee gender counts; fee engine stays unchanged. | Step 1 collects Applicant Gender and Male/Female employee counts (+ optional LGU residents) without changing fee rules; MHO & BPLO display these for Health Permit review. |
| **5** | Dev 2 | **Fix Unable to Load Approved Businesses** | BPLO `getCompletedApplications` omits `permits` & `bin`; `recordOTCPayment` skips `issueBusinessPermit`; `getMyApprovedBusinesses` lacks Admin handling and RPC fallback. | BPLO Completed Queue loads BINs, permit numbers, and validity windows; OTC payments issue permit rows; Dashboard Approved Businesses loads reliably. |
| **6** | Dev 2 | **Auto Permit Expiry Notifications** | `get_expiring_permits` only handles 60/30/15 days and ignores expired permits; `EMAIL_TRIGGERS` & `email_trigger_event` ENUM lack expiry values; `server.js` never starts the cron. | Daily cron runs on server startup and alerts via email + in-app bell at **30d**, **15d**, **7d** before expiry and **if still unrenewed after expiration** (`tier = 0`), stopping once renewed. |
| **7** | Dev 2 | **Downloadable Business Permit Application Form** | No blank/printable Business Permit Application Form PDF endpoint or Dashboard download button exists. | `GET /api/documents/application-form` generates Liliw's Application Form PDF (or serves uploaded municipal soft-copy template once available), linked on Applicant Dashboard & Landing Page. |
| **8** | Dev 2 | **Data Privacy Act Notice Before Application** | Applicants immediately enter Step 1 details and only see Applicant Attestation at Step 5. | A mandatory **Data Privacy Act of 2012 (RA 10173)** consent gate appears **before** Step 1 in UAF & Renewal wizards, persisted on `applications`. |
| **9** | Dev 2 | **BPLO Verifier "Show More" Full Details** | BPLO Verifier's top Business Summary card omits owner/taxpayer info, registration no., gender/employees, rental details, and PSIC/LOBs. | Adds a **"Show more" / "Show less"** toggle on the Business Summary card displaying all application, owner, gender/employee, rental, and PSIC/LOB details. |

---

## Phase Sequence & Ownership Diagram

```mermaid
flowchart TD
    subgraph DEV1["Developer 1 — First Half (Items #1 to #4)"]
        P1["Phase 1: Database Migration 055 &amp; Contracts"]
        P2["Phase 2: Backend APIs, MHO Data &amp; Penalty PDFs"]
        P3["Phase 3: Frontend UAF Steps, MHO, Treasury &amp; Admin"]
        P4["Phase 4: Dev 1 Testing &amp; Handoff"]
        P1 --> P2 --> P3 --> P4
    end

    subgraph DEV2["Developer 2 — Second Half (Items #5 to #9)"]
        P5["Phase 5: Database Migration 056 &amp; Contracts"]
        P6["Phase 6: Backend Fixes, Expiry Cron &amp; App Form PDF"]
        P7["Phase 7: Frontend Privacy Gate, Dashboard &amp; BPLO Show More"]
        P8["Phase 8: Dev 2 Testing &amp; Final QA Sign-Off"]
        P5 --> P6 --> P7 --> P8
    end

    P4 -->|"Handoff after Phase 4"| P5
```

| Phase | Owner | Scope | Layer(s) | Items Covered |
|---|---|---|---|---|
| **Phase 1** | **Developer 1** | Schema `055`, RPCs & validation schemas | Database + Contracts | #1, #2, #3, #4 |
| **Phase 2** | **Developer 1** | Submission, UAF lookups, MHO payload, Penalty API & E-Resibo/TOP PDFs | Backend | #1, #2, #3, #4 |
| **Phase 3** | **Developer 1** | UAF Steps 1–3/5, MHO Queue, Treasury Penalty UI, Status & Master Data | Frontend | #1, #2, #3, #4 |
| **Phase 4** | **Developer 1** | PGlite/unit tests for #1–#4 & handoff to Dev 2 | QA / Handoff | #1, #2, #3, #4 |
| **Phase 5** | **Developer 2** | Schema `056`, expiry tiers/enums, privacy fields & RPC updates | Database + Contracts | #5, #6, #7, #8, #9 |
| **Phase 6** | **Developer 2** | Approved businesses fixes, OTC permit hook, expiry cron/emails & App Form PDF | Backend | #5, #6, #7, #8, #9 |
| **Phase 7** | **Developer 2** | DPA pre-entry gate, Dashboard download, BPLO Completed & "Show more" card | Frontend | #5, #6, #7, #8, #9 |
| **Phase 8** | **Developer 2** | Expiry/Approved/PDF tests + full `npm test`, `lint` & `build` | QA / Release | #5, #6, #7, #8, #9 |

---

## Part 1 — Developer 1 (Phases 1–4: Items #1–#4)

### Phase 1 (Dev 1) — Database Migration `055` & Validation Contracts
**Objective**: Add all database columns, triggers, RPCs, and Zod schemas for PSIC, Monthly Rental, Applicant Gender & Employees, and Treasury Penalty.

> [!IMPORTANT]
> Existing test [`test/automatic-assessment.test.js`](../ebpls-server/test/automatic-assessment.test.js) asserts `items.length === 8` on `assessment_line_items`. Storing penalty fields on `assessments` rather than adding a 9th active `fee_types` row preserves full compatibility with the automatic assessment engine.

- **Database (`ebpls-server/supabase/migrations/055_psic_rental_gender_penalty.sql`)**:
  - **#1 PSIC**: Add `psic_code VARCHAR(20)` to `business_activities` and `application_activities`; backfill PSIC codes for all seeded activities from [`010_permits.sql`](../ebpls-server/supabase/migrations/010_permits.sql) and [`034_requirements_revision.sql`](../ebpls-server/supabase/migrations/034_requirements_revision.sql).
  - **#3 Rental**: Add `monthly_rental NUMERIC(12,2) CHECK (monthly_rental >= 0)` and optional lessor columns (`lessor_name`, `lessor_address`, `lessor_contact`, `lessor_email`) to `businesses` and `business_branches`; update `sync_main_business_branch`.
  - **#4 Gender & Employees**: Add `applicant_gender VARCHAR(20) CHECK (applicant_gender IN ('Male', 'Female'))`, `male_employees`, `female_employees`, `lgu_male_employees`, `lgu_female_employees` (`INTEGER NOT NULL DEFAULT 0 CHECK (>= 0)`) to `businesses`.
  - **#2 Penalty**: Add `penalty_amount NUMERIC(12,2) NOT NULL DEFAULT 0.00 CHECK (penalty_amount >= 0)`, `penalty_reason TEXT`, `penalty_updated_by UUID`, `penalty_updated_at TIMESTAMPTZ` to `assessments`; create `set_assessment_penalty` RPC; update `set_assessment_bmbe_exemption` and `finalize_automatic_assessment` ([`047_automatic_assessment.sql`](../ebpls-server/supabase/migrations/047_automatic_assessment.sql)) so `total_amount` checks include `penalty_amount`.
  - Update `submit_single_location_application`, `submit_applicant_application`, and `submit_renewal_application` to persist PSIC, rental, and gender/employee fields.
- **Contracts**:
  - Update [`ebpls-server/src/utils/constants.js`](../ebpls-server/src/utils/constants.js) (`AUDIT_ACTIONS.PENALTY_UPDATED`) and [`ebpls-server/src/utils/validators.js`](../ebpls-server/src/utils/validators.js) (`activitySchema`, `submissionHeader`, `branchAddress`, `RenewalBranchActivitySchema`, `RenewalBranchSchema`).

### Phase 2 (Dev 1) — Backend APIs, MHO Payload & Official Receipt Penalty
**Objective**: Expose backend endpoints and PDF updates for Items #1–#4.

- **PSIC & Applicant Data**:
  - [`ebpls-server/src/services/applicant-submission.service.js`](../ebpls-server/src/services/applicant-submission.service.js): Preserve/auto-fill `psic_code` in `resolveActivities`.
  - [`ebpls-server/src/controllers/application.controller.js`](../ebpls-server/src/controllers/application.controller.js): Return `business_activity_catalog` (`{ id, name, psic_code, description }`) in `getUafLookups` while keeping `business_activities` string array; include PSIC, rental/lessor fields, gender, and employee counts in `getApplicationForEdit` and `getBusinessRenewalData`.
- **MHO Health Permit Data**:
  - [`ebpls-server/src/controllers/regulatory.controller.js`](../ebpls-server/src/controllers/regulatory.controller.js): Return `applicant_gender`, `male_employees`, `female_employees`, `lgu_male_employees`, and `lgu_female_employees` so MHO can inspect them alongside Health/Sanitary documents.
- **Treasury Penalty & Receipt PDF**:
  - Add `updatePenalty` in [`ebpls-server/src/services/assessment.service.js`](../ebpls-server/src/services/assessment.service.js), `PenaltySchema` + `updatePenalty` in [`ebpls-server/src/controllers/treasury.controller.js`](../ebpls-server/src/controllers/treasury.controller.js), and `PUT /api/treasury/assess/:app_no/penalty` in [`ebpls-server/src/routes/treasury.routes.js`](../ebpls-server/src/routes/treasury.routes.js).
  - Include `Penalty` in `getAssessmentForApplicant` ([`application.controller.js`](../ebpls-server/src/controllers/application.controller.js)).
  - Update `generateEResiboPDF` and `generateTOPPDF` in [`ebpls-server/src/services/pdf.service.js`](../ebpls-server/src/services/pdf.service.js), [`ebpls-server/src/controllers/document.controller.js`](../ebpls-server/src/controllers/document.controller.js), and `generatePermitAndReceiptAttachments` in [`ebpls-server/src/services/email.service.js`](../ebpls-server/src/services/email.service.js) so `Penalty` is **always** shown (`PHP 0.00` when zero, or the assessed amount) plus `AMOUNT IN WORDS`.

### Phase 3 (Dev 1) — Frontend Portals for Items #1–#4
**Objective**: Build the UI for PSIC, Rented Monthly Rental, Gender/Employees, MHO display, Treasury Penalty, and Admin Master Data.

- **Applicant Wizard**:
  - [`ebpls-frontend/src/utils/uafForm.js`](../ebpls-frontend/src/utils/uafForm.js): Update initial state, draft normalization, validation, and payload builder.
  - [`Step1_BasicInfo.jsx`](../ebpls-frontend/src/screens/applicant/uaf-steps/Step1_BasicInfo.jsx): Add **Applicant Gender** (`Male`/`Female`) and **Employees** (`Male`, `Female`, Total, plus optional `Residing in LGU`).
  - [`Step2_Location.jsx`](../ebpls-frontend/src/screens/applicant/uaf-steps/Step2_Location.jsx): Add conditional **Rental & Lessor Details** (requiring **Monthly Rental ₱** when `tenancy_type === 'Rented'`).
  - [`Step3_Activities.jsx`](../ebpls-frontend/src/screens/applicant/uaf-steps/Step3_Activities.jsx): Show PSIC codes, filter by PSIC/name, and allow optional PSIC sub-code refinement.
  - [`Step5_Review.jsx`](../ebpls-frontend/src/screens/applicant/uaf-steps/Step5_Review.jsx) & [`StatusTracker.jsx`](../ebpls-frontend/src/screens/applicant/StatusTracker.jsx): Display new fields and `Penalty` breakdown.
- **Staff & Admin Portals**:
  - [`RegulatoryQueue.jsx`](../ebpls-frontend/src/screens/regulatory/RegulatoryQueue.jsx): Display Applicant Gender and Employee Male/Female/Total counts for MHO review.
  - [`AssessmentGrid.jsx`](../ebpls-frontend/src/screens/treasury/AssessmentGrid.jsx): Add **Penalty / Surcharge** editor + `Penalty` row in Fee Table.
  - [`MasterData.jsx`](../ebpls-frontend/src/screens/admin/MasterData.jsx): Add `psic_code` column to `business_activities`.

### Phase 4 (Dev 1) — Dev 1 Verification & Handoff
**Objective**: Verify Phases 1–3 and hand off a green branch to Developer 2.

- Add PGlite & unit tests for Migration `055`, PSIC persistence, rental validation, gender/employee storage, `set_assessment_penalty` + BMBE/finalize checks, and `generateEResiboPDF` (`Penalty: PHP 0.00` and `> 0`).
- Verify [`assessment-engine.js`](../ebpls-server/src/utils/assessment-engine.js) remains untouched (no employee-count fee changes yet).
- Run `npm test` (`ebpls-server`) and `npm run lint` / `npm run build` (`ebpls-frontend`), commit, and hand off to Developer 2.

---

## Part 2 — Developer 2 (Phases 5–8: Items #5–#9, after Phase 4 Handoff)

### Phase 5 (Dev 2) — Database Migration `056` & Validation Contracts
**Objective**: Add schema, enum values, and RPC updates for Approved Businesses, 30/15/7/Unrenewed Expiry Alerts, and Data Privacy Act consent.

- **Database (`ebpls-server/supabase/migrations/056_privacy_expiry_and_approved.sql`)**:
  - **#8 Data Privacy**: Add `privacy_agreed BOOLEAN NOT NULL DEFAULT true` and `privacy_agreed_at TIMESTAMPTZ` to `applications`; update `submit_single_location_application`, `submit_applicant_application`, and `submit_renewal_application` to record `privacy_agreed` & `privacy_agreed_at`.
  - **#6 Expiry Notifications**: Add `PERMIT_EXPIRY_WARNING_60`, `PERMIT_EXPIRY_WARNING_30`, `PERMIT_EXPIRY_WARNING_15`, `PERMIT_EXPIRY_WARNING_7`, and `PERMIT_EXPIRED_UNRENEWED` to `email_trigger_event` ENUM ([`012_email_notifications.sql`](../ebpls-server/supabase/migrations/012_email_notifications.sql)); update `permit_expiry_logs` constraint to `CHECK (warning_tier IN (60, 30, 15, 7, 0))`; replace `get_expiring_permits` ([`054_expiry_notifications_and_audit.sql`](../ebpls-server/supabase/migrations/054_expiry_notifications_and_audit.sql)) to handle `30`, `15`, `7`, and `0` (expired & unrenewed) while excluding renewed businesses.
  - **#5 Approved Businesses**: Update `get_taxpayer_approved_businesses` ([`052_renewal_hub_and_selective_renewal.sql`](../ebpls-server/supabase/migrations/052_renewal_hub_and_selective_renewal.sql)) to include `applicant_gender`, employee counts, `monthly_rental`, and `psic_code`.
- **Contracts**:
  - Update [`ebpls-server/src/utils/constants.js`](../ebpls-server/src/utils/constants.js) (`EMAIL_TRIGGERS` & `AUDIT_ACTIONS` for all expiry alerts) and [`ebpls-server/src/utils/validators.js`](../ebpls-server/src/utils/validators.js) (`privacy_agreed` check).

### Phase 6 (Dev 2) — Backend Fixes, Expiry Scheduler & Application Form PDF
**Objective**: Fix approved-business queries, automate expiry notifications, and add the downloadable Application Form PDF endpoint.

- **Approved Businesses & Full BPLO Details (#5 & #9)**:
  - Update `getCompletedApplications` in [`ebpls-server/src/controllers/bplo.controller.js`](../ebpls-server/src/controllers/bplo.controller.js) to join `permits ( permit_no, issued_at, expires_at )` and `businesses ( business_name, bin, taxpayers (...) )` with resilient fallback.
  - Update `getApplicationDetails` in [`bplo.controller.js`](../ebpls-server/src/controllers/bplo.controller.js) to join `taxpayers ( first_name, middle_name, last_name, contact_no, tin_no, users ( email ) )`, `applicant_gender`, employee counts, `monthly_rental`, lessor info, and `psic_code`.
  - Call `issueBusinessPermit` inside `recordOTCPayment` in [`ebpls-server/src/controllers/treasury.controller.js`](../ebpls-server/src/controllers/treasury.controller.js).
  - Add Admin handling (`[]`) and direct Supabase table fallback in `getMyApprovedBusinesses` ([`application.controller.js`](../ebpls-server/src/controllers/application.controller.js)).
- **Automated Permit Expiry Cron & Emails (#6)**:
  - Add `PERMIT_EXPIRY_WARNING_7` and `PERMIT_EXPIRED_UNRENEWED` templates in [`ebpls-server/src/services/email.service.js`](../ebpls-server/src/services/email.service.js).
  - Update [`ebpls-server/src/services/expiry-monitor.service.js`](../ebpls-server/src/services/expiry-monitor.service.js) for tiers `30`, `15`, `7`, and `0`.
  - Start `startDailyExpiryCron()` in [`ebpls-server/server.js`](../ebpls-server/server.js) when `NODE_ENV !== 'test'`.
- **Downloadable Application Form PDF (#7)**:
  - Add `generateApplicationFormPDF` in [`ebpls-server/src/services/pdf.service.js`](../ebpls-server/src/services/pdf.service.js) matching Liliw's paper form.
  - Add `getApplicationFormPDF` in [`ebpls-server/src/controllers/document.controller.js`](../ebpls-server/src/controllers/document.controller.js) and mount `GET /api/documents/application-form` (public blank download; serves uploaded `document-templates/application-form.pdf` if present) and `GET /api/documents/application-form/:app_no` (authenticated pre-filled) in [`ebpls-server/src/routes/document.routes.js`](../ebpls-server/src/routes/document.routes.js).

### Phase 7 (Dev 2) — Frontend Portals for Items #5–#9
**Objective**: Build the Data Privacy gate, form download button, BPLO Completed fix, and "Show more" full-details expansion.

- **Applicant Portal**:
  - [`UAFWizardScreen.jsx`](../ebpls-frontend/src/screens/applicant/UAFWizardScreen.jsx) & [`RenewalWizard.jsx`](../ebpls-frontend/src/screens/applicant/RenewalWizard.jsx): Render the **Data Privacy Act of 2012 (RA 10173)** notice & checkbox **before** Step 1 inputs (matching Applicant Attestation style).
  - [`Dashboard.jsx`](../ebpls-frontend/src/screens/applicant/Dashboard.jsx) & [`Requirements.jsx`](../ebpls-frontend/src/components/sections/Requirements.jsx): Add **Download Application Form (PDF)** button/card.
- **BPLO Portal**:
  - [`CompletedQueue.jsx`](../ebpls-frontend/src/screens/bplo/CompletedQueue.jsx): Polish display of BIN, permit number, validity window, and error states for approved businesses.
  - [`SplitScreenVerifier.jsx`](../ebpls-frontend/src/screens/bplo/SplitScreenVerifier.jsx) & [`DataReviewPanel.jsx`](../ebpls-frontend/src/components/bplo/DataReviewPanel.jsx): Add **"Show more" / "Show less"** toggle on the Business Summary card showing all owner, application, gender/employee, rental, and PSIC/LOB details; clean up duplicate `"Required for:"` label text.

### Phase 8 (Dev 2) — Dev 2 Testing & Final System QA
**Objective**: Complete end-to-end verification across all 9 features from both developers.

- Update [`ebpls-server/test/expiry-monitor.test.js`](../ebpls-server/test/expiry-monitor.test.js) for `30`, `15`, `7`, and `0` (expired-unrenewed) tiers, deduplication, and renewal suppression.
- Add tests for `getCompletedApplications`, `getMyApprovedBusinesses` fallback, `generateApplicationFormPDF`, and `privacy_agreed` validation.
- Run full backend test suite (`npm test` in `ebpls-server`) and frontend verification (`npm run lint` and `npm run build` in `ebpls-frontend`).

---

## Part 3 — Phase 9 Follow-up Revisions

This phase gives existing Admins a complete applicant record, improves document review and permit downloads, updates two fee rules, and lets applicants withdraw eligible applications.

| Request | Owner | Deliverable |
|---|---|---|
| #8 Admin applicant access | Dev 1 | Read-only applicant detail view for the existing Admin role, including email, with audited access and an account recovery option. |
| #9 Downloadable business permit format | Dev 1 | Original Liliw permit layout used for downloads and permit email attachments. |
| #10 Preview uploaded documents | Dev 1 | View each uploaded file in **Step 5 — Review**, with a link back to Step 4 to replace it. |
| #11 Municipal license based on gross sales | Dev 2 | Use the existing Business Tax line as the working scope, apply the confirmed gross-sales schedule, and show the calculation on the bill. |
| #12 Barangay clearance per apartment door | Dev 2 | Require one barangay clearance per apartment door and show any approved per-door charge where it is collected. |
| #13 Applicant cancellation and short payment | Dev 2 | Add **Cancel application** for eligible cases and show the Treasury next step when a payment is short. |

### Dev 1 — Admin applicant access, permit PDF, and Step 5 review

1. **#8 Admin applicant access.** Use the existing Admin role for the restricted detail page in Application Explorer. Show the applicant’s email, profile and contact details, business and branch information, applications, uploaded documents, assessment and payment history, and permits. Preserve access to the BPLO verifier through the **Open BPLO review** link. Use an explicit list of response fields and audit sensitive record access. Passwords, password hashes, and reset tokens stay private. Account recovery uses the existing email reset flow. [Admin routes](../ebpls-server/src/routes/admin.routes.js) · [Application Explorer](../ebpls-frontend/src/screens/admin/ApplicationExplorer.jsx) · [Account recovery](../ebpls-server/src/routes/auth.routes.js)
2. **#9 Business permit PDF.** Create the original layout below in the shared permit generator. Use the same layout for applicant downloads and email attachments. Apply it to permits issued from the rollout onward and retain the previous layout for earlier permits. Keep existing permit numbers and dates on repeat downloads. Verify long names, addresses, and activity lists in a rendered sample for BPLO sign-off. [Permit download](../ebpls-server/src/controllers/document.controller.js) · [PDF generator](../ebpls-server/src/services/pdf.service.js) · [Email attachments](../ebpls-server/src/services/email.service.js)
3. **#10 Step 5 document review.** Add a **View** action per PDF, JPG, or PNG, grouped by requirement and branch. Reuse the existing local preview for a fresh upload. Request a short-lived signed URL for saved drafts and returned applications after the server verifies file ownership. Keep files private, offer a retry if a preview expires, and let the applicant return to Step 4 without losing other entries. [Step 5](../ebpls-frontend/src/screens/applicant/uaf-steps/Step5_Review.jsx) · [Upload panel](../ebpls-frontend/src/components/shared/DocumentUploadPanel.jsx) · [Storage service](../ebpls-server/src/services/storage.service.js)

#### Original business permit layout

Use US Letter portrait with a white background, a navy title, and thin dividers that remain legible in grayscale. Keep the permit number and expiration date visible near the top.

| Page area | Contents |
|---|---|
| Header | Centered Republic, province, and Municipality of Liliw lines, with the municipal seal when supplied and **BUSINESS PERMIT** beneath them. |
| Permit details | Prominent permit number, with date issued and **Valid until** alongside it. |
| Business details | Large registered business name, optional trade name, then owner and business address. |
| Authorized activities | Wrapped list of approved lines of business, with a numbered continuation page if needed. |
| Footer | Authorized signatory name and title, application reference, and the existing display notice. |

### Dev 2 — Assessment, barangay clearance, and cancellation

1. **#11 Gross-sales calculation.** Treat “municipal license” as the existing Business Tax line for planning. Use declared preceding-year gross sales for renewals and apply Treasury’s confirmed rates or brackets. Treasury confirms the basis for new businesses without prior-year sales and the treatment of zero versus missing declarations. The existing engine falls back to capitalization when gross sales are zero and uses a 2% fallback when the rate is missing. Use the approved schedule for release. Cover multiple branches and activities, exemptions, and rounding. Store the inputs and rate with the assessment and show the same amount in the applicant breakdown, Treasury view, and Tax Order of Payment. Preserve finalized assessments. [Assessment engine](../ebpls-server/src/utils/assessment-engine.js) · [Fee definitions](../ebpls-server/supabase/migrations/008_treasury.sql)
2. **#12 Apartment doors.** Require one barangay-issued clearance for each apartment door. For apartment applications and renewals, collect a whole-number count and a door or unit identifier for each location. In Step 4, require a clearance upload tied to each door. In Step 5 and BPLO review, match each file to its location and unit. Use physically issued clearances through the current upload workflow. Show the approved per-door rate and subtotal where the fee is collected. Confirm the rate, count rules, and collecting office before enabling any new charge. The apartment entries in the repository’s revenue-code notes belong to the Mayor’s Permit Fee schedule. [Upload requirements](../ebpls-server/supabase/migrations/034_requirements_revision.sql) · [Step 4](../ebpls-frontend/src/screens/applicant/uaf-steps/Step4_Documents.jsx) · [Revenue-code notes](eBPLS_July2026_Revenue_Code_Fees.md)
3. **#13 Cancel application.** Offer **Cancel application** in the status tracker during Pending, Under Review, Returned, Verified, For Assessment, Assessed, or For Payment. Immediate cancellation requires zero funds received, no active payment or proof review, and no issued permit. Once Treasury confirms a short payment, show the remaining balance and offer **Request cancellation** if funds were received. Treasury must reconcile the amount and record its disposition before closure. Paid or issued applications stay intact. Ask for confirmation and a reason, record the actor and timestamp, surface the outcome to the applicant and staff, and retain the application, assessment, and payment history. Make cancellation idempotent and enforce eligibility under the same application lock as OTC payment and proof verification. [Status tracker](../ebpls-frontend/src/screens/applicant/StatusTracker.jsx) · [Online payment verification](../ebpls-server/supabase/migrations/051_atomic_payment_verification.sql) · [OTC payment](../ebpls-server/supabase/migrations/057_atomic_otc_and_expiry_delivery.sql)

### Handoff and acceptance

1. **Agree on shared fields first.** Dev 2 owns door-specific requirements and Step 4 changes, and defines the apartment-door and cancellation response fields. Dev 1 owns Step 5 and integrates those fields into the review and Admin views. Both can start while the offices confirm release inputs.
2. **Cross-review in staging.** Dev 1 verifies role grants and revocations, audit entries, previews after reloading a draft, and the permit as a download and an email attachment. Dev 2 verifies Treasury-provided gross-sales examples and one-door, multi-door, multi-branch, and non-apartment cases. Confirm that three doors require three clearances and that a missing door clearance is flagged. Test cancellation before payment, a confirmed short payment, repeated requests, and simultaneous payment and cancellation.
3. **Sign off with the offices.** BPLO approves the rendered permit, Treasury verifies the fee and payment results against worked examples, and the barangay verifies the door count and clearance output. Run the backend test suite and frontend lint and build before release.

### Inputs needed before release

| From | Confirmation needed |
|---|---|
| BPLO | Review Dev 1’s rendered sample and confirm the municipal seal and signatory details. |
| Municipal Treasury | Confirm the Business Tax scope, approved schedule, effective date, new-business basis, and worked renewal example. Validate the short-payment reconciliation steps during staging. |
| Barangay | Confirm which apartment doors count and provide the approved per-door fee and collecting office. |

Apply migrations `058` through `061` before deploying the Phase 9 application code. Configure rates under **Admin → Master Data → Business Tax Schedules** and **Barangay Door Rates**. Both schedules start inactive. Use the confirmed effective dates and enable collection with the permit only for the barangays that collect through eBPLS.
