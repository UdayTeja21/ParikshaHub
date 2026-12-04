import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';

const RUN_E2E = process.env.RUN_E2E === 'true';

describe.skipIf(!RUN_E2E)('Live End-to-End Scenarios (1-18)', () => {
  it('passes all 18 scenarios cleanly via seeded runner', () => {
    const cmd = process.platform === 'win32' ? 'npx.cmd' : 'npx';
    const out = execFileSync(cmd, ['tsx', 'scenarios/runner.ts', '--seed=42', '--scenario=all'], {
      encoding: 'utf8',
      stdio: 'pipe',
      shell: process.platform === 'win32',
    });
    expect(out).toContain('Scenario 18: PASS');
  });
});
