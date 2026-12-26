import type { PermissionMode, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { MessageId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2RemoteControlStatus } from "@t3tools/contracts/orchestrationV2";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

export interface ClaudeRemotePrompt {
  readonly uuid: string;
  /** Derived from Claude's uuid, so a replayed frame can never add the message twice. */
  readonly messageId: MessageId;
  readonly text: string;
}

const REMOTE_IMAGE_TEXT = "[Image sent from the Claude app]";

/** `--replay-user-messages` echoes every prompt the CLI takes in, T3's own included. */
export function isClaudePromptReplay(message: SDKMessage): boolean {
  if (message.type !== "user" || !("isReplay" in message) || message.isReplay !== true) {
    return false;
  }
  const { content } = message.message;
  return !(typeof content === "string" && content.startsWith("<local-command-"));
}

/** A prompt a person typed in the Claude app. The caller drops T3's own echoes first. */
export function claudeRemotePrompt(message: SDKMessage): ClaudeRemotePrompt | null {
  if (
    message.type !== "user" ||
    !isClaudePromptReplay(message) ||
    message.parent_tool_use_id !== null ||
    message.isSynthetic === true ||
    message.origin?.kind !== "human" ||
    message.uuid === undefined
  ) {
    return null;
  }
  const { content } = message.message;
  const text =
    typeof content === "string"
      ? content
      : content
          .flatMap((block) =>
            block.type === "text"
              ? [block.text]
              : block.type === "image"
                ? [REMOTE_IMAGE_TEXT]
                : [],
          )
          .join("\n\n");
  return {
    uuid: message.uuid,
    messageId: MessageId.make(`message:claude-remote:${message.uuid}`),
    text,
  };
}

const PERMISSION_MODE_REACH: Readonly<Record<string, number>> = {
  plan: 0,
  dontAsk: 0,
  default: 1,
  acceptEdits: 2,
  auto: 3,
  bypassPermissions: 4,
};

/** A mode this build does not know counts as looser. */
export function loosensClaudePermissionMode(from: PermissionMode, to: PermissionMode): boolean {
  return (PERMISSION_MODE_REACH[to] ?? 5) > (PERMISSION_MODE_REACH[from] ?? 0);
}

const BridgeState = Schema.Struct({
  type: Schema.Literal("system"),
  subtype: Schema.Literal("bridge_state"),
  state: Schema.String,
  failure_kind: Schema.optional(Schema.Unknown),
  detail: Schema.optional(Schema.Unknown),
});
const decodeBridgeState = Schema.decodeUnknownOption(BridgeState);

/** The SDK does not type this frame. Null for every other frame. */
export function claudeBridgeStatus(message: unknown): OrchestrationV2RemoteControlStatus | null {
  const frame = Option.getOrUndefined(decodeBridgeState(message));
  if (frame === undefined) return null;
  switch (frame.state) {
    case "connected":
      return { state: "connected" };
    case "policy_disabled":
      return { state: "failed", reason: "managed" };
    case "failed":
      return {
        state: "failed",
        reason:
          frame.failure_kind === "auth"
            ? "signed_out"
            : claudeRemoteControlFailureReason(
                typeof frame.detail === "string" ? frame.detail : "",
              ),
      };
    default:
      return { state: "connecting" };
  }
}

/** Claude Code explains a refusal only in prose, so an unrecognized one stays a plain error. */
export function claudeRemoteControlFailureReason(message: string): string {
  // First: offline, Claude says it could not verify a policy, which is not the policy refusing.
  if (/network|couldn't verify|could not verify|offline|timed? ?out/iu.test(message)) {
    return "error";
  }
  if (/organization'?s policy|managed setting/iu.test(message)) return "managed";
  if (/sign(?:ed)? ?in|log ?in|claude auth|oauth|subscription|token/iu.test(message)) {
    return "signed_out";
  }
  if (/unsupported|unknown (?:control )?request|not supported|isn't enabled/iu.test(message)) {
    return "unsupported";
  }
  return "error";
}

const ClaudeSessionRecord = Schema.fromJsonString(
  Schema.Struct({
    pid: Schema.Int,
    sessionId: Schema.String,
    bridgeSessionId: Schema.optional(Schema.NullOr(Schema.String)),
  }),
);
const decodeSessionRecord = Schema.decodeUnknownOption(ClaudeSessionRecord);

/**
 * The process holding this conversation's Remote Control entry, from one of Claude Code's
 * `sessions/<pid>.json` files. Connecting takes the entry over, so T3 leaves it to its holder.
 */
export function claudeRemoteControlHolder(record: string, sessionId: string): number | null {
  const entry = Option.getOrUndefined(decodeSessionRecord(record));
  return entry?.sessionId === sessionId && entry.bridgeSessionId ? entry.pid : null;
}
