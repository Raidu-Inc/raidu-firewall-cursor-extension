/**
 * Tests for the IDE observations queue and reporter.
 */

import * as cp from 'node:child_process';
import * as fs from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('node:fs');
vi.mock('node:child_process');

// ---------------------------------------------------------------------------
// Stateful queue store for realistic mock behavior
// ---------------------------------------------------------------------------

let storedQueueJson = '{"flushedAt":0,"retryAfter":0,"events":[]}';

function resetStore(): void {
  storedQueueJson = '{"flushedAt":0,"retryAfter":0,"events":[]}';
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('parseMcpToolName', () => {
  // Import lazily so the module-level TOOL_VERSION is settled after mocks are in place
  it('parses mcp__server__tool format', async () => {
    const { parseMcpToolName } = await import('../lib/observations');
    expect(parseMcpToolName('mcp__github__list_repos')).toEqual({ server: 'github', tool: 'list_repos' });
  });

  it('parses server__tool format', async () => {
    const { parseMcpToolName } = await import('../lib/observations');
    expect(parseMcpToolName('server__tool')).toEqual({ server: 'server', tool: 'tool' });
  });

  it('parses server/tool format', async () => {
    const { parseMcpToolName } = await import('../lib/observations');
    expect(parseMcpToolName('server/tool')).toEqual({ server: 'server', tool: 'tool' });
  });

  it('parses plain tool name with null server', async () => {
    const { parseMcpToolName } = await import('../lib/observations');
    expect(parseMcpToolName('plain_tool')).toEqual({ server: null, tool: 'plain_tool' });
  });

  it('parses github__list_repos as server__tool', async () => {
    const { parseMcpToolName } = await import('../lib/observations');
    expect(parseMcpToolName('github__list_repos')).toEqual({ server: 'github', tool: 'list_repos' });
  });
});

describe('record and flush', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    resetStore();
    delete process.env['RAIDU_OBS_DISABLED'];

    // accessSync: throw for disable file (not disabled), succeed for token check
    vi.mocked(fs.accessSync).mockImplementation((_path: fs.PathLike) => {
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    });

    // readFileSync: return stored queue for queue file, token for token file, throw for others
    vi.mocked(fs.readFileSync).mockImplementation(
      (filepath: fs.PathOrFileDescriptor, _options?: unknown): string => {
        const p = String(filepath);
        if (p.includes('obs-queue-cursor')) return storedQueueJson;
        if (p.includes('.raidu/token')) return 'test-bearer-token';
        // package.json for version - throw so TOOL_VERSION falls back to '0.0.0'
        throw new Error('ENOENT: ' + p);
      },
    );

    // writeFileSync: capture queue writes
    vi.mocked(fs.writeFileSync).mockImplementation(
      (filepath: fs.PathOrFileDescriptor, data: unknown, _options?: unknown): void => {
        const p = String(filepath);
        if (p.includes('obs-queue-cursor')) {
          storedQueueJson = String(data);
        }
      },
    );

    vi.mocked(fs.mkdirSync).mockReturnValue(undefined);

    // execFileSync: succeed by default
    vi.mocked(cp.execFileSync).mockReturnValue(Buffer.from(''));
  });

  it('records an MCP call correctly without arguments', async () => {
    const { parseMcpToolName, record } = await import('../lib/observations');
    const parsed = parseMcpToolName('github__list_repos');
    expect(parsed).toEqual({ server: 'github', tool: 'list_repos' });

    record('mcp_call', parsed.server, parsed.tool);

    const q = JSON.parse(storedQueueJson) as { events: Array<{ kind: string; server: string | null; tool: string; at: string }> };
    expect(q.events).toHaveLength(1);
    expect(q.events[0]!.kind).toBe('mcp_call');
    expect(q.events[0]!.server).toBe('github');
    expect(q.events[0]!.tool).toBe('list_repos');
    // No argument fields
    expect(Object.keys(q.events[0]!)).toEqual(['kind', 'server', 'tool', 'at']);
  });

  it('never includes arguments in the queue payload', async () => {
    const { record } = await import('../lib/observations');
    record('mcp_call', 'github', 'create_issue');

    const forbidden = ['input', 'output', 'command', 'file_path', 'prompt', 'task'];
    for (const key of forbidden) {
      expect(storedQueueJson).not.toContain(`"${key}"`);
    }
  });

  it('accumulates counts across multiple record calls', async () => {
    const { record } = await import('../lib/observations');
    record('mcp_call', 'github', 'list_repos');
    record('mcp_call', 'github', 'create_issue');
    record('subagent', null, 'composer');

    const q = JSON.parse(storedQueueJson) as { events: unknown[] };
    expect(q.events).toHaveLength(3);
  });

  it('flush sends correct Tower DTO shape', async () => {
    const { flush, record, TOOL_ID } = await import('../lib/observations');
    record('mcp_call', 'github', 'list_repos');
    record('subagent', null, 'composer');

    flush(true);

    expect(vi.mocked(cp.execFileSync)).toHaveBeenCalled();
    const args = vi.mocked(cp.execFileSync).mock.calls[0] as [string, string[], unknown];
    // Find the -d argument (body)
    const dIdx = (args[1] as string[]).indexOf('-d');
    expect(dIdx).toBeGreaterThan(-1);
    const body = JSON.parse((args[1] as string[])[dIdx + 1]!) as {
      toolId: string;
      toolVersion: string;
      events: Array<{ kind: string; server: string | null; tool: string; at: string }>;
    };

    expect(body.toolId).toBe(TOOL_ID);
    expect(typeof body.toolVersion).toBe('string');
    expect(Array.isArray(body.events)).toBe(true);
    expect(body.events).toHaveLength(2);

    for (const ev of body.events) {
      expect(typeof ev.kind).toBe('string');
      expect(typeof ev.tool).toBe('string');
      expect(typeof ev.at).toBe('string');
      expect('server' in ev).toBe(true);
    }
  });

  it('disabled via env var sends nothing', async () => {
    process.env['RAIDU_OBS_DISABLED'] = '1';
    const { record } = await import('../lib/observations');
    record('mcp_call', 'github', 'list_repos');

    expect(vi.mocked(fs.writeFileSync)).not.toHaveBeenCalled();
  });
});
