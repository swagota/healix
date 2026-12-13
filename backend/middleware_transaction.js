const pool = require('./config/db');

async function requestTransaction(req, res, next) {
    if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();

    const client = await pool.connect();
    let settled = false;

    // Returns true when the transaction ended the way it was asked to.
    const finish = async (commit) => {
        if (settled) return true;
        settled = true;
        try {
            await client.query(commit ? 'COMMIT' : 'ROLLBACK');
            return true;
        } catch (error) {
            console.error(`Request transaction ${commit ? 'commit' : 'rollback'} failed:`, error);
            return false;
        } finally {
            client.release();
        }
    };


    const originalEnd = res.end.bind(res);
    res.end = function endAfterTransaction(...args) {
        if (settled) return originalEnd(...args);
        const wantCommit = res.statusCode < 400;
        finish(wantCommit).then((ok) => {
            if (wantCommit && !ok) {
                res.statusCode = 500;
                res.setHeader('Content-Type', 'application/json; charset=utf-8');
                return originalEnd(JSON.stringify({ message: 'Transaction could not be committed' }));
            }
            return originalEnd(...args);
        });
        return res;
    };

    try {
        await client.query('BEGIN');

        res.once('close', () => {
            // If the response closes before finish, rollback conservatively.
            if (!res.writableFinished) void finish(false);
        });

        return pool.runInTransactionContext(client, () => next());
    } catch (error) {
        await finish(false);
        return next(error);
    }
}

module.exports = { requestTransaction };
