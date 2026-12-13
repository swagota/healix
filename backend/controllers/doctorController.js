const pool = require("../config/db");
const bcrypt = require("bcrypt");
const { getCookie, verify } = require("../middleware_auth");


const get_doctors = async (req, res) => {
    try {
        const result = await pool.query(`
            SELECT
                d.doctor_id,
                d.doctor_name,
                d.doctor_gender,
                d.doctor_phone,
                d.doctor_email,
                d.doctor_salary,
                d.consultation_fee,
                d.department_id,
                d.specialization_id,
                drs.assignment_id,
                drs.room_id,
                r.room_no,
                drs.slot_id,
                ts.day,
                ts.start_time,
                ts.end_time
            FROM doctor d
            LEFT JOIN LATERAL (
                SELECT assignment_id, room_id, slot_id
                FROM doctor_room_slot
                WHERE doctor_id = d.doctor_id
                ORDER BY assignment_id
                LIMIT 1
            ) drs ON TRUE
            LEFT JOIN room r ON r.room_id = drs.room_id
            LEFT JOIN time_slot ts ON ts.slot_id = drs.slot_id
            ORDER BY d.doctor_id
        `);

        // /doctors is a public reference endpoint (patients browse doctors
        // before logging in), so it must not expose salaries. Only a logged-in
        // administrator receives doctor_salary.
        const session = verify(getCookie(req, 'healix_session'));
        const isAdmin = session && session.role === 'admin';
        res.json(isAdmin ? result.rows : result.rows.map(({ doctor_salary, ...publicFields }) => publicFields));

    } catch (error) {
        console.error(error);
        res.status(500).json({
            message: "Failed to fetch doctors"
        });
    }
};

const get_doctors_By_id = async (req, res) => {
    try {
        const result = await pool.query(`
            SELECT
                doctor_id,
                doctor_name,
                doctor_gender,
                doctor_phone,
                doctor_email,
                doctor_salary,
                consultation_fee,
                department_id,
                specialization_id
            FROM doctor
            WHERE doctor_id = $1
        `, [req.params.id]);

        if (result.rows.length === 0) {
            return res.status(404).json({
                message: "Doctor not found"
            });
        }

        res.json(result.rows[0]);

    } catch (error) {
        console.error(error);

        res.status(500).json({
            message: "Failed to fetch doctor"
        });
    }

};

const post_doctors = async (req, res) => {
    const client = await pool.connect();
    try {
        const {
            doctor_name,
            doctor_gender,
            doctor_phone,
            doctor_email,
            doctor_password,
            doctor_salary,
            consultation_fee,
            department_id,
            specialization_id,
            room_id,
            slot_id
        } = req.body;

        if (!doctor_name || !doctor_password) {
            return res.status(400).json({
                message: "Doctor name and password are required"
            });
        }
        if (!room_id || !slot_id) {
            return res.status(400).json({
                message: "A permanent room and time slot are required when adding a doctor."
            });
        }

        await client.query('BEGIN');

        // Lock the selected time-slot row so simultaneous admin assignments
        // cannot both pass the availability check for the same slot.
        const slotCheck = await client.query(`
            SELECT slot_id, day, start_time, end_time
            FROM time_slot
            WHERE slot_id = $1
            FOR UPDATE
        `, [slot_id]);
        if (!slotCheck.rows.length) {
            await client.query('ROLLBACK');
            return res.status(400).json({ message: 'Selected time slot was not found.' });
        }

        const roomCheck = await client.query(`
            SELECT room_id, room_no
            FROM room
            WHERE room_id = $1
            FOR UPDATE
        `, [room_id]);
        if (!roomCheck.rows.length) {
            await client.query('ROLLBACK');
            return res.status(400).json({ message: 'Selected room was not found.' });
        }

        // One room + one time slot belongs to only one doctor.
        const occupied = await client.query(`
            SELECT d.doctor_name
            FROM doctor_room_slot drs
            JOIN doctor d ON d.doctor_id = drs.doctor_id
            WHERE drs.room_id = $1
              AND drs.slot_id = $2
            LIMIT 1
            FOR UPDATE OF drs
        `, [room_id, slot_id]);
        if (occupied.rows.length) {
            await client.query('ROLLBACK');
            return res.status(409).json({
                message: `This room and time slot is already assigned to Dr. ${occupied.rows[0].doctor_name}. Please choose another available slot.`
            });
        }

        const hashedPassword = await bcrypt.hash(doctor_password, 10);

        const result = await client.query(`
            INSERT INTO doctor
            (
                doctor_name,
                doctor_gender,
                doctor_phone,
                doctor_email,
                doctor_password,
                doctor_salary,
                consultation_fee,
                department_id,
                specialization_id
            )
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
            RETURNING
                doctor_id,
                doctor_name,
                doctor_gender,
                doctor_phone,
                doctor_email,
                doctor_salary,
                consultation_fee,
                department_id,
                specialization_id
        `, [
            doctor_name,
            doctor_gender,
            doctor_phone,
            doctor_email,
            hashedPassword,
            doctor_salary,
            consultation_fee,
            department_id,
            specialization_id
        ]);

        const doctor = result.rows[0];
        const assignment = await client.query(`
            INSERT INTO doctor_room_slot (doctor_id, room_id, slot_id)
            VALUES ($1, $2, $3)
            RETURNING assignment_id, doctor_id, room_id, slot_id
        `, [doctor.doctor_id, room_id, slot_id]);

        await client.query('COMMIT');

        res.status(201).json({
            ...doctor,
            assignment_id: assignment.rows[0].assignment_id,
            room_id: assignment.rows[0].room_id,
            slot_id: assignment.rows[0].slot_id
        });

    } catch (error) {
        try { await client.query('ROLLBACK'); } catch (_) {}
        console.error(error);

        const msg = error.message || '';
        res.status(
            msg.includes('different department') ||
            msg.includes('Phone number') ||
            msg.includes('already assigned') ||
            error.code === '23505' ? 409 : 500
        ).json({
            message: msg.includes('different department') ? msg
                : msg.includes('Phone number') ? 'This phone number is already registered. Please use a different phone number.'
                : msg.includes('already assigned') ? msg
                : error.code === '23505' ? 'This doctor or schedule assignment already exists.'
                : 'Failed to create doctor'
        });
    } finally {
        client.release();
    }
};

const put_doctors_By_id = async (req, res) => {
    const client = await pool.connect();
    try {
        const {
            doctor_name,
            doctor_gender,
            doctor_phone,
            doctor_email,
            doctor_password,
            doctor_salary,
            consultation_fee,
            department_id,
            specialization_id,
            room_id,
            slot_id
        } = req.body;

        const hashedPassword = doctor_password
            ? await bcrypt.hash(doctor_password, 10)
            : null;

        await client.query('BEGIN');

        const existing = await client.query(`
            SELECT doctor_id FROM doctor WHERE doctor_id=$1 FOR UPDATE
        `, [req.params.id]);
        if (!existing.rows.length) {
            await client.query('ROLLBACK');
            return res.status(404).json({ message: 'Doctor not found' });
        }

        const result = await client.query(`
            UPDATE doctor
            SET
                doctor_name = $1,
                doctor_gender = $2,
                doctor_phone = $3,
                doctor_email = $4,
                doctor_password = COALESCE($5, doctor_password),
                doctor_salary = $6,
                consultation_fee = $7,
                department_id = $8,
                specialization_id = $9
            WHERE doctor_id = $10
            RETURNING
                doctor_id,
                doctor_name,
                doctor_gender,
                doctor_phone,
                doctor_email,
                doctor_salary,
                consultation_fee,
                department_id,
                specialization_id
        `, [
            doctor_name,
            doctor_gender,
            doctor_phone,
            doctor_email,
            hashedPassword,
            doctor_salary,
            consultation_fee,
            department_id,
            specialization_id,
            req.params.id
        ]);

        // If schedule fields are supplied, keep the doctor's permanent
        // assignment synchronized with the edit form.
        if (room_id && slot_id) {
            const slotCheck = await client.query(`
                SELECT slot_id FROM time_slot WHERE slot_id=$1 FOR UPDATE
            `, [slot_id]);
            if (!slotCheck.rows.length) {
                await client.query('ROLLBACK');
                return res.status(400).json({ message: 'Selected time slot was not found.' });
            }
            const roomCheck = await client.query(`
                SELECT room_id FROM room WHERE room_id=$1 FOR UPDATE
            `, [room_id]);
            if (!roomCheck.rows.length) {
                await client.query('ROLLBACK');
                return res.status(400).json({ message: 'Selected room was not found.' });
            }

            const occupied = await client.query(`
                SELECT drs.assignment_id, d.doctor_name
                FROM doctor_room_slot drs
                JOIN doctor d ON d.doctor_id=drs.doctor_id
                WHERE drs.room_id=$1
                  AND drs.slot_id=$2
                  AND drs.doctor_id<>$3
                LIMIT 1
                FOR UPDATE OF drs
            `, [room_id, slot_id, req.params.id]);
            if (occupied.rows.length) {
                await client.query('ROLLBACK');
                return res.status(409).json({
                    message: `This room and time slot is already assigned to Dr. ${occupied.rows[0].doctor_name}. Please choose another available slot.`
                });
            }

            const currentAssignment = await client.query(`
                SELECT assignment_id
                FROM doctor_room_slot
                WHERE doctor_id=$1
                ORDER BY assignment_id
                LIMIT 1
                FOR UPDATE
            `, [req.params.id]);

            if (currentAssignment.rows.length) {
                await client.query(`
                    UPDATE doctor_room_slot
                    SET room_id=$1, slot_id=$2
                    WHERE assignment_id=$3
                `, [room_id, slot_id, currentAssignment.rows[0].assignment_id]);
            } else {
                await client.query(`
                    INSERT INTO doctor_room_slot (doctor_id, room_id, slot_id)
                    VALUES ($1,$2,$3)
                `, [req.params.id, room_id, slot_id]);
            }
        }

        await client.query('COMMIT');
        res.json(result.rows[0]);

    } catch (error) {
        try { await client.query('ROLLBACK'); } catch (_) {}
        console.error(error);
        const msg = error.message || '';
        res.status(
            msg.includes('different department') ||
            msg.includes('Phone number') ||
            msg.includes('already assigned') ||
            error.code === '23505' ? 409 : 500
        ).json({
            message: msg.includes('different department') ? msg
                : msg.includes('Phone number') ? 'This phone number is already registered. Please use a different phone number.'
                : msg.includes('already assigned') ? msg
                : error.code === '23505' ? 'This doctor or schedule assignment already exists.'
                : 'Failed to update doctor'
        });
    } finally {
        client.release();
    }
};

const delete_doctors_By_id = async (req, res) => {
    const client = await pool.connect();
    try {
        const doctorId = Number(req.params.id);
        if (!Number.isInteger(doctorId) || doctorId <= 0) {
            return res.status(400).json({ message: 'Invalid doctor id' });
        }

        await client.query('BEGIN');
        const doctor = await client.query(`
            SELECT doctor_id, doctor_name
            FROM doctor
            WHERE doctor_id = $1
            FOR UPDATE
        `, [doctorId]);
        if (!doctor.rows.length) {
            await client.query('ROLLBACK');
            return res.status(404).json({ message: 'Doctor not found' });
        }

        const refs = await client.query(`
            SELECT
              (SELECT COUNT(*) FROM doctor_room_slot WHERE doctor_id=$1) AS room_slots,
              (SELECT COUNT(*) FROM appointment a JOIN doctor_room_slot d ON d.assignment_id=a.assignment_id WHERE d.doctor_id=$1) AS appointments,
              (SELECT COUNT(*) FROM surgery WHERE doctor_id=$1) AS surgeries,
              (SELECT COUNT(*) FROM visit_lab_suggestion WHERE doctor_id=$1) AS lab_suggestions,
              (SELECT COUNT(*) FROM visit_admission_suggestion WHERE doctor_id=$1) AS admission_suggestions
        `, [doctorId]);
        const r = refs.rows[0];
        const labels = [];
        if (+r.appointments) labels.push(`${r.appointments} appointment(s)`);
        if (+r.surgeries) labels.push(`${r.surgeries} surgery record(s)`);
        if (+r.lab_suggestions) labels.push(`${r.lab_suggestions} lab recommendation(s)`);
        if (+r.admission_suggestions) labels.push(`${r.admission_suggestions} admission recommendation(s)`);

        // An unused doctor may safely be deleted after releasing their
        // permanent room/time-slot assignments. Clinical history is never
        // cascaded away.
        if (labels.length) {
            await client.query('ROLLBACK');
            return res.status(409).json({
                message: `Doctor cannot be deleted because clinical history exists: ${labels.join(', ')}. Preserve the records instead of deleting the doctor.`,
                dependencies: r
            });
        }

        await client.query(`DELETE FROM doctor_room_slot WHERE doctor_id=$1`, [doctorId]);
        const result = await client.query(`
            DELETE FROM doctor WHERE doctor_id=$1
            RETURNING doctor_id, doctor_name
        `, [doctorId]);
        await client.query('COMMIT');
        return res.json({ message: 'Doctor deleted successfully', doctor: result.rows[0] });
    } catch (error) {
        try { await client.query('ROLLBACK'); } catch (_) {}
        console.error(error);
        return res.status(error.code === '23503' ? 409 : 500).json({
            message: error.code === '23503'
                ? 'Doctor cannot be deleted because another hospital record still references this doctor.'
                : 'Failed to delete doctor'
        });
    } finally {
        client.release();
    }
};

const get_doctors_By_id_appointments = async (req, res) => {
    try {
        const doctorId = req.params.id;

        const result = await pool.query(`
            SELECT
                a.appointment_id,
                a.appointment_date,
                a.status,
                a.queue_number,
                a.visit_start_time,
                a.visit_end_time,
                a.completed_at,
                d.consultation_fee,

                p.patient_id,
                p.patient_name,
                p.patient_phone,

                d.doctor_id,
                d.doctor_name,

                dept.department_name,
                sp.specialization_name,

                r.room_no,
                ts.day,
                ts.start_time,
                ts.end_time

            FROM appointment a

            JOIN patient p
                ON a.patient_id = p.patient_id

            JOIN doctor_room_slot drs
                ON a.assignment_id = drs.assignment_id

            JOIN doctor d
                ON drs.doctor_id = d.doctor_id

            LEFT JOIN department dept
                ON d.department_id = dept.department_id

            LEFT JOIN specialization sp
                ON d.specialization_id = sp.specialization_id

            JOIN room r
                ON drs.room_id = r.room_id

            JOIN time_slot ts
                ON drs.slot_id = ts.slot_id

            WHERE d.doctor_id = $1

            ORDER BY a.appointment_date
        `, [doctorId]);

        res.json(result.rows);

    } catch (error) {
        console.error(error);

        res.status(500).json({
            message: "Failed to fetch doctor appointments"
        });
    }

};

const get_doctors_By_id_patients = async (req, res) => {
    try {
        const doctorId = req.params.id;

        const result = await pool.query(`
            SELECT
                p.patient_id,
                p.patient_name,
                p.patient_gender,
                p.dob,
                p.patient_phone,
                p.address,
                p.blood_group,
                COALESCE(pa.department_names, '—') AS department_names,
                COALESCE(pa.doctor_names, '—') AS doctor_names
            FROM patient p
            LEFT JOIN (
                SELECT
                    a.patient_id,
                    STRING_AGG(DISTINCT dept.department_name, ', ' ORDER BY dept.department_name) AS department_names,
                    STRING_AGG(DISTINCT d.doctor_name, ', ' ORDER BY d.doctor_name) AS doctor_names
                FROM appointment a
                JOIN doctor_room_slot drs ON a.assignment_id = drs.assignment_id
                JOIN doctor d ON drs.doctor_id = d.doctor_id
                LEFT JOIN department dept ON d.department_id = dept.department_id
                GROUP BY a.patient_id
            ) pa ON pa.patient_id = p.patient_id
            ORDER BY p.patient_id
        `);

        res.json(result.rows);
    } catch (error) {
        console.error(error);
        res.status(500).json({ message: "Failed to fetch doctor patient list" });
    }
};

const get_doctors_By_id_patient_history = async (req, res) => {
    try {
        const doctorId = req.params.id;
        const patientId = req.params.patientId;

        const access = await pool.query(`
            SELECT 1
            FROM appointment a
            JOIN doctor_room_slot drs ON a.assignment_id = drs.assignment_id
            WHERE drs.doctor_id = $1 AND a.patient_id = $2
            LIMIT 1
        `, [doctorId, patientId]);

        if (access.rows.length === 0) {
            return res.status(403).json({ message: "This patient has no appointment relationship with this doctor" });
        }

        const result = await pool.query(`
            SELECT
                mr.record_id,
                mr.diagnosis,
                mr.treatment,
                mr.admission_date,
                p.patient_id,
                p.patient_name
            FROM medical_record mr
            JOIN patient p ON mr.patient_id = p.patient_id
            WHERE mr.patient_id = $1
            ORDER BY mr.admission_date DESC NULLS LAST, mr.record_id DESC
        `, [patientId]);

        res.json(result.rows);
    } catch (error) {
        console.error(error);
        res.status(500).json({ message: "Failed to fetch patient medical history" });
    }
};

const get_doctors_By_id_surgeries = async (req, res) => {
    try {
        const doctorId = req.params.id;

        const result = await pool.query(`
            SELECT
                s.surgery_id,
                s.surgery_name,
                s.surgery_type,
                s.status,
                s.cost,
                s.surgery_date,

                p.patient_id,
                p.patient_name,
                p.patient_phone,

                d.doctor_id,
                d.doctor_name,
                d.doctor_phone

            FROM surgery s

            JOIN patient p
                ON s.patient_id = p.patient_id

            JOIN doctor d
                ON s.doctor_id = d.doctor_id

            WHERE s.doctor_id = $1

            ORDER BY s.surgery_date
        `, [doctorId]);

        res.json(result.rows);

    } catch (error) {
        console.error(error);

        res.status(500).json({
            message: "Failed to fetch doctor surgeries"
        });
    }

};

const put_doctor_consultation_fee = async (req, res) => {
    try {
        // Consultation fee is controlled by the doctor themselves (or admin), never by staff.
        if (!req.user || !['doctor', 'admin'].includes(req.user.role)) {
            return res.status(403).json({ message: 'Only the doctor or admin can update consultation fee.' });
        }
        if (req.user.role === 'doctor' && Number(req.user.id) !== Number(req.params.id)) {
            return res.status(403).json({ message: 'A doctor can update only their own consultation fee.' });
        }
        const fee = Number(req.body?.consultation_fee);
        if (!Number.isFinite(fee) || fee < 0) return res.status(400).json({ message: 'Consultation fee must be a non-negative number.' });
        const result = await pool.query(`UPDATE doctor SET consultation_fee=$1 WHERE doctor_id=$2 RETURNING doctor_id, doctor_name, consultation_fee`, [fee, req.params.id]);
        if (!result.rows.length) return res.status(404).json({ message: 'Doctor not found' });
        res.json({ message: 'Consultation fee updated.', doctor: result.rows[0] });
    } catch (error) { console.error(error); res.status(400).json({ message: error.message || 'Failed to update consultation fee' }); }
};

module.exports = {
    get_doctors,
    get_doctors_By_id,
    post_doctors,
    put_doctors_By_id,
    delete_doctors_By_id,
    get_doctors_By_id_appointments,
    get_doctors_By_id_patients,
    get_doctors_By_id_patient_history,
    get_doctors_By_id_surgeries,
    put_doctor_consultation_fee,
};
