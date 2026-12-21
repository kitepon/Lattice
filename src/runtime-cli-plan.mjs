// run request schema/synthesis, adapter register/list, plan compile/verify subcommands (split from runtime-cli.mjs, Issue #350)
import { readFile } from 'node:fs/promises';
import { registerRuntimeAdapter, AdapterRegistryError, listRuntimeAdapters } from './runtime-adapter-registry.mjs';
import path from 'node:path';
import { isGitSha, explainTodoWitnessSet, synthesizeWitnessRunRequest } from './todo-independence-contracts.mjs';
import { explainRunRequest, validateRuntimePlan, validateRuntimeBoundaryManifest, RUN_REQUEST_SCHEMA } from './runtime-contracts.mjs';
import { collectSensorEvidence } from './sensor-adapter.mjs';
import { evidenceFromCollectedOutcomes, compileRuntimePlanV1 } from './runtime-front-end.mjs';
import { digestArtifact } from './artifact-contracts.mjs';
import { verifySchedulabilityPlanV2 } from './schedulability-verifier-v2.mjs';
import { COMPILE_RESULT_SCHEMA, CliContractError, VERIFY_RESULT_SCHEMA, readBoundedJson, resolveRepoBinding, resolveRepoRoot } from './runtime-cli-common.mjs';

/**
 * 同梱の最新run request JSON Schema（`RUN_REQUEST_SCHEMA`）をstdoutへ出す（ADR 0123）。
 * hostがrequestを推測で組まずに済むよう、契約を配布物から直接取れるようにする。
 */
export async function runRequestSchema({ stdout }) {
  const schemaUrl = new URL(`../docs/schemas/${RUN_REQUEST_SCHEMA}.schema.json`, import.meta.url);
  const schema = JSON.parse(await readFile(schemaUrl, 'utf8'));
  if (schema?.title !== RUN_REQUEST_SCHEMA) {
    throw new CliContractError('CONTRACT_VIOLATION', '同梱run_request schemaが不正');
  }
  stdout.write(`${JSON.stringify(schema)}\n`);
  return 0;
}

/** 公開登録入力を推測させないため、配布物に同梱したJSON Schemaをそのまま返す（ADR 0125）。 */
export async function runAdapterRegisterSchema({ stdout }) {
  const schemaUrl = new URL(
    '../docs/schemas/lattice.runtime_adapter_registration_input.v2.schema.json',
    import.meta.url,
  );
  const schema = JSON.parse(await readFile(schemaUrl, 'utf8'));
  if (schema?.title !== 'lattice.runtime_adapter_registration_input.v2') {
    throw new CliContractError('CONTRACT_VIOLATION', '同梱adapter registration input schemaが不正');
  }
  stdout.write(`${JSON.stringify(schema)}\n`);
  return 0;
}

export async function runAdapterRegister({ cwd, inputPath, stdout }) {
  try {
    const repoRoot = await resolveRepoRoot(cwd);
    const input = await readBoundedJson(inputPath, 'adapter registration input');
    const result = await registerRuntimeAdapter({ repoRoot, input });
    stdout.write(`${JSON.stringify(result)}\n`);
    return 0;
  } catch (error) {
    if (error instanceof AdapterRegistryError) throw error;
    if (error instanceof CliContractError) {
      if (error.detail !== undefined) throw error;
      throw new CliContractError(error.code, error.message, {
        path: inputPath,
        reason: error.code.toLowerCase(),
      });
    }
    throw new CliContractError('ADAPTER_REGISTRY_WRITE_FAILED', 'adapter registryを書けない', {
      path: '.lattice/runtime/adapter-registry/registry.json',
      reason: typeof error?.code === 'string' ? error.code : 'unexpected_write_failure',
    });
  }
}

/**
 * witness setから`run start`へ渡せるrun requestを組み立てて返す（read-only）。
 *
 * **推測しない面である。** base shaもrequest idもCLIが決めず、呼び手が渡す——どのbaseへ
 * 対する計画なのかは装置が知らないし、HEADを黙って採ると「撮ったつもりのbaseと違う木」で
 * runが始まる。witness setの検査は`explainTodoWitnessSet`が単一の正本なので、ここでは
 * 判定を持たず理由とpathをそのまま返す。
 *
 * request idの旗が`--id`なのは、`--request-id`が末尾2引数のときrun mutationの
 * idempotency keyとして先に横取りされるためである（同じ綴りで別の意味を持たせない）。
 */
export async function runRequestSynthesize({ cwd, witnessPath, baseSha, requestId, stdout }) {
  if (!isGitSha(baseSha)) {
    throw new CliContractError('INVALID_BASE_SHA', '--base-shaが40桁のgit shaでない', {
      base_sha: baseSha,
    });
  }
  if (!/^[0-9A-Za-z](?:[0-9A-Za-z._-]{0,127})$/u.test(requestId)) {
    throw new CliContractError('INVALID_REQUEST_ID', '--idは128文字以下の識別子でなければならない', {
      request_id: requestId,
    });
  }
  const witnessSet = await readBoundedJson(path.resolve(cwd, witnessPath), 'witness set');
  const verdict = explainTodoWitnessSet(witnessSet);
  if (!verdict.valid) {
    throw new CliContractError('WITNESS_SET_INVALID', 'witness setが契約を満たさない', {
      path: witnessPath, reason: verdict.reason, pointer: verdict.path ?? null,
    });
  }
  const request = synthesizeWitnessRunRequest(witnessSet, { baseSha, requestId });
  const explained = explainRunRequest(request);
  if (!explained.valid) {
    // 生成物が自分の契約を満たさないなら、それは装置の不具合である。黙って出さない
    throw new CliContractError('CONTRACT_VIOLATION', '生成したrun requestがrun_request契約を満たさない', {
      reason: explained.reason, pointer: explained.path ?? null,
    });
  }
  stdout.write(`${JSON.stringify(request)}\n`);
  return 0;
}

export async function runAdapterList({ cwd, stdout }) {
  try {
    const repoRoot = await resolveRepoRoot(cwd);
    const result = await listRuntimeAdapters({ repoRoot });
    stdout.write(`${JSON.stringify(result)}\n`);
    return 0;
  } catch (error) {
    if (error instanceof AdapterRegistryError || error instanceof CliContractError) throw error;
    throw new CliContractError('ADAPTER_REGISTRY_READ_FAILED', 'adapter registryを読めない', {
      path: '.lattice/runtime/adapter-registry/registry.json',
      reason: typeof error?.code === 'string' ? error.code : 'unexpected_read_failure',
    });
  }
}

export async function loadRequest(requestPath) {
  const request = await readBoundedJson(requestPath, 'run request');
  const verdict = explainRunRequest(request);
  if (!verdict.valid) {
    // 拒否理由と違反箇所を返す（ADR 0123）。TODO面と同じdiagnosabilityへ揃え、
    // hostがschemaを推測せずにrequestを直せるようにする。
    throw new CliContractError(
      'INVALID_RUN_REQUEST',
      'run_request.v1 contractを満たさない',
      { reason: verdict.reason, path: verdict.path },
    );
  }
  return request;
}

export async function compileFromRepo({ request, cwd, planRef, planEpoch, predecessorRefs }) {
  const collected = await collectSensorEvidence({
    cwd,
    querySet: request.sensor_query_set,
  });
  // 観測中にHEADが動いた場合、観測とbase束縛が別snapshotになるためreject
  // （TOCTOU窓の閉鎖。base再確認は観測の後に行う）。
  await resolveRepoBinding(cwd, request);
  const sensorEvidence = evidenceFromCollectedOutcomes({
    querySet: request.sensor_query_set,
    collected,
  });
  return compileRuntimePlanV1({
    request,
    sensorEvidence,
    planRef,
    planEpoch,
    predecessorRefs,
  });
}

export async function planCompile({ requestPath, cwd, stdout }) {
  const request = await loadRequest(requestPath);
  await resolveRepoBinding(cwd, request);
  const result = await compileFromRepo({
    request,
    cwd,
    planRef: `plan-${request.request_id}-e1`,
    planEpoch: 1,
    predecessorRefs: [],
  });
  if (result.outcome !== 'dispatchable') {
    throw new CliContractError(result.code, 'dispatchable planを発行できない', result.detail);
  }
  const artifact = {
    schema: COMPILE_RESULT_SCHEMA,
    request_digest: request.request_digest,
    plan: result.plan,
    manifests: result.manifests,
    schedule: result.schedule,
    graph_digest: result.graph_digest,
  };
  artifact.result_digest = digestArtifact(artifact);
  stdout.write(`${JSON.stringify(artifact)}\n`);
  return 0;
}

export async function planVerify({ requestPath, planPath, cwd, stdout }) {
  const request = await loadRequest(requestPath);
  const artifact = await readBoundedJson(planPath, 'plan artifact');
  if (artifact === null
    || typeof artifact !== 'object'
    || Array.isArray(artifact)
    || artifact.schema !== COMPILE_RESULT_SCHEMA) {
    throw new CliContractError('INVALID_PLAN_ARTIFACT', `schemaが${COMPILE_RESULT_SCHEMA}ではない`);
  }
  const { result_digest: claimedDigest, ...body } = artifact;
  if (claimedDigest !== digestArtifact(body)) {
    throw new CliContractError('INVALID_PLAN_ARTIFACT', 'result_digestが再計算と一致しない');
  }
  if (artifact.request_digest !== request.request_digest) {
    throw new CliContractError('STALE_PLAN', 'plan artifactが別のrequestに属する');
  }
  await resolveRepoBinding(cwd, request);
  const plan = artifact.plan;
  // 保存plan本体をschema・自己digestごと検証する。digest field文字列との比較だけに
  // 依存すると、bodyを改竄しdigestを残した再封印planが通る（review P0採用）。
  if (!validateRuntimePlan(plan)) {
    throw new CliContractError('INVALID_PLAN_ARTIFACT', '保存planがruntime_plan.v1 contractを満たさない');
  }
  const planNodeIds = plan.nodes.map((node) => node.todo_id);
  if (artifact.manifests === null || typeof artifact.manifests !== 'object' || Array.isArray(artifact.manifests)
    || Object.keys(artifact.manifests).sort().join('\0') !== [...planNodeIds].sort().join('\0')) {
    throw new CliContractError('INVALID_PLAN_ARTIFACT', 'manifestsのkey集合がplan nodesと一致しない');
  }
  for (const todoId of planNodeIds) {
    const manifest = artifact.manifests[todoId];
    if (!validateRuntimeBoundaryManifest(manifest)
      || manifest.manifest_digest !== plan.manifest_digests[todoId]) {
      throw new CliContractError('INVALID_PLAN_ARTIFACT', `manifestがplanのdigestと一致しない: ${todoId}`);
    }
  }
  // 再コンパイルはcompileと同一の導出規則を使う（保存planのref/epochを鵜呑みに
  // すると、self-digestを再計算したrelabel改竄がdigest比較を素通りする）。
  const recompiled = await compileFromRepo({
    request,
    cwd,
    planRef: `plan-${request.request_id}-e1`,
    planEpoch: 1,
    predecessorRefs: [],
  });
  if (recompiled.outcome !== 'dispatchable') {
    throw new CliContractError(
      recompiled.code,
      'fresh観測からの再コンパイルがdispatchableにならない',
      recompiled.detail,
    );
  }
  // 再コンパイル結果と保存planの構造完全一致（digest fieldでなくbody全体）。
  if (digestArtifact(recompiled.plan) !== digestArtifact(plan)) {
    throw new CliContractError('PLAN_DIGEST_MISMATCH', '再コンパイルplanが保存plan本体と一致しない');
  }
  for (const todoId of planNodeIds) {
    if (digestArtifact(recompiled.manifests[todoId]) !== digestArtifact(artifact.manifests[todoId])) {
      throw new CliContractError('PLAN_DIGEST_MISMATCH', `再コンパイルmanifestが保存値と一致しない: ${todoId}`);
    }
  }
  if (recompiled.graph_digest !== artifact.graph_digest) {
    throw new CliContractError('PLAN_DIGEST_MISMATCH', '再コンパイルgraph digestが保存値と一致しない');
  }
  const verified = verifySchedulabilityPlanV2(recompiled.graph, artifact.schedule);
  if (verified.outcome !== 'verified') {
    throw new CliContractError('SCHEDULE_NOT_MINIMUM', `独立verifierがscheduleを棄却した: ${JSON.stringify(verified)}`);
  }
  const output = {
    schema: VERIFY_RESULT_SCHEMA,
    outcome: 'verified',
    request_digest: request.request_digest,
    plan_digest: plan.plan_digest,
    graph_digest: artifact.graph_digest,
    minimum_feasible_waves: verified.minimum_feasible_waves,
  };
  output.result_digest = digestArtifact(output);
  stdout.write(`${JSON.stringify(output)}\n`);
  return 0;
}


