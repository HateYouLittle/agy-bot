import type { AcpMcpServerEntry } from '../bots/workspace-sync.js';

export interface JsonRpcRequest {
  jsonrpc: '2.0';
  id: number;
  method: string;
  params?: unknown;
}

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: number;
  result?: unknown;
  error?: {
    code: number;
    message: string;
    data?: unknown;
  };
}

export interface JsonRpcNotification {
  jsonrpc: '2.0';
  method: string;
  params?: unknown;
}

export interface AcpConfigOptionValue {
  value: string;
  name: string;
  description?: string;
}

export interface AcpConfigOption {
  id: string;
  name: string;
  category?: string;
  type: 'select' | string;
  currentValue: string;
  options: AcpConfigOptionValue[];
}

export interface AcpNewSessionResult {
  sessionId: string;
  models?: {
    currentModelId?: string;
    availableModels?: Array<{ modelId: string; name: string }>;
  };
  modes?: {
    currentModeId?: string;
    availableModes?: Array<{ id: string; name: string; description?: string }>;
  };
  configOptions?: AcpConfigOption[];
  _meta?: Record<string, unknown>;
}

export type AcpContentBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: string };

export interface AcpNewSessionParams {
  cwd: string;
  mcpServers: AcpMcpServerEntry[];
  _meta?: {
    antigravity?: {
      systemPrompt?: {
        append?: string;
      };
    };
  };
}

export interface AcpPermissionOption {
  optionId: string;
  name: string;
  kind: 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always' | string;
}

export interface AcpRequestPermissionParams {
  sessionId: string;
  toolCall?: {
    toolCallId?: string;
    title?: string;
    kind?: string;
    status?: string;
    rawInput?: Record<string, unknown>;
    locations?: Array<{ path?: string; line?: number }>;
  };
  options: AcpPermissionOption[];
}

export interface AcpQuestionParams {
  sessionId: string;
  message?: string;
  prompt?: string;
  title?: string;
  requestedSchema?: Record<string, unknown>;
  options?: Array<{ id?: string; label?: string; value?: string; description?: string }>;
  [key: string]: unknown;
}

export type AcpStreamEvent =
  | { type: 'thought_delta'; sessionId: string; text: string }
  | { type: 'text_delta'; sessionId: string; text: string }
  | {
      type: 'tool_call';
      sessionId: string;
      toolCallId: string;
      title: string;
      kind?: string;
      status: string;
      rawInput?: Record<string, unknown>;
      locations?: Array<{ path?: string; line?: number }>;
      content?: unknown;
      rawOutput?: unknown;
    }
  | {
      type: 'tool_call_update';
      sessionId: string;
      toolCallId: string;
      title?: string;
      kind?: string;
      status?: string;
      rawInput?: Record<string, unknown>;
      locations?: Array<{ path?: string; line?: number }>;
      content?: unknown;
      rawOutput?: unknown;
    }
  | { type: 'config_options_update'; sessionId: string; configOptions: AcpConfigOption[] }
  | { type: 'mode_update'; sessionId: string; currentModeId: string }
  | { type: 'raw_update'; sessionId: string; update: Record<string, unknown> };
