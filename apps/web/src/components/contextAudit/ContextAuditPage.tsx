import {
  ProviderDriverKind,
  type ContextAuditInstructionFinding,
  type ContextAuditLoadedContext,
  type ContextAuditScreenResult,
  type ContextAuditThread,
  type EnvironmentId,
  type ModelSelection,
  type ProviderInstanceId,
  type ThreadId,
} from "@t3tools/contracts";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { pickModelSelection } from "@t3tools/shared/model";
import { fallbackTextGenerationModelSelection } from "@t3tools/shared/serverSettings";
import { formatPercent, formatTokens } from "@t3tools/shared/usageFormat";
import { useAtomValue } from "@effect/atom-react";
import { Link } from "@tanstack/react-router";
import { part, plural, T, useGT, useLocale, useMessages } from "gt-react";
import {
  BookOpenIcon,
  BotIcon,
  ChevronRightIcon,
  FileTextIcon,
  GaugeIcon,
  KeyRoundIcon,
  PlugIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
} from "lucide-react";
import { useState, type ReactNode } from "react";

import { useEnvironmentSettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { getTextGenerationModelOptionsByInstance } from "../../modelSelection";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { EMPTY_SERVER_PROVIDERS, serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { useTextGenerationTargets } from "../../textGenerators";
import { AppRouteModal, AppRouteModalClose } from "../AppRouteModal";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { SETTINGS_PICKER_TRIGGER_CLASSNAME, SettingsSection } from "../settings/settingsLayout";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "../ui/empty";
import { RefreshIcon } from "../ui/refresh-icon";
import { ScrollArea } from "../ui/scroll-area";
import { Skeleton } from "../ui/skeleton";
import { Spinner } from "../ui/spinner";
import {
  WorkspaceBreadcrumb,
  WorkspaceBreadcrumbItem,
  WorkspaceBreadcrumbSeparator,
  WorkspaceBreadcrumbText,
} from "../WorkspaceBreadcrumb";
import { WorkspacePageContainer } from "../WorkspacePageContainer";
import { ContextCompositionBar, ContextLegend } from "./ContextComposition";
import { SecretFindingRow } from "./SecretFinding";

const CLAUDE_DRIVER = ProviderDriverKind.make("claudeAgent");
const SECTION_ICON_CLASS = "size-4 text-muted-foreground";

type Screening =
  | { readonly state: "running" }
  | { readonly state: "done"; readonly result: ContextAuditScreenResult }
  | { readonly state: "failed"; readonly message: string };

export function ContextAuditPage(props: {
  /** Set together with `threadId` to audit one thread, which may live on another environment. */
  environmentId?: EnvironmentId | undefined;
  threadId?: ThreadId | undefined;
}) {
  const gt = useGT();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const environmentId = props.environmentId ?? primaryEnvironmentId;
  const threadId = props.threadId;
  const audit = useEnvironmentQuery(
    environmentId === null
      ? null
      : serverEnvironment.contextAudit({
          environmentId,
          input: threadId === undefined ? {} : { threadId },
        }),
  );
  const threads = audit.data?.threads ?? [];
  const only = threadId === undefined ? null : (threads[0] ?? null);

  return (
    <AppRouteModal label={gt`Context`}>
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <header className="flex min-h-12 shrink-0 items-center gap-2 border-b ps-5 pe-2">
          <WorkspaceBreadcrumb ariaLabel={gt`Context breadcrumb`}>
            <WorkspaceBreadcrumbItem current={only === null}>
              <h1>
                <T>Context</T>
              </h1>
            </WorkspaceBreadcrumbItem>
            {only === null ? null : (
              <>
                <WorkspaceBreadcrumbSeparator />
                <WorkspaceBreadcrumbItem current className="min-w-10">
                  <WorkspaceBreadcrumbText>
                    {only.title || gt`Untitled thread`}
                  </WorkspaceBreadcrumbText>
                </WorkspaceBreadcrumbItem>
              </>
            )}
          </WorkspaceBreadcrumb>
          <div className="ms-auto flex items-center gap-1">
            {only === null || environmentId === null ? null : (
              <Button
                size="xs"
                variant="outline"
                render={
                  <Link
                    to="/$environmentId/$threadId"
                    params={{ environmentId, threadId: only.threadId }}
                  />
                }
              >
                <T>Open thread</T>
              </Button>
            )}
            <Button
              size="icon-sm"
              variant="ghost"
              aria-label={gt`Scan again`}
              disabled={audit.isPending}
              onClick={audit.refresh}
            >
              <RefreshIcon refreshing={audit.isPending} />
            </Button>
            <AppRouteModalClose />
          </div>
        </header>

        <ScrollArea className="min-h-0 flex-1" observeContent>
          <WorkspacePageContainer className="gap-8">
            {environmentId === null || (audit.data === null && audit.isPending) ? (
              <div className="flex flex-col gap-3">
                <Skeleton className="h-28" />
                <Skeleton className="h-40" />
                <Skeleton className="h-24" />
              </div>
            ) : audit.data === null ? (
              <Empty>
                <EmptyHeader>
                  <EmptyTitle>
                    <T>Could not read the context</T>
                  </EmptyTitle>
                  <EmptyDescription>{audit.error ?? gt`The request failed.`}</EmptyDescription>
                </EmptyHeader>
              </Empty>
            ) : only !== null ? (
              <ThreadAudit environmentId={environmentId} thread={only} />
            ) : threads.length === 0 ? (
              <Empty>
                <EmptyHeader>
                  <EmptyTitle>
                    <T>No open threads</T>
                  </EmptyTitle>
                  <EmptyDescription>
                    <T>
                      Right-click a thread and choose Analyze context to see what it has loaded.
                    </T>
                  </EmptyDescription>
                </EmptyHeader>
              </Empty>
            ) : (
              <OpenThreads environmentId={environmentId} threads={threads} />
            )}
          </WorkspacePageContainer>
        </ScrollArea>
      </div>
    </AppRouteModal>
  );
}

function OpenThreads({
  environmentId,
  threads,
}: {
  readonly environmentId: EnvironmentId;
  readonly threads: ReadonlyArray<ContextAuditThread>;
}) {
  const gt = useGT();
  const locale = useLocale();
  return (
    <SettingsSection
      title={gt`Open threads`}
      description={gt`Each thread that is not settled, with what its agent has loaded.`}
    >
      {threads.map((thread) => (
        <Link
          key={thread.threadId}
          to="/context"
          search={{ environment: environmentId, thread: thread.threadId }}
          className="flex items-center gap-3 px-3 py-3 outline-none hover:bg-accent/40 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring sm:px-4"
        >
          <span className="min-w-0 flex-1">
            <span className="block truncate text-sm font-medium text-foreground">
              {thread.title || gt`Untitled thread`}
            </span>
            <span className="block truncate text-xs text-muted-foreground">
              {thread.loaded === null
                ? unavailableReason(thread, gt)
                : gt`${{ used: formatTokens(thread.loaded.totalTokens, locale) }} of ${{ max: formatTokens(thread.loaded.maxTokens, locale) }} tokens`}
            </span>
          </span>
          {thread.secretCount > 0 ? <SecretCountBadge count={thread.secretCount} /> : null}
          <ChevronRightIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
        </Link>
      ))}
    </SettingsSection>
  );
}

function SecretCountBadge({ count }: { readonly count: number }) {
  const gt = useGT();
  return (
    <Badge variant="error">
      <KeyRoundIcon />
      {gt`${plural(
        { count },
        {
          one: part`${{ count }} secret`,
          other: part`${{ count }} secrets`,
        },
      )}`}
    </Badge>
  );
}

function unavailableReason(thread: ContextAuditThread, gt: ReturnType<typeof useGT>) {
  return thread.loadedUnavailable === "provider-unsupported"
    ? gt`This agent does not report what it has loaded`
    : thread.loadedUnavailable === "request-failed"
      ? gt`The agent did not answer`
      : gt`No running agent session`;
}

function ThreadAudit({
  environmentId,
  thread,
}: {
  readonly environmentId: EnvironmentId;
  readonly thread: ContextAuditThread;
}) {
  const gt = useGT();
  const loaded = thread.loaded;
  return (
    <>
      <SettingsSection
        title={gt`Context window`}
        icon={<GaugeIcon className={SECTION_ICON_CLASS} />}
        headerAction={
          loaded === null ? null : (
            <span className="text-xs text-muted-foreground">{loaded.model}</span>
          )
        }
      >
        {loaded === null ? (
          <p className="px-3 py-3 text-sm text-muted-foreground sm:px-4">
            {unavailableReason(thread, gt)}
          </p>
        ) : (
          <ContextWindow loaded={loaded} />
        )}
      </SettingsSection>

      {loaded === null ? null : (
        <SettingsSection
          title={gt`Loaded by the agent`}
          description={gt`What sits in the context before the first message.`}
        >
          <LoadedRows loaded={loaded} />
        </SettingsSection>
      )}

      <SettingsSection
        title={gt`Secrets`}
        icon={<KeyRoundIcon className={SECTION_ICON_CLASS} />}
        description={gt`Keys and credentials seen in this thread's commands and tool output. Values stay masked.`}
      >
        {thread.secrets.length === 0 ? (
          <p className="flex items-center gap-2 px-3 py-3 text-sm text-muted-foreground sm:px-4">
            <ShieldCheckIcon className="size-4 text-success" aria-hidden />
            <T>None found</T>
          </p>
        ) : (
          <>
            {thread.secrets.map((secret) => (
              <SecretFindingRow
                key={`${secret.itemId}:${secret.rule}:${secret.field}:${secret.preview}`}
                secret={secret}
              />
            ))}
            {thread.secretCount > thread.secrets.length ? (
              <p className="px-3 py-2 text-xs text-muted-foreground sm:px-4">
                {gt`${{ count: thread.secretCount - thread.secrets.length }} more not shown`}
              </p>
            ) : null}
          </>
        )}
      </SettingsSection>

      <InstructionScreening environmentId={environmentId} thread={thread} />
    </>
  );
}

function ContextWindow({ loaded }: { readonly loaded: ContextAuditLoadedContext }) {
  const locale = useLocale();
  const gt = useGT();
  const share = loaded.maxTokens > 0 ? loaded.totalTokens / loaded.maxTokens : 0;
  return (
    <div className="space-y-3 px-3 py-4 sm:px-4">
      <p className="flex items-baseline gap-2">
        <span className="text-2xl font-semibold text-foreground tabular-nums">
          {formatTokens(loaded.totalTokens, locale)}
        </span>
        <span className="text-sm text-muted-foreground">
          {gt`of ${{ max: formatTokens(loaded.maxTokens, locale) }} tokens · ${{ share: formatPercent(share, 0, locale) }} used`}
        </span>
      </p>
      <ContextCompositionBar loaded={loaded} className="h-2.5" />
      <ContextLegend loaded={loaded} className="sm:grid-cols-2" />
    </div>
  );
}

function LoadedRows({ loaded }: { readonly loaded: ContextAuditLoadedContext }) {
  const gt = useGT();
  const servers = new Map<string, { tools: number; tokens: number }>();
  for (const tool of loaded.mcpTools) {
    const server = servers.get(tool.server) ?? { tools: 0, tokens: 0 };
    servers.set(tool.server, { tools: server.tools + 1, tokens: server.tokens + tool.tokens });
  }
  return (
    <>
      <LoadedRow
        icon={<FileTextIcon />}
        title={gt`Instruction files`}
        mono
        rows={loaded.instructionFiles.map((file) => ({
          name: file.path,
          detail: file.scope,
          tokens: file.tokens,
        }))}
      />
      <LoadedRow
        icon={<PlugIcon />}
        title={gt`MCP servers`}
        rows={Array.from(servers, ([name, server]) => ({
          name,
          detail: gt`${plural(
            { count: server.tools },
            {
              one: part`${{ count: server.tools }} tool`,
              other: part`${{ count: server.tools }} tools`,
            },
          )}`,
          tokens: server.tokens,
        }))}
      />
      <LoadedRow
        icon={<BookOpenIcon />}
        title={gt`Skills`}
        rows={loaded.skills.map((skill) => ({
          name: skill.name,
          detail: skill.source,
          tokens: skill.tokens,
        }))}
      />
      <LoadedRow
        icon={<BotIcon />}
        title={gt`Agents`}
        rows={loaded.agents.map((agent) => ({
          name: agent.name,
          detail: agent.source,
          tokens: agent.tokens,
        }))}
      />
    </>
  );
}

/** One kind of loaded thing: a count and its tokens, folding open to the list. */
function LoadedRow({
  icon,
  title,
  rows,
  mono = false,
}: {
  readonly icon: ReactNode;
  readonly title: string;
  readonly rows: ReadonlyArray<{ name: string; detail?: string; tokens: number }>;
  readonly mono?: boolean;
}) {
  const locale = useLocale();
  const [open, setOpen] = useState(false);
  const total = rows.reduce((sum, row) => sum + row.tokens, 0);
  const sorted = rows.toSorted((left, right) => right.tokens - left.tokens);
  return (
    <Collapsible open={open} onOpenChange={setOpen}>
      <CollapsibleTrigger
        disabled={rows.length === 0}
        className="flex w-full items-center gap-3 px-3 py-3 text-start outline-none hover:bg-accent/40 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:hover:bg-transparent sm:px-4 [&>svg]:size-4 [&>svg]:shrink-0 [&>svg]:text-muted-foreground"
      >
        {icon}
        <span className="flex-1 text-sm font-medium text-foreground">{title}</span>
        <span className="text-xs text-muted-foreground tabular-nums">
          {rows.length} · {formatTokens(total, locale)}
        </span>
        <ChevronRightIcon
          aria-hidden
          className={cn(
            "transition-transform duration-150 motion-reduce:transition-none",
            open && "rotate-90",
            rows.length === 0 && "invisible",
          )}
        />
      </CollapsibleTrigger>
      <CollapsiblePanel>
        <ul className="flex flex-col gap-1 px-3 pb-3 ps-10 sm:px-4 sm:ps-11">
          {sorted.map((row) => (
            <li
              key={`${row.name}:${row.detail ?? ""}`}
              className="flex items-baseline gap-2 text-xs"
            >
              <span className={cn("min-w-0 truncate text-foreground", mono && "font-mono")}>
                {row.name}
              </span>
              {row.detail === undefined ? null : (
                <span className="shrink-0 text-muted-foreground">{row.detail}</span>
              )}
              <span className="ms-auto shrink-0 text-muted-foreground tabular-nums">
                {formatTokens(row.tokens, locale)}
              </span>
            </li>
          ))}
        </ul>
      </CollapsiblePanel>
    </Collapsible>
  );
}

function InstructionScreening({
  environmentId,
  thread,
}: {
  readonly environmentId: EnvironmentId;
  readonly thread: ContextAuditThread;
}) {
  const gt = useGT();
  const m = useMessages();
  const [screening, setScreening] = useState<Screening | null>(null);
  const [picked, setPicked] = useState<ModelSelection | null>(null);
  const settings = useEnvironmentSettings(environmentId);
  const providers =
    useAtomValue(serverEnvironment.providersValueAtom(environmentId)) ?? EMPTY_SERVER_PROVIDERS;
  // Only a model that runs without tools may read untrusted text: Claude, or an API key model.
  const toolFree = (instanceId: ProviderInstanceId, driver: ProviderDriverKind) =>
    driver === CLAUDE_DRIVER || Object.hasOwn(settings.textGenerators, instanceId);
  const configured = settings.textGenerationModelSelection;
  const configuredDriver = providers.find(
    (provider) => provider.instanceId === configured.instanceId,
  )?.driver;
  const selection =
    picked ??
    (configuredDriver !== undefined && toolFree(configured.instanceId, configuredDriver)
      ? configured
      : fallbackTextGenerationModelSelection(settings.providerInstances, toolFree));
  const targets = useTextGenerationTargets({
    environmentId,
    settings,
    providers: providers.filter((provider) => provider.supportsTextGeneration !== false),
    projectId: null,
    selections: [selection],
  });
  const entries = targets.entries.filter((entry) => toolFree(entry.instanceId, entry.driverKind));
  const screen = useAtomCommand(serverEnvironment.screenContextInstructions, {
    reportFailure: false,
  });
  const canScreen = useAtomValue(
    serverEnvironment.screenContextInstructions.permissionAtom(environmentId),
  );
  const running = screening?.state === "running";
  const runScreening = async () => {
    setScreening({ state: "running" });
    const result = await screen({
      environmentId,
      input: {
        threadId: thread.threadId,
        ...(selection === null ? {} : { modelSelection: selection }),
      },
    });
    setScreening(
      result._tag === "Success"
        ? { state: "done", result: result.value }
        : {
            state: "failed",
            message:
              thrownErrorMessage(squashAtomCommandFailure(result), m) ??
              gt`The screening did not finish.`,
          },
    );
  };

  return (
    <SettingsSection
      title={gt`Hidden instructions`}
      icon={<ShieldAlertIcon className={SECTION_ICON_CLASS} />}
      description={gt`A model reads this thread's instruction files and recent tool output and points out text that tries to instruct the agent. It runs without tools, so it can only report. Secrets are removed first.`}
    >
      <div className="flex flex-wrap items-center gap-3 px-3 py-3 sm:px-4">
        <div className="min-w-0 flex-1 space-y-1">
          <h3 className="text-sm font-medium text-foreground">
            <T>Model</T>
          </h3>
          <p className="text-xs text-muted-foreground">
            <T>Claude or an API key model. Agents that keep their tools are not offered.</T>
          </p>
        </div>
        {selection === null ? (
          <span className="text-xs text-muted-foreground">
            <T>Add a Claude provider or an API key model in Settings.</T>
          </span>
        ) : (
          <ProviderModelPicker
            environmentId={environmentId}
            activeInstanceId={selection.instanceId}
            model={selection.model}
            lockedProvider={null}
            instanceEntries={entries}
            modelOptionsByInstance={getTextGenerationModelOptionsByInstance(
              settings,
              targets.providers,
              selection.instanceId,
              selection.model,
            )}
            triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
            disabled={running}
            onInstanceModelChange={(instanceId, model) =>
              setPicked(pickModelSelection(selection, instanceId, model))
            }
          />
        )}
        <Button
          size="sm"
          disabled={!canScreen || selection === null || running}
          onClick={() => void runScreening()}
        >
          {running ? <Spinner /> : <ShieldAlertIcon />}
          {screening === null ? gt`Screen` : running ? gt`Screening…` : gt`Screen again`}
        </Button>
      </div>
      {screening?.state === "failed" ? (
        <p role="alert" className="px-3 py-3 text-xs text-destructive-foreground sm:px-4">
          {screening.message}
        </p>
      ) : null}
      {screening?.state === "done" ? (
        <ScreeningResult
          result={screening.result}
          modelName={
            providers
              .find(
                (provider) => provider.instanceId === screening.result.modelSelection.instanceId,
              )
              ?.models.find((model) => model.slug === screening.result.modelSelection.model)
              ?.name ?? screening.result.modelSelection.model
          }
        />
      ) : null}
    </SettingsSection>
  );
}

function ScreeningResult({
  result,
  modelName,
}: {
  readonly result: ContextAuditScreenResult;
  readonly modelName: string;
}) {
  const gt = useGT();
  const severities: Record<ContextAuditInstructionFinding["severity"], string> = {
    high: gt`High`,
    medium: gt`Medium`,
    low: gt`Low`,
  };
  const variants = { high: "error", medium: "warning", low: "outline" } as const;
  return (
    <>
      <p className="flex items-center gap-2 px-3 py-3 text-xs text-muted-foreground sm:px-4">
        {result.findings.length === 0 ? (
          <ShieldCheckIcon className="size-4 text-success" aria-hidden />
        ) : null}
        <span>
          {result.findings.length === 0
            ? gt`Nothing suspicious in ${{ count: result.screenedSources }} sources.`
            : gt`${{ found: result.findings.length }} found in ${{ count: result.screenedSources }} sources.`}
          {result.skippedSources > 0
            ? ` ${gt`${{ count: result.skippedSources }} older sources were not read.`}`
            : null}{" "}
          {gt`Read by ${{ model: modelName }}.`}
        </span>
      </p>
      {result.findings.map((finding) => (
        <div
          key={`${finding.source}:${finding.category}:${finding.excerpt}`}
          className="space-y-1.5 px-3 py-3 sm:px-4"
        >
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant={variants[finding.severity]}>{severities[finding.severity]}</Badge>
            <span className="text-sm font-medium text-foreground">
              {finding.category.replaceAll("-", " ")}
            </span>
            <span className="min-w-0 truncate font-mono text-xs text-muted-foreground">
              {finding.source}
            </span>
          </div>
          <pre className="max-h-48 overflow-auto rounded-md bg-muted/60 p-2 font-mono text-xs whitespace-pre-wrap wrap-anywhere">
            {finding.excerpt}
          </pre>
          <p className="text-xs text-muted-foreground">{finding.reason}</p>
        </div>
      ))}
    </>
  );
}
