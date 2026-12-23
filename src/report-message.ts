import { getMarkdownTheme, type ExtensionAPI, type Theme } from '@earendil-works/pi-coding-agent';
import { Box, Markdown, Text } from '@earendil-works/pi-tui';
import { MAIN_GUIDANCE, REPORT_TYPE, textContent, withoutFullChat } from './transcript.ts';

/** `[id]` or `[id · title]` (runs.ts `reportHead`); titles hold no brackets. */
const HEAD = /^\[([0-9a-f]{8})(?: · ([^\]\n]*))?\] (?:(Message from subagent \(still running\)|Connected agent message): )?/;

/** The event bus channel another extension reports on: it emits `{ text }`, the report as `[id] body`, and OptChat sets
 * `taken: true` on it once the report is journaled for this profile's memory. A report no profile took stays with its sender. */
export const REPORT_CHANNEL = 'optchat:report';
/** The event bus channel another extension adds to the status line on: OptChat emits `{ lines: [] }` as it builds a
 * request that takes new input (never a call after a tool result), and a listener pushes its own line before its first `await`.
 * Each goes after OptChat's own, under its "[OptChat status]" label, and is never stored. */
export const STATUS_CHANNEL = 'optchat:status';

/** Sent with a report: `id` identifies a retried event; `count` subagent reports joined in one message; `window` marks a remote window's own session entries. */
export interface ReportDetails { id?: string; count?: number; window?: string }

/** Split "[id] Message from subagent (still running): body" into a short label and the body. */
export function reportParts(text: string, count = 1) {
  text = withoutFullChat(text); // For the agent: the user has the Agents page.
  if (count > 1) return { label: `${count} subagent reports`, body: text };
  if (text.startsWith(MAIN_GUIDANCE)) return { label: 'main agent', body: text.slice(MAIN_GUIDANCE.length) };
  const match = HEAD.exec(text);
  if (!match) return { label: 'subagent', body: text };
  const [, id, title, message] = match;
  const kind = message === undefined ? 'report' : message.startsWith('Message') ? 'still running' : 'connected window';
  return { label: `subagent ${id}${title ? ` · ${title}` : ''} · ${kind}`, body: text.slice(match[0].length) };
}

/** The theme's neutral grey, darkened on dark themes so the box recedes behind the conversation. */
function darkBackground(theme: Theme) {
  const rgb = /^\x1b\[48;2;(\d+);(\d+);(\d+)m$/.exec(theme.getBgAnsi('toolPendingBg'))?.slice(1).map(Number);
  if (!rgb || rgb[0] + rgb[1] + rgb[2] > 3 * 128) return (text: string) => theme.bg('toolPendingBg', text);
  const open = `\x1b[48;2;${rgb.map(c => Math.round(c * 0.7)).join(';')}m`;
  return (text: string) => `${open}${text}\x1b[49m`;
}

/** Background traffic: a dark neutral box with dim text, so it never looks like something the user typed. */
export function reportBox(text: string, outputPad: number, theme: Theme, count?: number) {
  const { label, body } = reportParts(text, count);
  const box = new Box(outputPad, 1, darkBackground(theme));
  box.addChild(new Text(theme.fg('dim', `↳ ${label}`), 0, 0));
  box.addChild(new Markdown(body.trim(), 0, 0, getMarkdownTheme(), { color: text => theme.fg('muted', text) }));
  return box;
}
export const isReport = (text: string) => HEAD.test(text);
export function registerReportRenderer(pi: ExtensionAPI) {
  pi.registerMessageRenderer<ReportDetails | undefined>(REPORT_TYPE, (message, { outputPad }, theme) => reportBox(textContent(message.content), outputPad, theme, message.details?.count));
}
