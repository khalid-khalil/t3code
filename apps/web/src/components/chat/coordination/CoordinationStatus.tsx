import { cn } from "../../../lib/utils";
import { STATUS_TONE_DOT_CLASS, type StatusTone } from "./coordinationWork.logic";

/** A solid dot beside its words; the dot is decoration, the text is the status. */
export function CoordinationStatus({
  tone,
  label,
  className,
}: {
  readonly tone: StatusTone;
  readonly label: string;
  readonly className?: string;
}) {
  return (
    <span className={cn("inline-flex min-w-0 items-center gap-1.5", className)}>
      <span
        aria-hidden
        className={cn("size-2 shrink-0 rounded-full", STATUS_TONE_DOT_CLASS[tone])}
      />
      <span className="truncate">{label}</span>
    </span>
  );
}
