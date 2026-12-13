

CREATE UNIQUE INDEX IF NOT EXISTS uq_doctor_email_lower ON doctor (lower(doctor_email)) WHERE doctor_email IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_patient_phone ON patient (patient_phone) WHERE patient_phone IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_staff_email_lower ON staff (lower(staff_email)) WHERE staff_email IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_admin_email_lower ON admin (lower(admin_email)) WHERE admin_email IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_doctor_room_slot ON doctor_room_slot(doctor_id, room_id, slot_id);
CREATE UNIQUE INDEX IF NOT EXISTS uq_doctor_room_slot_per_time ON doctor_room_slot(doctor_id, slot_id);
CREATE UNIQUE INDEX IF NOT EXISTS uq_room_time_slot_per_doctor ON doctor_room_slot(room_id, slot_id);
CREATE UNIQUE INDEX IF NOT EXISTS uq_active_patient_assignment_date
  ON appointment(patient_id, assignment_id, appointment_date)
  WHERE upper(coalesce(status,'')) IN ('PENDING','ACCEPTED','SCHEDULED','COMPLETED');

CREATE INDEX IF NOT EXISTS idx_medical_record_patient_date ON medical_record(patient_id, admission_date DESC);
CREATE INDEX IF NOT EXISTS idx_prescription_record_date ON prescription(record_id, date DESC);
CREATE INDEX IF NOT EXISTS idx_prescription_medicine_medicine ON prescription_medicine(medicine_id);
CREATE INDEX IF NOT EXISTS idx_surgery_patient_date ON surgery(patient_id, surgery_date DESC);
CREATE INDEX IF NOT EXISTS idx_lab_request_test_status ON lab_request(test_id, status);
CREATE INDEX IF NOT EXISTS idx_bed_assignment_ward_admission ON bed_assignment(ward_id, admission_date DESC) WHERE status='ADMITTED';
CREATE INDEX IF NOT EXISTS idx_bill_unpaid ON bill(payment_status) WHERE upper(coalesce(payment_status,'')) NOT IN ('PAID','COMPLETED');

DO $$ BEGIN
    ALTER TABLE patient ADD CONSTRAINT ck_patient_blood_group
      CHECK (blood_group IS NULL OR blood_group IN ('A+','A-','B+','B-','AB+','AB-','O+','O-'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
    ALTER TABLE medicine ADD CONSTRAINT ck_medicine_price_nonnegative
      CHECK (coalesce(unit_price,0) >= 0);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;


CREATE TABLE IF NOT EXISTS facility_inventory (
    item_key VARCHAR(50) PRIMARY KEY,
    value INTEGER NOT NULL DEFAULT 0 CHECK (value >= 0),
    updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);

INSERT INTO facility_inventory (item_key, value)
VALUES ('ventilators', 20)
ON CONFLICT (item_key) DO NOTHING;


CREATE TABLE IF NOT EXISTS bed_assignment (
  bed_assignment_id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  patient_id INTEGER NOT NULL REFERENCES patient(patient_id),
  ward_id INTEGER NOT NULL REFERENCES ward(ward_id),
  admission_date DATE NOT NULL DEFAULT CURRENT_DATE,
  discharge_date DATE,
  status VARCHAR(20) NOT NULL DEFAULT 'ADMITTED',
  CHECK (status IN ('ADMITTED','DISCHARGED','CANCELLED')),
  CHECK (discharge_date IS NULL OR discharge_date >= admission_date)
);

ALTER TABLE appointment ADD COLUMN IF NOT EXISTS queue_number INTEGER;
ALTER TABLE appointment ADD COLUMN IF NOT EXISTS visit_start_time TIME;
ALTER TABLE appointment ADD COLUMN IF NOT EXISTS visit_end_time TIME;
ALTER TABLE appointment ADD COLUMN IF NOT EXISTS completed_at TIMESTAMP;

DO $migration$
DECLARE rec RECORD; cap INTEGER; q INTEGER; st TIME; en TIME;
BEGIN
  FOR rec IN
    SELECT a.appointment_id,a.assignment_id,a.appointment_date,a.queue_number,a.visit_start_time,a.visit_end_time,ts.start_time,ts.end_time
    FROM appointment a
    JOIN doctor_room_slot drs ON drs.assignment_id=a.assignment_id
    JOIN time_slot ts ON ts.slot_id=drs.slot_id
    WHERE upper(coalesce(a.status,'')) IN ('ACCEPTED','SCHEDULED','COMPLETED')
      AND (a.queue_number IS NULL OR a.visit_start_time IS NULL OR a.visit_end_time IS NULL)
    ORDER BY a.assignment_id,a.appointment_date,a.appointment_id
  LOOP
    SELECT FLOOR(EXTRACT(EPOCH FROM (rec.end_time-rec.start_time))/600)::INTEGER INTO cap;
    IF cap IS NULL OR cap < 1 THEN RAISE EXCEPTION 'Invalid 10-minute capacity for appointment %',rec.appointment_id; END IF;
    PERFORM 1 FROM doctor_room_slot WHERE assignment_id=rec.assignment_id FOR UPDATE;
    IF rec.queue_number IS NOT NULL THEN
      q:=rec.queue_number;
      IF q < 1 OR q > cap THEN RAISE EXCEPTION 'Invalid existing queue number % for appointment %',q,rec.appointment_id; END IF;
    ELSE
      SELECT qn.q INTO q FROM generate_series(1,cap) qn(q)
      WHERE NOT EXISTS (SELECT 1 FROM appointment ax WHERE ax.assignment_id=rec.assignment_id AND ax.appointment_date=rec.appointment_date AND ax.queue_number=qn.q)
      ORDER BY qn.q LIMIT 1;
      IF q IS NULL THEN RAISE EXCEPTION 'Cannot backfill appointment %: all % queue positions are occupied',rec.appointment_id,cap; END IF;
    END IF;
    st:=rec.start_time+((q-1)*INTERVAL '10 minutes'); en:=st+INTERVAL '10 minutes';
    UPDATE appointment SET queue_number=q,visit_start_time=st,visit_end_time=en WHERE appointment_id=rec.appointment_id;
  END LOOP;
END $migration$;

CREATE TABLE IF NOT EXISTS visit_lab_suggestion (
  suggestion_id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  appointment_id INTEGER NOT NULL REFERENCES appointment(appointment_id) ON DELETE CASCADE,
  patient_id INTEGER NOT NULL REFERENCES patient(patient_id),
  doctor_id INTEGER NOT NULL REFERENCES doctor(doctor_id),
  test_id INTEGER NOT NULL REFERENCES lab_test(test_id),
  scheduled_date DATE NOT NULL, scheduled_time TIME NOT NULL,
  status VARCHAR(30) NOT NULL DEFAULT 'SUGGESTED',
  lab_request_id INTEGER REFERENCES lab_request(request_id) ON DELETE SET NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS visit_admission_suggestion (
  suggestion_id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  appointment_id INTEGER NOT NULL REFERENCES appointment(appointment_id) ON DELETE CASCADE,
  patient_id INTEGER NOT NULL REFERENCES patient(patient_id),
  doctor_id INTEGER NOT NULL REFERENCES doctor(doctor_id),
  ward_id INTEGER NOT NULL REFERENCES ward(ward_id),
  reason VARCHAR(255), status VARCHAR(30) NOT NULL DEFAULT 'SUGGESTED',
  bed_assignment_id INTEGER REFERENCES bed_assignment(bed_assignment_id) ON DELETE SET NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS visit_service_bill (
  visit_bill_id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  appointment_id INTEGER NOT NULL UNIQUE REFERENCES appointment(appointment_id) ON DELETE CASCADE,
  bill_id INTEGER NOT NULL UNIQUE REFERENCES bill(bill_id) ON DELETE CASCADE,
  consultation_excluded BOOLEAN NOT NULL DEFAULT TRUE
);
