import { describe, expect, it } from 'vitest';
import { parseXlsx } from '../src/docs/parseXlsx.js';

describe('common test-case template (Case Description / Module / Preconditions / Test Data)', () => {
  it('imports the sample workbook, including files with absolute part links', async () => {
    const r = await parseXlsx(new URL('./fixtures/sample-template.xlsx', import.meta.url).pathname);
    expect(r.scenarios).toHaveLength(20);
    const first = r.scenarios[0]!;
    expect(first.id).toBe('DQA-001');
    expect(first.title).toBe('Verify valid user login');
    expect(first.section).toBe('Authentication');
    expect(first.steps).toContain('Preconditions:');
    expect(first.steps).toContain('Test data:');
    expect(['critical', 'high', 'medium', 'low']).toContain(first.priority);
    expect(['functional', 'api', 'ui', 'integration', 'regression', 'other']).toContain(first.testType);
  });
});
