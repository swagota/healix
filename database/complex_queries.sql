
WITH appointment_revenue AS (
    SELECT appointment_id,
           SUM(total_amount) FILTER (WHERE UPPER(COALESCE(payment_status,'')) IN ('PAID','COMPLETED')) AS collected
    FROM bill
    GROUP BY appointment_id
)
SELECT
    d.doctor_id,
    d.doctor_name,
    COALESCE(dep.department_name, 'Unassigned') AS department_name,
    COUNT(a.appointment_id) AS total_appointments,
    COUNT(a.appointment_id) FILTER (WHERE UPPER(COALESCE(a.status,'')) = 'COMPLETED') AS completed_appointments,
    COUNT(a.appointment_id) FILTER (WHERE UPPER(COALESCE(a.status,'')) = 'CANCELLED') AS cancelled_appointments,
    COALESCE(SUM(ar.collected), 0) AS collected_revenue
FROM doctor d
LEFT JOIN department dep ON dep.department_id = d.department_id
LEFT JOIN doctor_room_slot drs ON drs.doctor_id = d.doctor_id
LEFT JOIN appointment a ON a.assignment_id = drs.assignment_id
LEFT JOIN appointment_revenue ar ON ar.appointment_id = a.appointment_id
GROUP BY d.doctor_id, d.doctor_name, dep.department_name
ORDER BY completed_appointments DESC, d.doctor_name;

SELECT
    w.ward_id,
    w.ward_name,
    w.ward_type,
    w.total_bed,
    w.available_bed,
    COUNT(ba.bed_assignment_id) FILTER (WHERE UPPER(COALESCE(ba.status,'')) = 'ADMITTED') AS occupied_beds,
    ROUND(
      CASE WHEN w.total_bed > 0
           THEN (w.total_bed - w.available_bed) * 100.0 / w.total_bed
           ELSE 0 END, 2
    ) AS occupancy_percent,
    COUNT(DISTINCT ba.patient_id) FILTER (WHERE UPPER(COALESCE(ba.status,'')) = 'ADMITTED') AS active_patients
FROM ward w
LEFT JOIN bed_assignment ba ON ba.ward_id = w.ward_id
GROUP BY w.ward_id, w.ward_name, w.ward_type, w.total_bed, w.available_bed
ORDER BY occupancy_percent DESC, w.ward_name;

WITH service_totals AS (
    SELECT
        vsb.appointment_id,
        SUM(bi.amount) AS service_total,
        SUM(bi.amount) FILTER (WHERE UPPER(COALESCE(b.payment_status,'')) IN ('PAID','COMPLETED')) AS paid_service_total
    FROM visit_service_bill vsb
    JOIN bill b ON b.bill_id = vsb.bill_id
    LEFT JOIN bill_item bi ON bi.bill_id = b.bill_id
    WHERE vsb.consultation_excluded = TRUE
    GROUP BY vsb.appointment_id
), lab_counts AS (
    SELECT appointment_id,
           COUNT(*) FILTER (WHERE UPPER(COALESCE(status,'')) = 'ACCEPTED') AS accepted_lab_services
    FROM visit_lab_suggestion
    GROUP BY appointment_id
), admission_counts AS (
    SELECT appointment_id,
           COUNT(*) FILTER (WHERE UPPER(COALESCE(status,'')) = 'ACCEPTED') AS accepted_admissions
    FROM visit_admission_suggestion
    GROUP BY appointment_id
)
SELECT
    p.patient_id,
    p.patient_name,
    COUNT(DISTINCT a.appointment_id) AS visits,
    COALESCE(SUM(lc.accepted_lab_services),0) AS accepted_lab_services,
    COALESCE(SUM(ac.accepted_admissions),0) AS accepted_admissions,
    COALESCE(SUM(st.service_total),0) AS hospital_service_total,
    COALESCE(SUM(st.paid_service_total),0) AS paid_service_total,
    GREATEST(COALESCE(SUM(st.service_total),0) - COALESCE(SUM(st.paid_service_total),0),0) AS outstanding_service_total
FROM patient p
LEFT JOIN appointment a ON a.patient_id = p.patient_id
LEFT JOIN service_totals st ON st.appointment_id = a.appointment_id
LEFT JOIN lab_counts lc ON lc.appointment_id = a.appointment_id
LEFT JOIN admission_counts ac ON ac.appointment_id = a.appointment_id
GROUP BY p.patient_id, p.patient_name
ORDER BY outstanding_service_total DESC, p.patient_name;
SELECT
    lt.test_id,
    lt.test_name,
    COUNT(lr.request_id) AS total_requests,
    COUNT(lr.request_id) FILTER (WHERE UPPER(COALESCE(lr.status,'')) = 'SCHEDULED') AS scheduled_requests,
    COUNT(lr.request_id) FILTER (WHERE UPPER(COALESCE(lr.status,'')) = 'COMPLETED') AS completed_requests,
    COUNT(DISTINCT s.staff_id) FILTER (WHERE s.role = 'LAB_STAFF') AS lab_staff_assigned,
    COALESCE(MAX(lt.cost),0) AS test_cost
FROM lab_test lt
LEFT JOIN lab_request lr ON lr.test_id = lt.test_id
LEFT JOIN staff s ON s.staff_id = lr.staff_id AND s.role = 'LAB_STAFF'
GROUP BY lt.test_id, lt.test_name
ORDER BY total_requests DESC, lt.test_name;
