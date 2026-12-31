import { beforeAll, describe, expect, it } from 'vitest';
import { extractFromSource } from '../src/extraction';
import { initGrammars, loadGrammarsForLanguages } from '../src/extraction/grammars';

describe('export ... from is an import', () => {
  beforeAll(async () => {
    await initGrammars();
    await loadGrammarsForLanguages(['javascript']);
  });

  it('records an import node and a module reference for both re-export forms', () => {
    const result = extractFromSource('m.mjs', "export * from './a.mjs';\nexport { x as y } from './b.mjs';\n");
    expect(result.nodes.filter((n) => n.kind === 'import').map((n) => n.name)).toEqual(['./a.mjs', './b.mjs']);
    const refs = result.unresolvedReferences.map((r) => r.referenceName);
    expect(refs).toContain('./a.mjs');
    expect(refs).toContain('./b.mjs');
  });
});
