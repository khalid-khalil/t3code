import type { ChatFileAttachment, ChatImageAttachment } from "../../types";

export type ThreadOutput =
  | { readonly kind: "image"; readonly attachment: ChatImageAttachment }
  | { readonly kind: "file"; readonly attachment: ChatFileAttachment };

interface OutputSourceItem {
  readonly type: string;
  readonly attachments?: ReadonlyArray<{ readonly type: string; readonly id: string }> | undefined;
}

/**
 * Files and images the agent attached to its own replies, newest first. Only attachments count:
 * they belong to the thread for certain, while paths or images named in reply text may be
 * anything the agent mentioned.
 */
export function collectThreadOutputs(
  rows: ReadonlyArray<{ readonly item: OutputSourceItem }>,
): ReadonlyArray<ThreadOutput> {
  const outputs: ThreadOutput[] = [];
  const seen = new Set<string>();
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const item = rows[index]!.item;
    if (item.type !== "assistant_message") continue;
    for (const attachment of item.attachments ?? []) {
      if (seen.has(attachment.id)) continue;
      if (attachment.type !== "image" && attachment.type !== "file") continue;
      seen.add(attachment.id);
      // The projection's attachments are the contract types these web types extend.
      outputs.push(
        attachment.type === "image"
          ? { kind: "image", attachment: attachment as ChatImageAttachment }
          : { kind: "file", attachment: attachment as ChatFileAttachment },
      );
    }
  }
  return outputs;
}
