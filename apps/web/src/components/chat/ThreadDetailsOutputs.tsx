import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useGT } from "gt-react";
import { FileTextIcon, ImageIcon } from "lucide-react";
import { useState } from "react";

import { useAssetUrls } from "../../assets/assetUrls";
import { selectMessageImageResources } from "../../session-logic";
import type { ChatFileAttachment } from "../../types";
import { buildExpandedImagePreview, type ExpandedImagePreview } from "./ExpandedImagePreview";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import { collectThreadOutputs } from "./ThreadDetailsOutputs.logic";
import {
  THREAD_DETAILS_PANEL_ICON_CLASS,
  THREAD_DETAILS_PANEL_LABEL_CLASS,
} from "./threadDetailsPanelStyles";
import { ThreadDetailsSection } from "./ThreadDetailsSection";

const COLLAPSED_COUNT = 5;

export interface ThreadDetailsOutputsInput {
  /** The thread's loaded timeline rows; outputs are collected only while this block shows. */
  readonly rows: Parameters<typeof collectThreadOutputs>[0];
  /** Older history is not loaded, so earlier outputs may be missing from the list. */
  readonly hasMoreHistory: boolean;
  readonly onFileOpen: (attachment: ChatFileAttachment) => void;
  readonly onImageExpand: (preview: ExpandedImagePreview) => void;
}

export function ThreadDetailsOutputs({
  environmentId,
  rows,
  hasMoreHistory,
  onFileOpen,
  onImageExpand,
}: ThreadDetailsOutputsInput & { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const [expanded, setExpanded] = useState(false);
  const outputs = collectThreadOutputs(rows);
  const imageAttachments = outputs.flatMap((output) =>
    output.kind === "image" ? [output.attachment] : [],
  );
  const resources = selectMessageImageResources(imageAttachments);
  const urls = useAssetUrls(environmentId, resources);
  if (outputs.length === 0) return null;
  const urlById = new Map(
    resources.flatMap((resource, index) => {
      const url = urls[index];
      return url ? [[resource.attachmentId, url] as const] : [];
    }),
  );
  const images = imageAttachments.map((image) => {
    const previewUrl = urlById.get(image.id);
    return previewUrl === undefined ? image : { ...image, previewUrl };
  });
  const shown = expanded ? outputs : outputs.slice(0, COLLAPSED_COUNT);
  const hidden = outputs.length - shown.length;

  return (
    <ThreadDetailsSection headingId="thread-details-outputs-heading" title={gt`Outputs`}>
      <ul className="flex flex-col">
        {shown.map((output) => {
          const preview =
            output.kind === "image"
              ? buildExpandedImagePreview(images, output.attachment.id)
              : null;
          const unavailable = output.kind === "image" && preview === null;
          const Icon = output.kind === "image" ? ImageIcon : FileTextIcon;
          return (
            <li key={output.attachment.id} className="min-w-0">
              <ThreadDetailsControl
                part="row"
                className="w-full justify-start"
                disabled={unavailable}
                title={unavailable ? gt`This image has no preview yet.` : output.attachment.name}
                onClick={() => {
                  if (output.kind === "file") onFileOpen(output.attachment);
                  else if (preview !== null) onImageExpand(preview);
                }}
              >
                <Icon className={THREAD_DETAILS_PANEL_ICON_CLASS} aria-hidden />
                <span className={`min-w-0 truncate ${THREAD_DETAILS_PANEL_LABEL_CLASS}`}>
                  {output.attachment.name}
                </span>
              </ThreadDetailsControl>
            </li>
          );
        })}
      </ul>
      {hidden > 0 || expanded ? (
        <ThreadDetailsControl
          part="row"
          size="xs"
          variant="ghost-muted"
          className="w-full justify-start"
          aria-expanded={expanded}
          onClick={() => setExpanded((value) => !value)}
        >
          {expanded ? gt`Show less` : gt`Show ${{ count: hidden }} more`}
        </ThreadDetailsControl>
      ) : null}
      {hasMoreHistory ? (
        <p className="px-2.5 pt-1 text-xs text-muted-foreground">
          {gt`Outputs in earlier, unloaded history are not listed.`}
        </p>
      ) : null}
    </ThreadDetailsSection>
  );
}
