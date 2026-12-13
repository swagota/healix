const { Pool } = require('pg');
const bcrypt = require('bcrypt');
require('dotenv').config();

const pool = new Pool({
    host: process.env.DB_HOST,
    port: process.env.DB_PORT,
    database: process.env.DB_NAME,
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD
});

async function hashPasswords() {
    const client = await pool.connect();
    try {
        console.log('Connected to:', process.env.DB_NAME);
        let updated = 0;

        // This maintenance utility is itself transactional so every password
        // UPDATE is committed together or rolled back together.
        await client.query('BEGIN');

        const groups = [
            ['patient', 'patient_id', 'patient_password'],
            ['doctor', 'doctor_id', 'doctor_password'],
            ['staff', 'staff_id', 'staff_password'],
            ['admin', 'admin_id', 'admin_password']
        ];

        for (const [table, idColumn, passwordColumn] of groups) {
            const rows = await client.query(
                `SELECT ${idColumn}, ${passwordColumn} FROM ${table}`
            );

            for (const row of rows.rows) {
                const password = row[passwordColumn] || '';
                if (/^\$2[aby]\$/.test(password)) continue;

                const hash = await bcrypt.hash(password, 10);
                await client.query(
                    `UPDATE ${table} SET ${passwordColumn}=$1 WHERE ${idColumn}=$2`,
                    [hash, row[idColumn]]
                );
                updated++;
            }
        }

        await client.query('COMMIT');
        console.log('----------------------------------');
        console.log(`Passwords updated: ${updated}`);
        console.log('All passwords processed successfully!');
        console.log('----------------------------------');
    } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        console.error('ERROR:', error);
        process.exitCode = 1;
    } finally {
        client.release();
        await pool.end();
    }
}

hashPasswords();
