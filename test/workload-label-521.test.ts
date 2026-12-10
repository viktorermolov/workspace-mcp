import assert from 'node:assert/strict';
import { test } from 'node:test';
import { statusLabel } from '../ui/src/workload-label.ts';

test('the workload status says Busy at full load and Partially busy below it (#521)', () => {
  assert.equal(statusLabel('active'), 'Active');
  assert.equal(statusLabel('partially_busy'), 'Partially busy');
  assert.equal(statusLabel('partially_busy', 67), 'Partially busy');
  assert.equal(statusLabel('partially_busy', 100), 'Busy');
  assert.equal(statusLabel('partially_busy', 133), 'Busy');
});
