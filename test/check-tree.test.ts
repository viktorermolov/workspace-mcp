import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

describe('tracked UI code guard', () => {
  let cwd: string;
  const check = () => spawnSync('bash', ['scripts/check-tree.sh'], { cwd, encoding: 'utf8' });
  const write = (name: string, content: string) => {
    fs.writeFileSync(path.join(cwd, name), content);
    const add = spawnSync('git', ['add', name], { cwd, encoding: 'utf8' });
    assert.equal(add.status, 0, add.stderr);
  };

  before(() => {
    cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'wsmcp-tree-'));
    const init = spawnSync('git', ['init', '-q'], { cwd, encoding: 'utf8' });
    assert.equal(init.status, 0, init.stderr);
    fs.mkdirSync(path.join(cwd, 'scripts'));
    fs.mkdirSync(path.join(cwd, 'ui', 'src'), { recursive: true });
    fs.copyFileSync(new URL('../scripts/check-tree.sh', import.meta.url), path.join(cwd, 'scripts/check-tree.sh'));
  });
  after(() => fs.rmSync(cwd, { recursive: true, force: true }));

  it('permits ordinary text and callback timers through the approved wrapper', () => {
    write('ui/src/timers.ts', 'const later = (callback: () => void) => window.setTimeout(callback, 10);');
    write('ui/src/fixture.ts', 'const evaluation = () => afterDelay(() => renderText(note), 10);');
    const r = check();
    assert.equal(r.status, 0, r.stdout + r.stderr);
  });

  it('reports every guarded name in a tracked UI file', () => {
    const names = ['innerHTML', 'outerHTML', 'insertAdjacentHTML', 'dangerouslySetInnerHTML', 'srcdoc',
      'createContextualFragment', 'DOMParser', 'parseFromString', 'document.write', 'document.writeln',
      'eval', 'Function', 'setTimeout', 'setInterval'];
    write('ui/src/fixture.ts', names.map((name) => `// ${name}`).join('\n') + '\n');
    const r = check();
    assert.equal(r.status, 1, r.stdout + r.stderr);
    for (const [i, name] of names.entries()) assert.ok(r.stdout.includes(`ui/src/fixture.ts:${i + 1}:// ${name}`), name);
  });
});
