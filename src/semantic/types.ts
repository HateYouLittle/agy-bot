import type { AcpConfigOption, AcpPermissionOption } from '../runtime/acp-protocol.js';

export interface InboundAttachment {
  kind: 'image' | 'file';
  fileName: string;
  mimeType?: string;
  localPath: string;
  base64Data?: string;
  source?: 'message' | 'quote';
  mediaKind?: 'file' | 'audio' | 'video';
  note?: string;
}

export interface InboundQuote {
  messageId: string;
  text: string;
  senderId?: string;
}

export interface DeliveryTarget {
  channelId: string;
  channelType: string;
  chatId: string;
  chatType: 'p2p' | 'group';
  replyToMessageId?: string;
  threadId?: string;
  replyInThread?: boolean;
  chatKey: string;
}

export interface InboundMessage {
  eventId: string;
  messageId: string;
  channelId: string;
  channelType: string;
  chatId: string;
  chatType: 'p2p' | 'group';
  threadId?: string;
  senderId: string;
  senderName?: string;
  text: string;
  mentionsBot: boolean;
  isReplyToBot?: boolean;
  quote?: InboundQuote;
  attachments: InboundAttachment[];
  warnings?: string[];
  receivedAt: number;
  target: DeliveryTarget;
}

export interface StreamOptions {
  initialText?: string;
  signal?: AbortSignal;
  onReplyThreadId?: (threadId: string | null) => Promise<void> | void;
}

export interface ProgressEvent {
  kind: 'thought' | 'tool_start' | 'tool_end';
  title: string;
  detail?: string;
  toolCallId?: string;
  toolKind?: string;
  isError?: boolean;
}

export interface StreamFinishMeta {
  durationMs?: number;
  toolCallCount?: number;
  model?: string;
}

export interface ChannelStreamHandle {
  readonly messageId: string;
  setContent(content: string, opts?: { transient?: boolean; final?: boolean }): Promise<void>;
  pushProgress?(event: ProgressEvent): Promise<void>;
  rotate(): Promise<void>;
  interactionPresented(): void;
  finish(finalContent: string, meta?: StreamFinishMeta): Promise<{ providerMessageIds: string[] }>;
  abort(reason?: string): Promise<void>;
}

export interface InteractiveCardRef {
  channelId: string;
  messageId: string;
  chatId: string;
}

export interface ApprovalPrompt {
  requestId: string;
  botId: string;
  toolTitle: string;
  toolKind?: string;
  inputSummary: string;
  options: AcpPermissionOption[];
}

export interface ApprovalDecision {
  outcome: 'selected' | 'cancelled';
  optionId?: string;
  label?: string;
}

export interface QuestionPrompt {
  requestId: string;
  botId: string;
  title: string;
  prompt: string;
  options: Array<{ id: string; label: string; description?: string }>;
}

export interface QuestionAnswer {
  action: 'accept' | 'cancel';
  selectedOptionId?: string;
  text?: string;
}

export interface EvolutionProposalView {
  id: string;
  botId: string;
  targetType: 'skill_create' | 'skill_patch' | 'rule_update';
  targetName: string;
  rationale: string;
  diffText: string;
  fullContent: string;
}

export interface OutboundArtifact {
  filePath: string;
  fileName: string;
  kind: 'image' | 'file';
  caption?: string;
}

export interface MenuState {
  botId: string;
  botName: string;
  sessionId: string | null;
  sessionTitle: string;
  approvalPolicy: 'strict' | 'smart' | 'turbo';
  configOptions: AcpConfigOption[];
  memoryCount: number;
  skillCount: number;
  pendingProposals: number;
}

export interface CardActionEvent {
  actionId: string;
  channelId: string;
  chatId: string;
  messageId: string;
  operatorId: string;
  value: Record<string, unknown>;
  selectedOption?: string;
}
