import {
  isDelegatedAppThread,
  type OrchestrationV2RemoteControlStatus,
  threadWantsRemoteControl,
} from "@t3tools/contracts/orchestrationV2";
import { msg } from "gt-i18n";

export interface RemoteControlView {
  /** The user's choice, or what the default gives this thread. */
  readonly enabled: boolean;
  /** `waiting`: on, with no session yet. It connects with the next message. */
  readonly state: "off" | "waiting" | OrchestrationV2RemoteControlStatus["state"];
  readonly reason: string | null;
  readonly url: string | null;
}

/** Null where the thread's provider has no Remote Control, or an agent drives the thread. */
export function deriveRemoteControlView(input: {
  readonly thread: Parameters<typeof threadWantsRemoteControl>[0];
  readonly provider: { readonly supportsRemoteControl?: boolean | undefined } | null | undefined;
  readonly status: OrchestrationV2RemoteControlStatus | undefined;
}): RemoteControlView | null {
  if (input.provider?.supportsRemoteControl !== true || isDelegatedAppThread(input.thread)) {
    return null;
  }
  if (!threadWantsRemoteControl(input.thread)) {
    return { enabled: false, state: "off", reason: null, url: null };
  }
  return {
    enabled: true,
    state: input.status?.state ?? "waiting",
    reason: input.status?.reason ?? null,
    url: input.status?.url ?? null,
  };
}

export const REMOTE_CONTROL_STATE_LABELS = {
  off: msg("Remote Control off"),
  waiting: msg("Remote Control waiting"),
  connecting: msg("Remote Control connecting"),
  connected: msg("Remote Control connected"),
  failed: msg("Remote Control not connected"),
} as const satisfies Record<RemoteControlView["state"], string>;

export function remoteControlDetail(view: RemoteControlView) {
  switch (view.state) {
    case "off":
      return msg("This thread can only be used from T3 Code.");
    case "waiting":
      return msg("It connects when the next message starts a session.");
    case "connecting":
      return msg("The provider's apps can open this thread in a moment.");
    case "connected":
      return msg(
        "Anyone signed in to your provider account can read this thread and send to it, with the permission mode set here.",
      );
    case "failed":
      switch (view.reason) {
        case "in_use":
          return msg(
            "Another app on this machine has this session connected. Close it there, and T3 Code connects within 5 minutes.",
          );
        case "signed_out":
          return msg(
            "The provider asks you to sign in again on this machine. T3 Code tries again every 5 minutes.",
          );
        case "unsupported":
          return msg("The installed provider version can't do this. Update it, then try again.");
        case "managed":
          return msg("An administrator's policy keeps this off.");
        default:
          return msg("T3 Code tries again every 5 minutes.");
      }
  }
}
