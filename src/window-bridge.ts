import { chmodSync } from 'node:fs';
import { createServer, type Socket } from 'node:net';
import { Type } from 'typebox';
import { Value } from 'typebox/value';
import { HOME_COMPUTER } from './computer-session.ts';
import { HOME_SPAWN } from './child-session.ts';
import { INTERRUPTED, type Children } from './agents.ts';
import { PAGE } from './core/memory.ts';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import { record } from './core/cache.ts';
import { checkPatch, checkSocketPath, isWindows, profileSocket, removeStaleSocket, type ConfigPatch } from './profiles.ts';
import { textContent } from './transcript.ts';
import { isActiveRun, isRemoteWindow, type RunInfo } from './runs.ts';
import type { createWindowTitler } from './window-title.ts';
import { HANDOFF_REQUEST } from './prompts.ts';
import { connectWindow, isAssistant, isImportAction, wire, type Action, type ImportAction, type AttachableAgent, type LiveState, type WindowMessage } from './window-client.ts';
import type { AssistantMessage, UserMessage } from '@earendil-works/pi-ai';

const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);
/** What a registered window may still ask: its agent and conversation are its own, its subagents run here. The reply to
 * `register` lists them, so a window knows what an older owner can't do. */
const REMOTE_ACTIONS: readonly Action[] = ['handoff', 'tell-main', 'spawn', 'tell', 'models', 'completing', 'suspend', 'computer', 'computer-ready'];
const ZOOM = Type.Object({ id: Type.String({ pattern: '^[\\w-]+$' }), page: Type.Object({
  offset: Type.Optional(Type.Integer({ minimum: 0 })), limit: Type.Optional(Type.Integer({ minimum: 1, maximum: PAGE })),
}) });
const SHORTENED = '\n[Display shortened; full text is saved in the transcript.]';
/** Stays under the 4 MB frame bound even when JSON escapes some characters. */
const ANSWER_LIMIT = 1_000_000;
const shorten = (text: string, limit: number) => text.length > limit ? `${text.slice(0, limit)}${SHORTENED}` : text;
/** Long text parts are cut and images dropped: the window only draws them, the owner keeps the full transcript. */
function clipContent(content: unknown): unknown {
  if (!Array.isArray(content)) return content;
  return content.map(part => !record(part) ? part : part.type === 'text' && typeof part.text === 'string' ? { ...part, text: shorten(part.text, 50_000) }
    : part.type === 'image' ? { type: 'text', text: '[image]' } : part);
}
const clip = <M extends WindowMessage>(message: M) => ({ ...message, content: clipContent(message.content) }) as M;
const clipOutput = (output: unknown) => record(output) ? { ...output, content: clipContent(output.content) } : output;
/**
 * Huge tool arguments (a large file write) would choke the socket; the window then falls back to text.
 * Partial tool output comes from any extension and may not serialize (a cycle, a BigInt); that falls back too
 * instead of throwing inside the status timer, which would take the owner's Pi down with it.
 */
const fits = (value: unknown) => { try { return JSON.stringify(value).length < 1_000_000; } catch { return false; } };

/** Call only while holding the profile lock. The owner hosts every child session. */
export async function serveWindows(directory: string, children: Children, available: () => boolean,
  report: (text: string) => Promise<void>, { configure, importer, generateTitle, worker }: {
    worker?: { keepAlive(): () => void };
    configure?: (patch: ConfigPatch) => void;
    importer?: (action: ImportAction, selection: string) => Promise<void>;
    generateTitle?: ReturnType<typeof createWindowTitler>;
  } = {}) {
  const actions: readonly Action[] = worker ? REMOTE_ACTIONS : [...REMOTE_ACTIONS, 'spawn-machine', 'machines', 'computer-machine'];
  // `zoom` runs on its own socket; `handoff-meta` advertises undelivered/unread fields on handoff frames.
  const capabilities = [...actions, 'zoom', 'handoff-meta', 'cancel'].join(' ');
  const path = profileSocket(directory, 'windows'); checkSocketPath(path);
  removeStaleSocket(path); // A previous owner can no longer hold the profile lock.
  const ready = () => { if (!available()) throw new Error('Profile is importing or shutting down; try again when it is ready'); };
  const connections = new Set<Socket>();
  const work = new Set<Promise<void>>();
  let closing = false;
  const server = createServer(socket => {
    if (closing) { socket.destroy(); return; }
    connections.add(socket);
    let child: string | undefined, attached = false, remote = false, cursor = 0, firstUser = true, lastStatus = '';
    let disconnect: (() => void) | undefined;
    // `finished`: an attached agent ended, and the view takes only `resume`, which the app's client sends (Pi's terminal attach
    // just reads a finished agent), until the agent is live again. `closing`: the view takes nothing more.
    let phase: 'open' | 'finished' | 'closing' = 'open';
    let finalMessages: AgentMessage[] | undefined;
    const isLive = (id: string) => {
      const info = children.history.records.get(id);
      return children.live(id) || info?.machine && isActiveRun(info);
    };
    const controller = new AbortController();
    let queue = Promise.resolve();
    const track = (promise: Promise<void>) => {
      // Includes the connection itself (even an empty window), its cleanup and any work that outlives it.
      const release = worker?.keepAlive();
      work.add(promise);
      void promise.finally(() => { work.delete(promise); release?.(); }).catch(() => {});
    };
    // Esc, Alt+Up and stop reply once the abort has started, not when it ends, so a tool that ignores it can't hold up this window.
    // A refusal is thrown before the abort starts, so it is already settled and wins the race.
    const started = <T>(action: Promise<T>) => { track(action.then(() => {})); return Promise.race([action, undefined]); };
    // Cancel outside the serial queue: a slow launch or resume may itself be holding the queue.
    const cancellable = new Map<number, AbortController>();
    const send = wire(socket, frame => {
      if (frame.kind === 'cancel') { cancellable.get(frame.id)?.abort(); return; }
      if (frame.kind !== 'request') { socket.destroy(); return; }
      const request = frame.action === 'computer' || frame.action === 'computer-machine' || frame.action === 'tell' ? new AbortController() : undefined;
      if (request) cancellable.set(frame.id, request);
      const signal = request ? AbortSignal.any([controller.signal, request.signal]) : controller.signal;
      queue = queue.then(async () => {
        try {
          signal.throwIfAborted();
          if (socket.destroyed || phase === 'closing' || phase === 'finished' && frame.action !== 'resume') throw new Error('Conversation is closing');
          if (frame.action === 'list-agents') {
            const agents: AttachableAgent[] = available() ? children.history.list()
              .filter(info => !info.connected && !!children.live(info.id)
                && (info.state === 'running' || info.state === 'waiting' || info.state === 'paused'))
              .map(info => ({ id: info.id, task: info.task.slice(0, 200), title: info.title, state: info.state })) : [];
            send({ kind: 'reply', id: frame.id, text: JSON.stringify(agents) }); return;
          } else if (frame.action === 'zoom') {
            ready();
            const args: unknown = JSON.parse(frame.text ?? 'null');
            if (!Value.Check(ZOOM, args)) throw new Error('An agent ID and page are required');
            const transcript = await children.page(args.id, args.page, controller.signal);
            send({ kind: 'reply', id: frame.id, text: transcript?.page }); return;
          } else if (frame.action === 'configure') {
            // Another app's settings change (pi-optchat/files' updateConfig), checked again here and applied as the settings page does.
            if (!configure) throw new Error('This Pi takes no settings changes');
            ready();
            let patch: unknown;
            try { patch = JSON.parse(frame.text ?? ''); } catch { patch = undefined; }
            checkPatch(patch);
            configure(patch);
          } else if (frame.action === 'generate-title') {
            if (child || !generateTitle) throw new Error('This connection cannot generate titles');
            ready();
            const request: unknown = JSON.parse(frame.text ?? '{}');
            if (!record(request) || typeof request.id !== 'string' || (request.mode !== 'initial' && request.mode !== 'regenerate')
              || (request.previousTitle !== undefined && typeof request.previousTitle !== 'string')) throw new Error('Invalid window title request');
            const text = await generateTitle(request.id, { mode: request.mode, previousTitle: request.previousTitle }, controller.signal);
            send({ kind: 'reply', id: frame.id, text }); return;
          } else if (frame.action === 'resume-cut-off') {
            // An RPC host's go-ahead for what interactive Pi does at every start (see index.ts).
            ready();
            await children.resumeCutOff();
          } else if (frame.action === 'end-window') {
            if (child) throw new Error('This connection cannot end another window');
            ready();
            const id = frame.text?.trim();
            if (!id || !/^[a-zA-Z0-9-]+$/.test(id)) throw new Error('An exact window ID is required');
            const delivery = children.endWindow(id);
            if (delivery) track(delivery);
          } else if (isImportAction(frame.action)) {
            // Not `ready()`: that refuses while an import is pending or running, which is what a pause, resume or discard is for. The importer has the import's own guards.
            if (!importer) throw new Error('This Pi takes no imports');
            await importer(frame.action, frame.text ?? '');
          } else if (frame.action === 'attach') {
            if (child) throw new Error('This window already has a conversation');
            ready();
            const id = frame.text?.trim();
            if (!id || !/^[a-zA-Z0-9-]+$/.test(id)) throw new Error('An exact agent ID is required');
            const info = children.history.records.get(id);
            if (!info) throw new Error(`No subagent ${id} in this profile`);
            if (info.connected) throw new Error(`${id} already belongs to a connected window; attach to a background subagent instead`);
            if (frame.activeOnly && (!children.live(id) || !['running', 'waiting', 'paused'].includes(info.state)))
              throw new Error(`Subagent ${id} is no longer available in the menu. Refresh and choose a live agent.`);
            const live = children.live(id);
            const messages = children.retained(id);
            // This socket borrows the existing session, never its lifetime, slot or report destination.
            // Other views (the main window's Agents page, other terminals) stay open alongside it.
            attached = true; child = id; finalMessages = live ? undefined : messages;
            send({ kind: 'event', name: 'started', text: child, title: info.title });
            drainMessages(messages, info);
          } else if (frame.action === 'register') {
            if (child) throw new Error('This window already has a conversation');
            ready();
            let window: unknown;
            try { window = JSON.parse(frame.text ?? ''); } catch { window = undefined; }
            if (!isRemoteWindow(window)) throw new Error('Invalid window registration');
            await children.adopt(window);
            child = window.id; remote = true;
            // Its subagents' reports and main-agent guidance: the window's agent gets them as it would a report (rpc-window.ts).
            // Cut to fit a frame: the head names the agent, whose whole chat zoom reads. A window already in /complete takes neither.
            if (!window.completing) {
              disconnect = children.connectWindow(
                child,
                text => { send({ kind: 'event', name: 'message', text: shorten(text, ANSWER_LIMIT) }); return !socket.destroyed; },
                { receives: !!window.receives, close: () => { send({ kind: 'event', name: 'finished', text: 'Conversation ended.' }); socket.end(); } },
              );
            }
            send({ kind: 'reply', id: frame.id, text: capabilities }); return;
          } else if (frame.action === 'start') {
            if (child) throw new Error('This window already has a conversation');
            ready();
            if (!frame.text?.trim() || !frame.cwd) throw new Error('A request and working directory are required');
            [child] = await children.spawn([{ task: frame.text, cwd: frame.cwd }], frame.cwd, controller.signal, undefined, true);
            if (socket.destroyed) { await children.finish(child, closing ? 'owner-stopped' : 'disconnected'); return; }
            send({ kind: 'event', name: 'started', text: child });
          } else {
            if (!child) throw new Error('Send your first request to start a conversation');
            if (remote && !actions.includes(frame.action)) throw new Error('This window runs its own agent');
            if (!remote && frame.action !== 'tell-main' && actions.includes(frame.action)) throw new Error(`Only a window running its own agent asks for ${frame.action}`);
            if (frame.action === 'computer-ready') {
              const local = await children.computerForTurn();
              send({ kind: 'reply', id: frame.id, text: frame.text === 'targets'
                ? JSON.stringify({ local, machines: children.computerMachines }) : String(local) }); return;
            }
            if (frame.action === 'computer' || frame.action === 'computer-machine') {
              ready();
              let task: unknown;
              try { task = JSON.parse(frame.text ?? ''); } catch { task = undefined; }
              if (!Value.Check(HOME_COMPUTER, task) || !frame.cwd) throw new Error('A task and a working directory are required');
              if ((frame.action === 'computer-machine') !== (task.machine !== undefined)) throw new Error('Remote desktop tasks require computer-machine and a machine name');
              send({ kind: 'reply', id: frame.id, text: await children.computer(task, frame.cwd, signal, child) }); return;
            }
            if (frame.action === 'spawn' || frame.action === 'spawn-machine') {
              ready();
              let tasks: unknown;
              try { tasks = JSON.parse(frame.text ?? ''); } catch { tasks = undefined; }
              // Ordinary spawns still use the bare tasks array, including with older owners.
              const args = Array.isArray(tasks) ? { tasks } : tasks;
              if (!Value.Check(HOME_SPAWN, args) || !frame.cwd) throw new Error('Tasks and a working directory are required');
              if ((frame.action === 'spawn-machine') !== (args.machine !== undefined)) throw new Error('Machine spawns require spawn-machine and a machine name');
              send({ kind: 'reply', id: frame.id, text: await children.start(args.tasks, frame.cwd, controller.signal, child, args.adopt, args.machine) }); return;
            }
            if (frame.action === 'tell') {
              ready(); // It may resume a finished child.
              let tell: unknown;
              try { tell = JSON.parse(frame.text ?? ''); } catch { tell = undefined; }
              if (!record(tell) || typeof tell.id !== 'string' || typeof tell.message !== 'string') throw new Error('An agent ID and a message are required');
              send({ kind: 'reply', id: frame.id, text: await children.guide(child, tell.id, tell.message, signal) }); return;
            }
            // /complete has begun: from now on its subagents report to the main chat, and tell refuses guidance.
            if (frame.action === 'completing') { disconnect?.(); children.markCompleting(child); send({ kind: 'reply', id: frame.id }); return; }
            // Clean close of a persistent window: detach before the socket drops so concurrent subagent reports queue instead of hitting a half-closed socket.
            if (frame.action === 'suspend') { disconnect?.(); send({ kind: 'reply', id: frame.id }); return; }
            if (frame.action === 'machines') { send({ kind: 'reply', id: frame.id, text: JSON.stringify(children.remote?.machines ?? []) }); return; }
            if (frame.action === 'models') { send({ kind: 'reply', id: frame.id, text: children.models(frame.text || undefined) }); return; }
            if (frame.action === 'handoff') {
              phase = 'closing';
              const text = frame.text?.trim() || undefined;
              // Delivered (or saved for the next start) before the reply, so the window queues it if this owner fails it.
              await children.endRemote(child, 'complete', { text, undelivered: frame.undelivered, unread: frame.unread });
              send({ kind: 'reply', id: frame.id }); return;
            }
            if (frame.action === 'answer') {
              // The agent's last reply in full, not the display copy that events carry (headless `pi -p` prints it).
              const text = children.live(child)?.session.getLastAssistantText() ?? '';
              if (text.length > ANSWER_LIMIT) throw new Error(`The reply is over ${ANSWER_LIMIT.toLocaleString('en')} characters; the original Pi window has it in full`);
              send({ kind: 'reply', id: frame.id, text }); return;
            }
            // Esc and Alt+Up in the window, as agent-view.ts does them in the main one.
            if (frame.action === 'interrupt') {
              const action = children.interrupt(child);
              const text = await (children.history.records.get(child)?.machine ? action : started(action));
              send({ kind: 'reply', id: frame.id, text }); return;
            }
            // The Agents page's stop: the agent and its own agents end, and its report says the user stopped it.
            if (frame.action === 'stop') {
              if (!attached) throw new Error('Only an agent you attached to stops from here; /complete ends this conversation');
              if (children.history.records.get(child)?.machine) await children.stop(child);
              else await started(children.stop(child));
              send({ kind: 'reply', id: frame.id }); return;
            }
            if (frame.action === 'resume') {
              // Checked against the agent, not the view, which notices a finish only at its next tick.
              if (!attached || isLive(child)) throw new Error(`Only a finished agent you attached to resumes; ${child} is running, so say reaches it`);
              ready();
              await children.resumeByUser(child, frame.text ?? '');
              phase = 'open'; finalMessages = undefined; // As the next tick would, so a say right after this one is taken.
              send({ kind: 'reply', id: frame.id }); return;
            }
            if (frame.action === 'withdraw') { send({ kind: 'reply', id: frame.id, text: children.withdraw(child) }); return; }
            if (frame.action === 'complete') {
              const live = children.live(child);
              if (live) drainMessages(children.retained(child), live.info);
              phase = 'closing';
              if (!attached) track(children.finish(child, 'complete').then(() => {}));
              send({ kind: 'event', name: 'finished', text: attached ? 'Detached. The background agent remains with its original parent.'
                : 'Conversation ended by you. The original window is stopping remaining work and preparing the handoff.' });
            } else {
              if (!frame.text?.trim()) throw new Error('Message is empty');
              if (frame.action === 'say') await children.tell(child, frame.text, 'user');
              else await report(`[${child}] ${frame.from === 'agent' ? 'Connected agent message' : 'User message from connected window'}: ${frame.text}`);
            }
          }
          send({ kind: 'reply', id: frame.id });
        } catch (error) { send({ kind: 'reply', id: frame.id, error: errorText(error) }); }
        finally { if (request) cancellable.delete(frame.id); }
      });
      track(queue);
    });
    /** Main-agent guidance and child reports reach the session as user messages too; only what the user sent, from any view, shows as theirs. */
    const drainMessages = (messages: AgentMessage[], info: RunInfo) => {
      // The window's handoff, written once the conversation ended, is for the main agent: the window shows the conversation only.
      const end = info.handoff ? messages.findIndex(message => message.role === 'user' && textContent(message.content).startsWith(HANDOFF_REQUEST)) : -1;
      const displayable = (end < 0 ? messages : messages.slice(0, end)).filter((message): message is UserMessage | WindowMessage => message.role === 'user' || message.role === 'assistant' || message.role === 'toolResult');
      // An attachment may replay hours of tool output. Pace the history instead of overflowing the bounded wire
      // or starving the owner's event loop. The next status tick continues from the same cursor, which stays valid because
      // retained messages are only ever appended (unlike Pi's projection, which compaction and retries replace).
      let batch = 0;
      while (cursor < displayable.length) {
        if (batch++ >= 32 || socket.writableLength > 1_000_000) return false;
        const message = displayable[cursor++];
        let text = message.role === 'toolResult' ? '' : textContent(message.content);
        const task = message.role === 'user' && firstUser;
        if (task) { text = info.task; firstUser = false; }
        if (message.role === 'user') {
          // The task, and an interrupt, which continues with your queued messages, are yours too.
          // Your messages show as you typed them, also inside an interrupt's prompt, not as the skill Pi expanded them into.
          // Longest first: a skill sent without arguments is the start of the same skill sent with some.
          const typed = info.guidance.flatMap(g => g.from === 'user' && g.sent ? [{ sent: g.sent, text: g.text }] : []).sort((a, b) => b.sent.length - a.sent.length);
          for (const g of typed) text = text.replaceAll(g.sent, () => g.text);
          const yours = task || text.startsWith(INTERRUPTED) || info.guidance.some(g => g.from === 'user' && g.text === text.trim());
          if (text) send({ kind: 'event', name: 'message', from: yours ? 'user' : undefined, text: shorten(text, 200_000) });
          continue;
        }
        const clipped = clip(message);
        if (fits(clipped)) send({ kind: 'event', name: 'message', from: message.role === 'assistant' ? 'agent' : undefined, text: shorten(text, 200_000), message: clipped });
        else if (text) send({ kind: 'event', name: 'message', from: 'agent', text: shorten(text, 200_000) });
      }
      return true;
    };
    const timer = setInterval(() => {
      if (!child || remote || socket.destroyed || phase === 'closing') return;
      // Whoever resumed a finished agent (this view, another one, or the main agent's tell), the view follows it again from where it left off.
      if (phase === 'finished') { if (!isLive(child)) return; phase = 'open'; finalMessages = undefined; }
      const live = children.live(child), info = children.history.records.get(child);
      if (!info) {
        // Deleted from the Agents page: end the window (and a headless join) instead of leaving it waiting forever.
        phase = 'closing';
        send({ kind: 'event', name: 'finished', text: 'This conversation was deleted from the Agents page.' });
        return;
      }
      if (live) drainMessages(children.retained(child), info);
      // Once the conversation has ended, what its session still streams is the handoff, which is for the main agent.
      const working = info.handoff ? undefined : live;
      const preview = working?.streaming && 'content' in working.streaming ? textContent(working.streaming.content).slice(-2000) : '';
      const text = `${info.state === 'waiting' ? 'Awaiting user or child reports' : info.state} · ${info.model}\n${working ? [...working.tools.values()].map(t => t.name).join(', ') : ''}\n${preview}`;
      let state: LiveState = { state: info.state, model: info.model,
        streaming: isAssistant(working?.streaming) ? clip(working.streaming) : undefined,
        tools: working ? [...working.tools].map(([id, t]) => ({ id, name: t.name, args: t.args, output: clipOutput(t.output), started: t.started })) : [],
        // A finished child counts until its report has reached this agent, so the agent never looks idle in between.
        agents: [...children.history.records.values()].filter(run => run.parentId === child && (isActiveRun(run) || children.live(run.id))).length,
        queued: info.guidance.flatMap(g => g.state === 'queued' && g.from === 'user' ? [g.text.slice(0, 1000)] : []) };
      if (!fits(state)) state = { ...state, streaming: undefined, tools: state.tools.map(t => ({ ...t, args: {}, output: undefined })) };
      const status = JSON.stringify(state);
      if (status !== lastStatus) { lastStatus = status; send({ kind: 'event', name: 'status', text, live: state }); }
      if (!live && (attached && !isActiveRun(info) || info.handoff?.delivered)) {
        try { if (!drainMessages(finalMessages ??= children.retained(child), info)) return; }
        catch (error) { send({ kind: 'event', name: 'message', text: `Could not read the final transcript: ${errorText(error)}` }); }
        phase = attached ? 'finished' : 'closing';
        send({ kind: 'event', name: 'finished', text: attached ? `Agent ${child} is ${info.state}. Its report goes to its original parent; /complete closes only this view.` : info.handoff?.text ?? 'Conversation ended.' });
      }
    }, 150);
    const { promise: ended, resolve } = Promise.withResolvers<void>();
    const connection = ended.then(async () => {
      clearInterval(timer); controller.abort(); connections.delete(socket);
      await queue; disconnect?.();
      // A window running its own agent outlives this owner: it hands off to whoever owns the profile when it ends,
      // unless it opted into persistence (where disconnects suspend it until /complete or an explicit end-window).
      if (child && remote) { if (!closing && !children.shouldSuspendRemote(child)) await children.endRemote(child, 'disconnected'); }
      else if (child && !attached) await children.finish(child, closing ? 'owner-stopped' : 'disconnected');
    });
    track(connection);
    socket.once('close', resolve);
  });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(path, () => { server.off('error', reject); resolve(); }); });
  if (!isWindows) chmodSync(path, 0o600);
  return async () => {
    closing = true;
    const { promise: closed, resolve } = Promise.withResolvers<void>();
    server.close(() => resolve());
    for (const socket of connections) socket.destroy();
    await closed;
    // A socket's close handler adds its cleanup after this point, so drain the tracked work instead of snapshotting it.
    while (work.size) await Promise.allSettled([...work]);
  };
}

/**
 * A headless run (`pi -p`) on a profile another Pi owns: one request to a connected subagent, its final reply,
 * then `complete`, so the main agent gets the handoff. Connects up front, so a missing session fails before the prompt.
 */
export async function joinHeadless(directory: string) {
  let last: AgentMessage | undefined;
  let settle: (outcome: { ended?: string; lost?: true }) => void = () => {};
  const outcome = new Promise<{ ended?: string; lost?: true }>(resolve => { settle = resolve; });
  const connection = await connectWindow(directory, event => {
    if (event.name === 'message' && event.from === 'agent') last = event.message;
    // Waiting with no agents of its own means the agent is waiting for its user: the reply is done. A paused agent
    // waits for the owner's user instead, and a finished one ends with `finished` once its last messages are sent.
    else if (event.name === 'status' && event.live?.state === 'waiting' && !event.live.agents) settle({});
    else if (event.name === 'finished') settle({ ended: event.text });
  }, () => settle({ lost: true }));
  let asked = false;
  return {
    async ask(text: string, cwd: string) {
      if (asked) throw new Error('A headless run joins for one request');
      asked = true;
      await connection.request('start', text, cwd);
      const { ended, lost } = await outcome;
      const reply = last;
      if (reply?.role === 'assistant' && (reply.stopReason === 'error' || reply.stopReason === 'aborted')) throw new Error(reply.errorMessage ?? `Request ${reply.stopReason}`);
      if (lost) throw new Error('Connection to the original Pi window was lost');
      if (ended !== undefined) throw new Error(`The conversation ended before a reply: ${ended}`);
      // Events carry display copies cut for length, so the reply itself is fetched whole.
      const answer = await connection.request('answer') ?? '';
      await connection.request('complete');
      connection.close();
      return answer;
    },
    close() { connection.close(); },
  };
}
