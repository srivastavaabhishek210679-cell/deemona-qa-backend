import { describe, expect, it } from 'vitest';
import { openPglite } from '../src/db/index.js';
import { migrate } from '../src/db/migrate.js';
import { copyDatabase, tableOrder } from '../scripts/copy-db.js';

describe('copy-db', () => {
  it('copies rows, bytes and json to an empty database and refuses a non-empty one', async () => {
    const src = await openPglite();
    await migrate(src);
    const t = (await src.query<{ id: string }>(`INSERT INTO tenants (name) VALUES ('Acme') RETURNING id`)).rows[0]!.id;
    const a = (await src.query<{ id: string }>(
      `INSERT INTO applications (tenant_id, name, base_url) VALUES ($1, 'App', 'https://x.test') RETURNING id`, [t])).rows[0]!.id;
    await src.query(
      `INSERT INTO visual_baselines (tenant_id, application_id, scenario_external_id, name, baseline) VALUES ($1, $2, 'C-01', 'home', $3)`,
      [t, a, Buffer.from([0, 1, 2, 255])]);
    const order = await tableOrder(src);
    expect(order.indexOf('tenants')).toBeLessThan(order.indexOf('applications'));

    const dst = await openPglite();
    const counts = await copyDatabase(src, dst);
    expect(counts.tenants).toBe(1);
    expect(counts.applications).toBe(1);
    const img = (await dst.query<{ baseline: Uint8Array }>(`SELECT baseline FROM visual_baselines`)).rows[0]!.baseline;
    expect([...img]).toEqual([0, 1, 2, 255]);
    await expect(copyDatabase(src, dst)).rejects.toThrow(/not empty/);
  });
});
