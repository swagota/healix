const pool = require('../config/db');

// Fallback daily rate (BDT) used when a ward has no daily_charge configured.
function defaultDailyRate(ward) {
  const text = `${ward.ward_type || ''} ${ward.ward_name || ''}`.toLowerCase();
  if (/icu|nicu|ccu|intensive/.test(text)) return 5000;
  if (/cabin|private|vip|deluxe/.test(text)) return 3000;
  return 1000;
}

function dailyRate(ward) {
  const configured = Number(ward.daily_charge);
  return configured > 0 ? configured : defaultDailyRate(ward);
}

/**
 * Keeps the WARD line item of the consolidated hospital-service bill in sync
 * with a bed assignment:
 *   ADMITTED   -> item stays at 0 (final amount is only known at discharge)
 *   DISCHARGED -> item = stay days (min 1) x ward daily rate
 *   CANCELLED  -> item removed
 * Only bed assignments created from an accepted admission recommendation are
 * linked to a bill; manually created assignments are left untouched.
 */
async function syncWardCharge(assignmentId, q = pool) {
  const id = Number(assignmentId);
  if (!Number.isInteger(id)) return null;

  const link = await q.query(`
    SELECT vsb.bill_id
    FROM visit_admission_suggestion vas
    JOIN visit_service_bill vsb ON vsb.appointment_id = vas.appointment_id
    WHERE vas.bed_assignment_id = $1
    LIMIT 1`, [id]);
  if (!link.rows.length) return null;
  const billId = link.rows[0].bill_id;

  // A discharge without a date is stamped with today's date.
  await q.query(`
    UPDATE bed_assignment
    SET discharge_date = GREATEST(CURRENT_DATE, admission_date)
    WHERE bed_assignment_id = $1 AND status = 'DISCHARGED' AND discharge_date IS NULL`, [id]);

  const ba = await q.query(`
    SELECT ba.status, ba.admission_date, ba.discharge_date,
           GREATEST(1, COALESCE(ba.discharge_date, CURRENT_DATE) - ba.admission_date) AS stay_days,
           w.ward_name, w.ward_type, w.daily_charge
    FROM bed_assignment ba JOIN ward w ON w.ward_id = ba.ward_id
    WHERE ba.bed_assignment_id = $1`, [id]);
  if (!ba.rows.length) return null;
  const row = ba.rows[0];
  const status = String(row.status || '').toUpperCase();

  // Find this assignment's item, adopting an older un-tagged WARD item if any.
  let item = await q.query(
    `SELECT bill_item_id FROM bill_item WHERE bill_id=$1 AND source_type='BED_ASSIGNMENT' AND source_id=$2 LIMIT 1`,
    [billId, id]);
  if (!item.rows.length) {
    item = await q.query(
      `SELECT bill_item_id FROM bill_item
       WHERE bill_id=$1 AND UPPER(item_type)='WARD' AND source_id IS NULL
       ORDER BY bill_item_id LIMIT 1`, [billId]);
  }
  const itemId = item.rows[0]?.bill_item_id ?? null;

  if (status === 'CANCELLED') {
    if (itemId) await q.query('DELETE FROM bill_item WHERE bill_item_id=$1', [itemId]);
  } else {
    let amount = 0;
    let description = `${row.ward_name} admission (final charge is added at discharge)`;
    if (status === 'DISCHARGED') {
      const rate = dailyRate(row);
      amount = Number(row.stay_days) * rate;
      description = `${row.ward_name} stay: ${row.stay_days} day(s) x ${rate}/day`;
    }
    if (itemId) {
      await q.query(
        `UPDATE bill_item SET amount=$1, description=$2, item_type='WARD',
                source_type='BED_ASSIGNMENT', source_id=$3 WHERE bill_item_id=$4`,
        [amount, description, id, itemId]);
    } else {
      await q.query(
        `INSERT INTO bill_item(bill_id,item_type,description,amount,source_type,source_id)
         VALUES($1,'WARD',$2,$3,'BED_ASSIGNMENT',$4)`,
        [billId, description, amount, id]);
    }
  }

  // Recompute the bill; reopen it if the amount changed after a payment.
  await q.query(`
    WITH t AS (SELECT COALESCE(SUM(amount),0) AS total FROM bill_item WHERE bill_id=$1)
    UPDATE bill b
    SET total_amount = t.total,
        payment_status = CASE WHEN b.total_amount <> t.total THEN 'Pending' ELSE b.payment_status END,
        payment_method = CASE WHEN b.total_amount <> t.total THEN NULL ELSE b.payment_method END,
        payment_date   = CASE WHEN b.total_amount <> t.total THEN NULL ELSE b.payment_date END
    FROM t WHERE b.bill_id=$1`, [billId]);

  return billId;
}

const AWAITING_DISCHARGE_SQL = (billRef) => `EXISTS (
  SELECT 1
  FROM visit_service_bill vsb_w
  JOIN visit_admission_suggestion vas_w
    ON vas_w.appointment_id = vsb_w.appointment_id AND vas_w.status = 'ACCEPTED'
  JOIN bed_assignment ba_w
    ON ba_w.bed_assignment_id = vas_w.bed_assignment_id AND ba_w.status = 'ADMITTED'
  WHERE vsb_w.bill_id = ${billRef}
)`;

// True while the bill belongs to a visit whose ward admission has not ended.
async function isAwaitingDischarge(billId, q = pool) {
  const r = await q.query(`SELECT ${AWAITING_DISCHARGE_SQL('$1')} AS awaiting`, [Number(billId)]);
  return !!r.rows[0]?.awaiting;
}

const WARD_UNPAYABLE_MESSAGE =
  'This bill includes a ward admission. It can only be paid after the patient is discharged from the ward.';

module.exports = { syncWardCharge, isAwaitingDischarge, AWAITING_DISCHARGE_SQL, WARD_UNPAYABLE_MESSAGE };
