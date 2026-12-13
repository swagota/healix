const db=require('../config/db');
exports.getAllDoctorRoomSlots=async(req,res)=>
{
    try{
        const result = await db.query(`
      SELECT 
        drs.assignment_id,
        d.doctor_id,
        d.doctor_name,
        r.room_id,
        r.room_no,
        ts.slot_id,
        ts.day,
        ts.start_time,
        ts.end_time
      FROM doctor_room_slot drs
      JOIN doctor d ON drs.doctor_id = d.doctor_id
      JOIN room r ON drs.room_id = r.room_id
      JOIN time_slot ts ON drs.slot_id = ts.slot_id
      ORDER BY drs.assignment_id ASC
    `);
        res.status(200).json({
            success:true,
            data:result.rows
        });
    }catch(error){
        res.status(500).json({
            success:false,
            error:error.message
        });
    }
};

exports.createDoctorRoomSlot = async (req, res) => {
  try {
    const { doctor_id, room_id, slot_id } = req.body;

    const result = await db.query(
      `INSERT INTO doctor_room_slot (doctor_id, room_id, slot_id) 
       VALUES ($1, $2, $3) 
       RETURNING *`,
      [doctor_id, room_id, slot_id]
    );
        res.status(201).json({
      success: true,
      message: 'Doctor assigned to room and slot successfully!',
      data: result.rows[0],
    });
    }catch(error){
      const conflict = error.code === '23505' || /already assigned|already exists/i.test(error.message || '');
      res.status(conflict ? 409 : 500).json({
            success:false,
            error: conflict ? 'This room and time slot is already assigned to another doctor.' : error.message
        });
    }
}

exports.updateDoctorRoomSlot = async (req, res) => {
  try {
    const { id } = req.params;
    const { doctor_id, room_id, slot_id } = req.body;

    const result = await db.query(
      `UPDATE doctor_room_slot
       SET doctor_id = COALESCE($1, doctor_id),
           room_id   = COALESCE($2, room_id),
           slot_id   = COALESCE($3, slot_id)
       WHERE assignment_id = $4
       RETURNING *`,
      [doctor_id, room_id, slot_id, id]
    );

    if (!result.rows.length) {
      return res.status(404).json({ success: false, error: 'Schedule not found.' });
    }

    res.status(200).json({
      success: true,
      message: 'Schedule updated successfully!',
      data: result.rows[0],
    });
  } catch (error) {
    const conflict = error.code === '23505' || /already assigned|already exists/i.test(error.message || '');
    res.status(conflict ? 409 : 500).json({
      success: false,
      error: conflict ? 'This room and time slot is already assigned to another doctor.' : error.message,
    });
  }
};

exports.deleteDoctorRoomSlot = async (req, res) => {
  try {
    const { id } = req.params;

    const result = await db.query(
      `DELETE FROM doctor_room_slot WHERE assignment_id = $1 RETURNING assignment_id`,
      [id]
    );

    if (!result.rows.length) {
      return res.status(404).json({ success: false, error: 'Schedule not found.' });
    }

    res.status(200).json({
      success: true,
      message: 'Schedule deleted successfully!',
    });
  } catch (error) {
    // FK violation: appointments already exist against this doctor/room/slot.
    if (error.code === '23503') {
      return res.status(409).json({
        success: false,
        error: 'This schedule cannot be deleted because it already has appointments booked against it.',
      });
    }
    res.status(500).json({ success: false, error: error.message });
  }
};