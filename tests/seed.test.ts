import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { runSeed } from '../src/seed/seed.js';

let server: http.Server;
let baseUrl: string;
let calls: { method: string; url: string; body: any; auth?: string }[] = [];
let customers: string[] = [];

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : undefined;
      calls.push({ method: req.method!, url: req.url!, body, auth: req.headers.authorization });
      const send = (code: number, b: unknown) => (res.writeHead(code, { 'content-type': 'application/json' }), res.end(JSON.stringify(b)));
      if (req.url === '/api/login') return send(200, { data: { token: 'tok-123' } });
      if (req.url === '/api/customers') {
        if (customers.includes(body.name)) return send(409, { error: 'exists' });
        customers.push(body.name);
        return send(201, { data: { id: `cust-${customers.length}` } });
      }
      if (req.url === '/api/invoices') return send(201, { data: { id: `inv-${calls.length}` }, items: [{ n: 1 }] });
      if (req.url === '/api/broken') return send(500, { error: 'boom password=hunter2' });
      send(404, {});
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise((r) => server.close(r)));
beforeEach(() => {
  calls = [];
  customers = [];
});

const daysBetween = (a: string, b = new Date()) => Math.floor((Date.UTC(b.getUTCFullYear(), b.getUTCMonth(), b.getUTCDate()) - new Date(a).getTime()) / 86_400_000);

describe('runSeed', () => {
  it('logs in, captures a token and a customer id, then creates overdue invoices of several ages', async () => {
    const r = await runSeed(
      {
        steps: [
          { name: 'login', path: '/api/login', body: { email: '{{cred.A-owner.username}}', password: '{{cred.A-owner.password}}' }, capture: { token: 'data.token' } },
          { name: 'customer', path: '/api/customers', headers: { Authorization: 'Bearer {{token}}' }, body: { name: 'QA Customer {{uniq}}' }, capture: { customerId: 'data.id' } },
          {
            name: 'invoices', path: '/api/invoices', headers: { Authorization: 'Bearer {{token}}' },
            each: [{ age: 10 }, { age: 35 }, { age: 65 }, { age: 95 }],
            body: { customerId: '{{customerId}}', dueDate: '{{daysAgo:30}}', amount: 1000, ageDays: '{{item.age}}' },
            capture: { invoiceIds: 'data.id' },
          },
        ],
      },
      { baseUrl, logins: { 'A-owner': { username: 'owner@qa.test', password: 'pw' } }, runKey: 'abc12345' },
    );
    expect(r.vars.token).toBe('tok-123');
    expect(r.vars.customerId).toBe('cust-1');
    expect(r.vars.invoiceIds).toHaveLength(4);
    expect(calls[0]!.body).toEqual({ email: 'owner@qa.test', password: 'pw' });
    expect(calls[1]!.auth).toBe('Bearer tok-123');
    expect(calls[1]!.body.name).toBe('QA Customer abc12345');
    expect(calls.slice(2).map((c) => c.body.ageDays)).toEqual([10, 35, 65, 95]); // numbers keep their type
    expect(daysBetween(calls[2]!.body.dueDate)).toBe(30);
    expect(r.log).toHaveLength(6);
  });

  it('is safe to repeat: an "already exists" answer is accepted when listed in okStatus', async () => {
    const plan = { steps: [{ name: 'customer', path: '/api/customers', body: { name: 'Same {{uniq}}' }, okStatus: [201, 409], capture: { customerId: 'data.id' } }] };
    const first = await runSeed(plan, { baseUrl, runKey: 'fixed' });
    const second = await runSeed(plan, { baseUrl, runKey: 'fixed' });
    expect(first.vars.customerId).toBe('cust-1');
    expect(second.vars.customerId).toBeUndefined(); // nothing to capture from the 409, and that is fine
    expect(customers).toHaveLength(1);
  });

  it('stops at the first failing step, names it, and hides secrets in the message', async () => {
    await expect(
      runSeed({ steps: [{ name: 'bad', path: '/api/broken', body: {} }, { name: 'never', path: '/api/customers', body: { name: 'x' } }] }, { baseUrl }),
    ).rejects.toThrow(/Seed step "bad" failed.*500/);
    try {
      await runSeed({ steps: [{ name: 'bad', path: '/api/broken', body: {} }] }, { baseUrl });
    } catch (e) {
      expect((e as Error).message).not.toContain('hunter2');
    }
    expect(calls.some((c) => c.url === '/api/customers')).toBe(false);
  });

  it('refuses a placeholder with no value', async () => {
    await expect(runSeed({ steps: [{ name: 'x', path: '/api/customers', body: { name: '{{missing}}' } }] }, { baseUrl })).rejects.toThrow(/\{\{missing\}\}/);
  });

  it('only talks to the application: absolute URLs are rejected by the plan format', async () => {
    await expect(runSeed({ steps: [{ name: 'x', path: 'http://evil.test/steal' }] }, { baseUrl })).rejects.toThrow(/relative/);
  });

  it('stops when cancelled', async () => {
    const ac = new AbortController();
    ac.abort();
    await expect(runSeed({ steps: [{ name: 'x', path: '/api/customers', body: { name: 'a' } }] }, { baseUrl, signal: ac.signal })).rejects.toThrow(/cancelled/);
  });
});
