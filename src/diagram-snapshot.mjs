// The snapshot of the diagrams the host keeps for `todo start`: read once, never waited for.
// docs/architecture/dfd-diagrams-compare.md "todo start". The shape is BellTeam's `diagrams.snapshot.v1`.

import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';

export const DIAGRAM_SNAPSHOT_ENV = 'LATTICE_DIAGRAM_SNAPSHOT';
const MAX_BYTES = 16 * 1024 * 1024;

const list = (value) => (Array.isArray(value) ? value : []);

/** `{snapshot}` or `{reason: missing|unreadable|too_large|schema_unknown}`. Lattice runs nothing to make the file. */
export async function readDiagramSnapshot(env) {
  const file = env[DIAGRAM_SNAPSHOT_ENV];
  let text;
  try {
    // A link, a pipe or a device is refused before it is opened; the flags cover a swap in between.
    if (!(await lstat(file)).isFile()) return { reason: 'unreadable' };
    const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const stat = await handle.stat();
      if (!stat.isFile()) return { reason: 'unreadable' };
      if (stat.size > MAX_BYTES) return { reason: 'too_large' };
      text = await handle.readFile('utf8');
    } finally {
      await handle.close();
    }
  } catch (error) {
    return { reason: error?.code === 'ENOENT' ? 'missing' : 'unreadable' };
  }
  let value;
  try { value = JSON.parse(text); } catch { return { reason: 'unreadable' }; }
  if (value?.schema !== 'diagrams.snapshot.v1' || typeof value.repository !== 'string'
    || !/^[0-9a-f]{40}$/u.test(value.commit) || !Array.isArray(value.modules)) return { reason: 'schema_unknown' };
  return { snapshot: { repository: value.repository, commit: value.commit, modules: value.modules.filter((m) => m?.id),
    sources: list(value.model?.modules), findings: list(value.findings), mermaid: value.mermaid ?? {} } };
}
