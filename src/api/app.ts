import express, { type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import type { Db } from '../db/index.js';
import type { Vault } from '../crypto/vault.js';
import {
  ConflictError,
  NotFoundError,
  TenantAdmin,
  TenantRegistry,
  type Role,
} from '../registry/service.js';

interface AuthContext {
  tenantId: string;
  userId: string;
  role: Role;
}

declare module 'express-serve-static-core' {
  interface Request {
    auth?: AuthContext;
  }
}

/** What each role may do. Viewers read; testers also start runs; leads manage apps; owners and admins manage secrets. */
const can = {
  read: ['owner', 'admin', 'qa_manager', 'qa_lead', 'qa_engineer', 'tester', 'viewer'],
  manageApps: ['owner', 'admin', 'qa_manager', 'qa_lead'],
  manageSecrets: ['owner', 'admin'],
} as const satisfies Record<string, readonly Role[]>;

const requireRole =
  (allowed: readonly Role[]) => (req: Request, res: Response, next: NextFunction) => {
    if (!req.auth || !allowed.includes(req.auth.role)) {
      res.status(403).json({ error: 'Your role does not allow this action.' });
      return;
    }
    next();
  };

const httpUrl = z
  .string()
  .url()
  .refine((u) => /^https?:\/\//i.test(u), 'Must start with http:// or https://');

const loginRecipe = z
  .object({
    path: z.string().max(200),
    usernameSelector: z.string().max(200),
    passwordSelector: z.string().max(200),
    submitSelector: z.string().max(200),
    successUrlContains: z.string().max(200),
  })
  .partial()
  .strict();

const appCreate = z.object({
  loginRecipe: loginRecipe.optional(),
  name: z.string().trim().min(1).max(120),
  baseUrl: httpUrl,
  environment: z.string().trim().min(1).max(40).optional(),
  stack: z.string().trim().max(200).optional(),
});
const appPatch = appCreate.partial();
const credentialBody = z.object({
  label: z.string().trim().min(1).max(80),
  username: z.string().min(1).max(320),
  password: z.string().min(1).max(500),
});
const uuid = z.string().uuid();

export function createApp(deps: { db: Db; vault: Vault }) {
  const { db, vault } = deps;
  const admin = new TenantAdmin(db);
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '100kb' }));

  app.get('/health', (_req, res) => {
    res.json({ status: 'ok' });
  });

  // Every /api route needs a valid bearer token, which fixes the tenant for the request.
  app.use('/api', async (req, res, next) => {
    const header = req.header('authorization') ?? '';
    const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
    const resolved = token ? await admin.resolveToken(token) : null;
    if (!resolved) {
      res.status(401).json({ error: 'Missing or invalid token.' });
      return;
    }
    req.auth = resolved;
    next();
  });

  const registry = (req: Request) => new TenantRegistry(db, vault, req.auth!.tenantId);
  const idParam = (req: Request) => uuid.parse(req.params.id);

  app.get('/api/applications', requireRole(can.read), async (req, res) => {
    res.json({ applications: await registry(req).listApplications() });
  });

  app.post('/api/applications', requireRole(can.manageApps), async (req, res) => {
    const body = appCreate.parse(req.body);
    res.status(201).json(await registry(req).createApplication(body));
  });

  app.get('/api/applications/:id', requireRole(can.read), async (req, res) => {
    res.json(await registry(req).getApplication(idParam(req)));
  });

  app.patch('/api/applications/:id', requireRole(can.manageApps), async (req, res) => {
    res.json(await registry(req).updateApplication(idParam(req), appPatch.parse(req.body)));
  });

  app.delete('/api/applications/:id', requireRole(can.manageApps), async (req, res) => {
    await registry(req).deleteApplication(idParam(req));
    res.status(204).end();
  });

  // Credentials: write-only through the API. Listing shows labels, never secrets.
  app.get('/api/applications/:id/credentials', requireRole(can.manageSecrets), async (req, res) => {
    res.json({ credentials: await registry(req).listCredentials(idParam(req)) });
  });

  app.post('/api/applications/:id/credentials', requireRole(can.manageSecrets), async (req, res) => {
    const { label, username, password } = credentialBody.parse(req.body);
    const meta = await registry(req).saveCredential(idParam(req), label, { username, password });
    res.status(201).json(meta);
  });

  app.delete('/api/applications/:id/credentials/:label', requireRole(can.manageSecrets), async (req, res) => {
    await registry(req).deleteCredential(idParam(req), String(req.params.label));
    res.status(204).end();
  });

  // Run history (read-only for now; runs are created by the orchestrator).
  app.get('/api/runs', requireRole(can.read), async (req, res) => {
    const { rows } = await db.query(
      `SELECT id, application_id, status, trigger, started_at, finished_at, created_at
         FROM runs WHERE tenant_id = $1 ORDER BY created_at DESC LIMIT 100`,
      [req.auth!.tenantId],
    );
    res.json({ runs: rows });
  });

  app.get('/api/runs/:id/results', requireRole(can.read), async (req, res) => {
    const runId = idParam(req);
    const { rows } = await db.query(
      `SELECT scenario_external_id, status, severity, message, duration_ms
         FROM run_results WHERE tenant_id = $1 AND run_id = $2 ORDER BY created_at`,
      [req.auth!.tenantId, runId],
    );
    res.json({ results: rows });
  });

  app.use((_req, res) => {
    res.status(404).json({ error: 'Not found.' });
  });

  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof z.ZodError) {
      res.status(400).json({ error: 'Invalid input.', details: err.issues.map((i) => `${i.path.join('.')}: ${i.message}`) });
    } else if (err instanceof NotFoundError) {
      res.status(404).json({ error: err.message });
    } else if (err instanceof ConflictError) {
      res.status(409).json({ error: err.message });
    } else {
      console.error(err);
      res.status(500).json({ error: 'Something went wrong.' });
    }
  });

  return app;
}
