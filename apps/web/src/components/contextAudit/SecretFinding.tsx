import type { ContextAuditSecretFinding } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { EyeIcon, EyeOffIcon } from "lucide-react";
import { useId, useState } from "react";

import { cn } from "../../lib/utils";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";

function useSecretKindLabel() {
  const gt = useGT();
  const kinds: Record<ContextAuditSecretFinding["kind"], string> = {
    api_key: gt`API key`,
    private_key: gt`Private key`,
    wallet: gt`Crypto wallet`,
    credential: gt`Credential`,
  };
  return (kind: ContextAuditSecretFinding["kind"]) => kinds[kind];
}

/** Where a secret was seen, in the words of the tool that produced it. */
export function useSecretOrigin() {
  const gt = useGT();
  return (secret: ContextAuditSecretFinding) => {
    const where =
      secret.field === "output" || secret.field.startsWith("output.")
        ? gt`output of`
        : gt`input of`;
    return `${where} ${secret.source}`;
  };
}

/** The text the secret sat in. The secret and any other in it stay masked. */
function SecretContext({
  secret,
  id,
  className,
}: {
  readonly secret: ContextAuditSecretFinding;
  readonly id?: string;
  readonly className?: string;
}) {
  const kindLabel = useSecretKindLabel();
  return (
    <pre
      id={id}
      className={cn(
        "max-h-48 overflow-auto rounded-md bg-muted/60 p-2 font-mono text-xs leading-relaxed whitespace-pre-wrap wrap-anywhere text-muted-foreground",
        className,
      )}
    >
      {secret.context.before.replace(/^\s*\n/, "")}
      <mark className="rounded-xs bg-destructive/20 px-0.5 text-destructive-foreground">
        {secret.preview === "…" ? `[${kindLabel(secret.kind)}]` : secret.preview}
      </mark>
      {secret.context.after.replace(/\n\s*$/, "")}
    </pre>
  );
}

export function SecretFindingRow({ secret }: { readonly secret: ContextAuditSecretFinding }) {
  const gt = useGT();
  const kindLabel = useSecretKindLabel();
  const origin = useSecretOrigin();
  const [shown, setShown] = useState(false);
  const contextId = useId();
  return (
    <div className="px-3 py-3 sm:px-4">
      <div className="flex min-w-0 items-center gap-3">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <Badge variant={secret.confidence === "high" ? "error" : "warning"}>
              {kindLabel(secret.kind)}
            </Badge>
            {secret.label.toLowerCase() === kindLabel(secret.kind).toLowerCase() ? null : (
              <span className="text-sm font-medium text-foreground">{secret.label}</span>
            )}
            {secret.preview === "…" ? null : (
              <code className="font-mono text-xs text-muted-foreground">{secret.preview}</code>
            )}
            {secret.confidence === "medium" ? (
              <span className="text-xs text-muted-foreground">{gt`likely`}</span>
            ) : null}
          </div>
          <p className="truncate text-xs text-muted-foreground">{origin(secret)}</p>
        </div>
        <Button
          size="xs"
          variant="ghost"
          aria-expanded={shown}
          aria-controls={contextId}
          onClick={() => setShown(!shown)}
        >
          {shown ? <EyeOffIcon /> : <EyeIcon />}
          {shown ? gt`Hide` : gt`Show`}
        </Button>
      </div>
      {shown ? <SecretContext id={contextId} secret={secret} className="mt-2" /> : null}
    </div>
  );
}
