const { Pool, types } = require("pg");
const { AsyncLocalStorage } = require("node:async_hooks");

types.setTypeParser(1082, (value) => value);
types.setTypeParser(1083, (value) => value);

const pool = new Pool({
    host: process.env.DB_HOST,
    port: process.env.DB_PORT,
    database: process.env.DB_NAME,
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD
});

const transactionStorage = new AsyncLocalStorage();
const rawPoolQuery = pool.query.bind(pool);

pool.query = function queryWithRequestTransaction(...args) {
    const client = transactionStorage.getStore();
    return client ? client.query(...args) : rawPoolQuery(...args);
};

pool.runInTransactionContext = (client, callback) =>
    transactionStorage.run(client, callback);

pool.rawQuery = rawPoolQuery;

module.exports = pool;
