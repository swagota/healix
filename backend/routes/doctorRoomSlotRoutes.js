const express = require('express');
const router = express.Router();
const doctorRoomSlotController = require('../controllers/doctorRoomSlotController');

router.get('/doctor-room-slots', doctorRoomSlotController.getAllDoctorRoomSlots);
router.post('/doctor-room-slots', doctorRoomSlotController.createDoctorRoomSlot);
router.put('/doctor-room-slots/:id', doctorRoomSlotController.updateDoctorRoomSlot);
router.delete('/doctor-room-slots/:id', doctorRoomSlotController.deleteDoctorRoomSlot);

module.exports = router;
