import type { AgentMessage } from '@earendil-works/pi-agent-core';
import { convertToLlm, type ExtensionAPI, type SessionManager } from '@earendil-works/pi-coding-agent';
import { replaceView, textContent, viewEnd, withView } from './core/messages.ts';

const SNAPSHOT = 'optchat-child-view';
const HOUR = 60 * 60 * 1000;

/** Keep the launch view while the prefix may still be cached. After a long gap, replace it in requests only:
 * the transcript keeps the original task, and a non-message entry carries the new prefix across warm reopens. */
export function childView(pi: ExtensionAPI, session: SessionManager, render: (previous?: string) => string | Promise<string>, now = Date.now) {
  let view: string | undefined, original: string | undefined;
  let taskAt: number | undefined, replyAt: number | undefined;
  const remember = (message: AgentMessage) => {
    if (message.role === 'user' && taskAt === undefined) {
      taskAt = message.timestamp;
      const text = textContent(message.content), end = viewEnd(text);
      if (end !== undefined) original = text.slice(0, end);
    }
    if (message.role === 'assistant' && message.stopReason !== 'aborted' && message.stopReason !== 'error') replyAt = message.timestamp;
  };
  // Read the full branch, even after compaction. A recovered run's `ended` dates the restart, not its last request.
  for (const entry of session.getBranch()) {
    if (entry.type === 'custom' && entry.customType === SNAPSHOT && typeof entry.data === 'string') view = entry.data;
    if (entry.type === 'message') remember(entry.message);
  }
  pi.on('message_end', ({ message }) => remember(message));
  pi.on('context_with_system', async ({ messages }) => {
    // A new prompt (guidance, child report, etc.) must not reset the clock before this check.
    const last = replyAt ?? taskAt;
    if (last !== undefined && now() - last > HOUR) {
      const fresh = await render(view ?? original);
      if (fresh !== view) {
        pi.appendEntry(SNAPSHOT, fresh);
        view = fresh;
      }
    }
    if (view !== undefined) return { messages: projectView(messages, view, taskAt) };
  });
}

/** Extensions can prepend user messages. Replace the launch view where it was, not on the first user message. */
export function projectView(messages: AgentMessage[], view: string, taskAt: number | undefined) {
  const task = messages.find(m => m.role === 'user' && m.timestamp === taskAt);
  if (task?.role === 'user') {
    const fresh = replaceView(task, view);
    if (fresh) return messages.map(m => m === task ? fresh : m);
  }
  // After compaction the summary is a stable anchor, even mid-tool-call before another user message arrives.
  const at = messages.findIndex(m => m.role === 'compactionSummary');
  if (at < 0) return withView(messages, view);
  const summary = withView(convertToLlm([messages[at]]), view);
  return [...messages.slice(0, at), ...summary, ...messages.slice(at + 1)];
}
