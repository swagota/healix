const pool = require("../config/db");
const { isAwaitingDischarge, AWAITING_DISCHARGE_SQL, WARD_UNPAYABLE_MESSAGE } = require("../services/wardBilling");


const get_bills = async (req, res) => {
    try {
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
                a.status AS appointment_status,

                p.patient_id,
                p.patient_name,

                d.doctor_id,
                d.doctor_name,
                b.ambulance_booking_id,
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

            LEFT JOIN ambulance_booking ab
                ON b.ambulance_booking_id = ab.booking_id

            LEFT JOIN lab_request lr
                ON b.lab_request_id = lr.request_id
            LEFT JOIN lab_test lt
                ON lr.test_id = lt.test_id

            JOIN patient p
                ON p.patient_id = COALESCE(a.patient_id, va.patient_id, ab.patient_id, lr.patient_id)

            LEFT JOIN doctor_room_slot drs
                ON a.assignment_id = drs.assignment_id

            LEFT JOIN doctor d
                ON drs.doctor_id = d.doctor_id

            ORDER BY b.bill_id
        `);

        res.json(result.rows);

    } catch (error) {
        console.error(error);

        res.status(500).json({
            message: "Failed to fetch bills"
        });
    }

};

const get_bills_By_id = async (req, res) => {
    try {
        const billId = req.params.id;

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
                a.status AS appointment_status,

                p.patient_id,
                p.patient_name,

                d.doctor_id,
                d.doctor_name,
                b.ambulance_booking_id,
                ab.pickup_location,
                ab.destination,
                ab.actual_distance_km,
                ab.rate_per_km,
                lr.request_id AS lab_request_id_ref,
                lr.request_date AS lab_request_date,
                lr.status AS lab_request_status,
                lt.test_name AS lab_test_name,
                d.consultation_fee

            FROM bill b

            LEFT JOIN appointment a
                ON b.appointment_id = a.appointment_id

            LEFT JOIN visit_service_bill vsb
                ON vsb.bill_id = b.bill_id

            LEFT JOIN appointment va
                ON va.appointment_id = vsb.appointment_id

            LEFT JOIN ambulance_booking ab
                ON b.ambulance_booking_id = ab.booking_id

            LEFT JOIN lab_request lr
                ON b.lab_request_id = lr.request_id

            JOIN patient p
                ON p.patient_id = COALESCE(a.patient_id, va.patient_id, ab.patient_id, lr.patient_id)

            LEFT JOIN lab_test lt
                ON lr.test_id = lt.test_id

            LEFT JOIN doctor_room_slot drs
                ON a.assignment_id = drs.assignment_id

            LEFT JOIN doctor d
                ON drs.doctor_id = d.doctor_id

            WHERE b.bill_id = $1
        `, [billId]);

        if (result.rows.length === 0) {
            return res.status(404).json({
                message: "Bill not found"
            });
        }

        res.json(result.rows[0]);

    } catch (error) {
        console.error(error);

        res.status(500).json({
            message: "Failed to fetch bill"
        });
    }

};

const post_bills = async (req, res) => {
    try {
        const {
            total_amount,
            payment_method,
            payment_status,
            payment_date,
            appointment_id,
            lab_request_id
        } = req.body;

        if (total_amount === undefined || total_amount === null || (!appointment_id && !lab_request_id)) {
            return res.status(400).json({
                message: "total_amount and either appointment_id or lab_request_id are required"
            });
        }

        const result = await pool.query(`
            INSERT INTO bill
            (
                total_amount,
                payment_method,
                payment_status,
                payment_date,
                appointment_id,
                lab_request_id
            )
            VALUES ($1, $2, $3, $4, $5, $6)
            RETURNING *
        `, [
            total_amount,
            payment_method,
            payment_status || "Pending",
            payment_date,
            appointment_id || null,
            lab_request_id || null
        ]);

        res.status(201).json(result.rows[0]);

    } catch (error) {
        console.error(error);

        // uq_bill_one_per_appointment: an appointment can only have one bill.
        if (error.code === '23505') {
            return res.status(409).json({
                message: "A bill already exists for this appointment/lab request."
            });
        }

        res.status(500).json({
            message: "Failed to create bill"
        });
    }

};

const put_bills_By_id = async (req, res) => {
    try {
        const billId = req.params.id;

        // Once a bill is Paid/Completed, its payment status is permanently locked.
        // This applies to every user through this endpoint, including admin.
        const currentBill = await pool.query(
            `SELECT bill_id, payment_status FROM bill WHERE bill_id = $1`,
            [billId]
        );
        if (currentBill.rows.length === 0) {
            return res.status(404).json({ message: "Bill not found" });
        }
        const currentStatus = String(currentBill.rows[0].payment_status || '').trim().toUpperCase();
        if (currentStatus === 'PAID' || currentStatus === 'COMPLETED') {
            return res.status(403).json({ message: "Paid bills cannot be changed." });
        }

        const {
            total_amount,
            payment_method,
            payment_status,
            payment_date,
            appointment_id,
            lab_request_id
        } = req.body;

        if (['PAID', 'COMPLETED'].includes(String(payment_status || '').trim().toUpperCase())
            && await isAwaitingDischarge(billId)) {
            return res.status(409).json({ code: 'AWAITING_DISCHARGE', message: WARD_UNPAYABLE_MESSAGE });
        }

        const result = await pool.query(`
            UPDATE bill
            SET
                total_amount = COALESCE($1, total_amount),
                payment_method = COALESCE($2, payment_method),
                payment_status = COALESCE($3, payment_status),
                payment_date = COALESCE($4, payment_date),
                appointment_id = COALESCE($5, appointment_id),
                lab_request_id = COALESCE($6, lab_request_id)
            WHERE bill_id = $7
            RETURNING *
        `, [
            total_amount,
            payment_method,
            payment_status,
            payment_date,
            appointment_id,
            lab_request_id,
            billId
        ]);

        if (result.rows.length === 0) {
            return res.status(404).json({
                message: "Bill not found"
            });
        }

        res.json(result.rows[0]);

    } catch (error) {
        console.error(error);

        res.status(500).json({
            message: "Failed to update bill"
        });
    }

};

const delete_bills_By_id = async (req, res) => {
    try {
        const billId = req.params.id;

        const result = await pool.query(`
            DELETE FROM bill
            WHERE bill_id = $1
            RETURNING *
        `, [billId]);

        if (result.rows.length === 0) {
            return res.status(404).json({
                message: "Bill not found"
            });
        }

        res.json({
            message: "Bill deleted successfully",
            bill: result.rows[0]
        });

    } catch (error) {
        console.error(error);

        res.status(500).json({
            message: "Failed to delete bill"
        });
    }

};


const sandbox_pay_bill = async (req, res) => {
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const billId = Number(req.params.id);
        const patientId = Number(req.user?.id);
        const bkashNumber = String(req.body?.bkash_number || '').replace(/\s+/g, '');
        const reference = String(req.body?.reference || '').trim();

        if (!Number.isInteger(billId) || !Number.isInteger(patientId)) {
            await client.query('ROLLBACK');
            return res.status(400).json({ message: 'Invalid bill or patient.' });
        }
        // This is a project sandbox, not a real bKash gateway. Any valid
        // Bangladesh mobile number is accepted; no external API is called.
        if (!/^01\d{9}$/.test(bkashNumber)) {
            await client.query('ROLLBACK');
            return res.status(400).json({ message: 'Enter a valid 11-digit bKash number, e.g. 01712345678.' });
        }
        if (reference.length < 1) {
            await client.query('ROLLBACK');
            return res.status(400).json({ message: 'Enter a bKash reference.' });
        }

        // Lock only the bill row. PostgreSQL does not allow FOR UPDATE on
        // the nullable side of the LEFT JOINs used to discover ownership.
        // The bill row is the resource being paid, so it is the only row
        // that needs to be locked for this transaction.
        const bill = await client.query(`
            SELECT b.bill_id, b.total_amount, b.payment_status,
                   b.appointment_id, b.ambulance_booking_id, b.lab_request_id
            FROM bill b
            WHERE b.bill_id=$1
            FOR UPDATE`, [billId]);
        if (!bill.rows.length) { await client.query('ROLLBACK'); return res.status(404).json({ message: 'Bill not found.' }); }
        const row=bill.rows[0];

        // Resolve ownership WITHOUT an outer join. This deliberately uses
        // separate scalar lookups because payment must work for all bill types:
        // consultation/service bills (appointment), lab bills (lab_request),
        // and ambulance bills (ambulance_booking).
        // Never put FOR UPDATE on a query containing LEFT JOINs here.
        let ownerPatientId = null;
        if (row.appointment_id !== null) {
            const owner = await client.query(
                'SELECT patient_id FROM appointment WHERE appointment_id=$1',
                [row.appointment_id]
            );
            ownerPatientId = owner.rows[0]?.patient_id ?? null;
        }
        if (ownerPatientId === null) {
            const owner = await client.query(
                `SELECT a.patient_id
                 FROM visit_service_bill vsb
                 JOIN appointment a ON a.appointment_id=vsb.appointment_id
                 WHERE vsb.bill_id=$1`,
                [billId]
            );
            ownerPatientId = owner.rows[0]?.patient_id ?? null;
        }
        if (ownerPatientId === null && row.lab_request_id !== null) {
            const owner = await client.query(
                'SELECT patient_id FROM lab_request WHERE request_id=$1',
                [row.lab_request_id]
            );
            ownerPatientId = owner.rows[0]?.patient_id ?? null;
        }
        if (ownerPatientId === null && row.ambulance_booking_id !== null) {
            const owner = await client.query(
                'SELECT patient_id FROM ambulance_booking WHERE booking_id=$1',
                [row.ambulance_booking_id]
            );
            ownerPatientId = owner.rows[0]?.patient_id ?? null;
        }
        if (ownerPatientId === null) {
            await client.query('ROLLBACK');
            return res.status(400).json({ message: 'This bill is not linked to a patient.' });
        }
        row.patient_id = ownerPatientId;
        if (Number(row.patient_id)!==patientId) { await client.query('ROLLBACK'); return res.status(403).json({ message: 'You can only pay your own bill.' }); }
        if (['PAID','COMPLETED'].includes(String(row.payment_status||'').toUpperCase())) { await client.query('ROLLBACK'); return res.status(400).json({ message: 'This bill is already paid.' }); }
        // Ward bills stay unpayable until the patient is discharged from the ward.
        if (await isAwaitingDischarge(billId, client)) { await client.query('ROLLBACK'); return res.status(409).json({ code: 'AWAITING_DISCHARGE', message: WARD_UNPAYABLE_MESSAGE }); }

        const result=await client.query(`UPDATE bill SET payment_method='bKash',payment_status='Paid',payment_date=CURRENT_DATE WHERE bill_id=$1 RETURNING *`,[billId]);
        if(!result.rows.length){await client.query('ROLLBACK');return res.status(409).json({message:'Payment could not be completed.'});}
        await client.query('COMMIT');
        res.json({message:'bKash payment successful.',sandbox:true,reference,bill:result.rows[0]});
    } catch(error) {
        try { await client.query('ROLLBACK'); } catch (_) {}
        console.error('Sandbox bKash payment error:', error);
        res.status(500).json({ message: `bKash payment failed: ${error.message}` });
    } finally { client.release(); }
};

module.exports = {
    get_bills,
    get_bills_By_id,
    post_bills,
    put_bills_By_id,
    delete_bills_By_id,
    sandbox_pay_bill
};
