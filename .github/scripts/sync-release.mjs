import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const source = 'tuya/tuyaopen-ide';
const target = 'tuya-open/tuyaopen-ide';
const gh = 'https://api.github.com/repos/' + source;
const api = 'https://gitee.com/api/v5/repos/' + target;
const origin = 'https://github.com/' + source + '/releases/download/global/';
const mirror = 'https://gitee.com/' + target + '/releases/download/global/';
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
const marker = /^runtime-version-(\d+\.\d+\.\d+)\.txt$/;
const sentence = 'Use TuyaOpen CLI to build and manage TuyaOpen projects on Windows, Linux, and macOS.';
export function obsoleteMarkers(attachments, files) {
  return [...attachments.values()].filter(a => marker.test(a.name) && !files.includes(a.name));
}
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
    if (options.method && options.method !== 'GET') break;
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
    const child = spawn('curl', ['-q', '--silent', '--show-error', '--output', 'response.json',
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
    // A matching filename alone cannot establish ownership for rollback.
    try {
      const row = JSON.parse(readFileSync(join(dir,'response.json'),'utf8'));
      if (row.name === name) return id(row.id);
    } catch { /* An unconfirmed upload can be verified but must never be deleted. */ }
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
  const body = release.body.replaceAll(origin, mirror).trim();
  const legacy = /^## TuyaOpen CLI v(\d+\.\d+\.\d+)\s*$/m.exec(body)?.[1];
  const markers = [...assets.keys()].filter(name => marker.test(name));
  check(legacy ? markers.length === 0 : body === sentence && markers.length === 1, 'Incomplete version switch');
  const version = legacy ?? marker.exec(markers[0])[1];
  const files = [...archives, 'install.ps1', 'install.sh', ...markers, index];
  for (const name of files) {
    const a = assets.get(name);
    if (marker.test(name)) {
      check(a?.state === 'uploaded' && a.size === 0 && a.digest === 'sha256:' + sha(''), 'Invalid version marker');
      continue;
    }
    check(a?.state === 'uploaded' && /^sha256:[a-f0-9]{64}$/.test(a.digest) &&
      a.size > 0 && a.size <= (archives.includes(name) ? 256 : 16) * 1024 * 1024,
    'Incomplete GitHub asset ' + name);
  }
  const digests = files.map(n => legacy ? assets.get(n).digest : [n, assets.get(n).digest]);
  const fingerprint = sha(JSON.stringify([release.id, body, digests]));
  return { assets, body, version, fingerprint, files, legacy };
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

export async function sync(send = uploadFile, wait = sleep) {
  // The fixed global tag still runs its original 35-minute job. Let its completion
  // trigger the long-running workflow on master, even for a freshly edited release.
  if (process.env.GITHUB_EVENT_NAME === 'release') {
    console.log('Release event received. Sync published global assets from master will verify and mirror the files.');
    return;
  }
  check(secret && process.env.GITHUB_TOKEN, 'Missing sync credentials');
  if (process.env.GITHUB_EVENT_NAME === 'workflow_run') await sleep(30000);
  const src = await github();
  if (!src) {
    check(Array.isArray(await gitee('/releases?per_page=1')), 'Gitee access failed');
    console.log('Gitee reachable. No published global release'); return;
  }
  const {assets, version, body, fingerprint, files, legacy} = src;
  console.log('Checking Gitee release for', version);
  const releases = await gitee('/releases?per_page=100');
  check(Array.isArray(releases) && releases.length < 100, 'Unexpected Gitee release list');
  const matches = releases.filter(r => r.tag_name === 'global');
  check(matches.length <= 1 && (!matches[0] || matches[0].name === 'TuyaOpen CLI'), 'Unmanaged Gitee release');
  let release = matches[0];
  const attachments = async () => {
    if (!release) return new Map();
    const rows = await gitee('/releases/' + id(release.id) + '/attach_files?per_page=100');
    const byName = new Map(rows.map(a => [a.name, a]));
    check(byName.size === rows.length && rows.length < 100, 'Unexpected Gitee attachments');
    return byName;
  };
  const receipt = list => sha(JSON.stringify([fingerprint, files.map(n => [list.get(n)?.id, list.get(n)?.size])]));
  const receiptPath = process.env.GITEE_RECEIPT_PATH;
  let cachedReceipt;
  if (!legacy && receiptPath) {
    try { cachedReceipt = readFileSync(receiptPath, 'utf8'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  const description = list => !legacy ? body : body + '\n\n<!-- mirror-sha256 ' + receipt(list) + ' -->';
  const previous = await attachments();
  console.log('Existing attachments:', previous.size);
  const fillName = archives[platforms.indexOf(fillPlatform)];
  if (fillPlatform) {
    check(fillName && process.env.GITHUB_EVENT_NAME === 'workflow_dispatch', 'Invalid archive repair request');
    if (!release || previous.has(fillName)) {
      console.log('No missing attachment to repair for', fillPlatform);
      return;
    }
  }
  if (process.env.GITHUB_EVENT_NAME !== 'workflow_dispatch' && release &&
      !obsoleteMarkers(previous, files).length && files.every(n => previous.has(n)) &&
      release.body.trim().replaceAll('\r\n','\n') === description(previous)) {
    // The current release body carries no hidden metadata. A cache miss
    // falls through to full byte verification, never to a size-only match.
    if (legacy || cachedReceipt === receipt(previous)) {
      console.log('Already synchronized', version);
      return;
    }
  }

  // Check all source bytes before changing any destination files.
  const contents = new Map();
  for (const name of [index, ...files.slice(0,-1)]) {
    if (fillPlatform && archives.includes(name) && name !== fillName) continue;
    const bytes = await readFile(origin, name, assets.get(name));
    check(bytes, 'GitHub digest mismatch ' + name);
    contents.set(name, bytes);
    if (name === index) {
      const manifest = JSON.parse(bytes);
      check(manifest.runtimeVersion === version && manifest.components.openCli === version, 'Mixed release versions');
      platforms.forEach((platform, i) => {
        const item = manifest.platforms[platform], file = assets.get(archives[i]);
        check(item.file === file.name && item.bytes === file.size && 'sha256:' + item.sha256 === file.digest,
          'Index mismatch ' + platform);
      });
    }
  }
  const pin = assets.get(index).digest.slice(7);
  check(contents.get('install.ps1').toString().split(/\r?\n/).includes("$PINNED_MANIFEST_SHA256 = '" + pin + "'"), 'Wrong PowerShell installer pin');
  check(contents.get('install.sh').toString().split(/\r?\n/).includes("PINNED_MANIFEST_SHA256='" + pin + "'"), 'Wrong shell installer pin');
  check((await github())?.fingerprint === fingerprint, 'Source changed during download');
  const fields = { tag_name:'global', name:'TuyaOpen CLI', prerelease:'false' };
  if (!release) {
    seedEmptyRepository();
    for (const delay of [0, 15000]) {
      await wait(delay);
      try {
        release = await gitee('/releases', 'POST', {...fields, target_commitish:'master', body});
      } catch (err) {
        console.log(err.message);
        release = (await gitee('/releases?per_page=100')).find(r => r.tag_name === 'global');
        if (!release && !/ (5\d\d|429|TimeoutError|ECONNRESET)$/.test(err.message)) throw err;
      }
      if (release) break;
    }
    check(release?.name === fields.name && release.tag_name === fields.tag_name, 'Could not create the global release');
  }
  const path = '/releases/' + id(release.id);
  const uploaded = new Map();
  async function upload(name, bytes, track = false) {
    const expected = { size:bytes.length, digest:'sha256:' + sha(bytes) };
    console.log('Uploading', name);
    for (const delay of [0, 5000, 15000]) {
      await wait(delay);
      try {
        const created = await send(path + '/attach_files', {name, bytes}, delay === 15000);
        if (track) uploaded.set(name, created);
        break;
      } catch (err) {
        console.log(err.message);
        if ((await attachments()).has(name)) {
          if (track) uploaded.set(name, undefined);
          break;
        }
        if (delay === 15000 || !/ (5\d\d|429|TimeoutError|ECONNRESET)$/.test(err.message)) throw err;
      }
    }
    for (const delay of [2000,8000,20000]) {
      await wait(delay);
      if (await readFile(mirror, name, expected)) {
        console.log('Verified', name);
        return;
      }
    }
    throw new Error('Gitee download verification failed ' + name);
  }

  // A repair worker is append-only. Only the final job may replace files or update metadata.
  if (fillPlatform) {
    if (!(await attachments()).has(fillName)) await upload(fillName, contents.get(fillName));
    return;
  }

  // Gitee does not support an atomic swap. Keep originals until the whole batch verifies.
  let verifiedReceipt;
  const rollback = new Map();
  async function replace(name) {
    const old = previous.get(name);
    if (old) {
      const res = await request(mirror + name);
      const bytes = Buffer.from(await res.arrayBuffer());
      check((bytes.length || marker.test(name)) && bytes.length === Number(old.size), 'Could not preserve ' + name);
      if ('sha256:' + sha(bytes) === assets.get(name).digest) return;
      rollback.set(name, bytes);
      await gitee(path + '/attach_files/' + id(old.id), 'DELETE');
    }
    await upload(name, contents.get(name), true);
  }
  try {
    const result = await Promise.allSettled(archives.map(replace));
    const failure = result.find(r => r.status === 'rejected');
    if (failure) throw failure.reason;
    for (const name of files.slice(archives.length)) await replace(name);
    const final = await attachments();
    check(files.every(n => final.has(n)), 'Incomplete Gitee release');
    check((await github())?.fingerprint === fingerprint, 'Source changed during sync');
    verifiedReceipt = receipt(final);
    const updated = await gitee(path, 'PATCH', {...fields, body:description(final)});
    check(updated.tag_name === 'global' && updated.body.trim().replaceAll('\r\n','\n') === description(final), 'Gitee metadata mismatch');
  } catch (error) {
    const failed = [];
    // Include additions even if their public read-back failed. Recover in reverse order.
    const changed = new Set([...rollback.keys(), ...uploaded.keys()]);
    for (const name of [...changed].reverse()) {
      try {
        const now = (await attachments()).get(name);
        const bytes = rollback.get(name);
        if (bytes && now?.id === previous.get(name).id) continue;
        if (now && now.id !== id(uploaded.get(name))) {
          failed.push(name);
          continue;
        }
        if (now) await gitee(path + '/attach_files/' + id(now.id), 'DELETE');
        if (bytes) await upload(name, bytes);
      } catch { failed.push(name); }
    }
    if (failed.length) console.error('Recovery incomplete, rerun sync for', failed.join(', '));
    throw error;
  }
  // Prune only after a successful switch. An interrupted cleanup is safe to retry.
  const obsolete = obsoleteMarkers(previous, files);
  if (obsolete.length) {
    check((await github())?.fingerprint === fingerprint, 'Source changed before marker cleanup');
    const live = await attachments();
    for (const old of obsolete) {
      check(live.get(old.name)?.id === old.id, 'Version marker changed during sync');
      await gitee(path + '/attach_files/' + id(old.id), 'DELETE');
    }
    const current = await attachments();
    check(files.every(n => current.has(n)) && !obsoleteMarkers(current, files).length, 'Marker cleanup incomplete');
  }
  if (receiptPath && !legacy) {
    const current = await attachments();
    check(verifiedReceipt === receipt(current), 'Attachments changed before receipt');
    writeFileSync(receiptPath, verifiedReceipt);
  }
  console.log('Verified', files.length, 'files for TuyaOpen CLI', version);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) sync().catch(error => { console.error(secret ? error.message.replaceAll(secret, '***') : 'Missing secret'); process.exitCode = 1; });
