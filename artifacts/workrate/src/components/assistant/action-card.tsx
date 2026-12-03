import { useState } from "react";
import { Link } from "wouter";
import { Check, Pencil, X, ExternalLink } from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import type { AssistantAction } from "@/lib/assistant-api";
import { safeInternalHref, validateJsonPayload } from "./assistant-state";

const statusVariant: Record<AssistantAction["status"], "default" | "secondary" | "destructive" | "outline"> = {
  pending: "default", approved: "secondary", succeeded: "secondary", cancelled: "outline", failed: "destructive",
};

export function ActionCard({ action, busy, onDecide }: {
  action: AssistantAction;
  busy: boolean;
  onDecide: (decision: "approve" | "cancel", input?: Record<string, unknown>) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(() => JSON.stringify(action.input, null, 2));
  const validation = validateJsonPayload(draft);
  const href = safeInternalHref(action.result?.href);
  const pending = action.status === "pending";

  return (
    <Card data-testid={`card-action-${action.id}`} className={pending ? "border-primary/40" : undefined}>
      <CardHeader className="p-4 pb-2">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <CardTitle className="text-sm font-semibold leading-snug">{action.title}</CardTitle>
            <p className="text-xs text-muted-foreground font-mono mt-1 truncate">{action.tool}</p>
          </div>
          <Badge variant={statusVariant[action.status]} data-testid={`status-action-${action.id}`} className="capitalize shrink-0">
            {pending ? "Needs approval" : action.status}
          </Badge>
        </div>
      </CardHeader>
      <CardContent className="p-4 pt-0 space-y-3">
        {editing ? (
          <div className="space-y-2">
            <label className="field-label" htmlFor={`payload-${action.id}`}>Edit values (JSON)</label>
            <Textarea
              id={`payload-${action.id}`}
              data-testid={`input-action-payload-${action.id}`}
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              className="font-mono text-xs min-h-40"
              spellCheck={false}
            />
            {!validation.ok && <p className="text-xs text-destructive" role="alert">{validation.error}</p>}
          </div>
        ) : (
          <pre className="text-xs font-mono bg-muted rounded-md p-3 overflow-x-auto whitespace-pre-wrap break-words max-h-60" data-testid={`text-action-input-${action.id}`}>
            {JSON.stringify(action.input, null, 2)}
          </pre>
        )}

        {action.result && (
          <div className="text-sm rounded-md border p-3 space-y-1">
            <p className="whitespace-pre-wrap">{action.result.text}</p>
            {href && (
              <Link href={href} className="inline-flex items-center gap-1 text-primary font-semibold text-sm hover:underline" data-testid={`link-action-result-${action.id}`}>
                Open <ExternalLink className="w-3.5 h-3.5" />
              </Link>
            )}
          </div>
        )}

        {pending && (
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              disabled={busy || (editing && !validation.ok)}
              onClick={() => onDecide("approve", editing && validation.ok ? validation.value : undefined)}
              data-testid={`button-approve-${action.id}`}
            >
              <Check className="w-4 h-4 mr-1" /> {editing ? "Approve edited" : "Approve"}
            </Button>
            {editing ? (
              <Button size="sm" variant="outline" disabled={busy} onClick={() => { setEditing(false); setDraft(JSON.stringify(action.input, null, 2)); }} data-testid={`button-discard-edit-${action.id}`}>
                Discard edits
              </Button>
            ) : (
              <Button size="sm" variant="outline" disabled={busy} onClick={() => setEditing(true)} data-testid={`button-edit-${action.id}`}>
                <Pencil className="w-4 h-4 mr-1" /> Edit
              </Button>
            )}
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => onDecide("cancel")} data-testid={`button-cancel-${action.id}`}>
              <X className="w-4 h-4 mr-1" /> Cancel
            </Button>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
