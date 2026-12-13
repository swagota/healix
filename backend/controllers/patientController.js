const pool = require("../config/db");
const { AWAITING_DISCHARGE_SQL } = require("../services/wardBilling");
const bcrypt = require("bcrypt");


const get_patients = async (req, res) => {
    try {
        const result = await pool.query(`
            SELECT
                patient_id,
                patient_name,
                patient_gender,
                dob,
                patient_phone,
                address,
                blood_group
            FROM patient
            ORDER BY patient_id
        `);

        res.json(result.rows);

    } catch (error) {
        console.error(error);

        res.status(500).json({
            message: "Failed to fetch patients"
        });
    }

};

const get_patients_By_id = async (req, res) => {
    try {
        const result = await pool.query(`
            SELECT
                patient_id,
                patient_name,
                patient_gender,
                dob,
                patient_phone,
                address,
                blood_group
            FROM patient
            WHERE patient_id = $1
        `, [req.params.id]);

        if (result.rows.length === 0) {
            return res.status(404).json({
                message: "Patient not found"
            });
        }

        res.json(result.rows[0]);

    } catch (error) {
        console.error(error);

        res.status(500).json({
            message: "Failed to fetch patient"
        });
    }

};

const post_patients = async (req, res) => {
    try {
        const {
            patient_name,
            patient_gender,
            dob,
            patient_phone,
            address,
            blood_group,
            patient_password
        } = req.body;

        if (!patient_name || !patient_password) {
            return res.status(400).json({
                message: "Patient name and password are required"
            });
        }

        const hashedPassword = await bcrypt.hash(
            patient_password,
            10
        );

        const result = await pool.query(`
            INSERT INTO patient
            (
                patient_name,
                patient_gender,
                dob,
                patient_phone,
                address,
                blood_group,
                patient_password
            )
            VALUES ($1,$2,$3,$4,$5,$6,$7)
            RETURNING
                patient_id,
                patient_name,
                patient_gender,
                dob,
                patient_phone,
                address,
                blood_group
        `, [
            patient_name,
            patient_gender,
            dob,
            patient_phone,
            address,
            blood_group,
            hashedPassword
        ]);

        res.status(201).json(result.rows[0]);

    } catch (error) {
        console.error(error);

        const msg = error.message || '';
        res.status(msg.includes('Phone number') || error.code === '23505' ? 409 : 500).json({
            message: msg.includes('Phone number') ? 'This phone number is already registered. Please use a different phone number.' : 'Failed to create patient'
        });
    }

};

const put_patients_By_id = async (req, res) => {
    try {
        const {
            patient_name,
            patient_gender,
            dob,
            patient_phone,
            address,
            blood_group,
            patient_password
        } = req.body;

        let result;

        if (patient_password) {

            const hashedPassword = await bcrypt.hash(
                patient_password,
                10
            );

            result = await pool.query(`
                UPDATE patient
                SET
                    patient_name = $1,
                    patient_gender = $2,
                    dob = $3,
                    patient_phone = $4,
                    address = $5,
                    blood_group = $6,
                    patient_password = $7
                WHERE patient_id = $8
                RETURNING
                    patient_id,
                    patient_name,
                    patient_gender,
                    dob,
                    patient_phone,
                    address,
                    blood_group
            `, [
                patient_name,
                patient_gender,
                dob,
                patient_phone,
                address,
                blood_group,
                hashedPassword,
                req.params.id
            ]);

        } else {

            result = await pool.query(`
                UPDATE patient
                SET
                    patient_name = $1,
                    patient_gender = $2,
                    dob = $3,
                    patient_phone = $4,
                    address = $5,
                    blood_group = $6
                WHERE patient_id = $7
                RETURNING
                    patient_id,
                    patient_name,
                    patient_gender,
                    dob,
                    patient_phone,
                    address,
                    blood_group
            `, [
                patient_name,
                patient_gender,
                dob,
                patient_phone,
                address,
                blood_group,
                req.params.id
            ]);
        }

        if (result.rows.length === 0) {
            return res.status(404).json({
                message: "Patient not found"
            });
        }

        res.json(result.rows[0]);

    } catch (error) {
        console.error(error);

        const msg = error.message || '';
        res.status(msg.includes('Phone number') || error.code === '23505' ? 409 : 500).json({
            message: msg.includes('Phone number') ? 'This phone number is already registered. Please use a different phone number.' : 'Failed to update patient'
        });
    }

};

const delete_patients_By_id = async (req, res) => {
    const client = await pool.connect();
    try {
        const patientId = Number(req.params.id);
        if (!Number.isInteger(patientId) || patientId <= 0) {
            return res.status(400).json({ message: 'Invalid patient id' });
        }

        await client.query('BEGIN');
        const patient = await client.query(`
            SELECT patient_id, patient_name, patient_gender, dob,
                   patient_phone, address, blood_group
            FROM patient
            WHERE patient_id = $1
            FOR UPDATE
        `, [patientId]);
        if (!patient.rows.length) {
            await client.query('ROLLBACK');
            return res.status(404).json({ message: 'Patient not found' });
        }

        // Never cascade-delete hospital history. If any clinical/billing
        // record still references the patient, preserve the history and give
        // the administrator a precise reason instead of exposing PostgreSQL's
        // raw foreign-key error.
        const refs = await client.query(`
            SELECT
              (SELECT COUNT(*) FROM appointment WHERE patient_id=$1) AS appointments,
              (SELECT COUNT(*) FROM medical_record WHERE patient_id=$1) AS medical_records,
              (SELECT COUNT(*) FROM surgery WHERE patient_id=$1) AS surgeries,
              (SELECT COUNT(*) FROM bed_assignment WHERE patient_id=$1) AS bed_assignments,
              (SELECT COUNT(*) FROM visit_lab_suggestion WHERE patient_id=$1) AS lab_suggestions,
              (SELECT COUNT(*) FROM visit_admission_suggestion WHERE patient_id=$1) AS admission_suggestions,
              (SELECT COUNT(*) FROM lab_request WHERE patient_id=$1) AS lab_requests,
              (SELECT COUNT(*) FROM ambulance_booking WHERE patient_id=$1) AS ambulance_bookings
        `, [patientId]);
        const r = refs.rows[0];
        const labels = [];
        if (+r.appointments) labels.push(`${r.appointments} appointment(s)`);
        if (+r.medical_records) labels.push(`${r.medical_records} medical record(s)`);
        if (+r.surgeries) labels.push(`${r.surgeries} surgery record(s)`);
        if (+r.bed_assignments) labels.push(`${r.bed_assignments} bed assignment(s)`);
        if (+r.lab_suggestions) labels.push(`${r.lab_suggestions} lab recommendation(s)`);
        if (+r.admission_suggestions) labels.push(`${r.admission_suggestions} admission recommendation(s)`);
        if (+r.lab_requests) labels.push(`${r.lab_requests} lab request(s)`);
        if (+r.ambulance_bookings) labels.push(`${r.ambulance_bookings} ambulance booking(s)`);

        if (labels.length) {
            await client.query('ROLLBACK');
            return res.status(409).json({
                message: `Patient cannot be deleted because hospital history exists: ${labels.join(', ')}. Preserve the records instead of deleting the patient.`,
                dependencies: r
            });
        }

        const result = await client.query(`
            DELETE FROM patient WHERE patient_id = $1
            RETURNING patient_id, patient_name, patient_gender, dob,
                      patient_phone, address, blood_group
        `, [patientId]);
        await client.query('COMMIT');
        return res.json({ message: 'Patient deleted successfully', patient: result.rows[0] });
    } catch (error) {
        try { await client.query('ROLLBACK'); } catch (_) {}
        console.error(error);
        return res.status(error.code === '23503' ? 409 : 500).json({
            message: error.code === '23503'
                ? 'Patient cannot be deleted because another hospital record still references this patient.'
                : 'Failed to delete patient'
        });
    } finally {
        client.release();
    }
};

const get_patients_By_id_appointments = async (req, res) => {
    try {
        const patientId = req.params.id;

        const result = await pool.query(`
            SELECT
                a.appointment_id,
                a.appointment_date,
                a.status,
                a.queue_number,
                a.visit_start_time,
                a.visit_end_time,
                a.completed_at,

                d.doctor_id,
                d.doctor_name,
                d.doctor_phone,

                dep.department_name,
                s.specialization_name,

                r.room_no,
                ts.day,
                ts.start_time,
                ts.end_time

            FROM appointment a

            JOIN doctor_room_slot drs
                ON a.assignment_id = drs.assignment_id

            JOIN doctor d
                ON drs.doctor_id = d.doctor_id

            LEFT JOIN department dep
                ON d.department_id = dep.department_id

            LEFT JOIN specialization s
                ON d.specialization_id = s.specialization_id

            JOIN room r
                ON drs.room_id = r.room_id

            JOIN time_slot ts
                ON drs.slot_id = ts.slot_id

            WHERE a.patient_id = $1

            ORDER BY a.appointment_date DESC
        `, [patientId]);

        res.json(result.rows);

    } catch (error) {
        console.error(error);

        res.status(500).json({
            message: "Failed to fetch patient appointments"
        });
    }

};

const get_patients_By_id_medical_records = async (req, res) => {
    try {
        const patientId = req.params.id;

        const result = await pool.query(`
            SELECT
                record_id,
                diagnosis,
                treatment,
                admission_date
            FROM medical_record
            WHERE patient_id = $1
            ORDER BY admission_date DESC
        `, [patientId]);

        res.json(result.rows);

    } catch (error) {
        console.error(error);

        res.status(500).json({
            message: "Failed to fetch patient medical records"
        });
    }

};

const get_patients_By_id_prescriptions = async (req, res) => {
    try {
        const patientId = req.params.id;

        const result = await pool.query(`
            SELECT
                pr.prescription_id,
                pr.date,
                pr.advice,
                mr.record_id,
                mr.diagnosis
            FROM prescription pr
            JOIN medical_record mr
                ON pr.record_id = mr.record_id
            WHERE mr.patient_id = $1
            ORDER BY pr.date DESC
        `, [patientId]);

        res.json(result.rows);

    } catch (error) {
        console.error(error);

        res.status(500).json({
            message: "Failed to fetch patient prescriptions"
        });
    }

};

const get_patients_By_id_prescriptions_details = async (req, res) => {
    try {
        const patientId = req.params.id;

        const result = await pool.query(`
            SELECT
                pr.prescription_id,
                pr.date,
                pr.advice,

                mr.record_id,
                mr.diagnosis,
                mr.treatment,

                m.medicine_id,
                m.medicine_name,
                m.generic_name,
                m.unit_price,

                pm.dosage,
                pm.duration,
                pm.frequency

            FROM prescription pr

            JOIN medical_record mr
                ON pr.record_id = mr.record_id

            JOIN prescription_medicine pm
                ON pr.prescription_id = pm.prescription_id

            JOIN medicine m
                ON pm.medicine_id = m.medicine_id

            WHERE mr.patient_id = $1

            ORDER BY pr.date DESC, m.medicine_id
        `, [patientId]);

        res.json(result.rows);

    } catch (error) {
        console.error(error);

        res.status(500).json({
            message: "Failed to fetch patient prescription details"
        });
    }

};

const get_patients_By_id_bills = async (req, res) => {
    try {
        const patientId = req.params.id;

        const result = await pool.query(`
            SELECT
                b.bill_id,
                b.total_amount,
                b.payment_method,
                b.payment_status,
                b.payment_date,
                b.lab_request_id,

                a.appointment_id,
                a.appointment_date,

                d.doctor_id,
                d.doctor_name,
                ab.booking_id AS ambulance_booking_id,
                ab.pickup_location,
                ab.destination,
                ab.actual_distance_km,
                ab.rate_per_km,
                lr.request_id AS lab_request_id_ref,
                lr.request_date AS lab_request_date,
                lr.status AS lab_request_status,
                lt.test_name AS lab_test_name,
                (SELECT string_agg(DISTINCT bi.item_type, ', ' ORDER BY bi.item_type)
                 FROM bill_item bi WHERE bi.bill_id=b.bill_id) AS service_type,
                (SELECT SUM(bi.amount) FROM bill_item bi
                 WHERE bi.bill_id=b.bill_id AND UPPER(bi.item_type)='CONSULTATION') AS consultation_fee,
                (SELECT string_agg(DISTINCT bi.description, '; ' ORDER BY bi.description)
                 FROM bill_item bi WHERE bi.bill_id=b.bill_id) AS service_description,
                ${AWAITING_DISCHARGE_SQL('b.bill_id')} AS awaiting_discharge

            FROM bill b

            LEFT JOIN appointment a
                ON b.appointment_id = a.appointment_id

            LEFT JOIN visit_service_bill vsb
                ON vsb.bill_id = b.bill_id

            LEFT JOIN appointment va
                ON va.appointment_id = vsb.appointment_id

            LEFT JOIN doctor_room_slot drs
                ON a.assignment_id = drs.assignment_id

            LEFT JOIN doctor d
                ON drs.doctor_id = d.doctor_id

            LEFT JOIN ambulance_booking ab
                ON b.ambulance_booking_id = ab.booking_id

            LEFT JOIN lab_request lr
                ON b.lab_request_id = lr.request_id
            LEFT JOIN lab_test lt
                ON lr.test_id = lt.test_id

            WHERE COALESCE(a.patient_id, va.patient_id, ab.patient_id, lr.patient_id) = $1

            ORDER BY b.bill_id DESC
        `, [patientId]);

        res.json(result.rows);

    } catch (error) {
        console.error(error);

        res.status(500).json({
            message: "Failed to fetch patient bills"
        });
    }

};

const get_patients_By_id_surgeries = async (req, res) => {
    try {
        const patientId = req.params.id;

        const result = await pool.query(`
            SELECT
                s.surgery_id,
                s.surgery_name,
                s.surgery_type,
                s.status,
                s.cost,
                s.surgery_date,

                d.doctor_id,
                d.doctor_name,
                d.doctor_phone,
                d.doctor_email

            FROM surgery s

            JOIN doctor d
                ON s.doctor_id = d.doctor_id

            WHERE s.patient_id = $1

            ORDER BY s.surgery_id DESC
        `, [patientId]);

        res.json(result.rows);

    } catch (error) {
        console.error(error);

        res.status(500).json({
            message: "Failed to fetch patient surgeries"
        });
    }

};

module.exports = {
    get_patients,
    get_patients_By_id,
    post_patients,
    put_patients_By_id,
    delete_patients_By_id,
    get_patients_By_id_appointments,
    get_patients_By_id_medical_records,
    get_patients_By_id_prescriptions,
    get_patients_By_id_prescriptions_details,
    get_patients_By_id_bills,
    get_patients_By_id_surgeries
};
