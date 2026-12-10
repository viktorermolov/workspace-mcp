import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { groupRoutines, parseGroupBy } from '../ui/src/routine-groups.ts';

const projects = [{ slug: 'atlas', name: 'Atlas launch' }, { slug: 'blog', name: 'blog' }];
const agents = [{ slug: 'ada', name: 'Ada', platform: 'Grok' }, { slug: 'hal', name: 'Hal', platform: null }];
const r = (id: string, project: string | null, agent: string | null) => ({ id, project, agent });
const routines = [r('1', 'blog', 'hal'), r('2', null, 'ada'), r('3', 'atlas', 'ada'), r('4', 'atlas', null), r('5', 'gone', 'ada')];

describe('Routines groups (#514)', () => {
  it('groups by project: named groups by name, unknown slugs by slug, "No project" last, list order kept inside', () => {
    const groups = groupRoutines(routines, 'project', projects, agents);
    assert.deepEqual(groups.map((g) => [g.key, g.label, g.href, g.routines.map((x) => x.id)]), [
      ['atlas', 'Atlas launch', '/projects/atlas', ['3', '4']],
      ['blog', 'blog', '/projects/blog', ['1']],
      ['gone', 'gone', '/projects/gone', ['5']],
      ['', 'No project', null, ['2']],
    ]);
  });

  it('groups by agent with the same label a row uses, and "No agent" last', () => {
    const groups = groupRoutines(routines, 'agent', projects, agents);
    assert.deepEqual(groups.map((g) => [g.key, g.label, g.href, g.routines.map((x) => x.id)]), [
      ['ada', 'Ada · Grok', '/agents/ada', ['2', '3', '5']],
      ['hal', 'Hal', '/agents/hal', ['1']],
      ['', 'No agent', null, ['4']],
    ]);
  });

  it('has no group for nothing, and defaults to project', () => {
    assert.deepEqual(groupRoutines([], 'project'), []);
    assert.equal(parseGroupBy(null), 'project');
    assert.equal(parseGroupBy('agent'), 'agent');
    assert.equal(parseGroupBy('nonsense'), 'project');
  });
});
