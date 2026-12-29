import {timingSafeEqual} from 'node:crypto';
import {once} from 'node:events';
import {fileURLToPath, pathToFileURL} from 'node:url';
import express from 'express';

import {InputIssue, measureYear} from './contracts.js';
import {memoryDatabase, mysqlDatabase, postgresDatabase} from './database.js';
import {runDemo} from './demo.js';
import {Gravity, NotFound} from './service.js';

const index = fileURLToPath(new URL('../public/index.html', import.meta.url));
const docs = fileURLToPath(new URL('../public/docs.html', import.meta.url));

function numberQuery(value, fallback, field) {
  if (value === undefined) return fallback;
  if (typeof value !== 'string' || !/^[0-9]+$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw new InputIssue('invalid_value:' + field);
  }
  return Number(value);
}

function tokenMiddleware(token) {
  const expected = token ? Buffer.from(token) : null;
  return (request, response, next) => {
    if (!expected) return next();
    const header = /^Bearer ([^\s]+)$/i.exec(request.get('authorization') ?? '');
    const provided = Buffer.from(header?.[1] ?? '');
    if (provided.length === expected.length && timingSafeEqual(provided, expected)) return next();
    return response.set('WWW-Authenticate', 'Bearer').status(401).json({detail: 'Valid API token required'});
  };
}

export function createApp(database, {apiToken, enrollmentSource} = {}) {
  const app = express();
  app.disable('x-powered-by');
  const service = new Gravity(database, enrollmentSource);
  const api = express.Router();
  api.use(tokenMiddleware(apiToken));
  api.use(express.json({limit: '1mb'}));

  api.post('/ingest', async (request, response) => response.json(await service.ingest(request.body)));
  api.get('/ingest/:batchId', async (request, response) => response.json(await service.receipt(request.params.batchId)));

  api.post('/quarantine/:quarantineId/replay', async (request, response) => {
    if (Array.isArray(request.body)) throw new InputIssue('invalid_value:replay');
    const row = request.body?.row;
    if (row != null && (typeof row !== 'object' || Array.isArray(row))) throw new InputIssue('invalid_value:row');
    return response.json(await service.replay(request.params.quarantineId, row));
  });

  api.get('/members/by-source/:source/:sourceMemberId', async (request, response) => {
    return response.json(await service.memberBySource(request.params.source, request.params.sourceMemberId));
  });
  api.get('/members/:memberId', async (request, response) => response.json(await service.member(request.params.memberId)));

  api.get('/queue', async (request, response) => {
    const year = measureYear(numberQuery(request.query.year, new Date().getUTCFullYear(), 'year'));
    const limit = numberQuery(request.query.limit, 20, 'limit');
    const offset = numberQuery(request.query.offset, 0, 'offset');
    const members = await service.queue(year, limit, offset);
    return response.json({measure_year: year, limit, offset, members});
  });
  app.use('/v1', api);

  app.get('/health', async (_request, response) => {
    try {
      await database.transaction(db => db.one('SELECT 1'));
      return response.json({status: 'ok'});
    } catch {
      return response.status(503).json({status: 'unavailable'});
    }
  });
  app.get('/demo/scenario', async (_request, response) => response.set('Cache-Control', 'no-store').json(await runDemo()));
  app.get('/docs', (_request, response) => response.sendFile(docs));
  app.get('/', (_request, response) => response.sendFile(index));

  app.use((error, _request, response, _next) => {
    if (error instanceof NotFound) return response.status(404).json({detail: error.message});
    if (error instanceof InputIssue || error.type === 'entity.parse.failed') {
      return response.status(422).json({detail: 'The request does not match the API contract'});
    }
    if (error.type === 'entity.too.large') return response.status(413).json({detail: 'Import page exceeds the size limit'});
    console.error('Gravity request failed', error.code ?? error.name);
    return response.status(500).json({detail: 'Request failed'});
  });
  return app;
}

async function start() {
  const demo = process.argv.includes('--demo');
  const {
    DATABASE_URL: postgresUrl, MYSQL_URL: mysqlUrl, MYSQL_TLS: tls, MYSQL_CA_PEM: ca,
    API_TOKEN: apiToken, ENROLLMENT_SOURCE: enrollmentSource
  } = process.env;
  if (demo && process.env.RENDER === 'true') throw new Error('Render must use a durable database');
  if (!demo && ((!postgresUrl && !mysqlUrl) || !apiToken)) {
    throw new Error('A database URL and API_TOKEN are required');
  }
  const port = Number(process.env.PORT ?? 8000);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) throw new Error('Invalid HTTP port');
  let database;
  if (demo) database = await memoryDatabase();
  else if (postgresUrl) database = await postgresDatabase(postgresUrl);
  else database = await mysqlDatabase(mysqlUrl, {tls: tls !== '0', ca});
  try {
    const host = demo ? '127.0.0.1' : '0.0.0.0';
    const server = createApp(database, {apiToken, enrollmentSource}).listen(port, host);
    await once(server, 'listening');
    console.info('Gravity listening on ' + host + ':' + port);
    const close = () => server.close(() => database.close().catch(() => { process.exitCode = 1; }));
    process.once('SIGINT', close);
    process.once('SIGTERM', close);
  } catch (error) {
    await database.close();
    throw error;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  start().catch(error => {
    console.error('Gravity startup failed', error.code ?? error.name);
    process.exitCode = 1;
  });
}
