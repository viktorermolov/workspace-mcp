import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  SEARCH_ARCHIVED_LABEL,
  SEARCH_CATEGORIES,
  SEARCH_EMPTY_QUERY,
  SEARCH_PLACEHOLDER,
  searchCategory,
  searchGroupCount,
  searchNoResults,
  searchTags,
  searchUrl,
} from '../ui/src/search.ts';

describe('Search page words and addresses (redesign spec 3.14, #290)', () => {
  it('lists the result groups in the spec order, each opening its own page', () => {
    assert.deepEqual(SEARCH_CATEGORIES.map((c) => c.label), ['Tasks', 'Projects', 'Documents', 'Roles', 'Agents']);
    assert.deepEqual(SEARCH_CATEGORIES.map((c) => [c.type, c.route]), [
      ['task', '/tasks/'], ['project', '/projects/'], ['document', '/documents/'],
      ['role', '/roles/'], ['agent', '/agents/'],
    ]);
    // Routines are not shown in the dashboard (0014), so the page has no Routines group.
    assert.equal(searchCategory('routine'), undefined);
    assert.equal(searchCategory('issue'), undefined, 'a group the page does not know is not shown');
  });

  it('uses the spec copy', () => {
    assert.equal(SEARCH_PLACEHOLDER, 'Search tasks, projects, documents…');
    assert.equal(SEARCH_ARCHIVED_LABEL, 'Show archived', 'the one label for including archived items');
    assert.equal(SEARCH_EMPTY_QUERY, 'Type to search.');
    assert.equal(searchNoResults('atlas'), 'Nothing matches “atlas”.');
  });

  it('keeps the query, group, "Show archived" and cursor in the address', () => {
    assert.equal(searchUrl(''), '/search');
    assert.equal(searchUrl('atlas'), '/search?q=atlas');
    assert.equal(searchUrl('atlas', 'role', true), '/search?q=atlas&type=role&archived=1');
    assert.equal(searchUrl('a b&c', 'task', false, '12'), '/search?q=a+b%26c&type=task&cursor=12');
    assert.equal(searchUrl('atlas', '', false), '/search?q=atlas', 'archived off adds nothing');
  });

  it('shows an exact count, or a lower bound with "+"', () => {
    assert.equal(searchGroupCount(14, true), '14');
    assert.equal(searchGroupCount(0, true), '0');
    assert.equal(searchGroupCount(500, false), '500+');
  });

  it('tags a result Personal, then Archived', () => {
    assert.deepEqual(searchTags({}), []);
    assert.deepEqual(searchTags({ personal: false, archived: false }), []);
    assert.deepEqual(searchTags({ archived: true }), ['Archived']);
    assert.deepEqual(searchTags({ personal: true }), ['Personal']);
    assert.deepEqual(searchTags({ personal: true, archived: true }), ['Personal', 'Archived']);
  });
});
