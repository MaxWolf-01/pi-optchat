import type { AgentMessage } from '@earendil-works/pi-agent-core';
import { memoryTools as tools, type GetMemory, type PageRequest, type RunText } from './core/tools.ts';
import { runTranscript } from './transcript.ts';

type Transcript = readonly AgentMessage[] | RunText;
/** Local runs give messages; another machine can format a single page at the source. */
export const memoryTools = (memory: GetMemory, runs?: (id: string, page: PageRequest, signal?: AbortSignal) => Transcript | Promise<Transcript>) =>
  tools(memory, runs && (async (id, page, signal) => {
    const transcript = await runs(id, page, signal);
    return typeof transcript === 'object' && !('page' in transcript) ? runTranscript(transcript) : transcript;
  }));
