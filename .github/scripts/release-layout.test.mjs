import { existsSync, readFileSync, mkdtempSync, rmSync } from 'node:fs';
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
  const scratch = tmpdir();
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
    options.signal?.throwIfAborted();
    const { hostname, pathname } = new URL(input);
    if (hostname === 'api.github.com') return Response.json(src);
    const missing = () => new Response(null, { status: 404 });
    const download = pathname.match(/download\/([^/]+)\/(.+)$/);
    if (download) {
      const [, tag, name] = download;
      if (hostname === 'gitee.com') state.mirrorReads++;
      const rel = releases.find((r) => r.tag_name === tag);
      const value = hostname === 'github.com' ? data.get(name) : rows.get(rel?.id)?.get(name)?.value;
      if (hostname === 'gitee.com' && tag === 'global' && rel?.id === 2 && state.publicRead) {
        const response = state.publicRead(name, value);
        if (response) return response;
      }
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
  if (extra.GITEE_FILL_PLATFORM) {
    const dir = mkdtempSync(join(scratch, 'tuya-stage-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    process.env.GITHUB_OUTPUT = join(dir, 'outputs');
    delete process.env.GITEE_FILL_PLATFORM;
    process.env.GITEE_PREPARE_FILL = '1';
    const coordinator = await import('./sync-release.mjs?prepare=' + encodeURIComponent(t.name));
    await coordinator.sync(send, async () => {});
    delete process.env.GITEE_PREPARE_FILL;
    process.env.GITEE_FILL_PLATFORM = extra.GITEE_FILL_PLATFORM;
    process.env.GITEE_FILL_TARGET = readFileSync(process.env.GITHUB_OUTPUT, 'utf8').trim().split('=')[1];
    assert.match(process.env.GITEE_FILL_TARGET, /^2-tuya-runtime-[ab]-[a-f0-9]{64}$/);
  }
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
test('syncs a new runtime with an independently versioned CLI', async (t) => {
  const s = await fixture(t, { ...manifest, runtimeVersion: '1.4.1', components: { openCli: '0.1.0' } });
  await s.run();
  assert.ok(s.writes.length > 0);
});
test('invalid component version fails before any writes', async (t) => {
  const s = await fixture(t, { ...manifest, components: { openCli: 'invalid' } });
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

const linux = platforms['linux-x64'].file;
for (const [name, failure] of [
  ['404', () => new Response(null, { status: 404 })],
  ['same-size corruption', (value) => new Response('x'.repeat(value.length))],
]) {
  test('public archive ' + name + ' restores the old live release without saving a receipt', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'tuya-receipt-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const receipt = join(dir, 'receipt');
    const s = await fixture(t, manifest, { GITEE_RECEIPT_PATH: receipt });
    s.publicRead = (file, value) => (file === linux ? failure(value) : undefined);
    await assert.rejects(s.run(), /Public download mismatch/);
    assert.equal(s.live(), s.old);
    assert.equal(existsSync(receipt), false);
    s.publicRead = undefined;
    await s.run();
    assert.equal(s.live().id, 2);
    assert.equal(existsSync(receipt), true);
  });
}

test('public verification retries only the stale URL and covers all seven files', async (t) => {
  const s = await fixture(t);
  const reads = new Map();
  s.publicRead = (name) => {
    reads.set(name, (reads.get(name) || 0) + 1);
    if (name === linux && reads.get(name) === 1) return new Response(null, { status: 404 });
  };
  await s.run();
  for (const name of s.data.keys()) assert.equal(reads.get(name), name === linux ? 2 : 1);
});

test('fill replaces only a stale same-sized platform archive, preserving matching bytes', async (t) => {
  const s = await fixture(t, manifest, {
    GITHUB_EVENT_NAME: 'workflow_dispatch',
    GITEE_FILL_PLATFORM: 'linux-x64',
  });
  await s.run();
  const rows = s.rows.get(2);
  rows.get(linux).value = 'x'.repeat(s.data.get(linux).length);
  rows.set('install.sh', { id: 333, name: 'install.sh', value: 'old' });
  await s.run();
  await s.run();
  assert.equal(rows.get(linux).value, s.data.get(linux));
  assert.deepEqual(s.sent, [linux, linux]);
  assert.equal(rows.get('install.sh').value, 'old');
  assert.equal(s.live(), s.old);
});

test('four workers refresh one reserved slot without retagging it', async (t) => {
  const s = await fixture(t, manifest, {
    GITHUB_EVENT_NAME: 'workflow_dispatch',
    GITEE_FILL_PLATFORM: 'linux-x64',
  });
  const rows = s.rows.get(2);
  let id = 900;
  for (const name of files.keys()) rows.set(name, { id: id++, name, value: 'old' });
  s.writes.length = 0;
  const workers = [];
  for (const platform of Object.keys(platforms)) {
    process.env.GITEE_FILL_PLATFORM = platform;
    const worker = await import('./sync-release.mjs?parallel=' + platform);
    workers.push(worker);
  }
  const send = async (path, { name, bytes }) => {
    assert.equal(path, '/releases/2/attach_files');
    rows.set(name, { id: id++, name, value: bytes.toString() });
  };
  await Promise.all(workers.map((worker) => worker.sync(send, async () => {})));
  assert.deepEqual(s.writes, Array(4).fill(['DELETE', 2]));
  for (const [name, bytes] of files) assert.equal(rows.get(name).value, bytes);
  assert.equal(s.live(), s.old);
  delete process.env.GITEE_FILL_PLATFORM;
  const finalizer = await import('./sync-release.mjs?finalizer');
  await finalizer.sync(send, async () => {});
  assert.equal(s.live().id, 2);
  assert.equal(s.rows.get(2).size, 7);
});

test('fill refuses a changed source or a different reservation', async (t) => {
  const s = await fixture(t, manifest, {
    GITHUB_EVENT_NAME: 'workflow_dispatch',
    GITEE_FILL_PLATFORM: 'linux-x64',
  });
  s.writes.length = 0;
  s.src.id++;
  await assert.rejects(s.run(), /source changed/);
  s.src.id--;
  s.releases[1].id = 42;
  await assert.rejects(s.run(), /slot/);
  assert.deepEqual(s.sent, []);
  assert.deepEqual(s.writes, []);
});
test('an attachment replaced during public verification blocks the receipt', async (t) => {
  const s = await fixture(t);
  s.publicRead = (name) => {
    if (name === linux) s.rows.get(2).get(name).id = 12345;
  };
  await assert.rejects(s.run(), /changed during public verification/);
  assert.equal(s.live(), s.old);
});
test('defer the switch when there is no time left to verify and recover', async (t) => {
  const s = await fixture(t);
  const late = Date.now() + 286 * 60000;
  t.mock.method(Date, 'now', () => late);
  await assert.rejects(s.run(), /Insufficient time/);
  assert.equal(s.live(), s.old);
  assert.equal(s.rows.get(2).size, 7);
});
test('a public verification timeout restores the old release', async (t) => {
  const s = await fixture(t);
  const original = setTimeout;
  t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => {
    if (ms === 15 * 60000) queueMicrotask(fn);
    return original(fn, ms, ...args);
  });
  await assert.rejects(s.run(), /AbortError/);
  assert.equal(s.live(), s.old);
});
