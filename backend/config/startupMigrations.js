const pool = require('./db');
const bcrypt = require('bcrypt');
async function runStartupMigrations() {
  await pool.query('BEGIN');
  try {
    
    await pool.query(`
      DO $do$
      DECLARE
        r RECORD;
      BEGIN
        FOR r IN
          SELECT c.relname AS table_name, t.tgname AS trigger_name, p.oid AS fn_oid, p.prokind, p.proname
          FROM pg_trigger t
          JOIN pg_class c ON c.oid = t.tgrelid
          JOIN pg_proc p ON p.oid = t.tgfoid
          WHERE NOT t.tgisinternal
        LOOP
          CONTINUE WHEN r.prokind <> 'f';
          IF r.proname <> 'healix_validate_payment_window'
             AND pg_get_functiondef(r.fn_oid) NOT ILIKE '%must be completed before the appointment%'
             AND pg_get_functiondef(r.fn_oid) NOT ILIKE '%consultation payment must be completed%'
          THEN
            CONTINUE;
          END IF;
          EXECUTE format('DROP TRIGGER IF EXISTS %I ON %I', r.trigger_name, r.table_name);
        END LOOP;
      END
      $do$;
    `);
    await pool.query(`DROP FUNCTION IF EXISTS healix_validate_payment_window() CASCADE`);

    await pool.query(`
      DO $do$
      DECLARE r RECORD;
      BEGIN
        FOR r IN
          SELECT c.relname AS table_name, t.tgname AS trigger_name, p.oid AS fn_oid, p.prokind
          FROM pg_trigger t
          JOIN pg_class c ON c.oid=t.tgrelid
          JOIN pg_namespace n ON n.oid=c.relnamespace
          JOIN pg_proc p ON p.oid=t.tgfoid
          WHERE n.nspname='public'
            AND c.relname='lab_request'
            AND NOT t.tgisinternal
        LOOP
          CONTINUE WHEN r.prokind <> 'f';
          IF NOT (
              (pg_get_functiondef(r.fn_oid) ILIKE '%payment%' AND pg_get_functiondef(r.fn_oid) ILIKE '%bill%')
              OR pg_get_functiondef(r.fn_oid) ILIKE '%bill due%'
              OR pg_get_functiondef(r.fn_oid) ILIKE '%payment must be completed%'
          ) THEN
            CONTINUE;
          END IF;
          EXECUTE format('DROP TRIGGER IF EXISTS %I ON public.%I', r.trigger_name, r.table_name);
        END LOOP;
      END
      $do$;
    `);
    // clause.
    await pool.query(`
      DO $do$
      DECLARE
        f RECORD;
      BEGIN
        FOR f IN
          SELECT n.nspname, p.proname, p.oid, p.prokind,
                 pg_get_function_identity_arguments(p.oid) AS args
          FROM pg_proc p
          JOIN pg_namespace n ON n.oid=p.pronamespace
          WHERE n.nspname='public'
        LOOP
          CONTINUE WHEN f.prokind <> 'f';
          CONTINUE WHEN pg_get_functiondef(f.oid) NOT ILIKE '%consultation payment must be completed before the appointment%';
          EXECUTE format('DROP FUNCTION IF EXISTS %I.%I(%s) CASCADE', f.nspname, f.proname, f.args);
        END LOOP;
      END
      $do$;
    `);

    await pool.query(`ALTER TABLE staff ADD COLUMN IF NOT EXISTS role VARCHAR(50)`);
    await pool.query(`ALTER TABLE staff ADD COLUMN IF NOT EXISTS staff_role VARCHAR(80)`);

    await pool.query(`
      UPDATE staff
      SET staff_role = CASE UPPER(COALESCE(role,''))
        WHEN 'LAB_STAFF' THEN 'Lab Staff'
        WHEN 'WARD_STAFF' THEN 'Nursing Staff'
        WHEN 'MEDICINE_STAFF' THEN 'Pharmacy Staff'
        WHEN 'AMBULANCE_STAFF' THEN 'Ambulance Staff'
        ELSE 'General Staff'
      END
      WHERE staff_role IS NULL OR btrim(staff_role) = ''
    `);
    await pool.query(`UPDATE staff SET staff_role='General Staff' WHERE staff_role IS NULL OR btrim(staff_role)=''`);

    await pool.query(`
      UPDATE staff
      SET role='LAB_STAFF'
      WHERE upper(regexp_replace(coalesce(staff_role,''),'[^A-Z]','','g'))='LABSTAFF'
         OR upper(regexp_replace(coalesce(role,''),'[^A-Z]','','g'))='LABSTAFF'
    `);

    await pool.query(`DROP TRIGGER IF EXISTS trg_normalize_staff_role ON staff`);
    await pool.query(`
      CREATE OR REPLACE FUNCTION public.healix_normalize_staff_role()
      RETURNS trigger
      LANGUAGE plpgsql
      AS $function$
      DECLARE r text;
      BEGIN
        r := upper(regexp_replace(trim(coalesce(NEW.staff_role,'')), '[[:space:]]+', '_', 'g'));
        IF r IN ('GENERAL_STAFF','FRONT_DESK_STAFF','ADMISSION_STAFF','BILLING_STAFF','RECEPTION_STAFF','RECEPTIONIST','SUPPORT_STAFF','HR','HR_STAFF','HR_MANAGER','SENIOR_STAFF','STAFF_MANAGER','MANAGER') THEN
          r := 'DEPARTMENT_STAFF';
        ELSIF r IN ('LAB_TECHNICIAN','LAB_STAFF') THEN
          r := 'LAB_STAFF';
        ELSIF r IN ('NURSE','NURSING_STAFF') THEN
          r := 'WARD_STAFF';
        ELSIF r = 'PHARMACY_STAFF' THEN
          r := 'MEDICINE_STAFF';
        ELSIF r = 'AMBULANCE_STAFF' THEN
          r := 'AMBULANCE_STAFF';
        END IF;
        IF r NOT IN ('DEPARTMENT_STAFF','LAB_STAFF','AMBULANCE_STAFF','WARD_STAFF','MEDICINE_STAFF') THEN
          RAISE EXCEPTION 'Invalid staff role: %', NEW.staff_role;
        END IF;
        NEW.role := r;
        RETURN NEW;
      END;
      $function$
    `);
    await pool.query(`
      CREATE TRIGGER trg_normalize_staff_role
      BEFORE INSERT OR UPDATE OF staff_role ON staff
      FOR EACH ROW EXECUTE FUNCTION public.healix_normalize_staff_role()
    `);

    await pool.query(`
      UPDATE staff
      SET role = CASE UPPER(REGEXP_REPLACE(TRIM(staff_role), '[[:space:]]+', '_', 'g'))
        WHEN 'LAB_STAFF' THEN 'LAB_STAFF'
        WHEN 'LAB_TECHNICIAN' THEN 'LAB_STAFF'
        WHEN 'NURSING_STAFF' THEN 'WARD_STAFF'
        WHEN 'NURSE' THEN 'WARD_STAFF'
        WHEN 'PHARMACY_STAFF' THEN 'MEDICINE_STAFF'
        WHEN 'AMBULANCE_STAFF' THEN 'AMBULANCE_STAFF'
        ELSE 'DEPARTMENT_STAFF'
      END
    `);
    await pool.query(`ALTER TABLE staff ALTER COLUMN role SET NOT NULL`);
    await pool.query(`ALTER TABLE staff ALTER COLUMN staff_role SET NOT NULL`);

    await pool.query(`ALTER TABLE appointment
      ADD COLUMN IF NOT EXISTS queue_number INTEGER,
      ADD COLUMN IF NOT EXISTS visit_start_time TIME,
      ADD COLUMN IF NOT EXISTS visit_end_time TIME,
      ADD COLUMN IF NOT EXISTS completed_at TIMESTAMP`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_appointment_assignment_date_queue
      ON appointment(assignment_id, appointment_date, queue_number)
      WHERE queue_number IS NOT NULL`);
    await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS uq_active_patient_assignment_date
      ON appointment(patient_id, assignment_id, appointment_date)
      WHERE upper(coalesce(status,'')) IN ('PENDING','ACCEPTED','SCHEDULED','COMPLETED')`);

    await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS uq_appointment_assignment_date_queue
      ON appointment(assignment_id, appointment_date, queue_number)
      WHERE queue_number IS NOT NULL`);

    await pool.query(`
      DO $migration$
      DECLARE
        rec RECORD;
        cap INTEGER;
        q INTEGER;
        st TIME;
        en TIME;
      BEGIN
        FOR rec IN
          SELECT a.appointment_id, a.assignment_id, a.appointment_date,
                 a.queue_number, a.visit_start_time, a.visit_end_time,
                 ts.start_time, ts.end_time
          FROM appointment a
          JOIN doctor_room_slot drs ON drs.assignment_id = a.assignment_id
          JOIN time_slot ts ON ts.slot_id = drs.slot_id
          WHERE upper(coalesce(a.status,'')) IN ('ACCEPTED','SCHEDULED','COMPLETED')
            AND (a.queue_number IS NULL OR a.visit_start_time IS NULL OR a.visit_end_time IS NULL)
          ORDER BY a.assignment_id, a.appointment_date, a.appointment_id
        LOOP
          SELECT FLOOR(EXTRACT(EPOCH FROM (rec.end_time - rec.start_time))/600)::INTEGER
            INTO cap;
          IF cap IS NULL OR cap < 1 THEN
            RAISE EXCEPTION 'Cannot backfill appointment %: doctor slot has no valid 10-minute capacity', rec.appointment_id;
          END IF;

          -- Serialize this schedule while choosing the next free position.
          PERFORM 1 FROM doctor_room_slot WHERE assignment_id = rec.assignment_id FOR UPDATE;

          IF rec.queue_number IS NOT NULL THEN
            q := rec.queue_number;
            IF q < 1 OR q > cap THEN
              RAISE EXCEPTION 'Cannot backfill appointment %: existing queue number % exceeds capacity %', rec.appointment_id, q, cap;
            END IF;
          ELSE
            SELECT qn.q
            INTO q
            FROM generate_series(1, cap) AS qn(q)
            WHERE NOT EXISTS (
              SELECT 1 FROM appointment ax
              WHERE ax.assignment_id = rec.assignment_id
                AND ax.appointment_date = rec.appointment_date
                AND ax.queue_number = qn.q
            )
            ORDER BY qn.q
            LIMIT 1;

            IF q IS NULL THEN
              RAISE EXCEPTION
                'Cannot backfill appointment %: % active appointments already occupy all % ten-minute positions for assignment % on %',
                rec.appointment_id, cap, cap, rec.assignment_id, rec.appointment_date;
            END IF;
          END IF;

          st := rec.start_time + ((q - 1) * INTERVAL '10 minutes');
          en := st + INTERVAL '10 minutes';

          UPDATE appointment
          SET queue_number = q,
              visit_start_time = st,
              visit_end_time = en
          WHERE appointment_id = rec.appointment_id;
        END LOOP;
      END
      $migration$;
    `);

    await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS uq_doctor_room_slot_per_time
      ON doctor_room_slot(doctor_id, slot_id)`);
    await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS uq_room_time_slot_per_doctor
      ON doctor_room_slot(room_id, slot_id)`);

    await pool.query(`
      CREATE TABLE IF NOT EXISTS bed_assignment (
        bed_assignment_id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        patient_id INTEGER NOT NULL REFERENCES patient(patient_id),
        ward_id INTEGER NOT NULL REFERENCES ward(ward_id),
        admission_date DATE NOT NULL DEFAULT CURRENT_DATE,
        discharge_date DATE,
        status VARCHAR(20) NOT NULL DEFAULT 'ADMITTED'
      )
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS bill_item (
        bill_item_id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        bill_id INTEGER NOT NULL REFERENCES bill(bill_id) ON DELETE CASCADE,
        item_type VARCHAR(30) NOT NULL,
        description VARCHAR(255) NOT NULL,
        amount NUMERIC(10,2) NOT NULL CHECK (amount >= 0),
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
      )
    `);
    await pool.query(`ALTER TABLE bill_item ADD COLUMN IF NOT EXISTS source_type VARCHAR(40)`);
    await pool.query(`ALTER TABLE bill_item ADD COLUMN IF NOT EXISTS source_id INTEGER`);
    await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS uq_bill_item_source ON bill_item(source_type, source_id) WHERE source_type IS NOT NULL AND source_id IS NOT NULL`);

    await pool.query(`
      CREATE OR REPLACE FUNCTION public.trg_bill_total()
      RETURNS trigger LANGUAGE plpgsql AS $function$
      DECLARE v_bill_id INTEGER;
      BEGIN
        v_bill_id := COALESCE(NEW.bill_id, OLD.bill_id);
        UPDATE bill
        SET total_amount = COALESCE((SELECT SUM(amount) FROM bill_item WHERE bill_id=v_bill_id),0)
        WHERE bill_id=v_bill_id;
        RETURN COALESCE(NEW,OLD);
      END;
      $function$;
    `);
    await pool.query(`DROP TRIGGER IF EXISTS update_bill_total ON bill_item`);
    await pool.query(`CREATE TRIGGER update_bill_total AFTER INSERT OR UPDATE OR DELETE ON bill_item FOR EACH ROW EXECUTE FUNCTION public.trg_bill_total()`);

    await pool.query(`CREATE TABLE IF NOT EXISTS visit_lab_suggestion (
      suggestion_id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      appointment_id INTEGER NOT NULL REFERENCES appointment(appointment_id) ON DELETE CASCADE,
      patient_id INTEGER NOT NULL REFERENCES patient(patient_id),
      doctor_id INTEGER NOT NULL REFERENCES doctor(doctor_id),
      test_id INTEGER NOT NULL REFERENCES lab_test(test_id),
      scheduled_date DATE NOT NULL,
      scheduled_time TIME NOT NULL,
      status VARCHAR(30) NOT NULL DEFAULT 'SUGGESTED',
      lab_request_id INTEGER REFERENCES lab_request(request_id) ON DELETE SET NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
    )`);
    await pool.query(`CREATE TABLE IF NOT EXISTS visit_admission_suggestion (
      suggestion_id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      appointment_id INTEGER NOT NULL REFERENCES appointment(appointment_id) ON DELETE CASCADE,
      patient_id INTEGER NOT NULL REFERENCES patient(patient_id),
      doctor_id INTEGER NOT NULL REFERENCES doctor(doctor_id),
      ward_id INTEGER NOT NULL REFERENCES ward(ward_id),
      reason VARCHAR(255),
      status VARCHAR(30) NOT NULL DEFAULT 'SUGGESTED',
      bed_assignment_id INTEGER REFERENCES bed_assignment(bed_assignment_id) ON DELETE SET NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
    )`);
    await pool.query(`CREATE TABLE IF NOT EXISTS visit_service_bill (
      visit_bill_id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      appointment_id INTEGER NOT NULL UNIQUE REFERENCES appointment(appointment_id) ON DELETE CASCADE,
      bill_id INTEGER NOT NULL UNIQUE REFERENCES bill(bill_id) ON DELETE CASCADE,
      consultation_excluded BOOLEAN NOT NULL DEFAULT TRUE
    )`);
    await pool.query(`
      UPDATE bill b
      SET appointment_id = NULL
      WHERE b.appointment_id IS NOT NULL
        AND EXISTS (SELECT 1 FROM visit_service_bill v WHERE v.bill_id=b.bill_id)
        AND NOT EXISTS (
          SELECT 1 FROM bill_item bi
          WHERE bi.bill_id=b.bill_id
            AND UPPER(COALESCE(bi.item_type,''))='CONSULTATION'
        )
    `);

    await pool.query(`
      DO $do$
      DECLARE
        t RECORD;
      BEGIN
        FOR t IN
          SELECT c.relname AS table_name, tg.tgname AS trigger_name
          FROM pg_trigger tg
          JOIN pg_class c ON c.oid = tg.tgrelid
          JOIN pg_namespace n ON n.oid = c.relnamespace
          JOIN pg_proc p ON p.oid = tg.tgfoid
          WHERE n.nspname = 'public'
            AND NOT tg.tgisinternal
            AND p.prokind = 'f'
            AND p.proname = 'healix_validate_completion_dates'
            AND c.relname <> 'appointment'
        LOOP
          EXECUTE format('DROP TRIGGER IF EXISTS %I ON public.%I', t.trigger_name, t.table_name);
        END LOOP;
      END
      $do$;
    `);

    await pool.query(`
      CREATE OR REPLACE FUNCTION public.healix_validate_completion_dates()
      RETURNS trigger
      LANGUAGE plpgsql
      AS $function$
      DECLARE
        v_date DATE;
      BEGIN
        IF TG_TABLE_NAME = 'appointment' THEN
          v_date := NULLIF(to_jsonb(NEW)->>'appointment_date','')::DATE;
          IF lower(coalesce(to_jsonb(NEW)->>'status','')) = 'completed'
             AND v_date IS NOT NULL
             AND v_date > (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Dhaka')::DATE THEN
            RAISE EXCEPTION 'An appointment cannot be completed before its scheduled date';
          END IF;
        END IF;
        RETURN NEW;
      END;
      $function$;
    `);
    await pool.query(`DROP TRIGGER IF EXISTS trg_healix_validate_completion_dates ON appointment`);
    await pool.query(`
      CREATE TRIGGER trg_healix_validate_completion_dates
      BEFORE INSERT OR UPDATE OF status, appointment_date ON appointment
      FOR EACH ROW EXECUTE FUNCTION public.healix_validate_completion_dates()
    `);

    await pool.query(`
      CREATE OR REPLACE FUNCTION public.trg_validate_appointment()
      RETURNS trigger
      LANGUAGE plpgsql
      AS $function$
      DECLARE v_day VARCHAR;
      BEGIN
        IF TG_OP = 'INSERT'
           OR NEW.appointment_date IS DISTINCT FROM OLD.appointment_date
           OR NEW.assignment_id IS DISTINCT FROM OLD.assignment_id
        THEN
          SELECT ts.day INTO v_day
          FROM doctor_room_slot drs
          JOIN time_slot ts ON ts.slot_id = drs.slot_id
          WHERE drs.assignment_id = NEW.assignment_id;

          IF lower(trim(v_day)) <> lower(to_char(NEW.appointment_date, 'FMDay')) THEN
            RAISE EXCEPTION 'Appointment date does not match the assigned time slot day';
          END IF;
        END IF;

        -- Multiple patients may share one availability window. Capacity is
        -- enforced when staff ACCEPTS a request, not when a patient submits it.

        RETURN NEW;
      END;
      $function$
    `);
    await pool.query(`DROP TRIGGER IF EXISTS validate_appointment ON appointment`);
    await pool.query(`
      CREATE TRIGGER validate_appointment
      BEFORE INSERT OR UPDATE ON appointment
      FOR EACH ROW EXECUTE FUNCTION public.trg_validate_appointment()
    `);

    await pool.query(`ALTER TABLE ward ADD COLUMN IF NOT EXISTS daily_charge NUMERIC(10,2) DEFAULT 0`);
    await pool.query(`ALTER TABLE medicine ADD COLUMN IF NOT EXISTS stock_quantity INTEGER NOT NULL DEFAULT 100, ADD COLUMN IF NOT EXISTS reorder_level INTEGER NOT NULL DEFAULT 10`);
    await pool.query(`ALTER TABLE prescription_medicine ADD COLUMN IF NOT EXISTS quantity INTEGER NOT NULL DEFAULT 1`);

    await pool.query(`
      CREATE OR REPLACE FUNCTION public.trg_prescription_stock()
      RETURNS trigger LANGUAGE plpgsql AS $function$
      DECLARE old_qty INTEGER := 0; new_qty INTEGER := 0;
      BEGIN
        IF TG_OP = 'INSERT' THEN
          new_qty := COALESCE(NEW.quantity,1);
          UPDATE medicine SET stock_quantity = stock_quantity - new_qty
          WHERE medicine_id = NEW.medicine_id AND stock_quantity >= new_qty;
          IF NOT FOUND THEN RAISE EXCEPTION 'Insufficient stock for medicine %', NEW.medicine_id; END IF;
          RETURN NEW;
        ELSIF TG_OP = 'DELETE' THEN
          UPDATE medicine SET stock_quantity = stock_quantity + COALESCE(OLD.quantity,1)
          WHERE medicine_id = OLD.medicine_id;
          RETURN OLD;
        ELSE
          old_qty := COALESCE(OLD.quantity,1); new_qty := COALESCE(NEW.quantity,1);
          IF OLD.medicine_id = NEW.medicine_id THEN
            IF new_qty > old_qty THEN
              UPDATE medicine SET stock_quantity = stock_quantity - (new_qty-old_qty)
              WHERE medicine_id = NEW.medicine_id AND stock_quantity >= (new_qty-old_qty);
              IF NOT FOUND THEN RAISE EXCEPTION 'Insufficient additional stock for medicine %', NEW.medicine_id; END IF;
            ELSIF old_qty > new_qty THEN
              UPDATE medicine SET stock_quantity = stock_quantity + (old_qty-new_qty)
              WHERE medicine_id = NEW.medicine_id;
            END IF;
          ELSE
            UPDATE medicine SET stock_quantity = stock_quantity + old_qty WHERE medicine_id = OLD.medicine_id;
            UPDATE medicine SET stock_quantity = stock_quantity - new_qty
            WHERE medicine_id = NEW.medicine_id AND stock_quantity >= new_qty;
            IF NOT FOUND THEN RAISE EXCEPTION 'Insufficient stock for medicine %', NEW.medicine_id; END IF;
          END IF;
          RETURN NEW;
        END IF;
      END;
      $function$;
    `);
    await pool.query(`DROP TRIGGER IF EXISTS manage_medicine_stock ON prescription_medicine`);
    await pool.query(`CREATE TRIGGER manage_medicine_stock BEFORE INSERT OR UPDATE OR DELETE ON prescription_medicine FOR EACH ROW EXECUTE FUNCTION public.trg_prescription_stock()`);
    await pool.query(`
      ALTER TABLE lab_request
        ADD COLUMN IF NOT EXISTS patient_id INTEGER REFERENCES patient(patient_id),
        ADD COLUMN IF NOT EXISTS scheduled_date DATE,
        ADD COLUMN IF NOT EXISTS scheduled_time TIME;
      ALTER TABLE lab_request ALTER COLUMN staff_id DROP NOT NULL
    `);

    await pool.query(`
      DO $$
      DECLARE
        t RECORD;
      BEGIN
        FOR t IN
          SELECT tg.tgname AS trigger_name, p.oid AS fn_oid
          FROM pg_trigger tg
          JOIN pg_class c ON c.oid = tg.tgrelid
          JOIN pg_namespace n ON n.oid = c.relnamespace
          JOIN pg_proc p ON p.oid = tg.tgfoid
          WHERE n.nspname = 'public'
            AND c.relname = 'appointment'
            AND NOT tg.tgisinternal
        LOOP
          CONTINUE WHEN pg_get_functiondef(t.fn_oid) NOT ILIKE '%NEW.booking_date%';
          EXECUTE format('DROP TRIGGER IF EXISTS %I ON public.appointment', t.trigger_name);
        END LOOP;
      END $$;
    `);
    await pool.query(`
      DO $$
      DECLARE
        t RECORD;
      BEGIN
        FOR t IN
          SELECT tg.tgname AS trigger_name, p.oid AS fn_oid
          FROM pg_trigger tg
          JOIN pg_class c ON c.oid = tg.tgrelid
          JOIN pg_namespace n ON n.oid = c.relnamespace
          JOIN pg_proc p ON p.oid = tg.tgfoid
          WHERE n.nspname = 'public'
            AND c.relname = 'lab_request'
            AND NOT tg.tgisinternal
        LOOP
          CONTINUE WHEN pg_get_functiondef(t.fn_oid) NOT ILIKE '%NEW.appointment_date%';
          EXECUTE format('DROP TRIGGER IF EXISTS %I ON public.lab_request', t.trigger_name);
        END LOOP;
      END $$;
    `);

    await pool.query(`
      ALTER TABLE bill
        ALTER COLUMN appointment_id DROP NOT NULL,
        ADD COLUMN IF NOT EXISTS ambulance_booking_id INTEGER,
        ADD COLUMN IF NOT EXISTS lab_request_id INTEGER
    `);
    await pool.query(`DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname='fk_bill_lab_request') THEN
        ALTER TABLE bill ADD CONSTRAINT fk_bill_lab_request FOREIGN KEY (lab_request_id) REFERENCES lab_request(request_id) ON DELETE SET NULL;
      END IF;
    END $$`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_bill_lab_request ON bill(lab_request_id)`);
    await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS uq_bill_one_per_lab_request ON bill(lab_request_id) WHERE lab_request_id IS NOT NULL`);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS ambulance (
        ambulance_id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        ambulance_no VARCHAR(30) NOT NULL UNIQUE,
        ambulance_type VARCHAR(50) NOT NULL DEFAULT 'Standard',
        status VARCHAR(20) NOT NULL DEFAULT 'AVAILABLE' CHECK (status IN ('AVAILABLE','RESERVED','IN_SERVICE','MAINTENANCE','INACTIVE')),
        active BOOLEAN NOT NULL DEFAULT TRUE
      )
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS ambulance_booking (
        booking_id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        patient_id INTEGER NOT NULL REFERENCES patient(patient_id),
        ambulance_id INTEGER REFERENCES ambulance(ambulance_id),
        booking_date DATE NOT NULL,
        booking_time TIME NOT NULL,
        pickup_location VARCHAR(255) NOT NULL,
        destination VARCHAR(255) NOT NULL,
        status VARCHAR(30) NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','APPROVED','REJECTED','CANCELLED','IN_SERVICE','COMPLETED')),
        rate_per_km NUMERIC(10,2) NOT NULL DEFAULT 50.00 CHECK (rate_per_km >= 0),
        actual_distance_km NUMERIC(10,2) CHECK (actual_distance_km >= 0),
        final_amount NUMERIC(10,2) CHECK (final_amount >= 0),
        assigned_staff_id INTEGER REFERENCES staff(staff_id),
        bill_id INTEGER,
        notes VARCHAR(255),
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        completed_at TIMESTAMP
      )
    `);
    await pool.query(`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname='fk_bill_ambulance_booking') THEN ALTER TABLE bill ADD CONSTRAINT fk_bill_ambulance_booking FOREIGN KEY (ambulance_booking_id) REFERENCES ambulance_booking(booking_id) ON DELETE SET NULL; END IF; END $$`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_ambulance_status ON ambulance(status, active)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_ambulance_booking_patient ON ambulance_booking(patient_id, booking_date DESC)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_ambulance_booking_schedule ON ambulance_booking(booking_date, booking_time, status)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_bill_ambulance_booking ON bill(ambulance_booking_id)`);

    await pool.query(`
      CREATE TABLE IF NOT EXISTS ambulance_distance_map (
        from_location VARCHAR(100) NOT NULL,
        to_location   VARCHAR(100) NOT NULL,
        distance_km   NUMERIC(10,2) NOT NULL CHECK (distance_km > 0),
        PRIMARY KEY (from_location, to_location),
        CHECK (from_location < to_location)
      )
    `);
    await pool.query(`ALTER TABLE ambulance_booking ADD COLUMN IF NOT EXISTS mapped_distance_km NUMERIC(10,2) CHECK (mapped_distance_km >= 0)`);

    const BD_DISTRICTS = [
      ['Bagerhat',22.6602,89.7895],['Bandarban',22.1953,92.2183],['Barguna',22.0953,90.1121],
      ['Barishal',22.7010,90.3535],['Bhola',22.6859,90.6482],['Bogura',24.8465,89.3773],
      ['Brahmanbaria',23.9571,91.1119],['Chandpur',23.2333,90.6500],['Chapainawabganj',24.5965,88.2775],
      ['Chattogram',22.3569,91.7832],['Chuadanga',23.6402,88.8410],['Cumilla',23.4607,91.1809],
      ["Cox's Bazar",21.4272,92.0058],['Dhaka',23.8103,90.4125],['Dinajpur',25.6217,88.6354],
      ['Faridpur',23.6070,89.8429],['Feni',23.0159,91.3976],['Gaibandha',25.3288,89.5284],
      ['Gazipur',23.9999,90.4203],['Gopalganj',23.0050,89.8266],['Habiganj',24.3745,91.4155],
      ['Jamalpur',24.9375,89.9372],['Jashore',23.1667,89.2167],['Jhalokati',22.6406,90.1987],
      ['Jhenaidah',23.5450,89.1539],['Joypurhat',25.0968,89.0227],['Khagrachhari',23.1193,91.9847],
      ['Khulna',22.8456,89.5403],['Kishoreganj',24.4449,90.7766],['Kurigram',25.8072,89.6297],
      ['Kushtia',23.9013,89.1210],['Lakshmipur',22.9426,90.8281],['Lalmonirhat',25.9923,89.2847],
      ['Madaripur',23.1641,90.1897],['Magura',23.4855,89.4198],['Manikganj',23.8644,90.0047],
      ['Meherpur',23.7622,88.6318],['Moulvibazar',24.4829,91.7774],['Munshiganj',23.5422,90.5305],
      ['Mymensingh',24.7471,90.4203],['Naogaon',24.7936,88.9318],['Narail',23.1725,89.5126],
      ['Narayanganj',23.6238,90.5000],['Narsingdi',23.9224,90.7150],['Natore',24.4206,88.9860],
      ['Netrokona',24.8705,90.7276],['Nilphamari',25.9317,88.8560],['Noakhali',22.8696,91.0995],
      ['Pabna',24.0064,89.2372],['Panchagarh',26.3411,88.5541],['Patuakhali',22.3596,90.3296],
      ['Pirojpur',22.5841,89.9720],['Rajbari',23.7574,89.6444],['Rajshahi',24.3745,88.6042],
      ['Rangamati',22.6533,92.1727],['Rangpur',25.7439,89.2752],['Satkhira',22.7085,89.0714],
      ['Shariatpur',23.2423,90.4348],['Sherpur',25.0209,90.0153],['Sirajganj',24.4533,89.7000],
      ['Sunamganj',25.0658,91.3950],['Sylhet',24.8949,91.8687],['Tangail',24.2513,89.9167],
      ['Thakurgaon',26.0336,88.4616],
    ];
    const haversineKm=(lat1,lon1,lat2,lon2)=>{
      const R=6371, toRad=d=>d*Math.PI/180;
      const dLat=toRad(lat2-lat1), dLon=toRad(lon2-lon1);
      const a=Math.sin(dLat/2)**2 + Math.cos(toRad(lat1))*Math.cos(toRad(lat2))*Math.sin(dLon/2)**2;
      return R*2*Math.atan2(Math.sqrt(a),Math.sqrt(1-a));
    };
    const ROAD_DETOUR_FACTOR=1.3;
    const distanceRows=[];
    for(let i=0;i<BD_DISTRICTS.length;i++){
      for(let j=i+1;j<BD_DISTRICTS.length;j++){
        const [n1,la1,lo1]=BD_DISTRICTS[i], [n2,la2,lo2]=BD_DISTRICTS[j];
        const [a,b]=n1<n2?[n1,n2]:[n2,n1];
        const km=Math.round(haversineKm(la1,lo1,la2,lo2)*ROAD_DETOUR_FACTOR*10)/10;
        distanceRows.push([a,b,km]);
      }
    }
    const DIST_CHUNK=500;
    for(let i=0;i<distanceRows.length;i+=DIST_CHUNK){
      const chunk=distanceRows.slice(i,i+DIST_CHUNK);
      const values=[]; const params=[];
      chunk.forEach((row,idx)=>{ const base=idx*3; values.push(`($${base+1},$${base+2},$${base+3})`); params.push(row[0],row[1],row[2]); });
      await pool.query(`INSERT INTO ambulance_distance_map(from_location,to_location,distance_km) VALUES ${values.join(',')} ON CONFLICT (from_location,to_location) DO NOTHING`,params);
    }


    await pool.query(`
      CREATE TABLE IF NOT EXISTS facility_inventory (
        item_key VARCHAR(50) PRIMARY KEY,
        value INTEGER NOT NULL DEFAULT 0 CHECK (value >= 0),
        updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
      )
    `);
    await pool.query(`
      INSERT INTO facility_inventory (item_key, value)
      VALUES ('ventilators', 20)
      ON CONFLICT (item_key) DO NOTHING
    `);
    try {
      await pool.query(`
        INSERT INTO bill(total_amount, payment_status, appointment_id)
        SELECT DISTINCT 0, 'Pending', v.appointment_id
        FROM visit_lab_suggestion v
        WHERE upper(coalesce(v.status,'')) = 'ACCEPTED'
          AND v.lab_request_id IS NOT NULL
          AND NOT EXISTS (
            SELECT 1 FROM visit_service_bill vsb
            WHERE vsb.appointment_id = v.appointment_id
          )
          AND NOT EXISTS (
            SELECT 1
            FROM bill b
            WHERE b.appointment_id = v.appointment_id
              AND b.lab_request_id IS NULL
              AND b.ambulance_booking_id IS NULL
              AND NOT EXISTS (
                SELECT 1 FROM bill_item bi
                WHERE bi.bill_id = b.bill_id
                  AND upper(coalesce(bi.item_type,'')) = 'CONSULTATION'
              )
          )
      `);

      await pool.query(`
        INSERT INTO visit_service_bill(appointment_id, bill_id)
        SELECT DISTINCT ON (v.appointment_id)
               v.appointment_id, b.bill_id
        FROM visit_lab_suggestion v
        JOIN bill b ON b.appointment_id = v.appointment_id
        WHERE upper(coalesce(v.status,'')) = 'ACCEPTED'
          AND v.lab_request_id IS NOT NULL
          AND b.lab_request_id IS NULL
          AND b.ambulance_booking_id IS NULL
          AND NOT EXISTS (
            SELECT 1 FROM bill_item bi
            WHERE bi.bill_id = b.bill_id
              AND upper(coalesce(bi.item_type,'')) = 'CONSULTATION'
          )
          AND NOT EXISTS (
            SELECT 1 FROM visit_service_bill vsb
            WHERE vsb.appointment_id = v.appointment_id
          )
        ORDER BY v.appointment_id, b.bill_id
        ON CONFLICT (appointment_id) DO NOTHING
      `);

      await pool.query(`
        INSERT INTO bill_item(bill_id,item_type,description,amount,source_type,source_id)
        SELECT vsb.bill_id, 'LAB', lt.test_name, COALESCE(lt.cost,0),
               'LAB_SUGGESTION', v.suggestion_id
        FROM visit_lab_suggestion v
        JOIN lab_test lt ON lt.test_id = v.test_id
        JOIN visit_service_bill vsb ON vsb.appointment_id = v.appointment_id
        WHERE upper(coalesce(v.status,'')) = 'ACCEPTED'
          AND v.lab_request_id IS NOT NULL
          AND NOT EXISTS (
            SELECT 1 FROM bill_item bi
            WHERE bi.source_type = 'LAB_SUGGESTION'
              AND bi.source_id = v.suggestion_id
          )
        ON CONFLICT (source_type, source_id)
        WHERE source_type IS NOT NULL AND source_id IS NOT NULL
        DO NOTHING
      `);

      await pool.query(`
        UPDATE bill b
        SET total_amount = COALESCE((
              SELECT SUM(bi.amount)
              FROM bill_item bi
              WHERE bi.bill_id = b.bill_id
            ),0),
            payment_status = COALESCE(b.payment_status,'Pending')
        WHERE EXISTS (
          SELECT 1 FROM visit_service_bill vsb
          WHERE vsb.bill_id = b.bill_id
        )
      `);
    } catch (repairError) {
      throw repairError;
    }

    await pool.query(`
      CREATE TEMP TABLE healix_ambulance_bill_keep ON COMMIT DROP AS
      SELECT DISTINCT ON (ambulance_booking_id)
        bill_id, ambulance_booking_id
      FROM bill
      WHERE ambulance_booking_id IS NOT NULL
      ORDER BY ambulance_booking_id,
        CASE WHEN LOWER(COALESCE(payment_status,'')) IN ('paid','completed') THEN 0 ELSE 1 END,
        bill_id DESC
    `);
    await pool.query(`
      UPDATE ambulance_booking ab
      SET bill_id = k.bill_id
      FROM healix_ambulance_bill_keep k
      WHERE ab.booking_id = k.ambulance_booking_id
        AND ab.bill_id IS DISTINCT FROM k.bill_id
    `);
    await pool.query(`
      DELETE FROM bill b
      WHERE b.ambulance_booking_id IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM healix_ambulance_bill_keep k
          WHERE k.bill_id = b.bill_id
        )
    `);
    await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS uq_bill_one_per_ambulance_booking ON bill(ambulance_booking_id) WHERE ambulance_booking_id IS NOT NULL`);
    await pool.query(`INSERT INTO ambulance (ambulance_no, ambulance_type) VALUES ('AMB-001','Standard') ON CONFLICT (ambulance_no) DO NOTHING`);
    await pool.query(`UPDATE ambulance SET status='AVAILABLE', active=TRUE WHERE status NOT IN ('MAINTENANCE','INACTIVE')`);

    await pool.query(`CREATE INDEX IF NOT EXISTS idx_lab_request_patient_date ON lab_request(patient_id, request_date DESC)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_lab_request_schedule ON lab_request(scheduled_date, scheduled_time)`);

    await pool.query(`
      CREATE TABLE IF NOT EXISTS specialization_department (
        specialization_id INTEGER PRIMARY KEY REFERENCES specialization(specialization_id) ON DELETE CASCADE,
        department_id INTEGER NOT NULL REFERENCES department(department_id) ON DELETE CASCADE
      )
    `);

    await pool.query(`
      INSERT INTO specialization_department (specialization_id, department_id)
      SELECT s.specialization_id, d.department_id
      FROM specialization s
      JOIN department d ON lower(trim(s.specialization_name)) = lower(trim(d.department_name))
      ON CONFLICT (specialization_id) DO NOTHING
    `);

    await pool.query(`
      UPDATE doctor d
      SET department_id = sd.department_id
      FROM specialization_department sd
      WHERE d.specialization_id = sd.specialization_id
        AND d.department_id IS DISTINCT FROM sd.department_id
    `);

    await pool.query(`
      CREATE OR REPLACE FUNCTION healix_validate_doctor_department()
      RETURNS trigger LANGUAGE plpgsql AS $$
      DECLARE expected_department INTEGER;
      BEGIN
        IF NEW.specialization_id IS NULL OR NEW.department_id IS NULL THEN
          RETURN NEW;
        END IF;
        SELECT department_id INTO expected_department
        FROM specialization_department
        WHERE specialization_id = NEW.specialization_id;
        IF expected_department IS NOT NULL AND NEW.department_id <> expected_department THEN
          RAISE EXCEPTION 'Selected specialization belongs to a different department. Choose the matching department.';
        END IF;
        RETURN NEW;
      END;
      $$
    `);
    await pool.query(`DROP TRIGGER IF EXISTS validate_doctor_department ON doctor`);
    await pool.query(`
      CREATE TRIGGER validate_doctor_department
      BEFORE INSERT OR UPDATE OF department_id, specialization_id ON doctor
      FOR EACH ROW EXECUTE FUNCTION healix_validate_doctor_department()
    `);

    await pool.query(`
      CREATE OR REPLACE FUNCTION healix_validate_unique_phone()
      RETURNS trigger LANGUAGE plpgsql AS $$
      DECLARE phone_value TEXT;
      BEGIN
        IF TG_TABLE_NAME = 'patient' THEN phone_value := NEW.patient_phone;
        ELSIF TG_TABLE_NAME = 'doctor' THEN phone_value := NEW.doctor_phone;
        ELSIF TG_TABLE_NAME = 'staff' THEN phone_value := NEW.staff_phone;
        ELSE phone_value := NEW.admin_phone;
        END IF;

        IF phone_value IS NULL OR btrim(phone_value) = '' THEN RETURN NEW; END IF;

        IF TG_TABLE_NAME <> 'patient' AND EXISTS (SELECT 1 FROM patient WHERE patient_phone = phone_value) THEN
          RAISE EXCEPTION 'Phone number is already registered to another user.';
        END IF;
        IF TG_TABLE_NAME <> 'doctor' AND EXISTS (SELECT 1 FROM doctor WHERE doctor_phone = phone_value) THEN
          RAISE EXCEPTION 'Phone number is already registered to another user.';
        END IF;
        IF TG_TABLE_NAME <> 'staff' AND EXISTS (SELECT 1 FROM staff WHERE staff_phone = phone_value) THEN
          RAISE EXCEPTION 'Phone number is already registered to another user.';
        END IF;
        IF TG_TABLE_NAME <> 'admin' AND EXISTS (SELECT 1 FROM admin WHERE admin_phone = phone_value) THEN
          RAISE EXCEPTION 'Phone number is already registered to another user.';
        END IF;
        RETURN NEW;
      END;
      $$
    `);
    for (const table of ['patient', 'doctor', 'staff', 'admin']) {
      await pool.query(`DROP TRIGGER IF EXISTS validate_unique_phone_${table} ON ${table}`);
      await pool.query(`
        CREATE TRIGGER validate_unique_phone_${table}
        BEFORE INSERT OR UPDATE OF ${table === 'patient' ? 'patient_phone' : table === 'doctor' ? 'doctor_phone' : table === 'staff' ? 'staff_phone' : 'admin_phone'} ON ${table}
        FOR EACH ROW EXECUTE FUNCTION healix_validate_unique_phone()
      `);
    }

    await pool.query(`
      DO $block$
      DECLARE
        r RECORD;
      BEGIN
        IF to_regclass('public.surgery') IS NOT NULL THEN
          FOR r IN
            SELECT t.tgname AS trigger_name, p.oid AS fn_oid
            FROM pg_trigger t
            JOIN pg_proc p ON p.oid = t.tgfoid
            JOIN pg_namespace n ON n.oid = p.pronamespace
            WHERE t.tgrelid = 'public.surgery'::regclass
              AND NOT t.tgisinternal
          LOOP
            IF lower(r.trigger_name) <> 'validate_appointment'
               AND pg_get_functiondef(r.fn_oid) NOT ILIKE '%NEW.appointment_date%'
               AND pg_get_functiondef(r.fn_oid) NOT ILIKE '%OLD.appointment_date%'
            THEN
              CONTINUE;
            END IF;
            EXECUTE format('DROP TRIGGER IF EXISTS %I ON public.surgery', r.trigger_name);
          END LOOP;
        END IF;
      END $block$;
    `);

    await pool.query(`ALTER TABLE surgery ADD COLUMN IF NOT EXISTS completed_at TIMESTAMP`);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS surgery_completion_log (
        log_id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        surgery_id INTEGER NOT NULL REFERENCES surgery(surgery_id) ON DELETE CASCADE,
        actor_role VARCHAR(30) NOT NULL,
        actor_id INTEGER NOT NULL,
        completed_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
      )
    `);

    await pool.query(`
      CREATE OR REPLACE FUNCTION healix_validate_surgery_status()
      RETURNS trigger
      LANGUAGE plpgsql
      AS $function$
      DECLARE
        allow_completion TEXT := COALESCE(current_setting('healix.allow_surgery_completion', true), 'off');
      BEGIN
        IF NEW.status IS NULL THEN
          NEW.status := 'Scheduled';
        END IF;

        IF NEW.status NOT IN ('Scheduled','Completed','Cancelled','In Progress') THEN
          RAISE EXCEPTION 'Invalid surgery status: %', NEW.status;
        END IF;

        IF TG_OP = 'INSERT' THEN
          IF NEW.status = 'Completed' AND allow_completion <> 'on' THEN
            RAISE EXCEPTION 'Surgery completion must use the approved completion workflow.';
          END IF;
        ELSIF NEW.status = 'Completed' AND COALESCE(OLD.status, '') <> 'Completed' AND allow_completion <> 'on' THEN
          RAISE EXCEPTION 'Surgery completion must use the approved completion workflow.';
        END IF;

        IF NEW.surgery_date IS NOT NULL
           AND NEW.status IN ('Scheduled','In Progress')
           AND EXISTS (
             SELECT 1
             FROM surgery s
             WHERE s.surgery_id <> COALESCE(NEW.surgery_id, -1)
               AND s.doctor_id = NEW.doctor_id
               AND s.surgery_date = NEW.surgery_date
               AND s.status IN ('Scheduled','In Progress')
           ) THEN
          RAISE EXCEPTION 'Doctor % already has another active surgery on %.', NEW.doctor_id, NEW.surgery_date;
        END IF;

        RETURN NEW;
      END;
      $function$
    `);
    await pool.query(`DROP TRIGGER IF EXISTS trg_healix_validate_surgery_status ON surgery`);
    await pool.query(`
      CREATE TRIGGER trg_healix_validate_surgery_status
      BEFORE INSERT OR UPDATE OF status, doctor_id, surgery_date ON surgery
      FOR EACH ROW EXECUTE FUNCTION healix_validate_surgery_status()
    `);

    await pool.query(`
      CREATE OR REPLACE PROCEDURE healix_complete_surgery(
        p_surgery_id INTEGER,
        p_actor_role VARCHAR,
        p_actor_id INTEGER
      )
      LANGUAGE plpgsql
      AS $procedure$
      DECLARE
        v_surgery surgery%ROWTYPE;
        v_today DATE := CURRENT_DATE;
      BEGIN
        IF p_actor_role IS NULL OR p_actor_id IS NULL THEN
          RAISE EXCEPTION 'A valid actor is required to complete a surgery.';
        END IF;

        SELECT * INTO v_surgery
        FROM surgery
        WHERE surgery_id = p_surgery_id
        FOR UPDATE;

        IF NOT FOUND THEN
          RAISE EXCEPTION 'Surgery % not found.', p_surgery_id;
        END IF;

        IF LOWER(p_actor_role) <> 'admin'
           AND NOT (LOWER(p_actor_role) = 'doctor' AND v_surgery.doctor_id = p_actor_id) THEN
          RAISE EXCEPTION 'Only the assigned surgeon or an administrator can complete this surgery.';
        END IF;

        IF LOWER(COALESCE(v_surgery.status, '')) = 'completed' THEN
          RAISE EXCEPTION 'This surgery is already completed.';
        END IF;

        IF LOWER(COALESCE(v_surgery.status, '')) = 'cancelled' THEN
          RAISE EXCEPTION 'A cancelled surgery cannot be completed.';
        END IF;

        IF v_surgery.surgery_date IS NOT NULL AND v_surgery.surgery_date > v_today THEN
          RAISE EXCEPTION 'A surgery cannot be marked completed before its scheduled date.';
        END IF;

        PERFORM set_config('healix.allow_surgery_completion', 'on', true);

        UPDATE surgery
        SET status = 'Completed',
            completed_at = CURRENT_TIMESTAMP
        WHERE surgery_id = p_surgery_id;

        INSERT INTO surgery_completion_log(surgery_id, actor_role, actor_id)
        VALUES (p_surgery_id, LOWER(p_actor_role), p_actor_id);
      END;
      $procedure$
    `);

    for (const [table, idColumn, passwordColumn] of [
      ['patient', 'patient_id', 'patient_password'],
      ['doctor', 'doctor_id', 'doctor_password'],
      ['staff', 'staff_id', 'staff_password'],
      ['admin', 'admin_id', 'admin_password']
    ]) {
      const plain = await pool.query(
        `SELECT ${idColumn} AS id, ${passwordColumn} AS pw FROM ${table}
         WHERE ${passwordColumn} IS NOT NULL AND LEFT(${passwordColumn}, 4) NOT IN ('$2a$', '$2b$', '$2y$')`
      );
      for (const row of plain.rows) {
        const hash = await bcrypt.hash(row.pw, 10);
        await pool.query(`UPDATE ${table} SET ${passwordColumn} = $1 WHERE ${idColumn} = $2`, [hash, row.id]);
      }
    }


    await pool.query('COMMIT');
  } catch (error) {
    await pool.query('ROLLBACK');
    throw error;
  }
}

module.exports = { runStartupMigrations };
