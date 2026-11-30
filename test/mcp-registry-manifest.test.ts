import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const text = (name: string) => readFileSync(new URL(`../${name}`, import.meta.url), 'utf8');

test('the MCP directory manifest tracks the release and the final image ownership label', () => {
  const releaseVersion = JSON.parse(text('package.json')).version;
  const manifest = JSON.parse(text('server.json'));
  assert.equal(manifest.$schema, 'https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json');
  assert.equal(manifest.name, 'io.github.viktorermolov/workspace-mcp');
  assert.equal(manifest.version, releaseVersion);
  assert.equal(Object.hasOwn(manifest, 'remotes'), false);
  assert.deepEqual(manifest.packages, [{
    registryType: 'oci',
    identifier: `ghcr.io/viktorermolov/workspace-mcp:${releaseVersion}`,
    version: releaseVersion,
    transport: { type: 'streamable-http', url: 'http://localhost:8080/mcp' },
  }]);
  const finalStage = text('Dockerfile').split(/^FROM /m).at(-1)!;
  assert.ok(finalStage.split('\n').includes(`LABEL io.modelcontextprotocol.server.name="${manifest.name}"`));
});
