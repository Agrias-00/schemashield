#!/usr/bin/env node
// Every package that ships in the bundle (non-dev in package-lock.json) must carry a license on the
// kit allow list. Build-only packages are listed but do not fail: they never reach the output.
// license-allow.json travels with a copied starter; `kits.mjs check` keeps it equal to kits.json.
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';

// Evaluates an SPDX expression with AND binding tighter than OR and parentheses respected.
// A malformed expression, an unknown id or a WITH exception is not allowed.
export function allowed(expression, allow) {
  if (typeof expression !== 'string') return false;
  const tokens = expression.match(/\(|\)|[^\s()]+/g) ?? [];
  let at = 0;
  const atom = () => {
    const token = tokens[at++];
    if (token === '(') {
      const value = or();
      if (tokens[at++] !== ')') throw Error('unbalanced');
      return value;
    }
    if (!token || [')', 'AND', 'OR', 'WITH'].includes(token)) throw Error('unexpected token');
    return allow.has(token);
  };
  const and = () => {
    let value = atom();
    while (tokens[at] === 'AND') { at++; value = atom() && value; }
    return value;
  };
  const or = () => {
    let value = and();
    while (tokens[at] === 'OR') { at++; value = and() || value; }
    return value;
  };
  try {
    const value = or();
    return at === tokens.length && value;
  } catch {
    return false;
  }
}

// `allowList` overrides the copy in the app, so an edited copy cannot widen the gate.
export function audit(dir, allowList = JSON.parse(readFileSync(resolve(dir, 'license-allow.json'), 'utf8')).allow) {
  const allow = new Set(allowList);
  const lock = JSON.parse(readFileSync(resolve(dir, 'package-lock.json'), 'utf8'));
  const rows = Object.entries(lock.packages).filter(([path]) => path.startsWith('node_modules/'))
    .map(([path, meta]) => ({name: path.slice(path.lastIndexOf('node_modules/') + 13), license: meta.license ?? 'UNKNOWN', dev: Boolean(meta.dev)}));
  return {
    total: rows.length,
    runtimeTotal: rows.filter(row => !row.dev).length,
    runtime: rows.filter(row => !row.dev && !allowed(row.license, allow)),
    build: rows.filter(row => row.dev && !allowed(row.license, allow)),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const result = audit(fileURLToPath(new URL('.', import.meta.url)));
  for (const row of result.build) console.log(`build-only ${row.name}: ${row.license}`);
  for (const row of result.runtime) console.error(`runtime ${row.name}: ${row.license}`);
  console.log(`${result.total} packages, ${result.runtimeTotal} runtime; ${result.runtime.length} runtime outside the allow list`);
  process.exit(result.runtime.length ? 1 : 0);
}
