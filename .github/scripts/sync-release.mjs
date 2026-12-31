import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import { appendFileSync, mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const source = 'tuya/tuyaopen-ide';
const target = 'tuya-open/tuyaopen-ide';
const gh = 'https://api.github.com/repos/' + source;
const api = 'https://gitee.com/api/v5/repos/' + target;
const origin = 'https://github.com/' + source + '/releases/download/global/';
const mirror = 'https://gitee.com/' + target + '/releases/download/';
const secret = process.env.GITEE_TOKEN;
const fillPlatform = process.env.GITEE_FILL_PLATFORM;
const startedAt = Date.now();
function uploadWindow(size, lastAttempt) {
  // Leave time for public read-back. A slow but healthy trans-Pacific
  // connection can take more than three hours for a single archive.
  const extended = fillPlatform && lastAttempt && process.env.GITEE_FILL_LONG_RETRY === '1';
  const remaining = 270 * 60 - Math.ceil((Date.now() - startedAt) / 1000);
  const seconds = extended ? Math.max(600, remaining) : fillPlatform ? 3600 : 7800;
  const speed = Math.max(extended ? 5400 : 8192, Math.ceil(size / (seconds - 300)));
  return { seconds, speed };
}
const sha = data => createHash('sha256').update(data).digest('hex');
const index = 'runtime-index.json';
const platforms = ['win32-x64', 'linux-x64', 'darwin-x64', 'darwin-arm64'];
const archives = platforms.map(p => 'tuya-emb-runtime-' + p + (p === 'win32-x64' ? '.zip' : '.tar.gz'));
const title = 'TuyaOpen CLI';
const stageTitle = title + ' (staging)';
const backupTitle = title + ' (previous)';
const slots = ['tuya-runtime-a', 'tuya-runtime-b'];
const check = (ok, reason) => { if (!ok) throw new Error(reason); };
const id = value => { check(Number.isSafeInteger(value) && value > 0, 'Invalid ID'); return value; };

async function request(url, options = {}) {
  let status;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(String(url).startsWith(mirror) ? 1800000 : 300000), ...options });
      if (res.ok || (options.allow404 && res.status === 404)) return res;
      status = res.status;
      await res.body?.cancel();
      if (status < 500 && status !== 429) break;
    } catch (error) { status = error.cause?.code ?? error.name; }
    if (options.signal?.aborted || (options.method && options.method !== 'GET')) break;
    await sleep(3000 * (attempt + 1));
  }
  const { hostname, pathname } = new URL(url);
  throw new Error([options.method ?? 'GET', hostname, pathname, status].join(' '));
}

// Stream the multipart request from disk and keep the token off argv.
async function uploadFile(path, {name, bytes}, lastAttempt) {
  const dir = mkdtempSync(join(tmpdir(), 'release-'));
  try {
    writeFileSync(join(dir, name), bytes);
    // Drop connections that cannot finish this file before the timeout.
    const { seconds:uploadTimeout, speed:minimumSpeed } = uploadWindow(bytes.length, lastAttempt);
    console.log('Upload window', name, uploadTimeout, 'seconds, minimum', minimumSpeed, 'B/s');
    const child = spawn('curl', ['-q', '--silent', '--show-error', '--output', '/dev/null',
      '--write-out', '%{http_code} %{size_upload} %{speed_upload}', '--http1.1',
      '--connect-timeout', '30', '--max-time', String(uploadTimeout), '--speed-limit', String(minimumSpeed), '--speed-time', '180',
      '--form', 'access_token=<-', '--form', 'file=@' + name, api + path],
      { cwd:dir, env:{PATH:process.env.PATH}, stdio:['pipe','pipe','inherit'] });
    let result = '';
    child.stdout.on('data', data => { result += data; });
    child.stdin.on('error', () => {});
    child.stdin.end(secret);
    const code = await new Promise((resolve,reject) => {
      child.on('error',reject);
      child.on('close',resolve);
    });
    const [status, size, speed] = result.split(' ');
    console.log(name, 'HTTP', status, 'bytes', size, 'B/s', speed);
    if (code) throw new Error('Upload transport failed: curl ' + code + ' ECONNRESET');
    check(/^2\d\d$/.test(status), 'Upload failed HTTP ' + status);
  } finally { rmSync(dir, {recursive:true,force:true}); }
}

async function gitee(path, method = 'GET', fields = {}) {
  const url = new URL(api + path);
  const options = { method, redirect: 'error' };
  if (method === 'GET' || method === 'DELETE') {
    url.searchParams.set('access_token', secret);
  } else {
    const body = new URLSearchParams();
    body.set('access_token', secret);
    for (const [k,v] of Object.entries(fields)) body.set(k, v);
    options.body = body;
  }
  const res = await request(url, options);
  if (method !== 'DELETE') return res.json();
}

async function github() {
  const res = await request(gh + '/releases/tags/global', {
    headers: { Authorization: 'Bearer ' + process.env.GITHUB_TOKEN },
    redirect: 'error', allow404: true,
  });
  if (res.status === 404) return null;
  const release = await res.json();
  return releaseLayout(release);
}

export function releaseLayout(release) {
  check(!release.draft && !release.prerelease && release.tag_name === 'global', 'Expected published global');
  const assets = new Map(release.assets.map(a => [a.name, a]));
  check(assets.size === release.assets.length && release.name === 'TuyaOpen CLI', 'Unexpected release title or duplicate asset');
  const body = (release.body || '').replaceAll(origin, mirror + 'global/').trim() || title;
  const files = [...archives, 'install.ps1', 'install.sh', index];
  for (const name of files) {
    const a = assets.get(name);
    check(a?.state === 'uploaded' && /^sha256:[a-f0-9]{64}$/.test(a.digest) &&
      a.size > 0 && a.size <= (archives.includes(name) ? 256 : 16) * 1024 * 1024,
    'Incomplete GitHub asset ' + name);
  }
  const digests = files.map(n => [n, assets.get(n).digest]);
  const fingerprint = sha(JSON.stringify([release.id, body, digests]));
  return {assets, body, fingerprint, files};
}

function seedEmptyRepository() {
  const url = 'https://gitee.com/' + target + '.git';
  const dir = mkdtempSync(join(tmpdir(), 'mirror-'));
  try {
    const helper = join(dir, 'askpass');
    writeFileSync(helper, '#!/bin/sh\ncase "$1" in *Username*) echo oauth2 ;; *) printf "%s" "$GITEE_TOKEN" ;; esac\n', {mode:0o700});
    const git = (...args) => execFileSync('git', args, {
      encoding:'utf8', env: { ...process.env, GIT_ASKPASS:helper, GIT_TERMINAL_PROMPT:'0' },
    });
    if (!git('ls-remote', url).trim()) git('push', url, 'HEAD:refs/heads/master');
  } finally { rmSync(dir,{recursive:true}); }
}

async function readFile(base, name, expected) {
  const res = await request(base + name, {allow404:true});
  if (res.status === 404) return null;
  const data = Buffer.from(await res.arrayBuffer());
  if (data.length !== expected.size || 'sha256:' + sha(data) !== expected.digest) return null;
  return data;
}

// Stream the public downloads so four archive checks do not buffer four more copies.
async function publicMatches(base, name, expected, signal) {
  const res = await request(base + name, {allow404:true, signal});
  if (res.status === 404) {
    await res.body?.cancel();
    return false;
  }
  const hash = createHash('sha256');
  let size = 0;
  for await (const chunk of res.body) {
    size += chunk.length;
    if (size > expected.size) return false;
    hash.update(chunk);
  }
  return size === expected.size && 'sha256:' + hash.digest('hex') === expected.digest;
}

const pathOf = release => '/releases/' + id(release.id);
const downloads = release => mirror + release.tag_name + '/';

async function inventory() {
  const list = await gitee('/releases?per_page=100');
  check(Array.isArray(list) && list.length < 100, 'Unexpected Gitee release list');
  const live = list.filter(r => r.tag_name === 'global');
  const spare = list.filter(r => slots.includes(r.tag_name));
  check(new Set([...live,...spare].map(r => id(r.id))).size === live.length + spare.length,
    'Duplicate release ID');
  check(live.length <= 1 && live.every(r => r.name === title), 'Unmanaged global release');
  check(spare.length <= 2 && new Set(spare.map(r => r.tag_name)).size === spare.length &&
    spare.every(r => [stageTitle,backupTitle].includes(r.name)), 'Unmanaged mirror slot');
  const backup = spare.filter(r => r.name === backupTitle);
  const stage = spare.filter(r => r.name === stageTitle);
  check(backup.length <= 1 && stage.length <= 1 && live.length + spare.length <= 2,
    'Ambiguous mirror state');
  return {live:live[0], backup:backup[0], stage:stage[0]};
}

async function attachments(release) {
  const rows = await gitee(pathOf(release) + '/attach_files?per_page=100');
  const byName = new Map(rows.map(a => [a.name,a]));
  check(byName.size === rows.length && rows.length < 100, 'Unexpected Gitee attachments');
  return byName;
}

async function move(release, tag, name, body) {
  const result = await gitee(pathOf(release), 'PATCH', {
    tag_name:tag, name, body, prerelease:String(tag !== 'global'),
  });
  check(result.id === release.id && result.tag_name === tag && result.name === name,
    'Gitee did not apply the release change');
  return result;
}

// Never infer failure from a lost PATCH response. Restore only into a vacant tag.
async function recover() {
  const state = await inventory();
  if (!state.live && state.backup) {
    const old = state.backup;
    console.log('Restoring previous global release', old.id);
    await move(old,'global',title,old.body);
    const restored = await inventory();
    check(restored.live?.id === old.id,'Check previous release before retrying');
    return restored;
  }
  return state;
}

async function prepareStage(state) {
  if (state.stage) return state.stage;
  if (state.backup) {
    return move(state.backup,slots.find(t => t !== state.backup.tag_name),stageTitle,stageTitle);
  }
  if (!state.live) seedEmptyRepository();
  try {
    await gitee('/releases','POST',{tag_name:slots[0],target_commitish:'master',name:stageTitle,
      prerelease:'true',body:stageTitle});
  } catch (error) {
    if (!(await inventory()).stage) throw error;
  }
  const {stage} = await inventory();
  check(stage,'Missing staging release');
  return stage;
}

export async function sync(send = uploadFile, wait = sleep) {
  if (process.env.GITHUB_EVENT_NAME === 'release') {
    console.log('Release event received. The master workflow will mirror the release.');
    return;
  }
  check(secret && process.env.GITHUB_TOKEN, 'Missing sync credentials');
  if (process.env.GITHUB_EVENT_NAME === 'workflow_run') await wait(30000);
  const preparing = process.env.GITEE_PREPARE_FILL === '1';
  const fillName = archives[platforms.indexOf(fillPlatform)];
  if (fillPlatform || preparing) {
    check(process.env.GITHUB_EVENT_NAME === 'workflow_dispatch' &&
      (preparing ? !fillPlatform : !!fillName), 'Invalid fill request');
  }
  // Matrix workers may only touch one archive on the slot reserved by the coordinator.
  const reservation = process.env.GITEE_FILL_TARGET;
  const state = fillName ? await inventory() : await recover();
  const src = await github();
  if (!src) { check(!fillName && !reservation, 'Source disappeared during fill'); return; }
  const {assets, body, fingerprint, files} = src;
  if (fillName || reservation) {
    check(state.stage && reservation === state.stage.id + '-' + state.stage.tag_name + '-' + fingerprint,
      'Staging slot or source changed before parallel upload');
  }
  const contents = new Map();
  async function download(name) {
    const bytes = await readFile(origin,name,assets.get(name));
    check(bytes,'GitHub digest mismatch ' + name);
    contents.set(name,bytes);
    return bytes;
  }
  const manifest = JSON.parse(await download(index));
  const version = manifest.runtimeVersion;
  const cliVersion = manifest.components?.openCli;
  for (const value of [version, cliVersion]) {
    check(typeof value === 'string' && /^\d+\.\d+\.\d+$/.test(value), 'Invalid release version');
  }
  platforms.forEach((platform,i) => {
    const item = manifest.platforms?.[platform], file = assets.get(archives[i]);
    check(item?.file === file.name && item.bytes === file.size && 'sha256:' + item.sha256 === file.digest,
      'Index mismatch ' + platform);
  });
  console.log('Checking Gitee release for',version);
  const live = state.live;
  const previous = live && await attachments(live);
  const managed = name => files.includes(name) || /^runtime-version-\d+\.\d+\.\d+\.txt$/.test(name);
  if (previous) check([...previous.keys()].every(managed),'Unmanaged global attachment');
  const receipt = (release,list) => sha(JSON.stringify(['public-sha256-v2',fingerprint,release.id,
    files.map(n => [n,id(list.get(n)?.id),list.get(n).size])]));
  const receiptPath = process.env.GITEE_RECEIPT_PATH;
  const complete = list => files.every(n => Number(list.get(n)?.size) === assets.get(n).size);
  const matchesBody = release => release.body?.trim().replaceAll('\r\n','\n') === body;
  const assertSource = async () => check((await github())?.fingerprint === fingerprint,'Source changed during sync');
  const save = (release,list) => {
    if (receiptPath) writeFileSync(receiptPath,receipt(release,list));
    console.log('Verified',files.length,'files for TuyaOpen CLI',cliVersion);
  };
  if (!fillName && live && complete(previous)) {
    const before = receipt(live,previous);
    if (receiptPath && process.env.GITHUB_EVENT_NAME !== 'workflow_dispatch' && matchesBody(live)) {
      try {
        if (readFileSync(receiptPath,'utf8') === before) return;
      } catch (err) { if (err.code !== 'ENOENT') throw err; }
    }
    // On cache loss, verify the live bytes before deciding to create a staging release.
    let same = true;
    for (const name of [index,...files.slice(0,-1)]) {
      if (!(await readFile(downloads(live),name,assets.get(name)))) { same = false; break; }
    }
    if (same) {
      await assertSource();
      check((await inventory()).live?.id === live.id && receipt(live,await attachments(live)) === before,
        'Live release changed');
      if (preparing) return;
      if (!matchesBody(live)) await move(live,'global',title,body);
      return save(live,previous);
    }
  }
  const pin = assets.get(index).digest.slice(7);
  for (const name of ['install.ps1','install.sh']) {
    const prefix = name === 'install.sh' ? 'PINNED_MANIFEST_SHA256=' : '$PINNED_MANIFEST_SHA256 = ';
    check((await download(name)).toString().split(/\r?\n/).includes(prefix + "'" + pin + "'"),'Wrong installer pin');
  }
  if (!preparing) {
    for (const name of fillName ? [fillName] : archives) await download(name);
  }
  await assertSource();
  let stage = reservation ? state.stage : await prepareStage(state);
  // Probe on the spare before long uploads. Fill workers never move a tag.
  if (!reservation) {
    stage = await move(stage,slots.find(t => t !== stage.tag_name),stageTitle,stageTitle);
    const probe = await inventory();
    check(probe.stage?.id === stage.id && probe.stage.tag_name === stage.tag_name &&
      probe.live?.id === live?.id, 'Staging tag change not confirmed');
  }
  const staged = await attachments(stage);
  check([...staged.keys()].every(managed),
    'Unmanaged staging attachment');
  if (preparing) {
    appendFileSync(process.env.GITHUB_OUTPUT, 'target=' + id(stage.id) + '-' + stage.tag_name + '-' + fingerprint + '\n');
    return;
  }
  const verified = new Map();
  async function put(name) {
    const old = staged.get(name);
    const expected = assets.get(name);
    if (old) {
      if (await readFile(downloads(stage),name,expected)) {
        verified.set(name,id(old.id));
        return;
      }
      await assertSource();
      const currentStage = (await inventory()).stage;
      check(currentStage?.id === stage.id && currentStage.tag_name === stage.tag_name &&
        (await attachments(stage)).get(name)?.id === old.id,
        'Staging attachment changed');
      await gitee(pathOf(stage) + '/attach_files/' + id(old.id),'DELETE');
    }
    console.log('Uploading to staging',name);
    for (const delay of [0,5000,15000]) {
      await wait(delay);
      try {
        await send(pathOf(stage) + '/attach_files',{name,bytes:contents.get(name)},delay === 15000);
        break;
      } catch (err) {
        if ((await attachments(stage)).has(name)) break;
        if (delay === 15000 || !/ (5\d\d|429|TimeoutError|ECONNRESET)$/.test(err.message)) throw err;
      }
    }
    for (const delay of [2000,8000,20000]) {
      await wait(delay);
      const row = (await attachments(stage)).get(name);
      if (row && await readFile(downloads(stage),name,expected)) {
        verified.set(name,id(row.id));
        return;
      }
    }
    throw new Error('Gitee download verification failed ' + name);
  }
  if (fillName) return put(fillName);
  // A retired release may carry an old version marker. Only delete it on the inactive slot.
  for (const [name,row] of staged) {
    if (files.includes(name)) continue;
    check((await inventory()).stage?.id === stage.id && (await attachments(stage)).get(name)?.id === row.id,
      'Stale marker changed');
    await gitee(pathOf(stage) + '/attach_files/' + id(row.id),'DELETE');
  }
  const results = await Promise.allSettled(archives.map(put));
  for (const result of results) if (result.status === 'rejected') throw result.reason;
  for (const name of files.slice(archives.length)) await put(name);

  const final = await attachments(stage);
  check(final.size === files.length && complete(final) && files.every(n => verified.get(n) === final.get(n).id),'Staged attachments changed');
  const current = await inventory();
  check(current.live?.id === live?.id && current.stage?.id === stage.id &&
    current.stage.tag_name === stage.tag_name,'Release changed during upload');
  if (live) {
    const now = await attachments(live);
    check(now.size === previous.size && [...previous].every(([name, row]) => now.get(name)?.id === row.id),
      'Live attachments changed during upload');
  }
  await assertSource();
  // The mirror job has 310 minutes. Leave time for verification and recovery.
  check(Date.now() - startedAt < 285 * 60000, 'Insufficient time for promotion; rerun to reuse staging');
  try {
    if (live) await move(live,slots.find(t => t !== stage.tag_name),backupTitle,live.body);
    await move(stage,'global',title,body);
  } catch (err) {
    if ((await recover()).live?.id !== stage.id) throw err;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15 * 60000);
  try {
    const active = (await inventory()).live;
    check(active?.id === stage.id && matchesBody(active),'Promotion not confirmed');
    check(receipt(active,await attachments(active)) === receipt(stage,final),'Published attachments changed');
    // A staged asset can be correct while the global URL still serves a stale or missing file.
    // Retry only mismatches and 404s; request() already bounds transport retries.
    await Promise.all(files.map(async name => {
      for (const delay of [0,3000,12000]) {
        await wait(delay, undefined, {signal:controller.signal});
        if (await publicMatches(downloads(active),name,assets.get(name),controller.signal)) return;
      }
      throw new Error('Public download mismatch ' + name);
    }));
    const confirmed = (await inventory()).live;
    check(confirmed?.id === active.id && matchesBody(confirmed) &&
      receipt(active,await attachments(active)) === receipt(stage,final),'Release changed during public verification');
  } catch (error) {
    controller.abort();
    const snapshot = await inventory();
    if (live && snapshot.live?.id === stage.id && snapshot.backup?.id === live.id) {
      try {
        await move(snapshot.live,stage.tag_name,stageTitle,stageTitle);
      } finally {
        await recover();
      }
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
  save(stage,final);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) sync().catch(error => { console.error(secret ? error.message.replaceAll(secret, '***') : 'Missing secret'); process.exitCode = 1; });
