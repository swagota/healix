CREATE TABLE admin (
    admin_id       INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    admin_name     VARCHAR(100) NOT NULL,
    username       VARCHAR(50) UNIQUE NOT NULL,
    admin_password VARCHAR(255) NOT NULL,
    admin_email    VARCHAR(100),
    admin_phone    VARCHAR(20)
);



CREATE TABLE staff (
    staff_id       INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    staff_name     VARCHAR(100) NOT NULL,
    staff_password VARCHAR(255) NOT NULL,
    role           VARCHAR(50) NOT NULL,
    staff_role     VARCHAR(80) NOT NULL,
    staff_phone    VARCHAR(20),
    staff_email    VARCHAR(100),
    staff_salary   NUMERIC(10,2)
);

CREATE TABLE department (
    department_id   INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    department_name VARCHAR(100) NOT NULL,
    floor            INTEGER
);

CREATE TABLE specialization (
    specialization_id   INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    specialization_name VARCHAR(100) NOT NULL
);

CREATE TABLE doctor (
    doctor_id          INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    doctor_name        VARCHAR(100) NOT NULL,
    doctor_gender      VARCHAR(20),
    doctor_phone       VARCHAR(20),
    doctor_email       VARCHAR(100),
    doctor_password    VARCHAR(255) NOT NULL,
    doctor_salary      NUMERIC(10,2),
    consultation_fee   NUMERIC(10,2),
    department_id      INTEGER,
    specialization_id  INTEGER,

    FOREIGN KEY (department_id)
        REFERENCES department(department_id),

    FOREIGN KEY (specialization_id)
        REFERENCES specialization(specialization_id)
);

CREATE TABLE patient (
    patient_id        INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    patient_name      VARCHAR(100) NOT NULL,
    patient_gender    VARCHAR(20),
    dob               DATE,
    patient_phone     VARCHAR(20),
    address           VARCHAR(255),
    blood_group       VARCHAR(10),
    patient_password  VARCHAR(255) NOT NULL
);

CREATE TABLE room (
    room_id    INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    room_no    VARCHAR(20) NOT NULL,
    room_type  VARCHAR(50),
    floor      INTEGER
);

CREATE TABLE ward (
    ward_id         INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    ward_name       VARCHAR(100) NOT NULL,
    ward_type       VARCHAR(50),
    floor           INTEGER,
    total_bed       INTEGER,
    available_bed   INTEGER,
    daily_charge    NUMERIC(10,2) DEFAULT 0
);

CREATE TABLE time_slot (
    slot_id    INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    day        VARCHAR(20) NOT NULL,
    start_time TIME NOT NULL,
    end_time   TIME NOT NULL
);

CREATE TABLE doctor_room_slot (
    assignment_id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    doctor_id     INTEGER NOT NULL,
    room_id       INTEGER NOT NULL,
    slot_id       INTEGER NOT NULL,

    FOREIGN KEY (doctor_id)
        REFERENCES doctor(doctor_id),

    FOREIGN KEY (room_id)
        REFERENCES room(room_id),

    FOREIGN KEY (slot_id)
        REFERENCES time_slot(slot_id)
);

CREATE TABLE appointment (
    appointment_id    INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    appointment_date  DATE NOT NULL,
    status            VARCHAR(30),
    patient_id        INTEGER NOT NULL,
    assignment_id     INTEGER NOT NULL,

    FOREIGN KEY (patient_id)
        REFERENCES patient(patient_id),

    FOREIGN KEY (assignment_id)
        REFERENCES doctor_room_slot(assignment_id)
);

CREATE TABLE medical_record (
    record_id       INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    diagnosis       VARCHAR(255),
    treatment       VARCHAR(255),
    admission_date  DATE,
    patient_id      INTEGER NOT NULL,

    FOREIGN KEY (patient_id)
        REFERENCES patient(patient_id)
);

CREATE TABLE prescription (
    prescription_id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    date             DATE NOT NULL,
    advice           VARCHAR(255),
    record_id        INTEGER NOT NULL,

    FOREIGN KEY (record_id)
        REFERENCES medical_record(record_id)
);

-- stock_quantity/reorder_level must exist here (not only added later by
-- upgrade.sql): trg_prescription_stock (triggers.sql) updates
-- medicine.stock_quantity as soon as a prescription_medicine row is
-- inserted, so the column has to exist before triggers.sql runs.
CREATE TABLE medicine (
    medicine_id    INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    medicine_name  VARCHAR(100) NOT NULL,
    generic_name   VARCHAR(100),
    unit_price     NUMERIC(10,2),
    stock_quantity INTEGER NOT NULL DEFAULT 100,
    reorder_level  INTEGER NOT NULL DEFAULT 10
);

-- quantity must exist here for the same reason: trg_prescription_stock
-- reads NEW.quantity on every INSERT into this table.
CREATE TABLE prescription_medicine (
    prescription_id  INTEGER NOT NULL,
    medicine_id      INTEGER NOT NULL,
    dosage            VARCHAR(100),
    duration          VARCHAR(100),
    frequency         VARCHAR(100),
    quantity          INTEGER NOT NULL DEFAULT 1,

    PRIMARY KEY (prescription_id, medicine_id),

    FOREIGN KEY (prescription_id)
        REFERENCES prescription(prescription_id),

    FOREIGN KEY (medicine_id)
        REFERENCES medicine(medicine_id)
);

CREATE TABLE bill (
    bill_id         INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    total_amount    NUMERIC(10,2) NOT NULL,
    payment_method  VARCHAR(50),
    payment_status  VARCHAR(30),
    payment_date    DATE,
    appointment_id  INTEGER,
    ambulance_booking_id INTEGER,
    lab_request_id  INTEGER,

    FOREIGN KEY (appointment_id)
        REFERENCES appointment(appointment_id)
);

-- Line items for a consolidated visit/hospital-service bill. Must exist
-- before triggers.sql, which installs a trigger on this table.
-- source_type/source_id identify which clinical event (e.g. an accepted
-- doctor-suggested lab test) a line item came from, so the backend can
-- upsert on it (ON CONFLICT (source_type, source_id)) instead of creating
-- duplicate charges. indexes.sql builds a unique index on these columns, so
-- they must exist here rather than being added later by upgrade scripts.
CREATE TABLE IF NOT EXISTS bill_item (
    bill_item_id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    bill_id INTEGER NOT NULL REFERENCES bill(bill_id) ON DELETE CASCADE,
    item_type VARCHAR(30) NOT NULL,
    description VARCHAR(255) NOT NULL,
    amount NUMERIC(10,2) NOT NULL CHECK (amount >= 0),
    source_type VARCHAR(40),
    source_id INTEGER,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE lab_test (
    test_id         INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    test_name       VARCHAR(100) NOT NULL,
    cost            NUMERIC(10,2),
    description     VARCHAR(255),
    manufactured_by VARCHAR(100)
);

CREATE TABLE lab_request (
    request_id    INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    request_date  DATE NOT NULL,
    status        VARCHAR(30),
    staff_id      INTEGER,
    result        VARCHAR(255),
    test_id       INTEGER NOT NULL,

    FOREIGN KEY (staff_id)
        REFERENCES staff(staff_id),

    FOREIGN KEY (test_id)
        REFERENCES lab_test(test_id)
);

CREATE TABLE surgery (
    surgery_id    INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    surgery_name  VARCHAR(100) NOT NULL,
    surgery_type  VARCHAR(50),
    status        VARCHAR(30),
    cost          NUMERIC(10,2),
    surgery_date  DATE,
    patient_id    INTEGER NOT NULL,
    doctor_id     INTEGER NOT NULL,
    completed_at  TIMESTAMP,

    FOREIGN KEY (patient_id)
        REFERENCES patient(patient_id),

    FOREIGN KEY (doctor_id)
        REFERENCES doctor(doctor_id)
);

CREATE TABLE IF NOT EXISTS surgery_completion_log (
  log_id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  surgery_id INTEGER NOT NULL REFERENCES surgery(surgery_id) ON DELETE CASCADE,
  actor_role VARCHAR(30) NOT NULL,
  actor_id INTEGER NOT NULL,
  completed_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- Bed assignment is required by visit admission suggestions.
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

CREATE UNIQUE INDEX IF NOT EXISTS uq_active_patient_assignment_date
  ON appointment(patient_id, assignment_id, appointment_date)
  WHERE upper(coalesce(status,'')) IN ('PENDING','ACCEPTED','SCHEDULED','COMPLETED');

-- Appointment queue / clinical recommendation additions
ALTER TABLE appointment ADD COLUMN IF NOT EXISTS queue_number INTEGER;
ALTER TABLE appointment ADD COLUMN IF NOT EXISTS visit_start_time TIME;
ALTER TABLE appointment ADD COLUMN IF NOT EXISTS visit_end_time TIME;
ALTER TABLE appointment ADD COLUMN IF NOT EXISTS completed_at TIMESTAMP;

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
