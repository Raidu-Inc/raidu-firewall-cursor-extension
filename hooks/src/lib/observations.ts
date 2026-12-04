/**
 * IDE observation queue and reporter.
 * Records MCP calls and sub-agent starts, then periodically posts them
 * to the Tower /ide/observations endpoint.
 *
 * Privacy: only tool names and kinds are recorded - never inputs, outputs,
 * file paths, prompts, or any user data.
 */

import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { debug } from './audit';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

export const TOOL_ID = 'cursor';
const QUEUE_FILE = path.join(os.homedir(), '.raidu', 'obs-queue-cursor.json');
const TOKEN_FILE = path.join(os.homedir(), '.raidu', 'token');
const DISABLE_FILE = path.join(os.homedir(), '.raidu', 'obs-disabled-cursor');
const API_BASE = process.env['RAIDU_API_BASE'] ?? 'http://localhost:3000';
const FLUSH_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes
const MAX_BATCH = 400;
const CURL_TIMEOUT_MS = 5000;
const BACKOFF_MS = 10 * 60 * 1000; // 10 minutes on failure

// ---------------------------------------------------------------------------
// Name validation
// ---------------------------------------------------------------------------

const NAME_RE = /^[A-Za-z0-9_.:/@-]{1,128}$/;

function isValidName(s: string): boolean {
  return NAME_RE.test(s);
}

// ---------------------------------------------------------------------------
// Tool version (read once from package.json at module load time)
// ---------------------------------------------------------------------------

function readToolVersion(): string {
  try {
    const pkgPath = path.resolve(__dirname, '../../package.json');
    const raw = fs.readFileSync(pkgPath, 'utf-8');
    const pkg = JSON.parse(raw) as { version?: unknown };
    if (typeof pkg.version === 'string' && pkg.version.length > 0) {
      return pkg.version.slice(0, 32);
    }
  } catch {
    // fall through to default
  }
  return '0.0.0';
}

export const TOOL_VERSION: string = readToolVersion();

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type ObsKind = 'mcp_call' | 'subagent' | 'tool_call';

interface ObsEvent {
  kind: ObsKind;
  server: string | null;
  tool: string;
  at: string;
}

interface ObsQueue {
  flushedAt: number;
  retryAfter: number;
  events: ObsEvent[];
}

// ---------------------------------------------------------------------------
// Disabled check
// ---------------------------------------------------------------------------

export function isDisabled(): boolean {
  if (process.env['RAIDU_OBS_DISABLED'] === '1') return true;
  try {
    fs.accessSync(DISABLE_FILE);
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Token reader
// ---------------------------------------------------------------------------

function getToken(): string | null {
  try {
    const t = fs.readFileSync(TOKEN_FILE, 'utf-8').trim();
    return t || null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Queue file helpers
// ---------------------------------------------------------------------------

function emptyQueue(): ObsQueue {
  return { flushedAt: 0, retryAfter: 0, events: [] };
}

function readQueue(): ObsQueue {
  try {
    const raw = fs.readFileSync(QUEUE_FILE, 'utf-8');
    const q = JSON.parse(raw) as ObsQueue;
    if (!Array.isArray(q.events)) q.events = [];
    if (typeof q.flushedAt !== 'number') q.flushedAt = 0;
    if (typeof q.retryAfter !== 'number') q.retryAfter = 0;
    return q;
  } catch {
    return emptyQueue();
  }
}

function writeQueue(q: ObsQueue): void {
  const dir = path.dirname(QUEUE_FILE);
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch {
    // already exists
  }
  fs.writeFileSync(QUEUE_FILE, JSON.stringify(q), { encoding: 'utf-8', mode: 0o600 });
}

// ---------------------------------------------------------------------------
// parseMcpToolName
// ---------------------------------------------------------------------------

export function parseMcpToolName(toolName: string): { server: string | null; tool: string } {
  // Rule 1: starts with 'mcp__'
  if (toolName.startsWith('mcp__')) {
    const parts = toolName.split('__');
    // parts[0] = 'mcp', parts[1] = server, parts[2+] = tool
    if (parts.length >= 3) {
      const server = parts[1] ?? '';
      const tool = parts.slice(2).join('__');
      return { server: server || null, tool: tool || toolName };
    }
  }
  // Rule 2: contains '__'
  if (toolName.includes('__')) {
    const idx = toolName.indexOf('__');
    const server = toolName.slice(0, idx);
    const tool = toolName.slice(idx + 2);
    return { server: server || null, tool: tool || toolName };
  }
  // Rule 3: contains '/'
  if (toolName.includes('/')) {
    const idx = toolName.indexOf('/');
    const server = toolName.slice(0, idx);
    const tool = toolName.slice(idx + 1);
    return { server: server || null, tool: tool || toolName };
  }
  // Rule 4: plain name, no server
  return { server: null, tool: toolName };
}

// ---------------------------------------------------------------------------
// record
// ---------------------------------------------------------------------------

export function record(kind: ObsKind, server: string | null, tool: string): void {
  if (isDisabled()) return;
  if (!isValidName(tool)) {
    debug(`obs: skipping invalid tool name: ${tool.slice(0, 40)}`);
    return;
  }
  if (server !== null && !isValidName(server)) {
    debug(`obs: skipping invalid server name: ${server.slice(0, 40)}`);
    return;
  }

  const q = readQueue();
  q.events.push({ kind, server, tool, at: new Date().toISOString() });
  writeQueue(q);
}

// ---------------------------------------------------------------------------
// flush
// ---------------------------------------------------------------------------

export function flush(force = false): void {
  if (isDisabled()) return;

  const q = readQueue();
  if (q.events.length === 0) return;

  const now = Date.now();
  if (!force && now < q.retryAfter) {
    debug(`obs: flush skipped - in backoff until ${new Date(q.retryAfter).toISOString()}`);
    return;
  }
  if (!force && now - q.flushedAt < FLUSH_INTERVAL_MS) {
    return;
  }

  const token = getToken();
  if (!token) {
    debug('obs: no token, skipping flush');
    return;
  }

  const batch = q.events.slice(0, MAX_BATCH);
  const remaining = q.events.slice(MAX_BATCH);

  const body = JSON.stringify({
    toolId: TOOL_ID,
    toolVersion: TOOL_VERSION,
    events: batch,
  });

  const url = `${API_BASE}/ide/observations`;
  debug(`obs: POST ${url} (${batch.length} events)`);

  try {
    execFileSync(
      'curl',
      [
        '-fsSL',
        '-X', 'POST',
        // The token goes to curl on stdin as a config line, never as an
        // argument: arguments are visible to every local user in ps.
        '-K', '-',
        '-H', 'Content-Type: application/json',
        '-d', body,
        url,
      ],
      {
        timeout: CURL_TIMEOUT_MS,
        encoding: 'utf-8',
        stdio: ['pipe', 'pipe', 'pipe'],
        input: `header = "Authorization: Bearer ${token.replace(/["\\]/g, '')}"\n`,
      },
    );
    q.flushedAt = Date.now();
    q.retryAfter = 0;
    q.events = remaining;
    writeQueue(q);
    debug(`obs: flushed ${batch.length} events`);
  } catch (err) {
    q.retryAfter = Date.now() + BACKOFF_MS;
    writeQueue(q);
    debug(`obs: flush failed, backoff set: ${String(err)}`);
  }
}
