# HEALIX — Hospital Management System

## Mac / local setup

### 1. Backend
```bash
cd backend
npm install
npm start
```
The backend runs at `http://localhost:5000`. On startup it applies the non-destructive HEALIX business-rule migration to the configured PostgreSQL database.

### 2. Frontend
Open a second Terminal:
```bash
cd frontend
npm install
npm run dev
```
Open the Vite URL, normally `http://localhost:5173/`.

### Existing database note: staff_role migration
If an older database has `staff.role` and `staff.staff_role`, the backend startup migration removes that legacy trigger before dropping `staff.role`. It does not use `DROP ... CASCADE`, so unrelated database objects are not removed. Existing role values are copied into `staff_role` first.

## Visit workflow update (September 2026)
- Doctor availability windows are multi-patient slots. Each accepted appointment receives a 10-minute queue position.
- Staff approval assigns the next free 10-minute position. A slot is full when all positions between the configured start/end time are assigned.
- Doctor completion now supports diagnosis, treatment, prescription medicines, advice, scheduled lab-test recommendations, and ward-admission recommendations.
- Patients can accept or decline doctor-suggested lab tests and admissions. An accepted doctor-suggested lab test is created directly as Scheduled, so laboratory staff do not need to accept it again.
- Ward admission suggestions are checked against live available beds. If no bed is available, the recommendation is recorded as `NO_BED_AVAILABLE` and no admission/bed assignment is created.
- Hospital-service charges are consolidated into one visit bill using `bill_item`; the consultation fee is deliberately excluded from that hospital-service bill.
- The appointment remains Completed after the doctor finishes the visit. The consolidated service bill starts Pending and becomes Paid through the patient payment flow. Clearing that bill removes the outstanding-bill booking block.


## September 2026 workflow verification
- Doctor availability windows are 10-minute patient queue windows; a slot remains selectable until its calculated capacity is full.
- Staff approval assigns the next free queue position and exact 10-minute visit time.
- Doctor completion supports diagnosis, treatment, advice, prescription medicines, scheduled lab recommendations, and ward-admission recommendations.
- Patient acceptance directly schedules doctor-suggested lab requests; no second laboratory acceptance is required.
- Ward admission is rechecked at patient acceptance so a bed cannot be over-assigned.
- Consultation fee is displayed separately and excluded from the consolidated hospital-service bill.

## CSE216 Rules Compliance

1. **User Authentication:** `backend/middleware_auth.js` implements HMAC-signed, HttpOnly session cookies with expiry and role-based authorization.
2. **Authentication Validation:** `authenticate` and `authorize` run before protected application routes. Login/registration are necessarily public entry points; public GET endpoints are read-only facility/reference endpoints.
3. **Explicit Transaction Control:** `backend/middleware_transaction.js` starts `BEGIN` for every mutating HTTP request. The transaction is committed (2xx/3xx) or rolled back (4xx/5xx) **before** the response is sent, so the frontend never re-fetches data that is not yet committed. `backend/config/db.js` routes controller `pool.query()` calls through the request-scoped client using `AsyncLocalStorage`. Critical concurrent workflows retain their own explicit `BEGIN/COMMIT/ROLLBACK` client transactions.
4. **Triggers:** Existing integrity triggers plus `healix_validate_surgery_status` enforce status/completion rules at the database layer.
5. **Functions:** Existing functions provide availability, dashboard, billing and reporting calculations. Existing `department_performance_report()`, `patient_dashboard()` and `get_dashboard_statistics()` provide computed/statistical results.
6. **Procedures:** `healix_complete_surgery()` is a real PostgreSQL procedure. The surgery completion endpoint calls it; it locks the surgery, validates the actor/state/date, updates the surgery and inserts an audit record atomically.
7. **Complex Queries:** `database/complex_queries.sql` contains four multi-table/aggregation reports.
8. **Appropriate DB Features:** Triggers enforce invariants, functions provide reusable computations, the procedure owns the multi-step surgery workflow, and complex SELECTs are isolated in the reporting layer.
9. **Understand the code:** The project remains modular with routes/controllers/database features separated so each workflow can be explained independently.

## Final database installation / upgrade

For a fresh PostgreSQL database, run the files in this order from Navicat/pgAdmin (or your SQL client):

1. `database/schema.sql`
2. `database/functions.sql`
3. `database/triggers.sql`
4. `database/indexes.sql`
5. `database/data.sql`
6. `database/upgrade.sql`
7. `database/final_upgrade.sql`
8. `database/rules_upgrade.sql`
9. `database/advanced_business_rules.sql`
10. `database/advanced_views.sql`
11. `database/cse216_rules.sql`
12. `database/complex_queries.sql`

Then start the backend with `npm start`. Startup migrations are idempotent and repair/upgrade existing databases.

The `database/` folder contains only these 12 install files plus `verify_cse216_rules.sql` (an optional check script that lists the triggers, functions and procedure required by the CSE216 rules). Old one-off repair scripts were removed; anything they fixed is either built into `schema.sql`/`triggers.sql` or applied automatically by `backend/config/startupMigrations.js`.

The database has **30 tables** (27 from the SQL files + `ambulance`, `ambulance_booking`, `ambulance_distance_map`, which the backend creates on first start) and **7 reporting views** (`advanced_views.sql`). The application itself does not query the views; they are for reports/demo and can be dropped without affecting the app.

### Demo accounts (seed data)
Seeded plain-text passwords are hashed automatically (bcrypt) the first time the backend starts. Log in with the phone number (or `admin1` for the administrator):

| Role | Username | Password |
|---|---|---|
| Admin | `admin1` | `admin123` |
| Patient | `01810000001` | `pass123` |
| Doctor | `01710000002` | `pass123` |
| Reception / department staff | `01910000003` | `pass123` |
| Lab staff | `01910000001` | `pass123` |
| HR staff (creates staff accounts) | `01910000016` | `pass123` |
| Ambulance staff | `01910000017` | `pass123` |

Before running the backend, set your own PostgreSQL password in `backend/.env` (`DB_PASSWORD`).

### Billing workflow
- Doctor completion creates the consultation bill only.
- A hospital-service bill is created only when a billable service is accepted.
- Doctor-suggested lab acceptance immediately schedules the lab and creates/updates the hospital-service bill; no laboratory-staff acceptance is required.
- Consultation charges are never mixed into the hospital-service bill.
- Patient billing endpoints are ownership-protected; the global `/bills` collection is not exposed to patients.
- bKash is a local project sandbox: no external bKash API call is made.

### Surgery permissions
- Assigned doctors may view and complete their own surgeries.
- Surgery assignment/edit/delete is administrative; completed surgeries cannot be edited or deleted.
