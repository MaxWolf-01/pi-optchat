import type { ExtensionAPI, ExtensionContext, ToolDefinition } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { result } from './core/tools.ts';
import { THINKING } from './profiles.ts';

export const WINDOW_TOOLS = 'OptChat desktop: window tools v1.';
const Open = Type.Object({
  title: Type.Optional(Type.String({ maxLength: 128 })),
  prompt: Type.Optional(Type.String({ description: 'Opening message from this agent. Omit to leave the conversation empty.' })),
  cwd: Type.Optional(Type.String({ description: 'Folder on the destination. Defaults to this folder, or the machine default when switching.' })),
  model: Type.Optional(Type.String({ description: 'provider/id from models(). Defaults to this model on the same machine, otherwise the destination’s default.' })),
  thinking: Type.Optional(Type.Unsafe<typeof THINKING[number]>({ type: 'string', enum: [...THINKING] })),
  machine: Type.Optional(Type.String({ description: 'Attached machine ID or @local. Defaults to this machine.' })),
});
const Complete = Type.Object({ id: Type.Optional(Type.String({ minLength: 1 })) });

export function completeWindowTool(complete: (id: string | undefined, ctx: ExtensionContext) => Promise<string>, self: boolean): ToolDefinition<typeof Complete> {
  return { name: 'complete_window', label: 'Request handoff', parameters: Complete,
    description: `Hand ${self ? 'this conversation' : 'the connected conversation named by id'} back to Main when the user wants to wrap it up, not just because work finished. A busy window waits for its turn to finish.`,
    async execute(_call, { id }, _signal, _update, ctx) { return result(await complete(id, ctx)); },
  };
}

// The desktop answers this reserved input itself over Pi RPC. Never show it in the terminal or other RPC clients.
async function desktop(ctx: ExtensionContext, request: object, timeout = 60_000) {
  const reply = await ctx.ui.input('optchat.window', JSON.stringify(request), { signal: ctx.signal, timeout });
  if (!reply) throw new Error('No answer from OptChat. Check the window list before trying again.');
  if (reply.startsWith('Error: ')) throw new Error(reply.slice(7));
  return reply;
}

/** Only the app advertises the reverse RPC, through its startup addendum (also forwarded by remote hosts). */
export function registerWindowTools(pi: ExtensionAPI, queue: (id: string) => string | undefined) {
  let registered: 'main' | 'window' | 'terminal' | undefined;
  return (ctx: ExtensionContext, addendum: string, self: boolean) => {
    const app = ctx.mode === 'rpc' && addendum.includes(WINDOW_TOOLS);
    const role = app ? self ? 'window' : 'main' : ctx.mode === 'tui' ? 'terminal' : undefined;
    if (!role || role === registered) return;
    registered = role;
    if (app) pi.registerTool({ name: 'open_window', label: 'Open connected window', parameters: Open,
      description: 'Open a background tab connected to Main when the user wants a separate conversation. For delegated work use spawn instead.',
      async execute(_call, args, _signal, _update, context) { return result(await desktop(context, { ...args, action: 'open' }, 120_000)); },
    });
    pi.registerTool(completeWindowTool(async (id, context) => {
      if (!self) {
        if (!id) throw new Error('Name the connected window to complete by id.');
        const queued = queue(id);
        if (queued) return queued;
        if (!app) throw new Error(`No connected terminal conversation ${id} here. For an app window, use Complete in the app or ask that window to wrap up.`);
      }
      return desktop(context, { action: 'complete', id });
    }, self));
  };
}
