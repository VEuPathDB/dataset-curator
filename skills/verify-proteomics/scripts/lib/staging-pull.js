import { rmSync, existsSync, readdirSync, rmdirSync, lstatSync } from 'node:fs';
import { join, normalize } from 'node:path';
import { sha256File } from './file-hash.js';

/** Removes everything under dir but the kept relative paths, and directories left empty. */
function pruneTo(dir, kept, rel = '') {
  for (const entry of readdirSync(join(dir, rel), { withFileTypes: true })) {
    const at = join(rel, entry.name);
    if (kept.has(at)) continue;
    if (!entry.isDirectory()) { rmSync(join(dir, at)); continue; }
    pruneTo(dir, kept, at);
    if (!readdirSync(join(dir, at)).length) rmdirSync(join(dir, at));
  }
}

/** Pulls the listed files into dest, incrementally, leaves only them there, and checks each; returns the staging summary for the record. */
export function pullStaging({ remote, staging, proposalId, path, listed, dest }) {
  const files = listed.map((s) => s.path);
  remote.pull(path, dest, { files });
  pruneTo(dest, new Set(files.map((f) => normalize(f).replace(/\/+$/, ''))));
  for (const { path: rel, sha256 } of listed) {
    const local = join(dest, rel);
    if (!existsSync(local)) throw new Error(`dataStaging/${proposalId} lacks ${rel} on ${staging.host}`);
    if (lstatSync(local).isDirectory()) throw new Error(`dataStaging/${proposalId}: staging lists ${rel}, which is a directory; list its files`);
    if (sha256) {
      const got = sha256File(local);
      if (got !== sha256) throw new Error(`${rel} has sha256 ${got}, not ${sha256}`);
    }
  }
  return { host: staging.host, path, files };
}
