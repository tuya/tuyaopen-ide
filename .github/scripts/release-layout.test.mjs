import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { releaseLayout, obsoleteMarkers } from './sync-release.mjs';

const asset = (name, data = 'payload') => ({
  name, state:'uploaded', size:data.length, digest:'sha256:' + createHash('sha256').update(data).digest('hex'),
});
const legacy = {id:1, tag_name:'global', name:'TuyaOpen CLI', body:'## TuyaOpen CLI v1.3.2',
  assets:['install.sh','install.ps1','runtime-index.json','tuya-emb-runtime-win32-x64.zip',
    ...['linux-x64','darwin-x64','darwin-arm64'].map(p => 'tuya-emb-runtime-' + p + '.tar.gz')].map(n => asset(n))};
const current = asset('runtime-version-1.4.0.txt', '');
const old = asset('runtime-version-1.3.2.txt', '');
const next = {...legacy, body:'Use TuyaOpen CLI to build and manage TuyaOpen projects on Windows, Linux, and macOS.',
  assets:[...legacy.assets, current]};

test('accepts the published layout and the new empty version marker with index last', () => {
  assert.equal(releaseLayout(legacy).version, '1.3.2');
  assert.equal(releaseLayout(legacy).files.length, 7);
  const layout = releaseLayout(next);
  assert.equal(layout.version, '1.4.0');
  assert.equal(layout.files.length, 8);
  assert.equal(layout.files.at(-1), 'runtime-index.json');
  assert.notEqual(layout.fingerprint, releaseLayout({...next,assets:[...legacy.assets, old]}).fingerprint);
});
test('rejects incomplete switches, duplicate names, wrong digests and nonempty markers', () => {
  assert.throws(() => releaseLayout({...next, body:legacy.body}));
  for (const extra of [[], [current,old], [current,current], [asset(current.name)], [{...current,digest:old.digest+'0'}]]) {
    assert.throws(() => releaseLayout({...next, assets:[...legacy.assets,...extra]}));
  }
});
test('retire only obsolete markers after verification', () => {
  const list = new Map([old,current,asset('notes.txt')].map(a => [a.name,a]));
  assert.deepEqual(obsoleteMarkers(list,releaseLayout(next).files), [old]);
});

test('a verified switch removes the old marker, then skips only with the matching receipt', async t => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const root = mkdtempSync(join(tmpdir(), 'tuya-mirror-test-'));
  const env = process.env;
  process.env = {GITHUB_EVENT_NAME:'schedule', GITEE_TOKEN:'test', GITHUB_TOKEN:'test',
    GITEE_RECEIPT_PATH:join(root,'receipt')};
  t.after(() => { process.env = env; rmSync(root, {recursive:true,force:true}); });
  const { sync } = await import('./sync-release.mjs?test');
  const platforms = {};
  const data = new Map([[current.name,'']]);
  for (const file of legacy.assets.filter(a => a.name.startsWith('tuya-emb-runtime-'))) {
    const platform = file.name.slice('tuya-emb-runtime-'.length).split('.')[0];
    platforms[platform] = {file:file.name, bytes:file.size, sha256:file.digest.slice(7)};
    data.set(file.name, 'payload');
  }
  const index = JSON.stringify({runtimeVersion:'1.4.0',components:{openCli:'1.4.0'},platforms});
  const pin = createHash('sha256').update(index).digest('hex');
  data.set('runtime-index.json',index);
  data.set('install.ps1',"$PINNED_MANIFEST_SHA256 = '" + pin + "'");
  data.set('install.sh',"PINNED_MANIFEST_SHA256='" + pin + "'");
  const source = {...next, assets:[...data].map(([name,bytes]) => asset(name,bytes))};
  const target = {name:legacy.name,tag_name:'global',id:1,body:legacy.body};
  const rows = [...source.assets,old].map((a,i) => ({...a,id:i+1}));
  let reads = 0;
  const writes = [];
  t.mock.method(globalThis, 'fetch', async (input, options) => {
    const {hostname,pathname} = new URL(input);
    if (hostname === 'api.github.com') return Response.json(source);
    if (pathname.includes('/download/global/')) {
      reads++;
      return new Response(data.get(pathname.split('/').at(-1)));
    }
    if (options.method === 'PATCH') {
      target.body = options.body.get('body');
      writes.push('describe');
      return Response.json(target);
    }
    if (options.method === 'DELETE') {
      writes.push(pathname.split('/').at(-1));
      rows.pop();
      return new Response(null,{status:204});
    }
    return Response.json(pathname.endsWith('/attach_files') ? rows : [target]);
  });
  await sync();
  assert.deepEqual(writes,['describe','9']);
  assert.equal(target.body, next.body);
  assert.equal(reads,16);
  await sync();
  assert.equal(reads,16);
  rows[0].id = 123;
  await sync();
  assert.equal(reads,32);
  source.assets = [...source.assets.filter(a => a.name !== current.name), old];
  await assert.rejects(sync(), /Mixed release versions/);
  assert.deepEqual(writes,['describe','9','describe']);
});
