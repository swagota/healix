# HEALIX — CSE216 Rules Checklist

## Rule 1 — User Authentication
- HMAC-signed session cookie: `backend/middleware_auth.js`
- HttpOnly + SameSite cookie
- Expiration enforced
- Role and object ownership checked server-side

## Rule 2 — Authentication Validation
- `authenticate` and `authorize` are registered before protected application routes.
- Login/registration are public entry points because a user cannot authenticate before logging in.
- Public GET endpoints are read-only facility/reference endpoints.
- Debug database-test endpoint is protected.

## Rule 3 — Explicit Transaction Control
- `backend/middleware_transaction.js` starts `BEGIN` for every POST/PUT/PATCH/DELETE request.
- The transaction is committed on 2xx/3xx and rolled back on 4xx/5xx **before the response is sent** (the response is held until COMMIT/ROLLBACK finishes). A failed commit is reported to the client as HTTP 500.
- `backend/config/db.js` uses `AsyncLocalStorage` to route ordinary `pool.query()` DML through the request transaction client.
- Existing high-contention workflows retain explicit client transactions with their own `BEGIN/COMMIT/ROLLBACK`.
- `backend/hash-passwords.js` is also explicitly transactional.
- Verified: a duplicate-phone registration returns 409 and leaves the row count unchanged; 25 consecutive POSTs were each visible in the database the instant the response arrived.

## Rule 4 — Triggers
Existing meaningful triggers cover doctor assignment, appointment date validation, bed availability, bill totals, prescription stock and staff/phone validation. The surgery completion/status trigger prevents bypassing the approved completion workflow.

## Rule 5 — Functions
Existing PostgreSQL functions provide availability, dashboard, patient, billing and reporting computations. Examples: `get_doctor_availability`, `patient_dashboard`, `department_performance_report`, `get_dashboard_statistics`.

## Rule 6 — Procedure
`healix_complete_surgery(p_surgery_id, p_actor_role, p_actor_id)` is a real PostgreSQL procedure. It:
1. locks the surgery row,
2. validates actor ownership/administrator authority,
3. validates current status and scheduled date,
4. updates surgery completion state, and
5. inserts a completion audit row.

The backend calls it with `CALL healix_complete_surgery(...)`.

## Rule 7 — Complex Queries
`database/complex_queries.sql` contains four reports using multiple tables and aggregation:
1. doctor workload/revenue,
2. ward occupancy,
3. patient hospital-service billing,
4. laboratory workload.

## Rule 8 — Appropriate Database Features
- Trigger = invariant/integrity enforcement.
- Function = reusable computation/reporting logic.
- Procedure = multi-table transactional workflow.
- Complex SELECT = reporting/analytics.
- No database feature is used merely to replace ordinary frontend presentation logic.

