// Runs exploreApp the same way "npm run qa" does (through tsx), against a tiny local app.
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { exploreApp } from '../../src/compiler/explore.js';

const h = (b: string) => `<!doctype html><body>${b}`;
const pages: Record<string, string> = {
  '/login': h(`<h1>Sign in</h1><label>Email <input id=e></label><label>Password <input id=p type=password></label><button id=go>Sign in</button><script>go.onclick=()=>location.href='/dashboard'</script>`),
  '/dashboard': h(`<h1>Dashboard</h1><a href="/customers">Customers</a>`),
  '/customers': h(`<h1>Customers</h1><button>Add customer</button><input placeholder="Search customers">`),
};
const server = http.createServer((req, res) => {
  const p = pages[req.url ?? ''];
  p ? res.writeHead(200, { 'content-type': 'text/html' }).end(p) : res.writeHead(404).end();
});
await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
try {
  const map = await exploreApp({
    baseUrl, loginLabel: 'A', login: { username: 'a@b.c', password: 'pw' }, loginRecipe: { successUrlContains: '/dashboard' },
    chromePath: process.env.QA_CHROME_PATH || undefined, noSandbox: !!process.env.QA_NO_SANDBOX,
  });
  console.log(map);
} finally {
  server.close();
}
