const pool = require('../config/db');

const appointmentSelect = `
  SELECT a.appointment_id, a.appointment_date, a.status, a.queue_number,
         a.visit_start_time, a.visit_end_time, a.completed_at,
         p.patient_id, p.patient_name, p.patient_phone,
         d.doctor_id, d.doctor_name, d.doctor_phone, d.consultation_fee,
         dep.department_name, s.specialization_name,
         r.room_no, ts.day, ts.start_time, ts.end_time,
         FLOOR(EXTRACT(EPOCH FROM (ts.end_time-ts.start_time))/600)::int AS slot_capacity,
         (SELECT count(*) FROM appointment ax WHERE ax.assignment_id=a.assignment_id
           AND ax.appointment_date=a.appointment_date
           AND upper(coalesce(ax.status,'')) IN ('ACCEPTED','SCHEDULED','COMPLETED'))::int AS booked_count
  FROM appointment a
  JOIN patient p ON a.patient_id = p.patient_id
  JOIN doctor_room_slot drs ON a.assignment_id = drs.assignment_id
  JOIN doctor d ON drs.doctor_id = d.doctor_id
  LEFT JOIN department dep ON d.department_id = dep.department_id
  LEFT JOIN specialization s ON d.specialization_id = s.specialization_id
  JOIN room r ON drs.room_id = r.room_id
  JOIN time_slot ts ON drs.slot_id = ts.slot_id
`;

const get_appointments = async (req, res) => {
  try { const result = await pool.query(`${appointmentSelect} ORDER BY a.appointment_date DESC, a.queue_number NULLS LAST, a.appointment_id DESC`); res.json(result.rows); }
  catch (error) { console.error(error); res.status(500).json({ message: 'Failed to fetch appointments' }); }
};
const get_appointments_By_id = async (req, res) => {
  try { const result = await pool.query(`${appointmentSelect} WHERE a.appointment_id=$1`, [req.params.id]); if (!result.rows.length) return res.status(404).json({message:'Appointment not found'}); res.json(result.rows[0]); }
  catch (error) { console.error(error); res.status(500).json({message:'Failed to fetch appointment'}); }
};
async function checkOutstandingBills(patientId) {
  const result = await pool.query(`SELECT b.bill_id,b.total_amount,b.payment_status,a.appointment_date FROM bill b JOIN appointment a ON a.appointment_id=b.appointment_id WHERE a.patient_id=$1 AND upper(coalesce(b.payment_status,'')) NOT IN ('PAID','COMPLETED') ORDER BY b.bill_id DESC`, [patientId]);
  return result.rows;
}
const get_schedule_capacity = async (req,res) => {
  try {
    const assignmentId=Number(req.query.assignment_id), date=req.query.date;
    if(!assignmentId||!date) return res.status(400).json({message:'assignment_id and date are required'});
    const r=await pool.query(`SELECT ts.start_time,ts.end_time,FLOOR(EXTRACT(EPOCH FROM (ts.end_time-ts.start_time))/600)::int AS capacity, (SELECT count(*) FROM appointment a WHERE a.assignment_id=drs.assignment_id AND a.appointment_date=$2 AND upper(coalesce(a.status,'')) IN ('ACCEPTED','SCHEDULED','COMPLETED'))::int AS booked FROM doctor_room_slot drs JOIN time_slot ts ON ts.slot_id=drs.slot_id WHERE drs.assignment_id=$1`,[assignmentId,date]);
    if(!r.rows.length) return res.status(404).json({message:'Doctor schedule not found'});
    const row=r.rows[0]; res.json({...row,remaining:Math.max(0,Number(row.capacity)-Number(row.booked)),full:Number(row.booked)>=Number(row.capacity)});
  } catch(e){console.error(e);res.status(500).json({message:'Failed to check slot capacity'});}
};

const post_appointments = async (req,res) => {
  const client=await pool.connect();
  try {
    const patientId=req.user?.role==='patient'?req.user.id:Number(req.body.patient_id);
    const {appointment_date,assignment_id}=req.body;
    if(!appointment_date||!patientId||!assignment_id) return res.status(400).json({message:'appointment date and doctor schedule are required'});
    const requestedDate = new Date(`${appointment_date}T00:00:00`);
    const today = new Date(); today.setHours(0,0,0,0);
    if(Number.isNaN(requestedDate.getTime()) || requestedDate < today) return res.status(400).json({message:'Appointments can only be requested for today or a future date.'});

    const unpaid=await checkOutstandingBills(patientId);
    if(unpaid.length) return res.status(409).json({code:'OUTSTANDING_BILL',message:'Appointment request blocked: this patient has unpaid bill(s). Please clear the outstanding bill before requesting another appointment.',bills:unpaid});

    await client.query('BEGIN');
    const capacity=await client.query(`
      SELECT drs.assignment_id, ts.start_time, ts.end_time,
             FLOOR(EXTRACT(EPOCH FROM (ts.end_time-ts.start_time))/600)::int AS capacity,
             (SELECT count(*) FROM appointment ax
              WHERE ax.assignment_id=drs.assignment_id
                AND ax.appointment_date=$2
                AND upper(coalesce(ax.status,'')) IN ('ACCEPTED','SCHEDULED','COMPLETED'))::int AS booked
      FROM doctor_room_slot drs
      JOIN time_slot ts ON ts.slot_id=drs.slot_id
      WHERE drs.assignment_id=$1
      FOR UPDATE OF drs`,[Number(assignment_id),appointment_date]);
    if(!capacity.rows.length){await client.query('ROLLBACK');return res.status(404).json({message:'Doctor schedule not found'});}
    const capRow=capacity.rows[0];
    if(Number(capRow.booked)>=Number(capRow.capacity)){
      await client.query('ROLLBACK');
      return res.status(409).json({code:'SLOT_FULL',message:`This doctor slot is full. All ${capRow.capacity} ten-minute appointment positions have already been occupied.`});
    }

    const duplicate=await client.query(`
      SELECT appointment_id,status
      FROM appointment
      WHERE patient_id=$1
        AND assignment_id=$2
        AND appointment_date=$3
        AND upper(coalesce(status,'')) IN ('PENDING','ACCEPTED','SCHEDULED','COMPLETED')
      FOR UPDATE
    `,[patientId,Number(assignment_id),appointment_date]);
    if(duplicate.rows.length){
      await client.query('ROLLBACK');
      return res.status(409).json({code:'DUPLICATE_APPOINTMENT',message:'This patient already has an active appointment request for this doctor schedule on the selected date.'});
    }

    const result=await client.query(`INSERT INTO appointment(appointment_date,status,patient_id,assignment_id) VALUES($1,'Pending',$2,$3) RETURNING *`,[appointment_date,patientId,assignment_id]);
    await client.query('COMMIT');
    res.status(201).json({message:'Appointment request submitted. Staff approval will assign your 10-minute queue time.',appointment:result.rows[0],remaining:Math.max(0,Number(capRow.capacity)-Number(capRow.booked))});
  } catch(error){
    try{await client.query('ROLLBACK')}catch(_){}
    console.error(error);
    const msg=error.message||'';
    if(msg.includes('Appointment date does not match')) return res.status(409).json({message:'Request declined. The selected date does not match the doctor schedule day.'});
    res.status(400).json({message:msg||'Failed to create appointment'});
  } finally { client.release(); }
};

const put_appointments_By_id = async (req,res) => {
  const client=await pool.connect();
  try {
    const appointmentId=Number(req.params.id); const {role,id:userId}=req.user||{}; await client.query('BEGIN');
    const current=await client.query(`SELECT a.*,drs.doctor_id,d.consultation_fee,ts.start_time,ts.end_time FROM appointment a JOIN doctor_room_slot drs ON drs.assignment_id=a.assignment_id JOIN doctor d ON d.doctor_id=drs.doctor_id JOIN time_slot ts ON ts.slot_id=drs.slot_id WHERE a.appointment_id=$1 FOR UPDATE`,[appointmentId]);
    if(!current.rows.length){await client.query('ROLLBACK');return res.status(404).json({message:'Appointment not found'});} const row=current.rows[0];
    if(role==='doctor'&&Number(row.doctor_id)!==Number(userId)){await client.query('ROLLBACK');return res.status(403).json({message:'You can only update your own appointments.'});}
    if(role==='doctor'&&Object.keys(req.body||{}).some(k=>k!=='status')){await client.query('ROLLBACK');return res.status(403).json({message:'Doctors can change appointment status only.'});}
    const requestedStatus=String(req.body.status||'').trim().toUpperCase();
    if(role==='doctor'){
      await client.query('ROLLBACK');
      return res.status(403).json({message:'Doctors complete visits through the clinical visit workflow.'});
    }
    if(!['ACCEPTED','CANCELLED'].includes(requestedStatus)){
      await client.query('ROLLBACK');
      return res.status(400).json({message:'Appointment status can only be changed to Accepted or Cancelled by staff.'});
    }
    if(String(row.status).toUpperCase()!=='PENDING'){
      await client.query('ROLLBACK');
      return res.status(409).json({message:'Only pending appointment requests can be approved or declined.'});
    }
    const status=requestedStatus;
    if(status==='ACCEPTED'){
      await client.query(`SELECT assignment_id FROM doctor_room_slot WHERE assignment_id=$1 FOR UPDATE`,[row.assignment_id]);
      const capResult=await client.query(`SELECT FLOOR(EXTRACT(EPOCH FROM (ts.end_time-ts.start_time))/600)::int AS capacity FROM doctor_room_slot drs JOIN time_slot ts ON ts.slot_id=drs.slot_id WHERE drs.assignment_id=$1`,[row.assignment_id]);
      const cap=Number(capResult.rows[0]?.capacity||0);
      if(cap<1){await client.query('ROLLBACK');return res.status(409).json({code:'INVALID_SLOT_CAPACITY',message:'This doctor schedule does not contain a valid 10-minute appointment capacity.'});}
      const count=await client.query(`SELECT queue_number FROM appointment WHERE assignment_id=$1 AND appointment_date=$2 AND upper(coalesce(status,'')) IN ('ACCEPTED','SCHEDULED','COMPLETED') ORDER BY queue_number FOR UPDATE`,[row.assignment_id,row.appointment_date]);
      const used=new Set(count.rows.map(x=>Number(x.queue_number)).filter(Number.isFinite)); let q=1; while(used.has(q)&&q<=cap)q++;
      if(q>cap){await client.query('ROLLBACK');return res.status(409).json({code:'SLOT_FULL',message:`This doctor slot is full. All ${cap} ten-minute appointment positions have been assigned.`});}
      const tm=d=>d.toTimeString().slice(0,8);
      let start=new Date(`1970-01-01T${row.start_time}`); start.setMinutes(start.getMinutes()+(q-1)*10);
      const slotEnd=new Date(`1970-01-01T${row.end_time}`);
      const _n=new Date(); const pad=x=>String(x).padStart(2,'0');
      const todayStr=`${_n.getFullYear()}-${pad(_n.getMonth()+1)}-${pad(_n.getDate())}`;
      if(String(row.appointment_date).slice(0,10)===todayStr){
        const nowT=new Date(`1970-01-01T${pad(_n.getHours())}:${pad(_n.getMinutes())}:00`);
        const slotStart=new Date(`1970-01-01T${row.start_time}`);
        let cand=nowT>slotStart?nowT:slotStart;
        const taken=await client.query(`SELECT visit_start_time,visit_end_time FROM appointment WHERE assignment_id=$1 AND appointment_date=$2 AND upper(coalesce(status,'')) IN ('ACCEPTED','SCHEDULED','COMPLETED') AND visit_start_time IS NOT NULL AND visit_end_time IS NOT NULL ORDER BY visit_start_time`,[row.assignment_id,row.appointment_date]);
        const wins=taken.rows.map(t=>[new Date(`1970-01-01T${t.visit_start_time}`),new Date(`1970-01-01T${t.visit_end_time}`)]);
        let moved=true;
        while(moved){
          moved=false;
          for(const [ws,we] of wins){
            const candEnd=new Date(cand.getTime()+10*60000);
            if(cand<we && candEnd>ws){cand=we;moved=true;}
          }
        }
        start=cand;
        if(new Date(start.getTime()+10*60000)>slotEnd){await client.query('ROLLBACK');return res.status(409).json({code:'SLOT_ENDED',message:'No 10-minute time is left in this doctor slot for today.'});}
      }
      const end=new Date(start); end.setMinutes(end.getMinutes()+10);
      const result=await client.query(`UPDATE appointment SET status='Accepted',queue_number=$1,visit_start_time=$2,visit_end_time=$3 WHERE appointment_id=$4 RETURNING *`,[q,tm(start),tm(end),appointmentId]);
      await client.query('COMMIT'); return res.json({...result.rows[0],message:`Appointment accepted. Queue #${q}: ${tm(start).slice(0,5)}–${tm(end).slice(0,5)}.`});
    }
    const result=await client.query(`UPDATE appointment SET status=$1 WHERE appointment_id=$2 RETURNING *`,[status,appointmentId]); await client.query('COMMIT'); res.json(result.rows[0]);
  } catch(error){try{await client.query('ROLLBACK')}catch(_){} console.error(error);res.status(400).json({message:error.message||'Failed to update appointment'});} finally{client.release();}
};

const complete_visit = async(req,res)=>{
  const client=await pool.connect();
  try{
    const appointmentId=Number(req.params.id), doctorId=Number(req.user.id), b=req.body||{}; await client.query('BEGIN');
    const found=await client.query(`SELECT a.*,drs.doctor_id,d.consultation_fee FROM appointment a JOIN doctor_room_slot drs ON drs.assignment_id=a.assignment_id JOIN doctor d ON d.doctor_id=drs.doctor_id WHERE a.appointment_id=$1 FOR UPDATE`,[appointmentId]);
    if(!found.rows.length){await client.query('ROLLBACK');return res.status(404).json({message:'Appointment not found'});} const a=found.rows[0];
    if(Number(a.doctor_id)!==doctorId){await client.query('ROLLBACK');return res.status(403).json({message:'You can only complete your own appointments.'});}
    const appointmentStatus=String(a.status||'').toUpperCase();
    if(['CANCELLED','COMPLETED'].includes(appointmentStatus)){await client.query('ROLLBACK');return res.status(409).json({message:'This appointment cannot be completed again.'});}
    if(!['ACCEPTED','SCHEDULED'].includes(appointmentStatus)){await client.query('ROLLBACK');return res.status(409).json({message:'Only an accepted/scheduled appointment can be completed.'});}
    if(String(a.appointment_date).slice(0,10) > new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Dhaka',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date())){await client.query('ROLLBACK');return res.status(409).json({message:'This appointment cannot be completed before its scheduled date.'});}

    const record=await client.query(`INSERT INTO medical_record(diagnosis,treatment,admission_date,patient_id) VALUES($1,$2,NULL,$3) RETURNING record_id`,[b.diagnosis||null,b.treatment||null,a.patient_id]);
    if(b.advice || (Array.isArray(b.medicines)&&b.medicines.length)){
      const pr=await client.query(`INSERT INTO prescription(date,advice,record_id) VALUES(CURRENT_DATE,$1,$2) RETURNING prescription_id`,[b.advice||null,record.rows[0].record_id]);
      for(const m of (b.medicines||[])){ if(!m.medicine_id) continue; await client.query(`INSERT INTO prescription_medicine(prescription_id,medicine_id,dosage,duration,frequency,quantity) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(prescription_id,medicine_id) DO UPDATE SET dosage=EXCLUDED.dosage,duration=EXCLUDED.duration,frequency=EXCLUDED.frequency,quantity=EXCLUDED.quantity`,[pr.rows[0].prescription_id,Number(m.medicine_id),m.dosage||null,m.duration||null,m.frequency||null,Number(m.quantity||1)]); }
    }
    for(const l of (b.lab_tests||[])){
      if(!l.test_id||!l.scheduled_date||!l.scheduled_time) continue;
      await client.query(`INSERT INTO visit_lab_suggestion(appointment_id,patient_id,doctor_id,test_id,scheduled_date,scheduled_time,status) VALUES($1,$2,$3,$4,$5,$6,'SUGGESTED')`,[appointmentId,a.patient_id,doctorId,Number(l.test_id),l.scheduled_date,l.scheduled_time]);
    }
    if(b.admission?.required){
      const ward=await client.query(`SELECT ward_id,ward_name,available_bed FROM ward WHERE ward_id=$1 FOR UPDATE`,[Number(b.admission.ward_id)]);
      if(!ward.rows.length){await client.query('ROLLBACK');return res.status(400).json({message:'Selected ward was not found.'});}
      const admissionStatus = Number(ward.rows[0].available_bed) > 0 ? 'SUGGESTED' : 'NO_BED_AVAILABLE';
      await client.query(`INSERT INTO visit_admission_suggestion(appointment_id,patient_id,doctor_id,ward_id,reason,status) VALUES($1,$2,$3,$4,$5,$6)`,[appointmentId,a.patient_id,doctorId,Number(b.admission.ward_id),b.admission.reason||null,admissionStatus]);
    }
    await client.query(`UPDATE appointment SET status='Completed',completed_at=CURRENT_TIMESTAMP WHERE appointment_id=$1`,[appointmentId]);

    const consultationFee = Number(a.consultation_fee || 0);
    const consultationBill = await client.query(`
      SELECT b.bill_id
      FROM bill b
      WHERE b.appointment_id=$1
        AND b.lab_request_id IS NULL
        AND b.ambulance_booking_id IS NULL
        AND NOT EXISTS (SELECT 1 FROM visit_service_bill vsb WHERE vsb.bill_id=b.bill_id)
      ORDER BY b.bill_id
      LIMIT 1
      FOR UPDATE`, [appointmentId]);
    let consultationBillId;
    if (consultationBill.rows.length) {
      consultationBillId = consultationBill.rows[0].bill_id;
    } else {
      consultationBillId = (await client.query(`
        INSERT INTO bill(total_amount,payment_status,appointment_id)
        VALUES(0,'Pending',$1) RETURNING bill_id`, [appointmentId])).rows[0].bill_id;
    }
    const consultationItem = await client.query(`
      SELECT bill_item_id FROM bill_item
      WHERE bill_id=$1 AND item_type='CONSULTATION'
      LIMIT 1 FOR UPDATE`, [consultationBillId]);
    if (consultationItem.rows.length) {
      await client.query(`UPDATE bill_item SET description=$1, amount=$2 WHERE bill_item_id=$3`,
        ['Doctor consultation fee', consultationFee, consultationItem.rows[0].bill_item_id]);
    } else {
      await client.query(`INSERT INTO bill_item(bill_id,item_type,description,amount)
        VALUES($1,'CONSULTATION','Doctor consultation fee',$2)`, [consultationBillId, consultationFee]);
    }
    await client.query(`UPDATE bill SET total_amount=$1::numeric, payment_status=CASE WHEN $1::numeric=0 THEN 'Pending' ELSE COALESCE(payment_status,'Pending') END WHERE bill_id=$2`, [consultationFee, consultationBillId]);


    await client.query('COMMIT');
    res.json({message:'Visit completed. Recommendations are now waiting for the patient.',appointment_id:appointmentId,consultation_fee:consultationFee,consultation_bill_id:consultationBillId,service_bill_id:null});
  }catch(error){try{await client.query('ROLLBACK')}catch(_){} console.error(error);res.status(400).json({message:error.message||'Failed to complete visit'});}finally{client.release();}
};

const complete_appointment=async(req,res)=>{ req.body=req.body||{}; return complete_visit(req,res); };
const get_patient_recommendations=async(req,res)=>{try{const pid=Number(req.params.id);const labs=await pool.query(`SELECT v.*,lt.test_name,lt.cost FROM visit_lab_suggestion v JOIN lab_test lt ON lt.test_id=v.test_id WHERE v.patient_id=$1 AND v.status='SUGGESTED' ORDER BY v.scheduled_date,v.scheduled_time`,[pid]);const admissions=await pool.query(`SELECT v.*,w.ward_name,w.available_bed FROM visit_admission_suggestion v JOIN ward w ON w.ward_id=v.ward_id WHERE v.patient_id=$1 AND v.status IN ('SUGGESTED','NO_BED_AVAILABLE') ORDER BY v.suggestion_id DESC`,[pid]);res.json({lab_tests:labs.rows,admissions:admissions.rows});}catch(e){console.error(e);res.status(500).json({message:'Failed to fetch recommendations'});}};
const respond_lab_suggestion=async(req,res)=>{const client=await pool.connect();try{await client.query('BEGIN');const id=Number(req.params.id),pid=Number(req.user.id);const r=await client.query(`SELECT v.*,lt.cost,lt.test_name FROM visit_lab_suggestion v JOIN lab_test lt ON lt.test_id=v.test_id WHERE v.suggestion_id=$1 AND v.patient_id=$2 FOR UPDATE`,[id,pid]);if(!r.rows.length){await client.query('ROLLBACK');return res.status(404).json({message:'Lab suggestion not found'});}const row=r.rows[0];const action=String(req.body.action||'').toUpperCase();if(!['ACCEPT','DECLINE'].includes(action)){await client.query('ROLLBACK');return res.status(400).json({message:'Action must be ACCEPT or DECLINE'});}if(action==='DECLINE'){if(String(row.status).toUpperCase()==='ACCEPTED'){await client.query('ROLLBACK');return res.status(409).json({message:'This lab test has already been accepted and scheduled.'});}await client.query(`UPDATE visit_lab_suggestion SET status='DECLINED' WHERE suggestion_id=$1`,[id]);await client.query('COMMIT');return res.json({message:'Lab test declined.'});}

    if(String(row.status).toUpperCase()==='ACCEPTED' && row.lab_request_id){
      const existingBill=await client.query(`SELECT b.bill_id,b.total_amount,b.payment_status FROM bill b JOIN visit_service_bill vsb ON vsb.bill_id=b.bill_id JOIN bill_item bi ON bi.bill_id=b.bill_id WHERE vsb.appointment_id=$1 AND bi.source_type='LAB_SUGGESTION' AND bi.source_id=$2 ORDER BY b.bill_id DESC LIMIT 1`,[row.appointment_id,id]);
      await client.query('COMMIT');
      return res.json({message:'Lab test was already accepted and scheduled.',request_id:row.lab_request_id,bill:existingBill.rows[0]||null});
    }
    const lr=await client.query(`INSERT INTO lab_request(request_date,status,staff_id,result,test_id,patient_id,scheduled_date,scheduled_time) VALUES(CURRENT_DATE,'Scheduled',NULL,NULL,$1,$2,$3,$4) RETURNING request_id`,[row.test_id,pid,row.scheduled_date,row.scheduled_time]);
    await client.query(`UPDATE visit_lab_suggestion SET status='ACCEPTED',lab_request_id=$1 WHERE suggestion_id=$2`,[lr.rows[0].request_id,id]);

    await addVisitCharge(client,row.appointment_id,'LAB',row.test_name,Number(row.cost||0),'LAB_SUGGESTION',id);
    const serviceBill=await client.query(`SELECT b.bill_id,b.total_amount,b.payment_status FROM bill b JOIN visit_service_bill v ON v.bill_id=b.bill_id JOIN bill_item bi ON bi.bill_id=b.bill_id WHERE v.appointment_id=$1 AND bi.source_type='LAB_SUGGESTION' AND bi.source_id=$2 ORDER BY b.bill_id DESC LIMIT 1`,[row.appointment_id,id]);
    await client.query('COMMIT');
    res.json({message:'Lab test accepted and scheduled directly. The lab charge has been added to the hospital-service bill.',request_id:lr.rows[0].request_id,bill:serviceBill.rows[0]||null});
  }catch(e){try{await client.query('ROLLBACK')}catch(_){}console.error(e);res.status(400).json({message:e.message||'Failed to process lab suggestion'});}finally{client.release();}};
const respond_admission_suggestion=async(req,res)=>{const client=await pool.connect();try{await client.query('BEGIN');const id=Number(req.params.id),pid=Number(req.user.id);const r=await client.query(`SELECT v.*,w.ward_name,w.available_bed FROM visit_admission_suggestion v JOIN ward w ON w.ward_id=v.ward_id WHERE v.suggestion_id=$1 AND v.patient_id=$2 FOR UPDATE`,[id,pid]);if(!r.rows.length){await client.query('ROLLBACK');return res.status(404).json({message:'Admission suggestion not found'});}const row=r.rows[0],action=String(req.body.action||'').toUpperCase();if(action==='DECLINE'){await client.query(`UPDATE visit_admission_suggestion SET status='DECLINED' WHERE suggestion_id=$1`,[id]);await client.query('COMMIT');return res.json({message:'Admission suggestion declined.'});}if(action!=='ACCEPT'){await client.query('ROLLBACK');return res.status(400).json({message:'Action must be ACCEPT or DECLINE'});}const ward=await client.query(`SELECT ward_id,ward_name,available_bed FROM ward WHERE ward_id=$1 FOR UPDATE`,[row.ward_id]);if(!ward.rows.length||Number(ward.rows[0].available_bed)<=0){await client.query('ROLLBACK');return res.status(409).json({code:'NO_BED',message:'Admission is required, but no bed is currently available.'});}

    const activeBed=await client.query(`SELECT bed_assignment_id,ward_id FROM bed_assignment WHERE patient_id=$1 AND status='ADMITTED' LIMIT 1 FOR UPDATE`,[pid]);
    if(activeBed.rows.length){
      await client.query('ROLLBACK');
      return res.status(409).json({code:'ALREADY_ADMITTED',message:'This patient is already admitted to a ward and cannot be assigned another active bed.'});
    }
    const ba=await client.query(`INSERT INTO bed_assignment(patient_id,ward_id,admission_date,status) VALUES($1,$2,CURRENT_DATE,'ADMITTED') RETURNING bed_assignment_id`,[pid,row.ward_id]);await client.query(`UPDATE visit_admission_suggestion SET status='ACCEPTED',bed_assignment_id=$1 WHERE suggestion_id=$2`,[ba.rows[0].bed_assignment_id,id]);await addVisitCharge(client,row.appointment_id,'WARD',`${ward.rows[0].ward_name} admission (final charge is added at discharge)`,0,'BED_ASSIGNMENT',ba.rows[0].bed_assignment_id);await client.query('COMMIT');res.json({message:`Admission accepted for ${ward.rows[0].ward_name}.` ,bed_assignment_id:ba.rows[0].bed_assignment_id});}catch(e){try{await client.query('ROLLBACK')}catch(_){}console.error(e);res.status(400).json({message:e.message||'Failed to process admission suggestion'});}finally{client.release();}};
async function addVisitCharge(client,appointmentId,type,description,amount,sourceType=null,sourceId=null){

  let bill=await client.query(`
    SELECT b.bill_id
    FROM bill b
    JOIN visit_service_bill v ON v.bill_id=b.bill_id
    WHERE v.appointment_id=$1
      AND NOT EXISTS (
        SELECT 1 FROM bill_item bi
        WHERE bi.bill_id=b.bill_id
          AND UPPER(COALESCE(bi.item_type,''))='CONSULTATION'
      )
    FOR UPDATE`,[appointmentId]);

  let billId;
  if(!bill.rows.length){
    await client.query(`
      DELETE FROM visit_service_bill v
      WHERE v.appointment_id=$1
        AND EXISTS (
          SELECT 1 FROM bill_item bi
          WHERE bi.bill_id=v.bill_id
            AND UPPER(COALESCE(bi.item_type,''))='CONSULTATION'
        )`,[appointmentId]);

    const existing=await client.query(`
      SELECT b.bill_id
      FROM bill b
      WHERE b.appointment_id=$1
        AND b.lab_request_id IS NULL
        AND b.ambulance_booking_id IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM bill_item bi
          WHERE bi.bill_id=b.bill_id
            AND UPPER(COALESCE(bi.item_type,''))='CONSULTATION'
        )
      ORDER BY b.bill_id LIMIT 1 FOR UPDATE`,[appointmentId]);

    if(existing.rows.length){
      billId=existing.rows[0].bill_id;
    }else{
      const nb=await client.query(`
        INSERT INTO bill(total_amount,payment_status,appointment_id)
        VALUES(0,'Pending',NULL) RETURNING bill_id`);
      billId=nb.rows[0].bill_id;
    }

    await client.query(`
      INSERT INTO visit_service_bill(appointment_id,bill_id)
      VALUES($1,$2)
      ON CONFLICT (appointment_id) DO UPDATE SET bill_id=EXCLUDED.bill_id`,
      [appointmentId,billId]);
  }else{
    billId=bill.rows[0].bill_id;
  }

  if(sourceType && sourceId!==null){
    const dup=await client.query(`
      SELECT bill_item_id FROM bill_item
      WHERE bill_id=$1 AND source_type=$2 AND source_id=$3
      FOR UPDATE`,[billId,sourceType,sourceId]);
    if(!dup.rows.length){
      await client.query(`
        INSERT INTO bill_item(
          bill_id,item_type,description,amount,source_type,source_id
        ) VALUES($1,$2,$3,$4,$5,$6)`,
        [billId,type,description,Number(amount||0),sourceType,sourceId]);
    }
  }else{
    await client.query(`
      INSERT INTO bill_item(bill_id,item_type,description,amount)
      VALUES($1,$2,$3,$4)`,
      [billId,type,description,Number(amount||0)]);
  }

  await client.query(`
    UPDATE bill
    SET total_amount=(
      SELECT COALESCE(SUM(amount),0)
      FROM bill_item WHERE bill_id=$1
    ),
    payment_status='Pending'
    WHERE bill_id=$1`,[billId]);

  return billId;
}
const delete_appointments_By_id=async(req,res)=>{try{const result=await pool.query('DELETE FROM appointment WHERE appointment_id=$1 RETURNING *',[req.params.id]);if(!result.rows.length)return res.status(404).json({message:'Appointment not found'});res.json({message:'Appointment deleted successfully',appointment:result.rows[0]});}catch(error){console.error(error);res.status(400).json({message:error.message||'Failed to delete appointment'});}};
module.exports={get_appointments,get_appointments_By_id,get_schedule_capacity,post_appointments,put_appointments_By_id,complete_appointment,complete_visit,get_patient_recommendations,respond_lab_suggestion,respond_admission_suggestion,delete_appointments_By_id};
