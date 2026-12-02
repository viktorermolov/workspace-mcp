import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { WORKSPACE_NAV_ICONS } from '../ui/src/workspace-nav-icons.ts';
import {
  DESKTOP_NAV,
  isNavActive,
  MOBILE_TABS,
  MORE,
  PROJECTS,
  TEAM_MAP,
  withinPath,
} from '../ui/src/workspace-nav.ts';

describe('workspace navigation', () => {
  it('puts Team map in the desktop sidebar after Projects and before Routines', () => {
    assert.deepEqual(
      DESKTOP_NAV.map((item) => [item.href, item.label]),
      [
        ['/', 'Overview'],
        ['/tasks', 'Tasks'],
        ['/projects', 'Projects'],
        ['/map', 'Team map'],
        ['/routines', 'Routines'],
        ['/changes', 'Changes'],
      ],
    );
  });

  it('gives Team map a mobile tab slot and keeps Routines under More', () => {
    assert.deepEqual(
      MOBILE_TABS.map((item) => [item.href, item.label]),
      [
        ['/', 'Overview'],
        ['/tasks', 'Tasks'],
        ['/map', 'Team map'],
        ['/changes', 'Changes'],
        ['/more', 'More'],
      ],
    );
    assert.ok(MORE.also?.includes('/routines'));
    assert.ok(!MORE.also?.includes('/map'));
  });

  it('uses the restored hierarchy glyph for Team map', () => {
    assert.equal(TEAM_MAP.icon, WORKSPACE_NAV_ICONS.map);
    assert.match(WORKSPACE_NAV_ICONS.map, /M12 3a3 3 0 1 1 0 6/);
  });

  it('marks only Team map active on /map, and More active on /routines', () => {
    assert.equal(isNavActive('/map', TEAM_MAP), true);
    assert.equal(isNavActive('/map', MORE), false);
    assert.equal(isNavActive('/routines', MORE), true);
    assert.equal(isNavActive('/routines/abc', MORE), true);
    assert.equal(withinPath('/map', '/more'), false);
  });

  it('keeps Projects inactive on the Documents & rules hub', () => {
    assert.equal(isNavActive('/documents', PROJECTS), false);
    assert.equal(isNavActive('/documents', MORE), true);
    assert.equal(isNavActive('/documents/doc_1', MORE), true);
  });
});
