import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ImageContent } from '@earendil-works/pi-ai';

export function fakeDriver(dir: string, { image, stall = false, browser = true }: { image?: ImageContent; stall?: boolean; browser?: boolean } = {}) {
  // The SDK starts `node mcp` in this directory. A delayed tools/list includes a tool the agent must never see.
  writeFileSync(join(dir, 'mcp'), `
    const fs = require('node:fs');
    fs.writeFileSync('permission-mode', process.env.CUA_DRIVER_PERMISSION_MODE ?? 'unset');
    fs.writeFileSync('telemetry', process.env.CUA_DRIVER_RS_TELEMETRY_ENABLED ?? 'unset');
    fs.writeFileSync('pid.tmp', String(process.pid));
    fs.renameSync('pid.tmp', 'pid');
    require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
      const { id, method, params } = JSON.parse(line);
      if (id === undefined) return;
      if (method === 'tools/list' && ${stall}) return;
      const result = method === 'tools/call' ? { content: ${JSON.stringify(image ? [image] : [])} }
        : method === 'initialize' ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fake', version: '1' } }
        : { tools: ['apps','computer', ...(${browser} ? ['browser'] : []), 'recording'].map(name => ({ name, inputSchema: { type: 'object', properties: {} } })) };
      setTimeout(() => console.log(JSON.stringify({ jsonrpc: '2.0', id, result })), method === 'tools/list' ? 100 : 0);
    });`);
}

export const probeDriver = async () => ({ ready: true, installed: true, os: process.platform, binary: process.execPath });
