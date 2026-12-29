import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(fileURLToPath(new URL('..', import.meta.url)));

test('Markdown-only変更は製品所有の文書gateを必ず実行する', async () => {
  const packageJson = JSON.parse(await readFile(path.join(repoRoot, 'package.json'), 'utf8'));
  const caller = await readFile(path.join(repoRoot, '.github/workflows/ci.yml'), 'utf8');
  const verifier = await readFile(path.join(repoRoot, 'scripts/verify-docs.mjs'), 'utf8');
  const reusable = await readFile(
    path.join(repoRoot, '.github/workflows/product-full-ci.yml'),
    'utf8',
  );

  assert.equal(
    packageJson.scripts?.['check:docs'],
    'node scripts/verify-docs.mjs && node scripts/verify-packed-markdown.mjs && node --test test/documentation-ci-contract.test.mjs test/markdown-link-targets.test.mjs',
  );
  for (const dependency of ['unified', 'remark-parse', 'remark-gfm']) {
    assert.equal(typeof packageJson.dependencies?.[dependency], 'string');
  }
  assert.equal(typeof packageJson.devDependencies?.['micromark-util-decode-string'], 'string');
  assert.match(caller, /uses:\s+\.\/\.github\/workflows\/product-full-ci\.yml/u);
  assert.match(
    caller,
    /documentation-command:\s+npm ci --ignore-scripts --no-audit --no-fund && npm run check:docs/u,
  );
  assert.doesNotMatch(caller, /kitepon\/dotagents\/\.github\/workflows/u);
  assert.match(
    reusable,
    /if:\s+steps\.changes\.outputs\.product_change == 'false' && inputs\.documentation-command != ''/u,
  );
  assert.match(reusable, /run:\s+\$\{\{ inputs\.documentation-command \}\}/u);
  assert.match(verifier, /listProductDocumentation\(ROOT\)/u);
  assert.match(verifier, /product Markdown files including linked evidence/u);
  assert.match(verifier, /immutable raw\/artifact snapshots excluded/u);
  assert.doesNotMatch(verifier, /entry\.name === 'archive'|entry\.name === 'evidence'/u);
  const packedVerifier = await readFile(
    path.join(repoRoot, 'scripts/verify-packed-markdown.mjs'),
    'utf8',
  );
  assert.match(packedVerifier, /'pack', '--dry-run', '--ignore-scripts', '--json'/u);
  assert.match(packedVerifier, /packed Markdown closure/u);
  assert.match(packedVerifier, /missingPackedMarkdownTargets/u);
});

test('windows-nativeの全commandはPowerShell 7だけで実行する', async () => {
  const reusable = await readFile(
    path.join(repoRoot, '.github/workflows/product-full-ci.yml'),
    'utf8',
  );
  const windowsJob = reusable.match(/\n  windows:\n[\s\S]*?(?=\n  # |\n  macos:|$)/u)?.[0] ?? '';
  const windowsSteps = [...windowsJob.matchAll(
    /      - name: (?:repaired Windows Node|logical CPU parallelism|dependency install|product full test)[\s\S]*?(?=\n      - name:|$)/gu,
  )];

  assert.equal(windowsSteps.length, 4);
  assert.match(windowsSteps[0][0], /id:\s+windows_runtime/u);
  assert.match(windowsSteps[0][0], /ci-windows-node-runtime\.ps1/u);
  for (const step of windowsSteps.slice(1)) {
    assert.match(step[0], /\$env:PATH = '\$\{\{ steps\.windows_runtime\.outputs\.directory \}\};'/u);
  }
  for (const step of windowsSteps) assert.match(step[0], /shell:\s+pwsh/u);
  assert.doesNotMatch(reusable, /(?:bash|cmd|powershell)(?:\.exe)?[^\n]*\{0\}/iu);
});

test('工場CIは現役runnerの3環境を使い、公開も同じ修正版Nodeを選ぶ', async () => {
  const caller = await readFile(path.join(repoRoot, '.github/workflows/ci.yml'), 'utf8');
  const reusable = await readFile(
    path.join(repoRoot, '.github/workflows/product-full-ci.yml'),
    'utf8',
  );

  // 退役したlabelを要求すると、jobはrunner待ちのまま24時間で打ち切られる（2026-09 実被弾）。
  assert.match(caller, /options:\s+\[all, macos-native, linux-workstation, windows-native\]/u);
  assert.ok(reusable.includes(`'["macos-native","linux-workstation","windows-native"]'`));
  for (const source of [caller, reusable]) assert.doesNotMatch(source, /linux-native|wsl2/u);
  const publish = await readFile(path.join(repoRoot, '.github/workflows/publish.yml'), 'utf8');
  const runtime = publish.match(/node-version:\s*'([^']+)'/u)?.[1];
  assert.match(runtime, /^\d+\.\d+\.\d+$/u);
  const linuxRuntime = await readFile(path.join(repoRoot, 'scripts/ci-linux-node-runtime.sh'), 'utf8');
  assert.ok(linuxRuntime.includes(`/dist/v${runtime}/`));
});


test('CI cancels only superseded pull_request runs and never groups main runs', async () => {
  const caller = await readFile(path.join(repoRoot, '.github/workflows/ci.yml'), 'utf8');
  assert.ok(caller.includes("group: ${{ github.workflow }}-${{ github.event_name == 'pull_request' && github.ref || github.run_id }}"));
  assert.ok(caller.includes("cancel-in-progress: ${{ github.event_name == 'pull_request' }}"));
});

test('macOS CIは工場のNode（dotagentsのhost copy）を版とSHAで受け取り全commandへ渡す', async () => {
  const workflow = await readFile(path.join(repoRoot, '.github/workflows/product-full-ci.yml'), 'utf8');
  const publish = await readFile(path.join(repoRoot, '.github/workflows/publish.yml'), 'utf8');
  const version = publish.match(/node-version:\s*'([^']+)'/u)?.[1];
  assert.match(workflow, /id: macos_runtime/u);
  // 置き場の選択・世代の作成と退役は工場の契約（dotagents docs/feature-map/mac-node-runtime.md）が持つ。
  assert.match(workflow, new RegExp(`run: /usr/local/libexec/dotagents/factory-node-runtime\\.sh ${version.replaceAll('.', '\\.')} [0-9a-f]{64}\n`, 'u'));
  assert.equal((workflow.match(/steps\.macos_runtime\.outputs\.directory/gu) ?? []).length, 3);
  assert.doesNotMatch(workflow, /ci-macos-node-runtime|FACTORY_NODE_BASE/u);
});

test('CI intake gate verifies .testgate-mac.json before Linux/Mac and gates macos after linux', async () => {
  const caller = await readFile(path.join(repoRoot, '.github/workflows/ci.yml'), 'utf8');
  const reusable = await readFile(path.join(repoRoot, '.github/workflows/product-full-ci.yml'), 'utf8');
  assert.match(caller, /check-mac-scope --workflows-only/u);
  assert.match(reusable, /check-mac-scope --gha-annotations/u);
  assert.match(reusable, /\n  macos:\n\s+needs:\s*\[classify,\s*linux\]/u);
  assert.match(reusable, /\n  gate:\n\s+needs:\s*\[classify,\s*linux,\s*windows,\s*macos\]/u);
});
