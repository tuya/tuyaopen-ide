import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { releaseLayout } from './sync-release.mjs';

const digest = (value) => createHash('sha256').update(value).digest('hex');
const index = 'runtime-index.json';
const files = new Map();
const platforms = {};
for (const p of ['win32-x64', 'linux-x64', 'darwin-x64', 'darwin-arm64']) {
  const file = 'tuya-emb-runtime-' + p + (p === 'win32-x64' ? '.zip' : '.tar.gz');
  files.set(file, p);
  platforms[p] = { file, bytes: p.length, sha256: digest(p) };
}
const manifest = { runtimeVersion: '1.4.0', components: { openCli: '1.4.0' }, platforms };
function payload(info) {
  const data = new Map(files);
  const json = JSON.stringify(info);
  data.set('install.ps1', "$PINNED_MANIFEST_SHA256 = '" + digest(json) + "'");
  data.set('install.sh', "PINNED_MANIFEST_SHA256='" + digest(json) + "'");
  data.set(index, json);
  return data;
}
function source(data) {
  return {
    id: 91,
    name: 'TuyaOpen CLI',
    tag_name: 'global',
    body: '## TuyaOpen CLI v0.0.1',
    assets: [...data].map(([name, value]) => ({
      name,
      state: 'uploaded',
      size: value.length,
      digest: 'sha256:' + digest(value),
    })),
  };
}

test('seven fixed files, index last, independent of notes and obsolete marker', () => {
  const src = source(payload(manifest));
  src.body = null;
  src.assets.push({ name: 'runtime-version-9.9.9.txt' });
  const layout = releaseLayout(src);
  assert.equal(layout.files.length, 7);
  assert.equal(layout.files.at(-1), index);
  src.assets.push(src.assets[0]);
  assert.throws(() => releaseLayout(src));
  src.assets.splice(0, 2);
  assert.throws(() => releaseLayout(src));
});

async function fixture(t, info = manifest, extra = {}) {
  const env = process.env;
  process.env = { GITHUB_EVENT_NAME: 'schedule', GITEE_TOKEN: 'test', GITHUB_TOKEN: 'test', ...extra };
  t.after(() => {
    process.env = env;
  });
  const { sync } = await import('./sync-release.mjs?fixture=' + encodeURIComponent(t.name));
  const data = payload(info);
  const src = source(data);
  let seq = 100;
  const old = { id: 1, tag_name: 'global', name: src.name, body: 'old' };
  const releases = [old];
  const rows = new Map([
    [1, new Map([...data.keys()].map((name) => [name, { id: seq++, name, value: 'old' }]))],
  ]);
  const state = {
    mirrorReads: 0,
    releases,
    rows,
    src,
    data,
    old,
    writes: [],
    sent: [],
    live: () => releases.find((r) => r.tag_name === 'global'),
  };
  t.mock.method(globalThis, 'fetch', async (input, options) => {
    const { hostname, pathname } = new URL(input);
    if (hostname === 'api.github.com') return Response.json(src);
    const missing = () => new Response(null, { status: 404 });
    const download = pathname.match(/download\/([^/]+)\/(.+)$/);
    if (download) {
      const [, tag, name] = download;
      if (hostname === 'gitee.com') state.mirrorReads++;
      const rel = releases.find((r) => r.tag_name === tag);
      const value = hostname === 'github.com' ? data.get(name) : rows.get(rel?.id)?.get(name)?.value;
      if (state.badLive && rel?.id === 2 && tag === 'global' && name === index) return missing();
      if (state.corrupt === name && tag !== 'global') return new Response('corrupt');
      return value === undefined ? missing() : new Response(value);
    }
    const [, rid, aid] = pathname.match(/releases\/(\d+)(?:\/attach_files(?:\/(\d+))?)?$/) ?? [];
    const rel = releases.find((r) => r.id === Number(rid));
    if (options.method === 'GET') {
      if (!rid) return Response.json(releases);
      if (!pathname.endsWith('/attach_files')) return Response.json(rel);
      return Response.json(
        [...rows.get(rel.id).values()].map(({ id, name, value }) => ({ id, name, size: value.length }))
      );
    }
    state.writes.push([options.method, rel?.id]);
    if (options.method === 'DELETE') {
      assert.notEqual(rel.tag_name, 'global');
      const list = rows.get(rel.id);
      for (const [name, row] of list) if (row.id === Number(aid)) list.delete(name);
      return new Response(null, { status: 204 });
    }
    const fields = Object.fromEntries(options.body);
    delete fields.access_token;
    if (options.method === 'POST') {
      const stage = { id: 2, ...fields };
      releases.push(stage);
      rows.set(2, new Map());
      return Response.json(stage);
    }
    if (state.reject?.(rel, fields) || releases.some((r) => r !== rel && r.tag_name === fields.tag_name))
      return new Response(null, { status: 400 });
    Object.assign(rel, fields);
    if (state.lostResponse && rel.id === 2 && fields.tag_name === 'global')
      return new Response(null, { status: 400 });
    return Response.json(rel);
  });
  const send = async (path, { name, bytes }) => {
    const rid = Number(path.split('/')[2]);
    assert.notEqual(rid, state.live()?.id);
    state.onUpload?.(name);
    state.sent.push(name);
    if (state.fail === name) throw new Error('upload failed');
    rows.get(rid).set(name, { id: seq++, name, value: bytes.toString() });
  };
  state.run = () => sync(send, async () => {});
  return state;
}

test('keeps the entire old download set live through upload, resumes, and reuses the previous slot', async (t) => {
  const s = await fixture(t);
  s.onUpload = () => {
    assert.equal(s.live(), s.old);
    assert.deepEqual(
      [...s.rows.get(1).values()].map((r) => r.value),
      Array(7).fill('old')
    );
  };
  s.fail = index;
  await assert.rejects(s.run(), /upload failed/);
  assert.equal(s.live(), s.old);
  s.fail = null;
  await s.run();
  assert.equal(s.sent.length, 8);
  assert.equal(s.live().id, 2);
  assert.equal(s.rows.get(2).get(index).value, s.data.get(index));
  await s.run();
  assert.equal(s.sent.length, 8);
  s.onUpload = undefined;
  s.data.clear();
  for (const [name, value] of payload({
    ...manifest,
    runtimeVersion: '1.5.0',
    components: { openCli: '1.5.0' },
  }))
    s.data.set(name, value);
  Object.assign(s.src, source(s.data));
  await s.run();
  assert.equal(s.live().id, 1);
  assert.equal(s.releases.length, 2);
});
test('invalid component version fails before any writes', async (t) => {
  const s = await fixture(t, { ...manifest, components: { openCli: '2.0.0' } });
  await assert.rejects(s.run(), /version/i);
  assert.deepEqual(s.writes, []);
});
test('staged public read-back failure keeps global intact', async (t) => {
  const s = await fixture(t);
  s.corrupt = index;
  await assert.rejects(s.run());
  assert.equal(s.live(), s.old);
});
test('failed promotion restores old release, even after interruption', async (t) => {
  const s = await fixture(t);
  s.reject = (rel, f) => rel.id === 2 && f.tag_name === 'global';
  await assert.rejects(s.run());
  assert.equal(s.live(), s.old);
  s.reject = (_, f) => f.tag_name === 'global';
  await assert.rejects(s.run());
  assert.equal(s.live(), undefined);
  s.reject = undefined;
  s.onUpload = () => assert.fail('should reuse verified stage');
  await s.run();
  assert.equal(s.live().id, 2);
});
test('lost promotion response does not overwrite a successful switch', async (t) => {
  const s = await fixture(t);
  s.lostResponse = true;
  await s.run();
  assert.equal(s.live().id, 2);
});
test('unsupported tag changes fail before moving global', async (t) => {
  const s = await fixture(t);
  s.reject = (r, f) => r.id === 2 && f.tag_name !== r.tag_name;
  await assert.rejects(s.run());
  assert.equal(s.live(), s.old);
  assert.ok(!s.writes.some(([, id]) => id === 1));
});
test('source drift before switch leaves live release unchanged', async (t) => {
  const s = await fixture(t);
  s.onUpload = () => {
    s.src.id++;
  };
  await assert.rejects(s.run(), /Source changed/);
  assert.equal(s.live(), s.old);
});

test('failed public verification returns global to its previous owner', async (t) => {
  const s = await fixture(t);
  s.badLive = true;
  await assert.rejects(s.run(), /Public/);
  assert.equal(s.live(), s.old);
  s.badLive = false;
  await s.run();
  assert.equal(s.live().id, 2);
  assert.equal(s.sent.length, 7);
});
test('a platform hash mismatch is rejected before writes', async (t) => {
  const broken = structuredClone(manifest);
  broken.platforms['linux-x64'].sha256 = digest('wrong');
  const s = await fixture(t, broken);
  await assert.rejects(s.run(), /Index mismatch/);
  assert.deepEqual(s.writes, []);
});
test('a foreign release in a reserved slot is left alone', async (t) => {
  const s = await fixture(t);
  s.releases.push({ id: 42, tag_name: 'tuya-runtime-a', name: 'unrelated' });
  await assert.rejects(s.run(), /Unmanaged/);
  assert.deepEqual(s.writes, []);
});
test('refuse a changed attachment ID after staging', async (t) => {
  const s = await fixture(t);
  s.onUpload = (name) => {
    if (name === index) s.rows.get(2).get('install.sh').id = 9999;
  };
  await assert.rejects(s.run(), /Staged attachments changed/);
  assert.equal(s.live(), s.old);
});
test('an attachment ID change invalidates a verified receipt', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tuya-receipt-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const s = await fixture(t, manifest, { GITEE_RECEIPT_PATH: join(dir, 'receipt') });
  await s.run();
  const reads = s.mirrorReads;
  await s.run();
  assert.equal(s.mirrorReads, reads);
  s.rows.get(2).get('install.sh').id = 12345;
  await s.run();
  assert.equal(s.mirrorReads, reads + 7);
  assert.equal(s.sent.length, 7);
});
test('parallel fill mode only appends the specified missing archive to staging', async (t) => {
  const s = await fixture(t, manifest, {
    GITHUB_EVENT_NAME: 'workflow_dispatch',
    GITEE_FILL_PLATFORM: 'linux-x64',
  });
  await s.run();
  await s.run();
  assert.deepEqual(s.sent, ['tuya-emb-runtime-linux-x64.tar.gz']);
  assert.equal(s.live(), s.old);
  assert.equal(s.rows.get(1).size, 7);
});
test('an untrusted installer pin cannot start a switch', async (t) => {
  const s = await fixture(t);
  s.data.set('install.ps1', 'untrusted');
  Object.assign(s.src, source(s.data));
  await assert.rejects(s.run(), /installer pin/);
  assert.deepEqual(s.writes, []);
});
