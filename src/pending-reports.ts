import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { record } from './core/cache.ts';
import type { Memory } from './memory.ts';
import { atomicWrite } from './store.ts';
import { reportReceipt } from './transcript.ts';

/** `quiet`: the main agent reads the report on its next turn instead of taking one for it. */
export type ReportOptions = { once?: boolean; count?: number; quiet?: boolean };
export type Report = Readonly<{ text: string } & Pick<ReportOptions, 'count' | 'quiet'>>;
type Item = Report & { readonly batch?: string };
type History = Pick<Memory, 'root'>;
const isReady = (r: Item) => r.batch === undefined;

/** Journals written before batches held plain strings. */
const isPendingReport = (s: unknown): s is string | Report =>
  typeof s === 'string' || record(s) && typeof s.text === 'string' && (s.count === undefined || typeof s.count === 'number') && (s.quiet === undefined || typeof s.quiet === 'boolean');

/** Main's reports between arrival and logging in memory. A partial batch is durable but not ready to send. */
export class PendingReports {
  private readonly file: string;
  private items: Item[];
  /** Only this Pi's queue: Esc or a dequeue can clear a steer unseen. */
  private readonly steering = new Set<Report>();
  constructor(directory: string) {
    this.file = join(directory, 'pending-reports.json');
    const saved: unknown = existsSync(this.file) ? JSON.parse(readFileSync(this.file, 'utf8')) : [];
    if (!Array.isArray(saved) || !saved.every(isPendingReport)) throw new Error('Invalid pending report journal.');
    // A crash ended the wait for unfinished siblings: drop the batch markers and deliver what we have.
    this.items = saved.map(s => typeof s === 'string' ? { text: s } : { text: s.text, count: s.count, quiet: s.quiet });
  }
  private save() { atomicWrite(this.file, JSON.stringify(this.items)); }
  get length() { return this.items.length; }
  get ready(): Report[] { return this.items.filter(isReady); }
  get steered(): Report[] { return this.items.filter(r => this.steering.has(r)); }
  /** A steer into a running turn takes the quiet reports with it, ahead of the report that woke the agent. */
  beginSend(report: Report, busy: boolean) {
    if (!busy || report.quiet) {
      this.steering.delete(report); // A retry, including a quiet one, is no longer waiting in the steering queue.
      return [report];
    }
    const queue = this.ready.filter(r => r.quiet && !this.steering.has(r));
    queue.push(report);
    for (const item of queue) this.steering.add(item);
    return queue;
  }
  isQuiet(text: string) { return this.items.some(r => r.quiet && r.text === text); }
  recover(memory: History) {
    const logged = new Set(memory.root.map(e => e.receipt));
    this.items = this.items.filter(r => !logged.has(reportReceipt(r.text)));
    this.save();
  }
  record(text: string, memory: History, { once, count, quiet }: ReportOptions = {}): Report | undefined {
    if (once) {
      const receipt = reportReceipt(text);
      if (memory.root.some(e => e.receipt === receipt) || this.items.some(r => r.text === text)) return;
    }
    const report = { text, count, quiet };
    this.items.push(report); this.save();
    return report;
  }
  hold(batch: string, texts: string[]) {
    this.items = this.items.filter(r => r.batch !== batch);
    if (texts.length) this.items.push({ text: texts.join('\n\n'), count: texts.length, batch });
    this.save();
  }
  /** A retry after a lost steer can still arrive twice. Count unlogged copies so distinct reports with identical text get through. */
  receiptFor(text: string, memory: History, unlogged: readonly string[]) {
    const receipt = reportReceipt(text), copies = unlogged.filter(r => r === receipt).length;
    if (this.items.filter(r => isReady(r) && r.text === text).length <= copies && (copies > 0 || memory.root.some(e => e.receipt === receipt))) return;
    return receipt;
  }
  acknowledge(text: string) {
    const index = this.items.findIndex(r => isReady(r) && r.text === text);
    if (index >= 0) { this.steering.delete(this.items[index]); this.items.splice(index, 1); this.save(); }
  }
}
