import { lstat, readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { PROJECT_IDENTITY_REF, readProjectExternalPane, readRegisteredProjectId, resolveProjectIdentity } from './project-identity.mjs';
import { GANTT_DISPLAY_REVALIDATE_MS, createTodoGanttDisplayReader, degradedBannerHtml, displayHeadDigest, displayResultBinding, emptyStateHtml, projectUnverifiedStore, unregisteredProjectId } from './todo-gantt-display.mjs';
import { TodoStoreError, todoStructureSourceRef } from './todo-store.mjs';
import { DEFAULT_GANTT_SCOPE } from './todo-cli-core.mjs';
import { ganttLiveHeadDigest, renderTodoGanttForProject } from './todo-cli-gantt.mjs';
import { gitOutput } from './todo-cli-git.mjs';

/**
 * The two serving paths (public daemon, local live gantt) render the Store's typed
 * display result: a read-only view refuses nothing, so an inconsistent store is shown
 * as a banner state, never a 500. One-shot CLI renders keep their strict reads.
 */
export function createTodoGanttDisplayServing({
  repoRoot, projectId, scope = DEFAULT_GANTT_SCOPE, env = process.env, reader = null, ...readers
}) {
  reader ??= createTodoGanttDisplayReader({ repoRoot, ...readers });
  const overlayHead = createGanttOverlayHead(repoRoot);
  return {
    render: async ({ displayName }) => {
      const result = await reader.read();
      const { html, banner_html: bannerHtml = null } = await renderGanttDisplayResult({
        repoRoot, result, displayName, scope, env,
      });
      return { html, banner_html: bannerHtml, head_digest: await ganttDisplayHead({ result, overlayHead }),
        // 配信のたびに読む。外部ペインを差した／外した側にdaemon再起動を要求しない。
        external_pane: result.state === 'unavailable' ? null
          : await readProjectExternalPane({ repoRoot, projectId }) };
    },
    readHead: async () => ganttDisplayHead({ result: await reader.read(), overlayHead }),
  };
}

async function ganttDisplayHead({ result, overlayHead }) {
  return displayHeadDigest(result, result.state === 'verified' ? await overlayHead(result.store) : null);
}

/**
 * F6 (performance audit 2026-12-05): the overlay head of one serving (one repoRoot), rebuilt only when
 * its inputs move. The 500 ms poll used to re-verify every note chain, recompute the frontier and run git
 * each time. The key is the Store read model (the display reader hands back the same object while the
 * Store source token is unchanged; note appends and overlay artifacts do not move that token) plus
 * `ganttOverlayFingerprint`: the file identity of every other overlay input and HEAD read from `.git`.
 * The digest itself is still built only by `ganttLiveHeadDigest` (ADR 0129 Decision 6). A full
 * recomputation runs at least every GANTT_DISPLAY_REVALIDATE_MS, like the display reader's.
 */
function createGanttOverlayHead(repoRoot, now = Date.now) {
  let kept = null;
  let gitDirs = null;
  const noteEntries = new Map(); // plan_key -> {signature, binding}
  return async (store) => {
    const startedAt = now();
    const full = kept === null || startedAt - kept.verifiedAt >= GANTT_DISPLAY_REVALIDATE_MS;
    if (full) {
      gitDirs = null;
      noteEntries.clear();
    }
    gitDirs ??= resolveGitDirs(repoRoot);
    // Taken before the computation: a change made while it runs gives the next poll a new key.
    const fingerprint = await ganttOverlayFingerprint({ repoRoot, store, gitDirs: await gitDirs });
    if (!full && kept.store === store && kept.key === fingerprint.key) return kept.digest;
    const digest = await ganttLiveHeadDigest({
      repoRoot, store, noteSignatures: fingerprint.notes, noteEntries,
    });
    kept = { store, key: fingerprint.key, digest, verifiedAt: full ? startedAt : kept.verifiedAt };
    return digest;
  };
}

/** Absolute git dir and common dir of repoRoot (worktrees keep HEAD in the first, refs in the second). */
async function resolveGitDirs(repoRoot) {
  try {
    const [gitDir, commonDir] = (await gitOutput(['rev-parse', '--absolute-git-dir', '--git-common-dir'], repoRoot))
      .split('\n').map((line) => line.trim());
    return { gitDir, commonDir: path.resolve(repoRoot, commonDir) };
  } catch { return null; }
}

/** ino/size/mtime/ctime of a file, or of every file under a directory; a missing path is its own value. */
async function treeSignature(target) {
  let info;
  try { info = await lstat(target); } catch (error) { return `${target}:${error?.code ?? 'unreadable'}`; }
  if (!info.isDirectory()) return `${target}:${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`;
  const names = (await readdir(target).catch(() => [])).sort();
  return [`${target}:dir`, ...await Promise.all(names.map((name) => treeSignature(path.join(target, name))))].join('\n');
}

/**
 * Everything the overlay head reads besides the Store read model, limited to the inputs that can still change
 * (LP4-06): HEAD (symbolic or detached), the ref it names and `packed-refs`; `.lattice/project.json` (external_pane,
 * displayName); per plan its structure source, the note chain's two active files and the shallow listing of its
 * sealed directories (sealed segments are immutable, a new one moves the listing), the version listing of
 * `plans/<plan_key>`, and only the ACTIVE version's `independence.json`, `seam-proposal.json` and `structure/`
 * (a superseded structure source also reads its older version's binding and compile). Writers publish by rename
 * or append, so a change always moves ino, size or mtime.
 */
async function ganttOverlayFingerprint({ repoRoot, store, gitDirs }) {
  const parts = [];
  if (gitDirs === null) parts.push('git:unresolved');
  else {
    const head = await readFile(path.join(gitDirs.gitDir, 'HEAD'), 'utf8').catch((error) => `unreadable:${error?.code}`);
    const ref = /^ref: (\S+)/u.exec(head)?.[1] ?? null;
    parts.push(`git:${head.trim()}`,
      ref === null ? 'ref:none' : await treeSignature(path.join(gitDirs.commonDir, ref)),
      await treeSignature(path.join(gitDirs.commonDir, 'packed-refs')));
  }
  parts.push(await treeSignature(path.resolve(repoRoot, PROJECT_IDENTITY_REF)));
  const listing = async (dir) => `${dir}:[${(await readdir(dir).catch((error) => [`!${error?.code}`])).sort().join(',')}]`;
  const notes = new Map();
  for (const member of store.members) {
    const planKey = member.plan.plan_key;
    const sourceRef = path.resolve(repoRoot, todoStructureSourceRef(planKey));
    const todoRoot = path.dirname(path.dirname(sourceRef)); // .lattice/todo
    // The note store keeps each plan's chains under notes/<plan_key> (todo-note-store.mjs NOTE_ROOT_REF).
    const noteDir = path.join(todoRoot, 'notes', planKey);
    const noteSignature = (await Promise.all([
      treeSignature(path.join(noteDir, 'active.jsonl')), treeSignature(path.join(noteDir, 'plan-active.jsonl')),
      listing(path.join(noteDir, 'sealed')), listing(path.join(noteDir, 'plan-sealed')),
    ])).join('\n');
    notes.set(planKey, noteSignature);
    parts.push(`plan:${planKey}`, noteSignature, await treeSignature(sourceRef));
    const plansDir = path.join(todoRoot, 'plans', planKey);
    const active = path.join(plansDir, member.plan.plan_version);
    parts.push(await listing(plansDir));
    for (const name of ['independence.json', 'seam-proposal.json', 'structure']) parts.push(await treeSignature(path.join(active, name)));
    const sourced = await readFile(sourceRef, 'utf8').then((text) => JSON.parse(text)?.plan_version, () => undefined);
    if (typeof sourced === 'string' && sourced !== member.plan.plan_version) {
      for (const name of ['binding.json', 'compile.json']) parts.push(await treeSignature(path.join(plansDir, sourced, 'structure', name)));
    }
  }
  return { key: parts.join('\n'), notes };
}

async function renderGanttDisplayResult({ repoRoot, result, displayName, scope, env }) {
  const render = async (store, state, dropped, inconsistency = result.inconsistency) => {
    const { rendered } = await renderTodoGanttForProject({
      repoRoot, stable: true, displayName, scope, env, readModel: store, degraded: true,
    });
    return { html: rendered.html, banner_html: degradedBannerHtml({
      state, verifiedAt: result.verified_at, inconsistency, dropped }) };
  };
  const storeDropped = Array.isArray(result.dropped_members) ? result.dropped_members : [];
  switch (result.state) {
    case 'verified': {
      try {
        const { rendered } = await renderTodoGanttForProject({
          repoRoot, stable: true, displayName, scope, env, readModel: result.store,
        });
        return { html: rendered.html };
      } catch (error) {
        // The Store read verified, but a body the page draws (a narrative_ref file or line) is gone:
        // a typed fault is a banner state like the Store's own, never a raw 500.
        if (!(error instanceof TodoStoreError)) throw error;
        return render(result.store, 'unverified', storeDropped, { code: error.code, detail: { reason: error.detail?.reason } });
      }
    }
    case 'unverified': {
      const { store, dropped } = projectUnverifiedStore(result.store);
      const all = [...storeDropped, ...dropped];
      if (store.members.length === 0) {
        return { html: emptyStateHtml({ inconsistency: result.inconsistency, dropped: all }) };
      }
      return render(store, 'unverified', all);
    }
    case 'last_verified': return render(result.store, 'last_verified', storeDropped);
    case 'unavailable':
      return { html: emptyStateHtml({ inconsistency: result.inconsistency, dropped: storeDropped }) };
    default:
      throw new TypeError(`unknown Store display state: ${result.state}`);
  }
}

/**
 * Start the local live gantt from the display read, so an inconsistent store does not stop it
 * from starting (the same stop the typed states remove from the page itself).
 */
export async function startTodoGanttDisplayLive({
  repoRoot, port = 0, env = process.env, scope = DEFAULT_GANTT_SCOPE, onShutdown = null, ...readers
}) {
  const { startTodoGanttLiveServer } = await import('./todo-gantt-live.mjs');
  const reader = createTodoGanttDisplayReader({ repoRoot, ...readers });
  const { projectId: carried, planKeys } = displayResultBinding(await reader.read());
  const projectId = carried ?? await readRegisteredProjectId({ repoRoot }) ?? unregisteredProjectId(repoRoot);
  let identity = { displayName: projectId };
  try { identity = await resolveProjectIdentity({ repoRoot, projectId, env }); } catch (error) {
    if (carried !== null) throw error; // a readable store keeps the strict identity contract
  }
  const live = await startTodoGanttLiveServer({
    projectId, displayName: identity.displayName, port, onShutdown,
    ...createTodoGanttDisplayServing({ repoRoot, projectId, scope, env, reader }),
  });
  return { live, planKeys };
}

export async function serveGantt({ repoRoot, port, stdout, env, scope = DEFAULT_GANTT_SCOPE }) {
  let stop;
  const stopped = new Promise((resolve) => { stop = resolve; });
  const { live, planKeys } = await startTodoGanttDisplayLive({
    repoRoot, port, env, scope, onShutdown: null, // no HTTP shutdown: stop is SIGINT/SIGTERM only (SEC-164)
  });
  const result = { schema: 'lattice.todo_gantt_live_result.v3', project_id: live.projectId,
    resource_scope: 'project', selection_scope: scope,
    included_plan_keys: planKeys,
    media_type: 'text/html; charset=utf-8', dynamic: true,
    host: live.host, port: live.port, project_path: live.projectPath,
    url: live.url, events_url: live.eventsUrl };
  stdout.write(`${JSON.stringify(result)}\n`);
  process.once('SIGINT', stop); process.once('SIGTERM', stop);
  await stopped;
  await live.close();
  return null;
}
