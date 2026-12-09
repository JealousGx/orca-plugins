import {execFileSync} from 'node:child_process';
import {realpathSync} from 'node:fs';
import {resolve} from 'node:path';

function originIdentity(origin) {
  if (!origin) return undefined;
  // Git's SCP syntax and URL syntax can refer to the same hosted repository.
  const scp = !origin.includes('://') && /^(?:[^@/]+@)?([^:/]+):([^/].*)$/.exec(origin);
  let url;
  try { url = new URL(scp ? `ssh://${scp[1]}/${scp[2]}` : origin); }
  catch { return undefined; }
  if (!['git:', 'ssh:', 'https:', 'http:'].includes(url.protocol) || !url.hostname) return undefined;
  const hostname = url.hostname.toLowerCase();
  const port = url.protocol === 'ssh:' && url.port === '22' ? '' : url.port;
  const path = url.pathname.replace(/\/+$/, '').replace(/\.git$/, '');
  if (!path) return undefined;
  return hostname + (port ? ':' + port : '') + (hostname === 'github.com' ? path.toLowerCase() : path);
}

function gitAt(path, ...args) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
  return execFileSync('git', ['-C', path, ...args], {
    encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'], timeout: 5000,
  }).trimEnd();
}

export function repositoryAt(path) {
  const git = (...args) => gitAt(path, ...args);
  let commonDir;
  try { commonDir = realpathSync(resolve(path, git('rev-parse', '--git-common-dir'))); }
  catch { throw Error(`Expected a local Git checkout for --repo: ${path}`); }
  let origin;
  try { origin = originIdentity(git('config', '--get', 'remote.origin.url')); }
  catch (e) { if (e.status !== 1) throw e; }
  return {commonDir, ...(origin ? {origin} : {})};
}

// The branch checked out at a path, or undefined when HEAD is detached. Throws when the path is not a Git checkout.
export function branchAt(path) {
  try { return gitAt(path, 'symbolic-ref', '--quiet', '--short', 'HEAD') || undefined; }
  catch (e) { if (e.status === 1) return undefined; throw e; }
}

// Picks record the repository they were made for. Linked worktrees share a common directory; clones share a hosted origin.
export function sameRepository(a, b) {
  return a.commonDir === b.commonDir || (!!a.origin && a.origin === b.origin);
}
