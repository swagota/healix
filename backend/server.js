require("dotenv").config();
const express = require("express");
const cors = require("cors");
const db = require("./config/db");
const { authenticate, authorize } = require('./middleware_auth');
const { requestTransaction } = require('./middleware_transaction');
const { runStartupMigrations } = require('./config/startupMigrations');

const app = express();
const PORT = process.env.PORT || 5000;

app.use(cors({ origin: process.env.FRONTEND_URL || 'http://localhost:5173', credentials: true }));
app.use(express.json());

// Explicit transaction control is established before any application route,
// including public login/registration. Only read-only requests skip it.
app.use(requestTransaction);

// Routes Import
const systemRoutes = require("./routes/systemRoutes");
const patientRoutes = require("./routes/patientRoutes");
const doctorRoutes = require("./routes/doctorRoutes");
const staffRoutes = require("./routes/staffRoutes");
const adminRoutes = require("./routes/adminRoutes");
const authRoutes = require("./routes/authRoutes");
const appointmentRoutes = require("./routes/appointmentRoutes");
const medicalRecordRoutes = require("./routes/medicalRecordRoutes");
const prescriptionRoutes = require("./routes/prescriptionRoutes");
const billRoutes = require("./routes/billRoutes");
const labTestRoutes = require("./routes/labTestRoutes");
const labRequestRoutes = require("./routes/labRequestRoutes");
const surgeryRoutes = require("./routes/surgeryRoutes");
const referenceRoutes = require("./routes/referenceRoutes");
const departmentRoutes = require("./routes/departmentRoutes");
const specializationRoutes = require("./routes/specializationRoutes");
const wardRoutes = require("./routes/wardRoutes");
const roomRoutes = require("./routes/roomRoutes");
const timeSlotRoutes = require("./routes/timeSlotRoutes");
const doctorRoomSlotRoutes = require("./routes/doctorRoomSlotRoutes");
const medicineRoutes = require("./routes/medicineRoutes");
const prescriptionMedicineRoutes = require("./routes/prescriptionMedicineRoutes");
const adminDataRoutes = require("./routes/adminDataRoutes");
const ambulanceRoutes = require("./routes/ambulanceRoutes");

// Authentication routes are public except /me and /logout, which authenticate themselves.
app.use('/', authRoutes);

// Public homepage facility statistics. Values are read live from PostgreSQL.
app.get('/facility-stats', async (req, res) => {
  try {
    const result = await Promise.all([
      db.query(`SELECT COALESCE(SUM(total_bed), 0)::int AS total_beds FROM ward`),
      db.query(`SELECT COALESCE(SUM(total_bed), 0)::int AS icu_nicu_beds FROM ward WHERE LOWER(TRIM(COALESCE(ward_type, ''))) IN ('icu','nicu','icu & nicu','icu/nicu') OR LOWER(COALESCE(ward_name, '')) LIKE '%icu%' OR LOWER(COALESCE(ward_name, '')) LIKE '%nicu%'`),
      db.query(`SELECT COUNT(*)::int AS ambulances FROM ambulance WHERE active = TRUE`),
      db.query(`SELECT COUNT(*)::int AS lab_tests FROM lab_test`),
      db.query(`SELECT COALESCE(value, 0)::int AS ventilators FROM facility_inventory WHERE item_key = 'ventilators' LIMIT 1`)
    ]);

    res.json({
      totalBeds: result[0].rows[0].total_beds,
      icuNicuBeds: result[1].rows[0].icu_nicu_beds,
      ventilators: result[4].rows[0]?.ventilators ?? 0,
      ambulances: result[2].rows[0].ambulances,
      labTests: result[3].rows[0].lab_tests
    });
  } catch (error) {
    console.error('Failed to fetch facility statistics:', error);
    res.status(500).json({ message: 'Failed to fetch facility statistics' });
  }
});

// Every non-public API request must be authenticated and then authorized server-side.
app.use(authenticate);
app.use(authorize);

// Routes Mount
app.use("/", systemRoutes);
app.use("/", patientRoutes);
app.use("/", doctorRoutes);
app.use("/", staffRoutes);
app.use("/", adminRoutes);
app.use("/", appointmentRoutes);
app.use("/", medicalRecordRoutes);
app.use("/", prescriptionRoutes);
app.use("/", billRoutes);
app.use("/", labTestRoutes);
app.use("/", labRequestRoutes);
app.use("/", surgeryRoutes);
app.use("/", referenceRoutes);
app.use("/", departmentRoutes);
app.use("/", specializationRoutes);
app.use("/", wardRoutes);
app.use("/", roomRoutes);
app.use("/", timeSlotRoutes);
app.use("/", doctorRoomSlotRoutes);
app.use("/", medicineRoutes);
app.use("/", prescriptionMedicineRoutes);
app.use("/admin-data", adminDataRoutes);
app.use("/", ambulanceRoutes);

// Test Route
app.get('/api/test-db', async (req, res) => {
  try {
    const result = await db.query('SELECT NOW()');
    res.status(200).json({
      message: 'Database connection is active!',
      time: result.rows[0].now,
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.get('/dashboard-stats', async (req, res) => {
    // Dashboard statistics are intentionally fetched independently.
    // One optional/older table column should never make every card show 0.
    const safeCount = async (sql, params = []) => {
        try {
            const result = await db.query(sql, params);
            return Number(result.rows?.[0]?.count || 0);
        } catch (error) {
            console.error('Dashboard count query failed:', sql, error.message);
            return 0;
        }
    };

    const safeRevenue = async () => {
        try {
            const result = await db.query(
                "SELECT COALESCE(SUM(total_amount),0) AS today_revenue FROM bill WHERE payment_date = CURRENT_DATE AND LOWER(COALESCE(payment_status,'')) IN ('paid','completed')"
            );
            return Number(result.rows?.[0]?.today_revenue || 0);
        } catch (error) {
            console.error('Dashboard revenue query failed:', error.message);
            return 0;
        }
    };

    try {
        const [
            patients,
            doctors,
            appointments,
            bills,
            staff,
            labRequests,
            lowStock,
            unpaidBills,
            activeBeds,
            todayAppointments,
            todayPendingAppointments,
            todayRevenue
        ] = await Promise.all([
            safeCount('SELECT COUNT(*) FROM patient'),
            safeCount('SELECT COUNT(*) FROM doctor'),
            safeCount('SELECT COUNT(*) FROM appointment'),
            safeCount('SELECT COUNT(*) FROM bill'),
            safeCount('SELECT COUNT(*) FROM staff'),
            safeCount('SELECT COUNT(*) FROM lab_request'),
            safeCount('SELECT COUNT(*) FROM medicine WHERE stock_quantity <= reorder_level'),
            safeCount("SELECT COUNT(*) FROM bill WHERE LOWER(COALESCE(payment_status,'')) NOT IN ('paid', 'completed')"),
            safeCount("SELECT COUNT(*) FROM bed_assignment WHERE UPPER(COALESCE(status,'')) = 'ADMITTED'"),
            safeCount("SELECT COUNT(*) FROM appointment WHERE appointment_date = (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Dhaka')::date"),
            safeCount("SELECT COUNT(*) FROM appointment WHERE appointment_date = (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Dhaka')::date AND UPPER(TRIM(COALESCE(status,''))) IN ('PENDING','ACCEPTED','SCHEDULED')"),
            safeRevenue()
        ]);

        res.json({
            patients,
            doctors,
            appointments,
            bills,
            staff,
            labRequests,
            alerts: {
                lowStock,
                unpaidBills,
                activeBeds
            },
            todayAppointments,
            todayPendingAppointments,
            todayRevenue,
            todayDate: new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Dhaka', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date())
        });
    } catch (error) {
        console.error('Dashboard stats error:', error);
        res.status(500).json({ message: 'Failed to fetch stats' });
    }
});

runStartupMigrations()
  .then(() => {
    app.listen(PORT, () => console.log(`Server running on http://localhost:${PORT}`));
  })
  .catch(error => {
    console.error('HEALIX startup migration failed:', error);
    process.exit(1);
  });