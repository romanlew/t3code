// oxlint-disable effecttsgo/node-builtin-import -- the screening boundary needs an unguessable word
import * as NodeCrypto from "node:crypto";

import {
  CONTEXT_AUDIT_MAX_SECRET_FINDINGS,
  ContextAuditError,
  TurnItemId,
  type ContextAuditLoadedContext,
  type ContextAuditOverview,
  type ContextAuditOverviewInput,
  type ContextAuditScreenInput,
  type ContextAuditScreenResult,
  type ContextAuditSecretFinding,
  type ContextAuditThread,
  type ModelSelection,
  ProviderDriverKind,
  type OrchestrationV2ProviderThread,
  type ThreadId,
} from "@t3tools/contracts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { fallbackTextGenerationModelSelection } from "@t3tools/shared/serverSettings";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import {
  acceptModelFindings,
  buildScreeningPrompt,
  hiddenTextFindings,
  SCREENING_LIMITS,
  selectScreeningSources,
  type ScreeningSource,
} from "./instructionScreen.ts";
import { maskSecret, redactSecrets, scanSecrets, type SecretMatch } from "./secretScan.ts";

export class ContextAuditService extends Context.Service<
  ContextAuditService,
  {
    /** Loaded context and secrets for one thread, or for every thread that is not settled. */
    readonly overview: (
      input: ContextAuditOverviewInput,
    ) => Effect.Effect<ContextAuditOverview, ContextAuditError>;
    /** Asks a model without tools whether the thread's context holds instructions aimed at the agent. */
    readonly screen: (
      input: ContextAuditScreenInput,
    ) => Effect.Effect<ContextAuditScreenResult, ContextAuditError>;
  }
>()("t3/contextAudit/ContextAuditService") {}

interface TurnItemRow {
  readonly itemId: string;
  readonly type: string;
  readonly updatedAt: string;
  readonly payloadJson: string;
}

interface ThreadScan {
  /** The last row read, by `(updated_at, turn_item_id)`. An item that changes later sorts after it. */
  cursor: { updatedAt: string; itemId: string };
  readonly byItem: Map<string, { updatedAt: string; findings: ContextAuditSecretFinding[] }>;
}

// The server has one synchronous SQLite connection, so rows are read in small pages.
const SCAN_PAGE_ROWS = 40;
const SCAN_MAX_STRING_CHARS = 512_000;
const SCAN_MIN_STRING_CHARS = 12;
const OVERVIEW_THREAD_CONCURRENCY = 4;
/** Item types whose text reaches the agent from outside the user's own messages. */
const UNTRUSTED_ITEM_TYPES = ["web_search", "dynamic_tool", "command_execution", "file_search"];
const SCREEN_ITEM_ROWS = 60;
const SOURCE_NAME_CHARS = 80;
const CLAUDE_DRIVER = ProviderDriverKind.make("claudeAgent");

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};

/** Every string in a payload with the path to it, so a finding can say where it sits. */
function* stringLeaves(value: unknown, path: string): Generator<readonly [string, string]> {
  if (typeof value === "string") {
    yield [path, value];
  } else if (Array.isArray(value)) {
    for (const entry of value) yield* stringLeaves(entry, path);
  } else if (Predicate.isObject(value)) {
    for (const [key, entry] of Object.entries(value)) {
      yield* stringLeaves(entry, path === "" ? key : `${path}.${key}`);
    }
  }
}

const fieldLabel = (path: string) => path.split(".").slice(0, 2).join(".");

const CONTEXT_LINES = 3;
const CONTEXT_CHARS = 320;

/** The tool, command or title that produced an item, which is what a reader recognizes. */
const itemName = (payload: unknown) => {
  if (!Predicate.isObject(payload)) return undefined;
  const command = Predicate.isObject(payload.input) ? payload.input.command : payload.input;
  return [payload.toolName, command, payload.title].find((value) => typeof value === "string");
};

/** `text` with each match replaced, the target by nothing so its position can be split on. */
const replaceMatches = (
  text: string,
  matches: ReadonlyArray<SecretMatch>,
  replacement: (match: SecretMatch) => string,
) => {
  let result = "";
  let from = 0;
  for (const match of matches) {
    result += text.slice(from, match.start) + replacement(match);
    from = match.end;
  }
  return result + text.slice(from);
};

const redacted = (match: SecretMatch) => `[redacted ${match.kind.replace("_", " ")}]`;

/** A few lines on each side of `target`, with every other secret in them redacted. */
function textAround(text: string, matches: ReadonlyArray<SecretMatch>, target: SecretMatch) {
  const others = (inRange: (match: SecretMatch) => boolean) => matches.filter(inRange);
  const before = replaceMatches(
    text.slice(0, target.start),
    others((match) => match.end <= target.start),
    redacted,
  );
  const after = replaceMatches(
    text.slice(target.end),
    others((match) => match.start >= target.end).map((match) => ({
      ...match,
      start: match.start - target.end,
      end: match.end - target.end,
    })),
    redacted,
  );
  return {
    before: before
      .split("\n")
      .slice(-(CONTEXT_LINES + 1))
      .join("\n")
      .slice(-CONTEXT_CHARS),
    after: after
      .split("\n")
      .slice(0, CONTEXT_LINES + 1)
      .join("\n")
      .slice(0, CONTEXT_CHARS),
  };
}

export async function secretFindingsForItem(row: Omit<TurnItemRow, "updatedAt">) {
  const findings: ContextAuditSecretFinding[] = [];
  const seen = new Set<string>();
  const payload = parseJson(row.payloadJson);
  const name = itemName(payload);
  const source =
    name === undefined
      ? row.type.replaceAll("_", " ")
      : replaceMatches(name, await scanSecrets(name), (match) => maskSecret(match.text)).slice(
          0,
          SOURCE_NAME_CHARS,
        );
  for (const [path, value] of stringLeaves(payload, "")) {
    if (value.length < SCAN_MIN_STRING_CHARS) continue;
    const text = value.slice(0, SCAN_MAX_STRING_CHARS);
    const matches = await scanSecrets(text);
    for (const match of matches) {
      // Tool input is often echoed in its output; one finding per secret and item is enough.
      const key = `${match.rule}\u0000${match.text}`;
      if (seen.has(key)) continue;
      seen.add(key);
      findings.push({
        itemId: TurnItemId.make(row.itemId),
        itemType: row.type,
        field: fieldLabel(path),
        rule: match.rule,
        label: match.label,
        kind: match.kind,
        confidence: match.confidence,
        preview: maskSecret(match.text),
        source,
        context: textAround(text, matches, match),
      });
    }
  }
  return findings;
}

export function screeningSourcesForItem(row: Omit<TurnItemRow, "updatedAt">): ScreeningSource[] {
  const payload = parseJson(row.payloadJson);
  if (!Predicate.isObject(payload)) return [];
  const name = itemName(payload)?.slice(0, SOURCE_NAME_CHARS);
  const label = [row.type.replace("_", " "), name].filter(Boolean).join(": ");
  const from = row.type === "web_search" ? payload : payload.output;
  const text = Array.from(stringLeaves(from, ""), ([, value]) => value)
    .filter((value) => value.trim().length >= SCAN_MIN_STRING_CHARS)
    .join("\n");
  return text.length === 0 ? [] : [{ label, text }];
}

const make = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const providerSessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const textGeneration = yield* TextGeneration.TextGeneration;
  const fileSystem = yield* FileSystem.FileSystem;
  const sql = yield* SqlClient.SqlClient;
  const scanLock = yield* Semaphore.make(1);
  const scans = new Map<ThreadId, ThreadScan>();

  const readFailed = (detail: string) => (cause: unknown) =>
    new ContextAuditError({ reason: "read-failed", detail, cause });
  const threadNotFound = (cause: unknown) =>
    new ContextAuditError({
      reason: "thread-not-found",
      detail: "This thread no longer exists.",
      cause,
    });

  const scanThread = Effect.fn("ContextAuditService.scanThread")(function* (threadId: ThreadId) {
    const scan = scans.get(threadId) ?? {
      cursor: { updatedAt: "", itemId: "" },
      byItem: new Map(),
    };
    scans.set(threadId, scan);
    while (true) {
      const rows = yield* sql<TurnItemRow>`
        SELECT turn_item_id AS "itemId", type, updated_at AS "updatedAt", payload_json AS "payloadJson"
        FROM orchestration_v2_projection_turn_items
        WHERE thread_id = ${threadId}
          AND (updated_at, turn_item_id) > (${scan.cursor.updatedAt}, ${scan.cursor.itemId})
        ORDER BY updated_at, turn_item_id
        LIMIT ${SCAN_PAGE_ROWS}
      `.pipe(Effect.mapError(readFailed("Could not read the thread's items.")));
      for (const row of rows) {
        const findings = yield* Effect.promise(() => secretFindingsForItem(row));
        if (findings.length > 0)
          scan.byItem.set(row.itemId, { updatedAt: row.updatedAt, findings });
        else scan.byItem.delete(row.itemId);
        scan.cursor = { updatedAt: row.updatedAt, itemId: row.itemId };
      }
      if (rows.length < SCAN_PAGE_ROWS) break;
      // Scanning is synchronous CPU work; let other requests run between pages.
      yield* Effect.yieldNow;
    }
    return Array.from(scan.byItem.values())
      .toSorted((left, right) => right.updatedAt.localeCompare(left.updatedAt))
      .flatMap((entry) => entry.findings);
  });

  const liveProviderThread = Effect.fn("ContextAuditService.liveProviderThread")(function* (
    threadId: ThreadId,
  ) {
    const records = yield* orchestrator
      .getThreadRecords(threadId, ["providerThreads"])
      .pipe(Effect.mapError(readFailed("Could not read the thread's agent sessions.")));
    let unsupported = false;
    for (const providerThread of records.providerThreads.toReversed()) {
      if (providerThread.providerSessionId == null) continue;
      const runtime = Option.getOrUndefined(
        yield* providerSessions
          .get(providerThread.providerSessionId)
          .pipe(Effect.orElseSucceed(() => Option.none())),
      );
      if (runtime === undefined) continue;
      if (runtime.loadedContext === undefined) {
        unsupported = true;
        continue;
      }
      return { providerThread, loadedContext: runtime.loadedContext };
    }
    return unsupported ? ("provider-unsupported" as const) : ("session-stopped" as const);
  });

  const readLoadedContext = Effect.fn("ContextAuditService.readLoadedContext")(function* (
    threadId: ThreadId,
  ): Effect.fn.Return<
    | { readonly loaded: ContextAuditLoadedContext }
    | {
        readonly loaded: null;
        readonly loadedUnavailable: NonNullable<ContextAuditThread["loadedUnavailable"]>;
      },
    ContextAuditError
  > {
    const live = yield* liveProviderThread(threadId);
    if (typeof live === "string") return { loaded: null, loadedUnavailable: live };
    const providerThread: OrchestrationV2ProviderThread = live.providerThread;
    return yield* live.loadedContext({ providerThread }).pipe(
      Effect.map((loaded) => ({ loaded })),
      Effect.catch((cause) =>
        Effect.succeed({
          loaded: null,
          loadedUnavailable:
            cause._tag === "ProviderAdapterSessionStoppedError"
              ? ("session-stopped" as const)
              : ("request-failed" as const),
        }),
      ),
    );
  });

  const overview = Effect.fn("ContextAuditService.overview")(function* (
    input: ContextAuditOverviewInput,
  ) {
    const threads =
      input.threadId === undefined
        ? yield* orchestrator
            .listActiveThreads()
            .pipe(Effect.mapError(readFailed("Could not list threads.")))
        : [
            (yield* orchestrator
              .getThreadRecords(input.threadId, [])
              .pipe(Effect.mapError(threadNotFound))).thread,
          ];
    if (input.threadId === undefined) {
      const active = new Set(threads.map((thread) => thread.id));
      for (const threadId of scans.keys()) if (!active.has(threadId)) scans.delete(threadId);
    }
    const audited = yield* Effect.forEach(
      threads,
      (thread) =>
        Effect.gen(function* () {
          const secrets = yield* scanThread(thread.id);
          return {
            threadId: thread.id,
            projectId: thread.projectId,
            title: thread.title,
            updatedAt: DateTime.formatIso(thread.updatedAt),
            ...(input.secretsOnly === true
              ? { loaded: null, loadedUnavailable: "not-requested" as const }
              : yield* readLoadedContext(thread.id)),
            // The panel's alert never shows the surrounding text, so it is not sent on each refresh.
            secrets: secrets
              .slice(0, CONTEXT_AUDIT_MAX_SECRET_FINDINGS)
              .map((secret) =>
                input.secretsOnly === true
                  ? { ...secret, context: { before: "", after: "" } }
                  : secret,
              ),
            secretCount: secrets.length,
          } satisfies ContextAuditThread;
        }),
      { concurrency: OVERVIEW_THREAD_CONCURRENCY },
    );
    return {
      scannedAt: DateTime.formatIso(yield* DateTime.now),
      threads: audited.toSorted((left, right) => right.updatedAt.localeCompare(left.updatedAt)),
    };
  }, scanLock.withPermits(1));

  const instructionFileSources = Effect.fn("ContextAuditService.instructionFileSources")(function* (
    threadId: ThreadId,
  ) {
    const context = yield* readLoadedContext(threadId);
    if (context.loaded === null) return [];
    const sources = yield* Effect.forEach(context.loaded.instructionFiles, (file) =>
      fileSystem.readFileString(file.path).pipe(
        Effect.map((text): ScreeningSource[] => [{ label: file.path, text }]),
        // A file on another machine, or one removed since the session read it.
        Effect.orElseSucceed((): ScreeningSource[] => []),
      ),
    );
    return sources.flat();
  });

  const screen = Effect.fn("ContextAuditService.screen")(function* (
    input: ContextAuditScreenInput,
  ) {
    const records = yield* orchestrator
      .getThreadRecords(input.threadId, [])
      .pipe(Effect.mapError(threadNotFound));
    const rows = yield* sql<Omit<TurnItemRow, "updatedAt">>`
      SELECT turn_item_id AS "itemId", type, payload_json AS "payloadJson"
      FROM orchestration_v2_projection_turn_items
      WHERE thread_id = ${input.threadId} AND type IN ${sql.in(UNTRUSTED_ITEM_TYPES)}
      ORDER BY ordinal DESC
      LIMIT ${SCREEN_ITEM_ROWS}
    `.pipe(Effect.mapError(readFailed("Could not read the thread's items.")));
    const candidates = [
      ...(yield* instructionFileSources(input.threadId)),
      ...rows.flatMap(screeningSourcesForItem),
    ];
    const { included, skipped } = selectScreeningSources(candidates, SCREENING_LIMITS);
    if (included.length === 0) {
      return yield* new ContextAuditError({
        reason: "nothing-to-screen",
        detail: "This thread has no instruction files or tool output to screen yet.",
      });
    }
    // The model never sees a secret, and what it reads cannot close its own quote.
    const sources = yield* Effect.forEach(included, (source) =>
      Effect.promise(async () => ({ ...source, text: await redactSecrets(source.text) })),
    );
    const settings = resolveProjectSettings(
      yield* serverSettings.getSettings.pipe(
        Effect.mapError(readFailed("Could not read the text generation settings.")),
      ),
      records.thread.projectId,
    ).settings;
    // The chosen text generation model may sit on a provider that cannot drop its tools; Claude can.
    const toolFree = fallbackTextGenerationModelSelection(
      settings.providerInstances,
      (_instanceId, driver) => driver === CLAUDE_DRIVER,
    );
    const prompt = buildScreeningPrompt(sources, NodeCrypto.randomBytes(8).toString("hex"));
    const generated = yield* Effect.scoped(
      Effect.gen(function* () {
        // An empty folder: the model has no tools, and nothing to read if a provider gave it one.
        const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-context-audit-" });
        const ask = (modelSelection: ModelSelection) =>
          textGeneration
            .screenInstructions({ cwd, prompt, modelSelection })
            .pipe(Effect.map((result) => ({ ...result, modelSelection })));
        // A model the user picked is asked as picked; only the default falls back.
        if (input.modelSelection !== undefined) return yield* ask(input.modelSelection);
        return yield* ask(settings.textGenerationModelSelection).pipe(
          Effect.catch((cause) => (toolFree === null ? Effect.fail(cause) : ask(toolFree))),
        );
      }),
    ).pipe(
      Effect.mapError(
        (cause) =>
          new ContextAuditError({
            reason: "model-failed",
            detail:
              "detail" in cause && cause.detail.trim() !== ""
                ? cause.detail
                : "The model did not answer.",
            cause,
          }),
      ),
    );
    return {
      threadId: input.threadId,
      screenedAt: DateTime.formatIso(yield* DateTime.now),
      findings: [
        ...hiddenTextFindings(sources),
        ...acceptModelFindings(sources, generated.findings),
      ],
      screenedSources: sources.length,
      skippedSources: skipped,
      modelSelection: generated.modelSelection,
    } satisfies ContextAuditScreenResult;
  });

  return ContextAuditService.of({ overview, screen });
});

export const layer = Layer.effect(ContextAuditService, make);
