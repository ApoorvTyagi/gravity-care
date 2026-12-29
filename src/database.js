import {readFileSync} from 'node:fs';

const schema = readFileSync(new URL('../schema.sql', import.meta.url), 'utf8')
  .split(';').map(statement => statement.trim()).filter(Boolean);

const indexes = [
  ['members', 'members_identity_idx', 'date_of_birth, phone'],
  ['member_aliases', 'aliases_member_idx', 'member_id'],
  ['care_gaps', 'gaps_queue_idx', 'measure_year, reported_status, member_id'],
  ['claims', 'claims_gap_idx', 'member_id, measure, measure_year, qualifies']
];

function sqlApi(all, run) {
  return {
    all, run,
    async one(statement, parameters = []) {
      const rows = await all(statement, parameters);
      return rows[0] ?? null;
    }
  };
}

function mysqlApi(connection) {
  const execute = async (statement, parameters = []) => {
    // MySQL transaction commands such as SAVEPOINT use the text protocol.
    const [result] = parameters.length
      ? await connection.execute(statement, parameters)
      : await connection.query(statement);
    return result;
  };
  return sqlApi(execute, execute);
}

function mysqlOptions(urlString, tls, ca) {
  const url = new URL(urlString);
  const database = decodeURIComponent(url.pathname.slice(1));
  if (url.protocol !== 'mysql:' || !database || database.includes('/') || !url.username) {
    throw new Error('MYSQL_URL must select a MySQL user and database');
  }
  return {
    host: url.hostname.replace(/^\[(.*)\]$/, '$1'),
    port: Number(url.port || 3306),
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    database,
    ssl: tls ? {rejectUnauthorized: true, ...(ca ? {ca} : {})} : undefined,
    dateStrings: true,
    jsonStrings: true,
    connectionLimit: 5,
    connectTimeout: 10000,
    enableKeepAlive: true
  };
}

async function initializeMysql(pool) {
  const connection = await pool.getConnection();
  const db = mysqlApi(connection);
  let locked = false;
  try {
    const lock = await db.one('SELECT GET_LOCK(?, 15) AS acquired', ['gravity_mvp_schema']);
    if (lock.acquired !== 1) throw new Error('Could not acquire the schema initialization lock');
    locked = true;
    for (const statement of schema) {
      await connection.query(statement + ' ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin');
    }
    await db.run('INSERT IGNORE INTO ingest_writer (lock_id) VALUES (1)');
    for (const [table, name, columns] of indexes) {
      // MySQL already indexes this foreign key.
      if (table === 'member_aliases') continue;
      const found = await db.one(
        'SELECT 1 FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = ? AND index_name = ?',
        [table, name]
      );
      if (!found) await connection.query('CREATE INDEX ' + name + ' ON ' + table + ' (' + columns + ')');
    }
  } finally {
    try {
      if (locked) await db.one('SELECT RELEASE_LOCK(?)', ['gravity_mvp_schema']);
      connection.release();
    } catch {
      connection.destroy();
    }
  }
}

export async function mysqlDatabase(url, {tls = true, ca} = {}) {
  const {default: mysql} = await import('mysql2/promise');
  const pool = mysql.createPool(mysqlOptions(url, tls, ca));
  try {
    await initializeMysql(pool);
  } catch (error) {
    await pool.end();
    throw error;
  }
  return {
    async transaction(work, {write = false} = {}) {
      const connection = await pool.getConnection();
      let reusable = true;
      try {
        // Pin a consistent snapshot for reads even if the host changes its default isolation.
        await connection.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
        await connection.query(write ? 'START TRANSACTION' : 'START TRANSACTION READ ONLY');
        const db = mysqlApi(connection);
        if (write && !await db.one('SELECT lock_id FROM ingest_writer WHERE lock_id = 1 FOR UPDATE')) {
          throw new Error('The ingest write lock is missing');
        }
        const result = await work(db);
        await connection.commit();
        return result;
      } catch (error) {
        try {
          await connection.rollback();
        } catch {
          reusable = false;
        }
        throw error;
      } finally {
        if (reusable) connection.release();
        else connection.destroy();
      }
    },
    close: () => pool.end()
  };
}

// The public demo and local domain tests use an isolated, temporary database.
// The shared SQL and transaction API exercise the same merge and lookup code.
export async function memoryDatabase() {
  const {DatabaseSync} = await import('node:sqlite');
  const connection = new DatabaseSync(':memory:');
  connection.exec('PRAGMA foreign_keys = ON');
  for (const statement of schema) connection.exec(statement);
  connection.exec('INSERT INTO ingest_writer (lock_id) VALUES (1)');
  for (const [table, name, columns] of indexes) {
    connection.exec('CREATE INDEX ' + name + ' ON ' + table + ' (' + columns + ')');
  }
  const db = sqlApi(
    (statement, parameters = []) => connection.prepare(statement).all(...parameters).map(row => ({...row})),
    (statement, parameters = []) => connection.prepare(statement).run(...parameters)
  );
  let previous = Promise.resolve();
  return {
    transaction(work, {write = false} = {}) {
      const operation = previous.then(async () => {
        connection.exec(write ? 'BEGIN IMMEDIATE' : 'BEGIN');
        try {
          const result = await work(db);
          connection.exec('COMMIT');
          return result;
        } catch (error) {
          connection.exec('ROLLBACK');
          throw error;
        }
      });
      previous = operation.catch(() => {});
      return operation;
    },
    async close() {
      await previous;
      connection.close();
    }
  };
}
