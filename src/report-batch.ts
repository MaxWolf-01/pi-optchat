export interface ChildReport { id: string; text: string; finished?: boolean }
export type HoldReports = (batch: string, texts: string[], eventId?: string, member?: string) => void;

/** Each child has one slot in spawn order. A pause fills it with a note; the child reports independently afterwards. */
export class ReportBatch {
  private readonly slots = new Map<string, ChildReport | undefined>();
  private heldBy?: HoldReports;

  constructor(ids: readonly string[], readonly key = ids[0]) {
    if (!ids.length) throw new Error('A report batch cannot be empty.');
    for (const id of ids) this.slots.set(id, undefined);
  }

  private get reports() { return [...this.slots.values()].filter(slot => slot !== undefined); }

  /** Only the last child gets the full batch. Until then, Main journals the reports collected so far. */
  collect(report: ChildReport, hold?: HoldReports, eventId?: string) {
    if (!this.slots.has(report.id)) throw new Error(`${report.id} is not in this report batch.`);
    if (this.slots.get(report.id) !== undefined) throw new Error(`${report.id} already reported.`);
    this.slots.set(report.id, report);
    const reports = this.reports;
    if (reports.length === this.slots.size) return reports;
    if (hold) {
      hold(this.key, reports.map(r => r.text), eventId, report.id);
      this.heldBy = hold;
    }
  }

  /** When Main takes over a window batch, journal results collected before the transfer once. */
  journal(hold?: HoldReports) {
    if (!hold || this.heldBy) return;
    const reports = this.reports;
    if (reports.length) {
      hold(this.key, reports.map(r => r.text), undefined, reports[0].id);
      this.heldBy = hold;
    }
  }

  held(id: string) { return this.slots.get(id); }

  /** A child leaving for another parent may be the last one this batch was waiting for. */
  drop(id: string) {
    const filled = this.held(id);
    if (!this.slots.delete(id)) throw new Error(`${id} is not in this report batch.`);
    const reports = this.reports;
    if (filled && this.heldBy) {
      if (reports.length) this.heldBy(this.key, reports.map(r => r.text), undefined, reports[0].id);
      else this.delivered();
    }
    if (reports.length && reports.length === this.slots.size) return reports;
  }

  /** Clear only a hold we actually wrote, under its original key. */
  delivered() {
    this.heldBy?.(this.key, []);
    this.heldBy = undefined;
  }
}
