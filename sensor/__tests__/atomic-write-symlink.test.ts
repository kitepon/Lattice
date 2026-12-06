/** SEC-165: atomicWriteFileSync never writes through a symlink planted at its predictable temp name. */
import { describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { atomicWriteFileSync } from '../src/installer/targets/shared';

describe('atomicWriteFileSync (SEC-165)', () => {
  it.runIf(process.platform !== 'win32')('leaves the symlink target alone and still writes the file', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atomic-sym-'));
    try {
      const victim = path.join(dir, 'victim.txt');
      const dest = path.join(dir, 'config.json');
      fs.writeFileSync(victim, 'untouched');
      fs.symlinkSync(victim, `${dest}.tmp.${process.pid}`);
      atomicWriteFileSync(dest, '{"ok":true}\n');
      expect(fs.readFileSync(victim, 'utf8')).toBe('untouched');
      expect(fs.readFileSync(dest, 'utf8')).toBe('{"ok":true}\n');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
