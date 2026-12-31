import {timingSafeEqual} from 'node:crypto';
import {once} from 'node:events';
import {fileURLToPath, pathToFileURL} from 'node:url';
import express from 'express';

import {DEFAULT_TENANT, InputIssue} from './contracts.js';
import {memoryDatabase, mysqlDatabase, postgresDatabase} from './database.js';
import {lumenfieldSmsCsv, parseLumenfieldCampaigns} from './lumenfield.js';
import {Gravity, NotFound} from './service.js';

const index = fileURLToPath(new URL('../public/index.html', import.meta.url));

function bearerToken(request) {
  const header = /^Bearer ([^\s]+)$/i.exec(request.get('authorization') ?? '');
  return Buffer.from(header?.[1] ?? '');
}

function tenantMiddleware(database, enrollmentSource, apiToken, tenantTokens) {
  if (!tenantTokens || typeof tenantTokens !== 'object' || Array.isArray(tenantTokens)) {
    throw new Error('TENANT_API_TOKENS must be an object of tenant IDs and bearer tokens');
  }
  const entries = Object.entries(tenantTokens);
  if (apiToken) {
    if (Object.hasOwn(tenantTokens, DEFAULT_TENANT)) throw new Error('Configure one token for the default tenant');
    entries.push([DEFAULT_TENANT, apiToken]);
  }
  const seenTokens = new Set();
  const tenants = entries.map(([tenantId, token]) => {
    if (typeof token !== 'string' || !/^\S+$/.test(token) || seenTokens.has(token)) {
      throw new Error('Each tenant must have a distinct, nonempty bearer token');
    }
    seenTokens.add(token);
    return {token: Buffer.from(token), service: new Gravity(database, enrollmentSource, tenantId)};
  });
  const localService = tenants.length === 0 ? new Gravity(database, enrollmentSource) : null;
  return (request, response, next) => {
    const provided = bearerToken(request);
    const tenant = tenants.find(({token}) => provided.length === token.length && timingSafeEqual(provided, token));
    const service = tenant?.service ?? localService;
    if (service) {
      response.locals.gravity = service;
      return next();
    }
    return response.set('WWW-Authenticate', 'Bearer').status(401).json({detail: 'Valid API token required'});
  };
}

export function createApp(database, {
  apiToken, enrollmentSource, tenantTokens = {}, lumenfieldToken, lumenfieldCampaigns, lumenfieldMeasureYear = 2026
} = {}) {
  const app = express();
  app.disable('x-powered-by');
  const api = express.Router();
  api.use((_request, response, next) => {
    response.set('Cache-Control', 'no-store');
    next();
  });
  api.use(tenantMiddleware(database, enrollmentSource, apiToken, tenantTokens));
  api.use(express.json({limit: '1mb'}));

  api.post('/ingest', async (request, response) => response.json(await response.locals.gravity.ingest(request.body)));
  api.get('/ingest/:batchId', async (request, response) => {
    return response.json(await response.locals.gravity.receipt(request.params.batchId));
  });

  api.post('/quarantine/:quarantineId/replay', async (request, response) => {
    if (Array.isArray(request.body)) throw new InputIssue('invalid_value:replay');
    const row = request.body?.row;
    if (row != null && (typeof row !== 'object' || Array.isArray(row))) throw new InputIssue('invalid_value:row');
    return response.json(await response.locals.gravity.replay(request.params.quarantineId, row));
  });

  api.post('/members/lookup', async (request, response) => response.json(await response.locals.gravity.lookupMember(request.body)));
  api.post('/members/search', async (request, response) => response.json(await response.locals.gravity.searchMembers(request.body)));
  api.post('/queue', async (request, response) => response.json(await response.locals.gravity.worklist(request.body)));
  api.get('/status', async (_request, response) => response.json(await response.locals.gravity.importStatus()));

  const exportToken = typeof lumenfieldToken === 'string' && /^\S+$/.test(lumenfieldToken)
    && lumenfieldToken !== apiToken && !Object.values(tenantTokens).includes(lumenfieldToken)
    ? Buffer.from(lumenfieldToken) : null;
  const campaigns = parseLumenfieldCampaigns(lumenfieldCampaigns);

  app.get('/v1/exports/lumenfield/sms', async (request, response) => {
    response.set('Cache-Control', 'private, no-store');
    if (!exportToken || !campaigns) return response.status(503).json({detail: 'Lumenfield export is unavailable'});
    const provided = bearerToken(request);
    if (provided.length !== exportToken.length || !timingSafeEqual(provided, exportToken)) {
      return response.set('WWW-Authenticate', 'Bearer').status(401).json({detail: 'Valid Lumenfield token required'});
    }
    const csv = await lumenfieldSmsCsv(database, lumenfieldMeasureYear, campaigns);
    return response.attachment(`lumenfield-sms-${lumenfieldMeasureYear}.csv`).send(csv);
  });
  app.use('/v1', api);

  app.get('/healthz', (_request, response) => response.set('Cache-Control', 'no-store').json({status: 'ok'}));
  // Keep the original probe working until the existing Render service adopts /readyz.
  app.get(['/readyz', '/health'], async (_request, response) => {
    response.set('Cache-Control', 'no-store');
    try {
      await database.transaction(db => db.one('SELECT 1'));
      return response.json({status: 'ok'});
    } catch {
      return response.status(503).json({status: 'unavailable'});
    }
  });
  app.get('/', (_request, response) => response.sendFile(index));

  app.use((_request, response) => response.status(404).json({detail: 'Endpoint was not found'}));
  app.use((error, _request, response, _next) => {
    if (error instanceof NotFound) return response.status(404).json({detail: error.message});
    if (error instanceof InputIssue || error.type === 'entity.parse.failed') {
      return response.status(422).json({detail: 'The request does not match the API contract'});
    }
    if (error.type === 'entity.too.large') return response.status(413).json({detail: 'Request body exceeds the size limit'});
    console.error('Gravity request failed', error.code ?? error.name);
    return response.status(500).json({detail: 'Request failed'});
  });
  return app;
}

async function start() {
  const demo = process.argv.includes('--demo');
  const {
    DATABASE_URL: postgresUrl, MYSQL_URL: mysqlUrl, MYSQL_TLS: tls, MYSQL_CA_PEM: ca,
    API_TOKEN: apiToken, TENANT_API_TOKENS: tenantTokenConfig, ENROLLMENT_SOURCE: enrollmentSource,
    LUMENFIELD_EXPORT_TOKEN: lumenfieldToken, LUMENFIELD_CAMPAIGNS: lumenfieldCampaigns,
    LUMENFIELD_MEASURE_YEAR: lumenfieldMeasureYear = '2026'
  } = process.env;
  const tenantTokens = tenantTokenConfig ? JSON.parse(tenantTokenConfig) : {};
  if (!tenantTokens || typeof tenantTokens !== 'object' || Array.isArray(tenantTokens)) {
    throw new Error('TENANT_API_TOKENS must be an object of tenant IDs and bearer tokens');
  }
  if (demo && process.env.RENDER === 'true') throw new Error('Render must use a durable database');
  if (!demo && ((!postgresUrl && !mysqlUrl) || (!apiToken && Object.keys(tenantTokens).length === 0))) {
    throw new Error('A database URL and at least one tenant token are required');
  }
  const port = Number(process.env.PORT ?? 8000);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) throw new Error('Invalid HTTP port');
  let database;
  if (demo) database = await memoryDatabase();
  else if (postgresUrl) database = await postgresDatabase(postgresUrl);
  else database = await mysqlDatabase(mysqlUrl, {tls: tls !== '0', ca});
  try {
    const host = demo ? '127.0.0.1' : '0.0.0.0';
    const server = createApp(database, {
      apiToken, enrollmentSource, tenantTokens, lumenfieldToken, lumenfieldCampaigns,
      lumenfieldMeasureYear: Number(lumenfieldMeasureYear)
    }).listen(port, host);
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
