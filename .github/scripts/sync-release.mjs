import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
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
const sha = data => createHash('sha256').update(data).digest('hex');
const index = 'runtime-index.json';
const platforms = ['win32-x64', 'linux-x64', 'darwin-x64', 'darwin-arm64'];
const archives = platforms.map(p => 'tuya-emb-runtime-' + p + (p === 'win32-x64' ? '.zip' : '.tar.gz'));
const files = [...archives, 'install.ps1', 'install.sh', index];
const check = (ok, reason) => { if (!ok) throw new Error(reason); };
const id = value => { check(Number.isSafeInteger(value) && value > 0, 'Invalid ID'); return value; };

async function request(url, options = {}) {
  let status;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(300000), ...options });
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

async function gitee(path, method = 'GET', fields = {}, file) {
  const url = new URL(api + path);
  const options = { method, redirect: 'error' };
  if (method === 'GET' || method === 'DELETE') {
    url.searchParams.set('access_token', secret);
  } else {
    const body = file ? new FormData() : new URLSearchParams();
    body.set('access_token', secret);
    for (const [k,v] of Object.entries(fields)) body.set(k, v);
    if (file) body.set('file', new Blob([file.bytes]), file.name);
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
  check(!release.draft && !release.prerelease && release.tag_name === 'global', 'Expected published global');
  const assets = new Map(release.assets.map(a => [a.name, a]));
  for (const name of files) {
    const a = assets.get(name);
    check(a?.state === 'uploaded' && /^sha256:[a-f0-9]{64}$/.test(a.digest) &&
      a.size > 0 && a.size <= (archives.includes(name) ? 256 : 16) * 1024 * 1024,
    'Incomplete GitHub asset ' + name);
  }
  const body = release.body.replaceAll(origin, mirror).trim();
  const version = /^## TuyaOpen CLI v(\d+\.\d+\.\d+)\s*$/m.exec(body)?.[1];
  check(version && release.name === 'TuyaOpen CLI', 'Unexpected release title or version');
  const fingerprint = sha(JSON.stringify([release.id, body, files.map(n => assets.get(n).digest)]));
  return { assets, body, version, fingerprint };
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

async function sync() {
  check(secret && process.env.GITHUB_TOKEN, 'Missing sync credentials');
  const src = await github();
  if (!src) {
    check(Array.isArray(await gitee('/releases?per_page=1')), 'Gitee access failed');
    console.log('Gitee reachable. No published global release'); return;
  }
  const {assets, version, body, fingerprint} = src;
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
  const description = list => body + '\n\n<!-- mirror-sha256 ' + receipt(list) + ' -->';
  const previous = await attachments();
  if (process.env.GITHUB_EVENT_NAME !== 'workflow_dispatch' && release &&
      files.every(n => previous.has(n)) && release.body.trim().replaceAll('\r\n','\n') === description(previous)) {
    console.log('Already synchronized', version); return;
  }

  // Check all source bytes before changing any destination files.
  const contents = new Map();
  for (const name of [index, ...files.slice(0,-1)]) {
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
  check((await github())?.fingerprint === fingerprint, 'Source changed during download');
  const fields = { tag_name:'global', name:'TuyaOpen CLI', prerelease:'false' };
  if (!release) {
    seedEmptyRepository();
    for (const delay of [0, 5000, 15000]) {
      await sleep(delay);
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
  for (const name of files) {
    const current = previous.get(name);
    const expected = assets.get(name);
    if (current && await readFile(mirror, name, expected)) continue;
    if (current) await gitee(path + '/attach_files/' + id(current.id), 'DELETE');
    console.log('Uploading', name);
    for (const delay of [0, 5000, 15000]) {
      await sleep(delay);
      try {
        await gitee(path + '/attach_files', 'POST', {}, {name,bytes:contents.get(name)});
        break;
      } catch (err) {
        console.log(err.message);
        if ((await attachments()).has(name)) break;
        if (delay === 15000 || !/ (5\d\d|429|TimeoutError|ECONNRESET)$/.test(err.message)) throw err;
      }
    }
    let verified = false;
    for (const delay of [2000, 8000, 20000]) {
      await sleep(delay);
      if (await readFile(mirror, name, expected)) { verified = true; break; }
    }
    check(verified, 'Gitee download verification failed ' + name);
  }
  const final = await attachments();
  check(files.every(n => final.has(n)), 'Incomplete Gitee release');
  check((await github())?.fingerprint === fingerprint, 'Source changed during sync');
  const updated = await gitee(path, 'PATCH', {...fields, body:description(final)});
  check(updated.tag_name === 'global' && updated.body.trim().replaceAll('\r\n','\n') === description(final), 'Gitee metadata mismatch');
  console.log('Verified all seven files for TuyaOpen CLI', version);
}

sync().catch(error => { console.error(secret ? error.message.replaceAll(secret, '***') : 'Missing secret'); process.exitCode = 1; });
