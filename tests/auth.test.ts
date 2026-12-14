import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDashboard } from '../src/api/dashboard.js';
import { MemoryMailer } from '../src/auth/mailer.js';
import { AuthService } from '../src/auth/service.js';
import { checkPasswordPolicy, hashPassword, verifyPassword } from '../src/auth/passwords.js';
import { RateLimiter } from '../src/auth/rateLimit.js';
import type { Db } from '../src/db/index.js';
import { freshDb, testVault } from './helpers.js';

const HOST = '127.0.0.1:4200';
const PW = 'correct horse battery';
let db: Db;
let mail: MemoryMailer;
let auth: AuthService;
let app: ReturnType<typeof createDashboard>;

const post = (url: string, body: unknown = {}, cookie = '') =>
  request(app).post(url).set('Host', HOST).set('X-QA-Dashboard', '1').set('Cookie', cookie).send(body as object);
const tokenOf = (link: string | undefined) => link!.split('/').pop()!;
const cookieOf = (res: request.Response) => String(res.headers['set-cookie']![0]).split(';')[0]!;
let n = 0;
const profile = (email: string) => ({ fullName: 'Asha Verma', email, companyName: 'Acme QA', designation: 'QA Lead', phone: '+91 98765 43210', acceptTerms: true });
const newEmail = () => `person${++n}-${Math.random().toString(36).slice(2, 6)}@example.com`;

async function signedUp(open = true) {
  const email = newEmail();
  await post('/auth/register', { ...profile(email), password: PW, confirmPassword: PW }).expect(open ? 200 : 403);
  return email;
}

beforeAll(async () => {
  db = await freshDb();
  mail = new MemoryMailer();
  auth = new AuthService(db, mail, { publicUrl: `http://${HOST}`, allowRegistration: true });
  app = createDashboard({ db, vault: testVault(), auth, allowedHosts: [HOST], rateLimitScale: 1000, startRun: async () => { throw new Error('not used'); } });
});
afterAll(async () => {
  await db.close();
});

describe('passwords', () => {
  it('hashes with a random salt and verifies', async () => {
    const a = await hashPassword(PW);
    const b = await hashPassword(PW);
    expect(a).not.toBe(b);
    expect(a.startsWith('scrypt$')).toBe(true);
    expect(await verifyPassword(PW, a)).toBe(true);
    expect(await verifyPassword('wrong password!', a)).toBe(false);
    expect(await verifyPassword(PW, null)).toBe(false);
  });
  it('enforces a sensible policy', () => {
    expect(checkPasswordPolicy('short')).toMatch(/10/);
    expect(checkPasswordPolicy('aaaaaaaaaaaa')).toBeTruthy();
    expect(checkPasswordPolicy('password123')).toMatch(/common/);
    expect(checkPasswordPolicy('me@example.com', 'me@example.com')).toMatch(/email/);
    expect(checkPasswordPolicy(PW, 'x@example.com')).toBeNull();
  });
  it('limits attempts within a window and then lets go', () => {
    let t = 0;
    const rl = new RateLimiter(2, 1000, () => t);
    expect([rl.take('k'), rl.take('k'), rl.take('k')]).toEqual([true, true, false]);
    t = 1001;
    expect(rl.take('k')).toBe(true);
  });
});

describe('registration and email confirmation', () => {
  it('is closed unless switched on', async () => {
    const closed = new AuthService(db, new MemoryMailer(), { publicUrl: 'http://x', allowRegistration: false });
    await expect(closed.register({ ...profile(newEmail()), password: PW })).rejects.toThrow(/closed/);
  });
  it('creates a workspace, emails a link, and refuses sign-in until it is used', async () => {
    const email = await signedUp();
    await post('/auth/login', { email, password: PW }).expect(403);
    const link = mail.lastLink(email);
    expect(link).toContain('/#/verify/');
    await post('/auth/verify', { token: tokenOf(link) }).expect(200);
    await post('/auth/verify', { token: tokenOf(link) }).expect(400); // single use
    const res = await post('/auth/login', { email, password: PW }).expect(200);
    expect(res.body.user).toMatchObject({ email, fullName: 'Asha Verma', role: 'owner', workspace: 'Acme QA', canApprove: true, canManage: true });
  });
  it('answers the same whether or not the email already has an account', async () => {
    const email = await signedUp();
    const again = await post('/auth/register', { ...profile(email), companyName: 'Other', password: PW, confirmPassword: PW }).expect(200);
    expect(again.body.ok).toBe(true);
    expect(mail.sent.at(-1)!.subject).toMatch(/already have/i);
  });
  it('needs every required detail, matching passwords and agreement to the terms', async () => {
    const ok = { ...profile(newEmail()), password: PW, confirmPassword: PW };
    await post('/auth/register', { ...ok, confirmPassword: 'something else entirely' }).expect(400);
    await post('/auth/register', { ...ok, acceptTerms: false }).expect(400);
    await post('/auth/register', { ...ok, fullName: '' }).expect(400);
    await post('/auth/register', { ...ok, designation: '' }).expect(400);
    await post('/auth/register', { ...ok, companyName: 'A' }).expect(400);
    await post('/auth/register', { ...ok, phone: 'call me maybe' }).expect(400);
    await post('/auth/register', { ...ok, phone: undefined }).expect(200); // phone is optional
  });
  it('stores the profile and shows it to the team', async () => {
    const email = await signedUp();
    await post('/auth/verify', { token: tokenOf(mail.lastLink(email)) });
    const cookie = cookieOf(await post('/auth/login', { email, password: PW }));
    const members = (await request(app).get('/api/team').set('Host', HOST).set('Cookie', cookie)).body.members;
    expect(members[0]).toMatchObject({ email, fullName: 'Asha Verma', designation: 'QA Lead' });
    const row = (await db.query<any>('SELECT phone, terms_accepted_at FROM users WHERE lower(email) = $1', [email])).rows[0];
    expect(row.phone).toBe('+91 98765 43210');
    expect(row.terms_accepted_at).toBeTruthy();
  });
  it('rejects weak passwords and bad emails', async () => {
    await post('/auth/register', { ...profile(newEmail()), password: 'short', confirmPassword: 'short' }).expect(400);
    await post('/auth/register', { ...profile('not-an-email'), password: PW, confirmPassword: PW }).expect(400);
  });
});

describe('signing in and out', () => {
  it('gives the same message for a wrong password and an unknown email', async () => {
    const email = await signedUp();
    await post('/auth/verify', { token: tokenOf(mail.lastLink(email)) });
    const wrong = await post('/auth/login', { email, password: 'not the password' }).expect(401);
    const unknown = await post('/auth/login', { email: newEmail(), password: PW }).expect(401);
    expect(wrong.body.error).toBe(unknown.body.error);
  });
  it('sets a safe cookie, recognises the person, and logout ends the session', async () => {
    const email = await signedUp();
    await post('/auth/verify', { token: tokenOf(mail.lastLink(email)) });
    const res = await post('/auth/login', { email, password: PW }).expect(200);
    const raw = String(res.headers['set-cookie']![0]);
    expect(raw).toMatch(/HttpOnly/);
    expect(raw).toMatch(/SameSite=Lax/);
    expect(raw).not.toMatch(/Secure/); // plain http in this test
    const cookie = cookieOf(res);
    const who = await request(app).get('/auth/me').set('Host', HOST).set('Cookie', cookie).expect(200);
    expect(who.body.user.email).toBe(email);
    await post('/auth/logout', {}, cookie).expect(200);
    expect((await request(app).get('/auth/me').set('Host', HOST).set('Cookie', cookie)).body.user).toBeNull();
    await request(app).get('/api/apps').set('Host', HOST).set('Cookie', cookie).expect(401);
  });
  it('marks the cookie Secure on an https address', async () => {
    const secure = createDashboard({ db, vault: testVault(), auth, allowedHosts: [HOST], secureCookies: true, startRun: async () => { throw new Error('x'); } });
    const email = await signedUp();
    await post('/auth/verify', { token: tokenOf(mail.lastLink(email)) });
    const res = await request(secure).post('/auth/login').set('Host', HOST).set('X-QA-Dashboard', '1').send({ email, password: PW }).expect(200);
    expect(String(res.headers['set-cookie']![0])).toMatch(/Secure/);
  });
  it('slows down guessing', async () => {
    const strict = createDashboard({ db, vault: testVault(), auth, allowedHosts: [HOST], startRun: async () => { throw new Error('x'); } });
    const email = newEmail();
    let last = 0;
    for (let i = 0; i < 10; i++) last = (await request(strict).post('/auth/login').set('Host', HOST).set('X-QA-Dashboard', '1').send({ email, password: `guess number ${i}` })).status;
    expect(last).toBe(429);
  });
  it('is not changeable from another site', async () => {
    await request(app).post('/auth/login').set('Host', HOST).send({ email: newEmail(), password: PW }).expect(403);
  });
});

describe('forgot and reset password', () => {
  let email: string;
  let cookie: string;
  beforeAll(async () => {
    email = await signedUp();
    await post('/auth/verify', { token: tokenOf(mail.lastLink(email)) });
    cookie = cookieOf(await post('/auth/login', { email, password: PW }));
  });

  it('looks identical for unknown addresses and sends no email', async () => {
    const before = mail.sent.length;
    const res = await post('/auth/forgot', { email: newEmail() }).expect(200);
    expect(res.body.ok).toBe(true);
    expect(mail.sent.length).toBe(before);
  });
  it('emails a link that sets a new password once, and ends old sessions', async () => {
    await post('/auth/forgot', { email }).expect(200);
    const link = mail.lastLink(email)!;
    expect(link).toContain('/#/reset/');
    await post('/auth/reset', { token: tokenOf(link), password: 'short' }).expect(400);
    await post('/auth/reset', { token: tokenOf(link), password: 'a brand new passphrase' }).expect(200);
    await post('/auth/reset', { token: tokenOf(link), password: 'another passphrase again' }).expect(400); // single use
    await request(app).get('/api/apps').set('Host', HOST).set('Cookie', cookie).expect(401); // old session gone
    await post('/auth/login', { email, password: PW }).expect(401);
    await post('/auth/login', { email, password: 'a brand new passphrase' }).expect(200);
  });
  it('a newer link cancels the older one', async () => {
    await post('/auth/forgot', { email });
    const first = mail.lastLink(email)!;
    await post('/auth/forgot', { email });
    const second = mail.lastLink(email)!;
    await post('/auth/reset', { token: tokenOf(first), password: 'yet another passphrase' }).expect(400);
    await post('/auth/reset', { token: tokenOf(second), password: 'yet another passphrase' }).expect(200);
  });
  it('refuses an expired link', async () => {
    await post('/auth/forgot', { email });
    const token = tokenOf(mail.lastLink(email));
    await db.query(`UPDATE auth_tokens SET expires_at = now() - interval '1 minute' WHERE purpose = 'reset'`);
    await post('/auth/reset', { token, password: 'expired link passphrase' }).expect(400);
  });
});

describe('changing a password', () => {
  it('needs the current password and keeps only this session', async () => {
    const email = await signedUp();
    await post('/auth/verify', { token: tokenOf(mail.lastLink(email)) });
    const mine = cookieOf(await post('/auth/login', { email, password: PW }));
    const other = cookieOf(await post('/auth/login', { email, password: PW }));
    await post('/auth/change-password', { current: 'wrong wrong wrong', next: 'a fresh passphrase 1' }, mine).expect(403);
    await post('/auth/change-password', { current: PW, next: 'a fresh passphrase 1' }, mine).expect(200);
    await request(app).get('/auth/me').set('Host', HOST).set('Cookie', mine).expect(200).expect((r) => expect(r.body.user.email).toBe(email));
    expect((await request(app).get('/auth/me').set('Host', HOST).set('Cookie', other)).body.user).toBeNull();
    await post('/auth/change-password', { current: 'a fresh passphrase 1', next: 'x' }).expect(401);
  });
});

describe('team and invitations', () => {
  it('lets an owner invite a person who then chooses a password; others cannot manage', async () => {
    const owner = await signedUp();
    await post('/auth/verify', { token: tokenOf(mail.lastLink(owner)) });
    const ownerCookie = cookieOf(await post('/auth/login', { email: owner, password: PW }));

    const guest = newEmail();
    await post('/api/team/invite', { email: guest, role: 'viewer' }, ownerCookie).expect(200);
    await post('/auth/login', { email: guest, password: PW }).expect(401); // no password yet
    const team = (await request(app).get('/api/team').set('Host', HOST).set('Cookie', ownerCookie)).body.members;
    expect(team.find((m: any) => m.email === guest)).toMatchObject({ role: 'viewer', status: 'invited' });

    await post('/auth/reset', { token: tokenOf(mail.lastLink(guest)), password: 'guest chosen passphrase' }).expect(200);
    const guestCookie = cookieOf(await post('/auth/login', { email: guest, password: 'guest chosen passphrase' }).expect(200));

    await post('/api/team/invite', { email: newEmail(), role: 'tester' }, guestCookie).expect(403);
    await post('/api/team/invite', { email: guest, role: 'tester' }, ownerCookie).expect(409);
    await post('/api/team/invite', { email: newEmail(), role: 'owner' }, ownerCookie).expect(400);
    // the guest sees their inviter's workspace only
    const members = (await request(app).get('/api/team').set('Host', HOST).set('Cookie', guestCookie)).body.members.map((m: any) => m.email);
    expect(members).toEqual(expect.arrayContaining([owner, guest]));
  });
  it('keeps workspaces apart', async () => {
    const a = await signedUp();
    const b = await signedUp();
    for (const e of [a, b]) await post('/auth/verify', { token: tokenOf(mail.lastLink(e)) });
    const ca = cookieOf(await post('/auth/login', { email: a, password: PW }));
    const members = (await request(app).get('/api/team').set('Host', HOST).set('Cookie', ca)).body.members.map((m: any) => m.email);
    expect(members).toEqual([a]);
  });
});

describe('command-line password', () => {
  it('gives a bootstrapped owner (no password yet) a first password', async () => {
    const { TenantAdmin } = await import('../src/registry/service.js');
    const email = newEmail();
    await new TenantAdmin(db).createTenant('Bootstrapped', email);
    await post('/auth/login', { email, password: PW }).expect(401);
    await auth.setPasswordByEmail(email, PW);
    await post('/auth/login', { email, password: PW }).expect(200);
  });
});
