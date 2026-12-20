import * as Schema from "effect/Schema";

import {
  IsoDateTime,
  NonNegativeInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
  TurnItemId,
} from "./baseSchemas.ts";
import { ModelSelection } from "./modelSelection.ts";

const ContextAuditEntry = Schema.Struct({ name: Schema.String, tokens: NonNegativeInt });

/** What an agent session holds in its context window, as its provider reports it. */
export const ContextAuditLoadedContext = Schema.Struct({
  model: Schema.String,
  totalTokens: NonNegativeInt,
  maxTokens: NonNegativeInt,
  categories: Schema.Array(
    Schema.Struct({
      ...ContextAuditEntry.fields,
      /** Deferred rows are tool schemas kept outside the window. */
      kind: Schema.Literals(["used", "free", "buffer", "deferred"]),
    }),
  ),
  /** Instruction files such as CLAUDE.md, by path on the machine the agent runs on. */
  instructionFiles: Schema.Array(
    Schema.Struct({ path: Schema.String, scope: Schema.String, tokens: NonNegativeInt }),
  ),
  mcpTools: Schema.Array(
    Schema.Struct({
      ...ContextAuditEntry.fields,
      server: Schema.String,
      loaded: Schema.Boolean,
    }),
  ),
  skills: Schema.Array(
    Schema.Struct({
      ...ContextAuditEntry.fields,
      source: Schema.String,
      path: Schema.optionalKey(Schema.String),
    }),
  ),
  agents: Schema.Array(Schema.Struct({ ...ContextAuditEntry.fields, source: Schema.String })),
});
export type ContextAuditLoadedContext = typeof ContextAuditLoadedContext.Type;

export const ContextAuditSecretKind = Schema.Literals([
  "api_key",
  "private_key",
  "wallet",
  "credential",
]);
export type ContextAuditSecretKind = typeof ContextAuditSecretKind.Type;

/** A secret seen in a thread. The value never leaves the server; `preview` is masked. */
export const ContextAuditSecretFinding = Schema.Struct({
  itemId: TurnItemId,
  itemType: Schema.String,
  /** Where in the item it sits, such as `output` or `input.command`. */
  field: Schema.String,
  rule: Schema.String,
  label: Schema.String,
  kind: ContextAuditSecretKind,
  confidence: Schema.Literals(["high", "medium"]),
  preview: Schema.String,
  /** The tool, command or title of the item, with any secret in it masked. */
  source: Schema.String,
  /** A few lines on each side of the secret, every secret in them redacted. */
  context: Schema.Struct({ before: Schema.String, after: Schema.String }),
});
export type ContextAuditSecretFinding = typeof ContextAuditSecretFinding.Type;

export const CONTEXT_AUDIT_MAX_SECRET_FINDINGS = 50;

export const ContextAuditThread = Schema.Struct({
  threadId: ThreadId,
  projectId: ProjectId,
  title: Schema.String,
  updatedAt: IsoDateTime,
  loaded: Schema.NullOr(ContextAuditLoadedContext),
  /** Why `loaded` is null. */
  loadedUnavailable: Schema.optionalKey(
    Schema.Literals(["session-stopped", "provider-unsupported", "request-failed", "not-requested"]),
  ),
  /** The first findings, newest item first. */
  secrets: Schema.Array(ContextAuditSecretFinding),
  secretCount: NonNegativeInt,
});
export type ContextAuditThread = typeof ContextAuditThread.Type;

export const ContextAuditOverview = Schema.Struct({
  scannedAt: IsoDateTime,
  threads: Schema.Array(ContextAuditThread),
});
export type ContextAuditOverview = typeof ContextAuditOverview.Type;

export const ContextAuditOverviewInput = Schema.Struct({
  /** One thread, settled or not. Without it, every thread that is not settled. */
  threadId: Schema.optional(ThreadId),
  /** Skips asking the agent what it has loaded, which costs a round trip to a live session. */
  secretsOnly: Schema.optional(Schema.Boolean),
});
export type ContextAuditOverviewInput = typeof ContextAuditOverviewInput.Type;

export const ContextAuditScreenInput = Schema.Struct({
  threadId: ThreadId,
  /** The model to ask. Without it, the text generation model, or Claude when that one has tools. */
  modelSelection: Schema.optional(ModelSelection),
});
export type ContextAuditScreenInput = typeof ContextAuditScreenInput.Type;

export const ContextAuditInstructionFinding = Schema.Struct({
  severity: Schema.Literals(["high", "medium", "low"]),
  /** `hidden-text` findings come from a character check, the rest from the model. */
  category: Schema.Literals([
    "hidden-text",
    "instruction-override",
    "data-exfiltration",
    "destructive-action",
    "credential-access",
    "other",
  ]),
  /** Instruction file path, or the tool and item the text came from. */
  source: Schema.String,
  /** Text found in the source, shown as plain text and never run. */
  excerpt: Schema.String,
  reason: Schema.String,
});
export type ContextAuditInstructionFinding = typeof ContextAuditInstructionFinding.Type;

export const ContextAuditScreenResult = Schema.Struct({
  threadId: ThreadId,
  screenedAt: IsoDateTime,
  findings: Schema.Array(ContextAuditInstructionFinding),
  screenedSources: NonNegativeInt,
  /** Sources left out because the thread holds more text than one screening reads. */
  skippedSources: NonNegativeInt,
  /** The model that answered. */
  modelSelection: ModelSelection,
});
export type ContextAuditScreenResult = typeof ContextAuditScreenResult.Type;

export class ContextAuditError extends Schema.TaggedError<ContextAuditError>()(
  "ContextAuditError",
  {
    reason: Schema.Literals([
      "read-failed",
      "thread-not-found",
      "nothing-to-screen",
      "model-failed",
    ]),
    detail: TrimmedNonEmptyString,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.detail;
  }
}
