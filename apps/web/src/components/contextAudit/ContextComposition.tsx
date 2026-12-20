import type { ContextAuditLoadedContext } from "@t3tools/contracts";
import { formatPercent, formatTokens } from "@t3tools/shared/usageFormat";
import { useLocale } from "gt-react";

import { cn } from "../../lib/utils";

// Fixed per category, so a colour means the same thing in the panel and on the page. Whole class
// names, so Tailwind finds them.
const CATEGORY_COLORS: Readonly<Record<string, string>> = {
  "System prompt": "bg-sky-500",
  "System tools": "bg-violet-500",
  "MCP tools": "bg-fuchsia-500",
  "MCP server instructions": "bg-pink-400",
  Skills: "bg-amber-500",
  "Custom agents": "bg-orange-500",
  "Memory files": "bg-emerald-500",
  Messages: "bg-blue-500",
};
const FALLBACK_COLORS = ["bg-teal-500", "bg-lime-500", "bg-rose-400", "bg-indigo-400"];

export interface ContextSegment {
  readonly name: string;
  readonly tokens: number;
  /** A background class. */
  readonly color: string;
}

/** The used categories, largest first, each with its colour. */
function contextSegments(loaded: ContextAuditLoadedContext): ReadonlyArray<ContextSegment> {
  let fallback = 0;
  return loaded.categories
    .filter((category) => category.kind === "used" && category.tokens > 0)
    .toSorted((left, right) => right.tokens - left.tokens)
    .map((category) => ({
      name: category.name,
      tokens: category.tokens,
      color:
        CATEGORY_COLORS[category.name] ??
        FALLBACK_COLORS[fallback++ % FALLBACK_COLORS.length] ??
        "bg-muted-foreground",
    }));
}

/** The window as a track; each category fills its share, the rest stays free. */
export function ContextCompositionBar({
  loaded,
  className,
}: {
  readonly loaded: ContextAuditLoadedContext;
  readonly className?: string;
}) {
  const max = Math.max(loaded.maxTokens, loaded.totalTokens, 1);
  return (
    // The legend carries every figure, so the bar itself is decoration.
    <div
      aria-hidden
      className={cn(
        "flex h-2 w-full gap-px overflow-hidden rounded-full bg-muted-foreground/15",
        className,
      )}
    >
      {contextSegments(loaded).map((segment) => (
        <span
          key={segment.name}
          className={cn("h-full min-w-0.5 first:rounded-s-full", segment.color)}
          style={{ width: `${(segment.tokens / max) * 100}%` }}
        />
      ))}
    </div>
  );
}

export function ContextLegend({
  loaded,
  className,
}: {
  readonly loaded: ContextAuditLoadedContext;
  readonly className?: string;
}) {
  const locale = useLocale();
  const max = Math.max(loaded.maxTokens, 1);
  return (
    <ul className={cn("grid gap-x-6 gap-y-1 text-xs", className)}>
      {contextSegments(loaded).map((segment) => (
        <li key={segment.name} className="flex min-w-0 items-center gap-2">
          <span aria-hidden className={cn("size-2 shrink-0 rounded-xs", segment.color)} />
          <span className="min-w-0 truncate text-muted-foreground">{segment.name}</span>
          <span className="ms-auto shrink-0 text-foreground tabular-nums">
            {formatTokens(segment.tokens, locale)}
          </span>
          <span className="w-10 shrink-0 text-end text-muted-foreground tabular-nums">
            {formatPercent(segment.tokens / max, undefined, locale)}
          </span>
        </li>
      ))}
    </ul>
  );
}
