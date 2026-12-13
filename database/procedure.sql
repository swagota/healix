

ALTER TABLE surgery ADD COLUMN IF NOT EXISTS completed_at TIMESTAMP;

CREATE TABLE IF NOT EXISTS surgery_completion_log (
    log_id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    surgery_id INTEGER NOT NULL REFERENCES surgery(surgery_id) ON DELETE CASCADE,
    actor_role VARCHAR(30) NOT NULL,
    actor_id INTEGER NOT NULL,
    completed_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE OR REPLACE FUNCTION healix_validate_surgery_status()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
    allow_completion TEXT := COALESCE(current_setting('healix.allow_surgery_completion', true), 'off');
BEGIN
    IF NEW.status IS NULL THEN NEW.status := 'Scheduled'; END IF;
    IF NEW.status NOT IN ('Scheduled','Completed','Cancelled','In Progress') THEN
        RAISE EXCEPTION 'Invalid surgery status: %', NEW.status;
    END IF;
    IF TG_OP = 'INSERT' THEN
        IF NEW.status = 'Completed' AND allow_completion <> 'on' THEN
            RAISE EXCEPTION 'Surgery completion must use the approved completion workflow.';
        END IF;
    ELSIF NEW.status = 'Completed' AND COALESCE(OLD.status,'') <> 'Completed' AND allow_completion <> 'on' THEN
        RAISE EXCEPTION 'Surgery completion must use the approved completion workflow.';
    END IF;
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_healix_validate_surgery_status ON surgery;
CREATE TRIGGER trg_healix_validate_surgery_status
BEFORE INSERT OR UPDATE OF status, doctor_id, surgery_date ON surgery
FOR EACH ROW EXECUTE FUNCTION healix_validate_surgery_status();

CREATE OR REPLACE PROCEDURE healix_complete_surgery(
    p_surgery_id INTEGER,
    p_actor_role VARCHAR,
    p_actor_id INTEGER
)
LANGUAGE plpgsql AS $$
DECLARE v_surgery surgery%ROWTYPE;
BEGIN
    SELECT * INTO v_surgery FROM surgery WHERE surgery_id=p_surgery_id FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Surgery % not found.', p_surgery_id; END IF;
    IF LOWER(p_actor_role) <> 'admin'
       AND NOT (LOWER(p_actor_role)='doctor' AND v_surgery.doctor_id=p_actor_id) THEN
        RAISE EXCEPTION 'Only the assigned surgeon or an administrator can complete this surgery.';
    END IF;
    IF LOWER(COALESCE(v_surgery.status,''))='completed' THEN RAISE EXCEPTION 'This surgery is already completed.'; END IF;
    IF LOWER(COALESCE(v_surgery.status,''))='cancelled' THEN RAISE EXCEPTION 'A cancelled surgery cannot be completed.'; END IF;
    IF v_surgery.surgery_date IS NOT NULL AND v_surgery.surgery_date>CURRENT_DATE THEN
        RAISE EXCEPTION 'A surgery cannot be marked completed before its scheduled date.';
    END IF;
    PERFORM set_config('healix.allow_surgery_completion','on',true);
    UPDATE surgery SET status='Completed', completed_at=CURRENT_TIMESTAMP WHERE surgery_id=p_surgery_id;
    INSERT INTO surgery_completion_log(surgery_id,actor_role,actor_id)
    VALUES(p_surgery_id,LOWER(p_actor_role),p_actor_id);
END;
$$;

