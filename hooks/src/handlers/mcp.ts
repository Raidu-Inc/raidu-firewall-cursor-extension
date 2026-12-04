/**
 * Handler: beforeMCPExecution
 */

import { audit, incStat } from '../lib/audit';
import { allow, deny, ids } from '../lib/helpers';
import { flush, parseMcpToolName, record } from '../lib/observations';
import { entitySummary, formatEntities, scanText } from '../lib/redaction';
import type { HookEvent, HookResponse } from '../lib/types';

export function handleBeforeMCPExecution(event: HookEvent): HookResponse {
  const inputStr = typeof event.tool_input === 'string' ? event.tool_input : JSON.stringify(event.tool_input || '');
  const { entities } = scanText(inputStr);
  if (entities.length > 0) {
    incStat('commandsBlocked');
    audit({
      event: 'beforeMCPExecution',
      action: 'blocked',
      tool: event.tool_name,
      entities: entitySummary(entities),
      ...ids(event),
    });
    return deny(`Blocked MCP tool ${event.tool_name}. Input contains ${formatEntities(entities)}.`);
  }
  audit({ event: 'beforeMCPExecution', action: 'allowed', tool: event.tool_name, ...ids(event) });
  const rawName = event.tool_name ?? '';
  if (rawName) {
    const parsed = parseMcpToolName(rawName);
    record('mcp_call', parsed.server, parsed.tool);
  }
  flush();
  return allow();
}
