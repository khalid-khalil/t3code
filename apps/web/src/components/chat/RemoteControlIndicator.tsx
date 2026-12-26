import { useAtomValue } from "@effect/atom-react";
import {
  deriveRemoteControlView,
  REMOTE_CONTROL_STATE_LABELS,
  remoteControlDetail,
  type RemoteControlView,
} from "@t3tools/client-runtime/state/remote-control";
import type { EnvironmentThreadStructure } from "@t3tools/client-runtime/state/shell";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { T, useGT, useMessages } from "gt-react";
import { SmartphoneIcon } from "lucide-react";

import { cn } from "~/lib/utils";
import { ensureLocalApi } from "~/localApi";
import { serverEnvironment } from "~/state/server";
import { useEnvironmentScope } from "~/state/session";
import { environmentThreadDetails, threadEnvironment } from "~/state/threads";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";

const DOT_CLASS: Record<RemoteControlView["state"], string> = {
  off: "bg-muted-foreground",
  waiting: "bg-muted-foreground",
  connecting: "bg-warning",
  connected: "bg-success",
  failed: "bg-destructive",
};

const selectThread = (detail: EnvironmentThreadStructure | null) =>
  detail?.projection.thread ?? null;
const selectStatus = (detail: EnvironmentThreadStructure | null) => {
  if (detail === null) return undefined;
  const { thread, providerThreads, providerSessions } = detail.projection;
  const active = providerThreads.find((row) => row.id === thread.activeProviderThreadId);
  return providerSessions.find((session) => session.id === active?.providerSessionId)
    ?.remoteControl;
};

/** Shown only while Remote Control is on; the thread menu turns it on. */
export function RemoteControlIndicator({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const m = useMessages();
  const detailAtom = environmentThreadDetails.quietThreadAtom(threadRef);
  const thread = useAtomValue(detailAtom, selectThread);
  const status = useAtomValue(detailAtom, selectStatus);
  const providers = useAtomValue(serverEnvironment.providersValueAtom(threadRef.environmentId));
  const view =
    thread === null
      ? null
      : deriveRemoteControlView({
          thread,
          provider: providers?.find((entry) => entry.instanceId === thread.providerInstanceId),
          status,
        });
  const canOperate = useEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope);
  const updateMetadata = useOrchestrationCommand(threadEnvironment.updateMetadata, {
    label: "turn off remote control",
  });
  if (view === null || !view.enabled) return null;
  const { url } = view;
  const label = m(REMOTE_CONTROL_STATE_LABELS[view.state]);
  return (
    <Popover>
      <PopoverTrigger
        render={<Button size="icon-xs" variant="ghost-muted" aria-label={label} title={label} />}
      >
        <span className="relative">
          <SmartphoneIcon aria-hidden className="size-3.5" />
          <span
            aria-hidden
            className={cn(
              "absolute -right-1 -bottom-0.5 size-1.5 rounded-full",
              DOT_CLASS[view.state],
            )}
          />
        </span>
      </PopoverTrigger>
      <PopoverPopup width="md" align="end">
        <div className="flex flex-col gap-3 text-sm">
          <div className="flex flex-col gap-1">
            <div className="flex items-center gap-2 font-medium">
              <span
                aria-hidden
                className={cn("size-2 shrink-0 rounded-full", DOT_CLASS[view.state])}
              />
              {label}
            </div>
            <p className="text-muted-foreground">{m(remoteControlDetail(view))}</p>
          </div>
          <div className="flex justify-end gap-2">
            <Button
              size="sm"
              variant="outline"
              disabled={!canOperate}
              onClick={() =>
                void updateMetadata({
                  environmentId: threadRef.environmentId,
                  input: { threadId: threadRef.threadId, remoteControl: false },
                })
              }
            >
              <T>Turn off</T>
            </Button>
            {url === null || view.state !== "connected" ? null : (
              <Button
                size="sm"
                aria-label={gt`Open this thread in the provider's web app`}
                onClick={() => void ensureLocalApi().shell.openExternal(url)}
              >
                <T>Open on the web</T>
              </Button>
            )}
          </div>
        </div>
      </PopoverPopup>
    </Popover>
  );
}
