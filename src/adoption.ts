import { randomUUID } from 'node:crypto';
import type { LiveRun } from './agents.ts';
import { isRunning, requireLocal, reportHead, type RunHistory, type RunInfo } from './runs.ts';
import { runLabel } from './transcript.ts';
import { ReportBatch } from './report-batch.ts';

/** A window is a separate chat, not a branch Main can take over. */
function targets(history: RunHistory, ids: string[], caller?: string, homeOwner?: string) {
  const selected = new Set(ids);
  if (!ids.length || selected.has('')) throw new Error('adopt needs at least one subagent ID.');
  if (selected.size !== ids.length) throw new Error('Duplicate subagent ID in adopt.');
  return ids.map(id => {
    const run = history.records.get(id);
    if (!run) throw new Error(`No subagent ${id}.`);
    requireLocal(run);
    if (run.computer) throw new Error(`Cannot adopt computer task ${id}.`);
    if (run.connected) throw new Error(`Cannot adopt connected window ${id}.`);
    const seen = new Set([id]);
    let root = run;
    while (root.parentId !== caller) {
      const owner = root.parentId, parent = owner && history.records.get(owner);
      if (!parent || seen.has(owner) || parent.connected) throw new Error(`You can only adopt your own descendants, not ${id}.`);
      seen.add(owner); root = parent;
      if (selected.has(owner)) throw new Error(`${id} already moves with ${owner}. Adopt only the root of each subtree.`);
    }
    if (!caller && root.homeWindow !== homeOwner) throw new Error(`You can only adopt your own descendants, not ${id}.`);
    return run;
  });
}

export type WindowDestination = { parentId: string; notify: (notice: string) => void } | { homeWindow: string };

/** Hold the last step of completion while the new parent opens. A failed launch simply releases it to its old parent. */
export class Adoption {
  private readonly ready = Promise.withResolvers<void>();
  private readonly moving: LiveRun[] = [];
  private readonly finished: RunInfo[] = [];
  constructor(private readonly history: RunHistory, private readonly ids: string[], private readonly caller: string | undefined,
    private readonly live: (id: string) => LiveRun | undefined, private readonly homeOwner?: string) {
    for (const run of targets(history, ids, caller, homeOwner)) {
      const child = live(run.id);
      if (child?.adoption) throw new Error(`${run.id} is already being adopted.`);
      if (child && !child.completion) throw new Error(`${run.id} is still launching.`);
      if (child) this.moving.push(child);
      else this.finished.push(run);
    }
    for (const child of this.moving) child.adoption = this.ready.promise;
  }
  release() {
    for (const child of this.moving) child.adoption = undefined;
    this.ready.resolve();
  }
  /** Rebase finished descendants too: tell can reopen them with the same ID and depth. */
  plan(parentDepth: number, limit: number, moveFinished = false) {
    if (parentDepth >= limit) throw new Error(`Adoption needs at least ${parentDepth + 1} subagent levels. This profile allows ${limit}.`);
    const roots = this.moving.map(child => child.info);
    if (moveFinished) roots.push(...this.finished);
    return roots.flatMap(info => {
      const delta = parentDepth + 1 - info.depth;
      return [info, ...this.history.descendants(info.id)].map(run => {
        const depth = run.depth + delta;
        if (depth > limit) throw new Error(`Adopting ${info.id} needs at least ${depth} subagent levels. This profile allows ${limit}.`);
        return { run, root: run === info, depth, before: { depth: run.depth, parentId: run.parentId, homeWindow: run.homeWindow, inheritedFrom: run.inheritedFrom, returnToMain: run.returnToMain } };
      });
    });
  }
  /** Recheck after opening: the tree can change while a session loads. No await between validation and transfer. */
  commit(parent: WindowDestination | { parentId: string; depth: number }, limit: number, grouped: boolean, detach: (child: RunInfo, owner?: string, nextBatch?: ReportBatch) => void) {
    targets(this.history, this.ids, this.caller, this.homeOwner);
    for (const child of this.moving) if (this.live(child.info.id) !== child) throw new Error(`${child.info.id} changed during adoption. Try again.`);
    for (const run of this.finished) if (this.live(run.id) || run !== this.history.records.get(run.id)) throw new Error(`${run.id} resumed during adoption. Try again.`);
    // A window, like Main, manages level-1 agents. Unlike spawn, it can resume handed-over finished work too.
    const changes = 'depth' in parent ? this.plan(parent.depth, limit) : this.plan(0, limit, true);
    const finished = this.finished.map(run => ({ run, owner: run.parentId }));
    const previous = this.moving.map(child => ({ child, owner: child.info.parentId }));
    // Several finished results can exceed a single worker reply. Leave space for JSON escapes and all the IDs.
    const preview = 'depth' in parent ? Infinity : Math.floor(500_000 / Math.max(1, this.finished.length));
    const notice = [
      ...this.moving.map(({ info }) => `You now manage ${runLabel(info)} (${info.state}). ${info.state === 'paused' ? 'Waiting for guidance; tell resumes it.' : 'Its report will come to you automatically.'}`),
      ...this.finished.map(run => {
        const result = run.report ?? run.state;
        const text = result.length > preview ? `${result.slice(0, preview).toWellFormed()}… See zoom("${run.id}").` : result;
        return `${reportHead(run)} Already finished; do not wait for another report. ${text}`;
      }),
    ].join('\n');
    // execute() and the session's tools share these records. Don't swap them out for copies.
    let saved = 0;
    try {
      for (const { run, root, depth } of changes) {
        if (root) {
          delete run.inheritedFrom; delete run.returnToMain;
          if ('homeWindow' in parent) {
            delete run.parentId; run.homeWindow = parent.homeWindow;
          } else {
            delete run.homeWindow;
            run.parentId = parent.parentId;
            if ('notify' in parent) run.returnToMain = true;
          }
        }
        run.depth = depth;
        this.history.save(run);
        saved++;
      }
      // An RPC socket can refuse a send. Roll back before touching either parent's report groups.
      if ('notify' in parent) parent.notify(notice);
    } catch (error) {
      for (const { run, before } of changes) Object.assign(run, before);
      for (const { run } of changes.slice(0, saved)) {
        try { this.history.save(run); } catch { /* Preserve the original write error. */ }
      }
      throw error;
    }
    // Paused children have spent their slot. Runs finishing during launch deliver immediately, outside the new group.
    const working = this.moving.filter(child => isRunning(child.info));
    // The first worker may still be the journal key of a group it is leaving.
    const batch = grouped && working.length ? new ReportBatch(working.map(child => child.info.id), randomUUID()) : undefined;
    // Remove inline results first, before the last moving worker can flush them to the old parent.
    for (const { run, owner } of finished) detach(run, owner);
    for (const { child, owner } of previous) if (!working.includes(child)) detach(child.info, owner);
    for (const { child, owner } of previous) if (working.includes(child)) detach(child.info, owner, batch);
    return notice;
  }
}
