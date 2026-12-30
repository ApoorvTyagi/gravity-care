import {readFileSync} from 'node:fs';

const schema = readFileSync(new URL('../schema.sql', import.meta.url), 'utf8')
  .split(';').map(statement => statement.trim()).filter(Boolean);

const indexes = [
  ['members', 'members_identity_idx', 'tenant_id, date_of_birth, phone'],
  ['members', 'members_manager_idx', 'tenant_id, care_manager, member_id'],
  ['member_aliases', 'aliases_member_idx', 'tenant_id, member_id'],
  ['care_gaps', 'gaps_queue_idx', 'tenant_id, measure_year, reported_status, member_id'],
  ['claims', 'claims_gap_idx', 'tenant_id, member_id, measure, measure_year, qualifies'],
  ['import_batches', 'batches_latest_idx', 'tenant_id, created_at, batch_id']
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
    async transaction(work, {tenantId} = {}) {
      const connection = await pool.getConnection();
      let reusable = true;
      try {
        // Pin a consistent snapshot for reads even if the host changes its default isolation.
        await connection.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
        await connection.query(tenantId ? 'START TRANSACTION' : 'START TRANSACTION READ ONLY');
        const db = mysqlApi(connection);
        if (tenantId) {
          await db.run('INSERT IGNORE INTO ingest_writer (tenant_id) VALUES (?)', [tenantId]);
          await db.one('SELECT tenant_id FROM ingest_writer WHERE tenant_id = ? FOR UPDATE', [tenantId]);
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

async function postgresTransaction(pool, begin, work) {
  const client = await pool.connect();
  let releaseError;
  try {
    await client.query(begin);
    const execute = async (statement, parameters = []) => {
      let index = 0;
      const sql = statement.replace(/\?/g, () => '$' + ++index);
      const result = await client.query(sql, parameters);
      return result.rows;
    };
    const result = await work(sqlApi(execute, execute));
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch (rollbackError) {
      releaseError = rollbackError;
    }
    throw error;
  } finally {
    client.release(releaseError);
  }
}

export async function postgresDatabase(url) {
  const parsed = new URL(url);
  if (!['postgres:', 'postgresql:'].includes(parsed.protocol) || parsed.pathname.length < 2) {
    throw new Error('DATABASE_URL must select a PostgreSQL database');
  }

  const {default: pg} = await import('pg');
  const {INT8, DATE, JSON: JSON_TYPE} = pg.types.builtins;
  const pool = new pg.Pool({
    connectionString: url,
    max: 5,
    connectionTimeoutMillis: 10000,
    types: {
      getTypeParser(oid, format = 'text') {
        if (format === 'text') {
          if (oid === DATE || oid === JSON_TYPE) return value => value;
          if (oid === INT8) {
            return value => Number.isSafeInteger(Number(value)) ? Number(value) : value;
          }
        }
        return pg.types.getTypeParser(oid, format);
      }
    }
  });
  pool.on('error', error => console.error('Gravity PostgreSQL connection error', error.code ?? error.name));

  try {
    await postgresTransaction(pool, 'BEGIN', async db => {
      await db.run('SELECT pg_advisory_xact_lock(418754, 16741)');
      await db.run('CREATE SCHEMA IF NOT EXISTS gravity_stage2');
      await db.run('SET LOCAL search_path TO gravity_stage2');
      for (const statement of schema) await db.run(statement);
      for (const [table, name, columns] of indexes) {
        await db.run('CREATE INDEX IF NOT EXISTS ' + name + ' ON ' + table + ' (' + columns + ')');
      }
    });
  } catch (error) {
    await pool.end();
    throw error;
  }

  return {
    transaction(work, {tenantId} = {}) {
      // READ COMMITTED lets a waiting writer see receipts committed by the previous holder of the lock.
      const begin = tenantId ? 'BEGIN ISOLATION LEVEL READ COMMITTED' : 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY';
      return postgresTransaction(pool, begin, async db => {
        await db.run('SET LOCAL search_path TO gravity_stage2');
        if (tenantId) {
          await db.run('INSERT INTO ingest_writer (tenant_id) VALUES (?) ON CONFLICT DO NOTHING', [tenantId]);
          await db.one('SELECT tenant_id FROM ingest_writer WHERE tenant_id = ? FOR UPDATE', [tenantId]);
        }
        return work(db);
      });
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
  for (const [table, name, columns] of indexes) {
    connection.exec('CREATE INDEX ' + name + ' ON ' + table + ' (' + columns + ')');
  }
  const db = sqlApi(
    (statement, parameters = []) => connection.prepare(statement).all(...parameters).map(row => ({...row})),
    (statement, parameters = []) => connection.prepare(statement).run(...parameters)
  );
  let previous = Promise.resolve();
  return {
    transaction(work, {tenantId} = {}) {
      const operation = previous.then(async () => {
        connection.exec(tenantId ? 'BEGIN IMMEDIATE' : 'BEGIN');
        try {
          if (tenantId) {
            await db.run('INSERT INTO ingest_writer (tenant_id) VALUES (?) ON CONFLICT DO NOTHING', [tenantId]);
          }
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
