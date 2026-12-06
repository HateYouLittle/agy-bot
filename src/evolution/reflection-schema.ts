import { z } from 'zod';

export const ReflectionOutputSchema = z.object({
  summary: z.string().default(''),
  memory_ops: z
    .array(
      z.object({
        op: z.enum(['upsert', 'delete']),
        category: z.string().default('general'),
        key: z.string().min(1),
        content: z.string().default(''),
        salience: z.number().min(0).max(1).default(0.7),
      }),
    )
    .default([]),
  user_profile_ops: z
    .array(
      z.object({
        op: z.enum(['upsert', 'delete']),
        category: z.string().default('preferences'),
        key: z.string().min(1),
        content: z.string().default(''),
        salience: z.number().min(0).max(1).default(0.8),
      }),
    )
    .default([]),
  skill_proposals: z
    .array(
      z.object({
        action: z.enum(['create', 'patch']),
        name: z.string().min(1),
        description: z.string().default(''),
        rationale: z.string().min(1),
        content: z.string().min(1),
      }),
    )
    .default([]),
  rule_proposals: z
    .array(
      z.object({
        name: z.string().min(1),
        rationale: z.string().min(1),
        content: z.string().min(1),
      }),
    )
    .default([]),
});

export type ReflectionOutput = z.infer<typeof ReflectionOutputSchema>;

export const REFLECTION_JSON_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    summary: { type: 'string' },
    memory_ops: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          op: { type: 'string', enum: ['upsert', 'delete'] },
          category: { type: 'string' },
          key: { type: 'string' },
          content: { type: 'string' },
          salience: { type: 'number' },
        },
        required: ['op', 'key'],
      },
    },
    user_profile_ops: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          op: { type: 'string', enum: ['upsert', 'delete'] },
          category: { type: 'string' },
          key: { type: 'string' },
          content: { type: 'string' },
          salience: { type: 'number' },
        },
        required: ['op', 'key'],
      },
    },
    skill_proposals: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['create', 'patch'] },
          name: { type: 'string' },
          description: { type: 'string' },
          rationale: { type: 'string' },
          content: { type: 'string' },
        },
        required: ['action', 'name', 'rationale', 'content'],
      },
    },
    rule_proposals: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          rationale: { type: 'string' },
          content: { type: 'string' },
        },
        required: ['name', 'rationale', 'content'],
      },
    },
  },
  required: ['summary', 'memory_ops', 'user_profile_ops', 'skill_proposals', 'rule_proposals'],
};
