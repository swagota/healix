const pool = require('../config/db');


const labSelect = `
  SELECT lr.request_id, lr.request_date, lr.status, lr.result,
         lr.scheduled_date, lr.scheduled_time,
         p.patient_id, p.patient_name, p.patient_phone,
         s.staff_id, s.staff_name, s.staff_role,
         lt.test_id, lt.test_name, lt.cost, lt.description, lt.manufactured_by,
         b.bill_id AS bill_id,
         b.total_amount AS bill_amount,
         b.payment_status AS payment_status,
         b.payment_method AS payment_method,
         b.payment_date AS payment_date
  FROM lab_request lr
  LEFT JOIN patient p ON p.patient_id=lr.patient_id
  LEFT JOIN staff s ON s.staff_id=lr.staff_id
  JOIN lab_test lt ON lt.test_id=lr.test_id
  LEFT JOIN LATERAL (
    SELECT x.bill_id, x.total_amount, x.payment_status, x.payment_method, x.payment_date
    FROM (
      SELECT b.bill_id, b.total_amount, b.payment_status, b.payment_method, b.payment_date
      FROM bill b
      WHERE b.lab_request_id=lr.request_id
      UNION ALL
      SELECT vb.bill_id, vb.total_amount, vb.payment_status, vb.payment_method, vb.payment_date
      FROM visit_lab_suggestion vls
      JOIN bill_item bi ON bi.source_type='LAB_SUGGESTION' AND bi.source_id=vls.suggestion_id
      JOIN bill vb ON vb.bill_id=bi.bill_id
      WHERE vls.lab_request_id=lr.request_id
    ) x
    ORDER BY CASE WHEN UPPER(COALESCE(x.payment_status,'')) IN ('PAID','COMPLETED') THEN 0 ELSE 1 END,
             x.bill_id DESC
    LIMIT 1
  ) b ON TRUE
`;

const get_lab_requests = async (req, res) => {
  try {
    const result = await pool.query(`${labSelect} ORDER BY lr.request_id DESC`);
    res.json(result.rows);
  } catch (error) { console.error(error); res.status(500).json({ message: 'Failed to fetch lab requests' }); }
};

const get_patient_lab_requests = async (req, res) => {
  try {
    const result = await pool.query(`${labSelect} WHERE lr.patient_id=$1 ORDER BY lr.request_id DESC`, [req.params.id]);
    res.json(result.rows);
  } catch (error) { console.error(error); res.status(500).json({ message: 'Failed to fetch patient lab requests' }); }
};

const get_lab_requests_By_id = async (req, res) => {
  try {
    const result = await pool.query(`${labSelect} WHERE lr.request_id=$1`, [req.params.id]);
    if (!result.rows.length) return res.status(404).json({ message: 'Lab request not found' });
    res.json(result.rows[0]);
  } catch (error) { console.error(error); res.status(500).json({ message: 'Failed to fetch lab request' }); }
};

const create_patient_lab_request = async (req, res) => {
  try {
    const patientId = Number(req.user.id);
    const { test_id } = req.body || {};
    if (!test_id) return res.status(400).json({ message: 'Please select a lab test.' });
    const test = await pool.query('SELECT test_id, test_name, cost FROM lab_test WHERE test_id=$1', [test_id]);
    if (!test.rows.length) return res.status(404).json({ message: 'Lab test not found.' });
    const staff = await pool.query(`SELECT staff_id FROM staff WHERE lower(COALESCE(staff_role, '')) LIKE '%lab%' ORDER BY staff_id LIMIT 1`);
    if (!staff.rows.length) return res.status(409).json({ message: 'No laboratory staff is currently available to receive this request.' });
    const result = await pool.query(`
      INSERT INTO lab_request(request_date,status,staff_id,result,test_id,patient_id)
      VALUES (CURRENT_DATE,'Pending',$1,NULL,$2,$3) RETURNING request_id
    `, [staff.rows[0].staff_id, test_id, patientId]);
    const full = await pool.query(`${labSelect} WHERE lr.request_id=$1`, [result.rows[0].request_id]);
    res.status(201).json({ message: 'Lab test request submitted. Laboratory staff will accept it and schedule your test.', request: full.rows[0] });
  } catch (error) { console.error(error); res.status(400).json({ message: error.message || 'Failed to create lab request' }); }
};

const post_lab_requests = async (req, res) => {
  try {
    const { request_date, status, staff_id, result: testResult, test_id, patient_id, scheduled_date, scheduled_time } = req.body || {};
    if (!request_date || !staff_id || !test_id) return res.status(400).json({ message: 'request date, staff and lab test are required' });
    const result = await pool.query(`
      INSERT INTO lab_request(request_date,status,staff_id,result,test_id,patient_id,scheduled_date,scheduled_time)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *
    `, [request_date, status || 'Pending', staff_id, testResult || null, test_id, patient_id || null, scheduled_date || null, scheduled_time || null]);
    res.status(201).json(result.rows[0]);
  } catch (error) { console.error(error); res.status(400).json({ message: error.message || 'Failed to create lab request' }); }
};

const put_lab_requests_By_id = async (req, res) => {
  const client = await pool.connect();
  try {
    const id = Number(req.params.id);
    await client.query('BEGIN');

    const current = await client.query('SELECT * FROM lab_request WHERE request_id=$1 FOR UPDATE', [id]);
    if (!current.rows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ message: 'Lab request not found' });
    }

    const old = current.rows[0];
    const body = req.body || {};
    const request_date = body.request_date ?? old.request_date;
    const status = body.status ?? old.status;
    const staff_id = body.staff_id ?? old.staff_id;
    const testResult = body.result ?? old.result;
    const test_id = body.test_id ?? old.test_id;
    const patient_id = body.patient_id ?? old.patient_id;
    const scheduled_date = body.scheduled_date ?? old.scheduled_date;
    const scheduled_time = body.scheduled_time ?? old.scheduled_time;

    if (!patient_id) {
      await client.query('ROLLBACK');
      return res.status(400).json({ message: 'This lab request is not linked to a patient, so a bill cannot be created.' });
    }

    await client.query(`
      UPDATE lab_request
      SET request_date=$1,status=$2,staff_id=$3,result=$4,test_id=$5,patient_id=$6,scheduled_date=$7,scheduled_time=$8
      WHERE request_id=$9
    `, [request_date, status, staff_id, testResult, test_id, patient_id, scheduled_date, scheduled_time, id]);

    // The moment laboratory staff accepts a request, create exactly one payable bill.
    // Re-saving an accepted/scheduled/completed request never creates a duplicate bill.
    const normalizedStatus = String(status || '').trim().toLowerCase();
    const oldNormalizedStatus = String(old.status || '').trim().toLowerCase();
    if (normalizedStatus === 'accepted' && oldNormalizedStatus !== 'accepted') {
      const test = await client.query('SELECT test_id, test_name, cost FROM lab_test WHERE test_id=$1', [test_id]);
      if (!test.rows.length) {
        await client.query('ROLLBACK');
        return res.status(400).json({ message: 'Selected lab test was not found.' });
      }
      const amount = Number(test.rows[0].cost || 0);
      if (!Number.isFinite(amount) || amount < 0) {
        await client.query('ROLLBACK');
        return res.status(400).json({ message: 'Invalid lab test cost.' });
      }

      // Billing starts ONLY at the laboratory-staff acceptance event.
      // The lab request itself may exist for days before this point without
      // creating any patient charge.
      await client.query(`
        INSERT INTO bill(total_amount, payment_method, payment_status, payment_date, appointment_id, lab_request_id)
        VALUES ($1, NULL, 'Pending', NULL, NULL, $2)
        ON CONFLICT (lab_request_id) WHERE lab_request_id IS NOT NULL DO NOTHING
      `, [amount, id]);

      // Keep the accepted lab charge as a bill item as well. This makes the
      // bill auditable and prevents a second charge for the same request.
      await client.query(`
        INSERT INTO bill_item(bill_id, item_type, description, amount, source_type, source_id)
        SELECT b.bill_id, 'LAB', $1, $2, 'LAB_REQUEST', $3
        FROM bill b
        WHERE b.lab_request_id=$3
        ON CONFLICT (source_type, source_id)
        WHERE source_type IS NOT NULL AND source_id IS NOT NULL
        DO NOTHING
      `, [test.rows[0].test_name, amount, id]);

      await client.query(`
        UPDATE bill b
        SET total_amount=(SELECT COALESCE(SUM(bi.amount),0) FROM bill_item bi WHERE bi.bill_id=b.bill_id),
            payment_status='Pending'
        WHERE b.lab_request_id=$1
      `, [id]);
    }

    const full = await client.query(`${labSelect} WHERE lr.request_id=$1`, [id]);
    const bill = await client.query(`
      SELECT bill_id, total_amount, payment_status, payment_method, payment_date
      FROM bill WHERE lab_request_id=$1
    `, [id]);

    await client.query('COMMIT');
    res.json({
      ...full.rows[0],
      bill: bill.rows[0] || null,
      message: normalizedStatus === 'accepted' && bill.rows[0]
        ? 'Lab request accepted. A bill has been created for the patient.'
        : undefined
    });
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    console.error(error);
    res.status(400).json({ message: error.message || 'Failed to update lab request' });
  } finally {
    client.release();
  }
};

const delete_lab_requests_By_id = async (req, res) => {
  try {
    const result = await pool.query('DELETE FROM lab_request WHERE request_id=$1 RETURNING *', [req.params.id]);
    if (!result.rows.length) return res.status(404).json({ message: 'Lab request not found' });
    res.json({ message: 'Lab request deleted successfully', request: result.rows[0] });
  } catch (error) { console.error(error); res.status(400).json({ message: error.message || 'Failed to delete lab request' }); }
};

module.exports = { get_lab_requests, get_patient_lab_requests, get_lab_requests_By_id, create_patient_lab_request, post_lab_requests, put_lab_requests_By_id, delete_lab_requests_By_id };
