import type { EarlyTerminateCondition } from "../tag-helpers.ts";

export type HookHarness = "copilot" | "claude";
export type HookEvent = "pre" | "post";
export type NormalizedToolCall = { toolName: string; args: unknown; sessionId: string };

export const SUPPORTED_CONDITION_TYPES: readonly EarlyTerminateCondition["type"][];
export function compilePattern(pattern: string): RegExp;
export function normalizePayload(payload: Record<string, unknown>): NormalizedToolCall;
export function serializeArgs(args: unknown): string;
export function evaluateConditions(
  conditions: EarlyTerminateCondition[],
  event: HookEvent,
  call: NormalizedToolCall,
  toolCallCount: number,
): string | undefined;
export function buildStopHint(reason: string): string;
export function buildStopOutput(harness: HookHarness, event: HookEvent, reason: string): Record<string, unknown>;
export function run(argv: string[], stdin: string): Record<string, unknown> | undefined;
