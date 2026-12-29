import { useState } from "react";
import { Link } from "wouter";
import { Check, Pencil, X, ExternalLink, AlertCircle } from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { Input } from "@/components/ui/input";
import type { AssistantAction } from "@/lib/assistant-api";
import { actionPresentation, FIELD_LABELS, publicFields, publicReply, resultFields } from "./action-presentation";

export function ActionCard({ action, history = [], busy, onDecide, onOpen }: {
  action: AssistantAction;
  history?: AssistantAction[];
  busy: boolean;
  onDecide: (decision: "approve" | "cancel", input?: Record<string, unknown>) => void;
  onOpen?: () => void;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState<Record<string, unknown>>(() => structuredClone(action.input));
  const view = actionPresentation(action, history);
  const pending = action.status === "pending";
  const saved = action.status === "succeeded";
  const rows = publicFields(action.input);
  const lines = Array.isArray(draft.lineItems) ? draft.lineItems as Record<string, unknown>[] : [];
  const proposedLines = Array.isArray(action.input.lineItems) ? action.input.lineItems as Record<string, unknown>[] : [];
  const measurements = Array.isArray(action.input.measurements) ? action.input.measurements as Record<string, unknown>[] : [];
  const invalid = Object.values(draft).some(v => typeof v === "number" && !Number.isFinite(v))
    || lines.some(line => !String(line.description ?? "").trim() || !(Number(line.quantity) > 0) || !(Number(line.unitPrice) >= 0));
  const set = (key: string, value: unknown) => setDraft(previous => ({ ...previous, [key]: value }));
  const setLine = (index: number, key: string, value: unknown) =>
    set("lineItems", lines.map((line, i) => i === index ? { ...line, [key]: value } : line));
  return (
    <Card data-testid={`card-action-${action.id}`} className={saved ? "border-primary/40" : undefined}>
      <CardHeader className="p-4 pb-2">
        <CardTitle className="flex items-center gap-2 text-sm font-semibold">
          {saved && <Check className="h-4 w-4" aria-hidden />}{view.title}
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-3 p-4 pt-0">
        {(pending || action.status === "failed") && action.preview && (
          <p className="break-words text-sm font-semibold" data-testid={`text-action-target-${action.id}`}>{action.preview}</p>
        )}
        {view.customer && <div><p className="font-semibold">{view.customer}</p>{view.summary && <p className="text-sm text-muted-foreground">{view.summary}</p>}</div>}
        {editing ? (
          <div className="space-y-3">
            {Object.entries(draft).filter(([key, value]) => FIELD_LABELS[key] && (typeof value === "string" || typeof value === "number")).map(([key, value]) => (
              <label key={key} className="block space-y-1 text-xs font-medium">
                <span>{FIELD_LABELS[key]}</span>
                {typeof value === "number" ? (
                  <Input type="number" step="any" value={Number.isFinite(value) ? value : ""} onChange={e => set(key, e.target.value === "" ? NaN : Number(e.target.value))} />
                ) : <Textarea value={value as string} onChange={e => set(key, e.target.value)} rows={key === "projectDescription" || key === "notes" ? 4 : 2} />}
              </label>
            ))}
            {lines.map((line, i) => (
              <fieldset key={i} className="space-y-2 rounded-xl border p-3">
                <legend className="px-1 text-xs font-medium">Item {i + 1}</legend>
                <label className="block text-xs">Description<Input value={String(line.description ?? "")} onChange={e => setLine(i, "description", e.target.value)} /></label>
                <div className="grid grid-cols-2 gap-2">
                  <label className="text-xs">Quantity<Input type="number" step="any" value={Number.isFinite(Number(line.quantity)) ? String(line.quantity) : ""} onChange={e => setLine(i, "quantity", e.target.value === "" ? NaN : Number(e.target.value))} /></label>
                  <label className="text-xs">Unit price (£)<Input type="number" step="any" value={Number.isFinite(Number(line.unitPrice)) ? String(line.unitPrice) : ""} onChange={e => setLine(i, "unitPrice", e.target.value === "" ? NaN : Number(e.target.value))} /></label>
                </div>
                <label className="block text-xs">Unit<Input value={String(line.unit ?? "")} onChange={e => setLine(i, "unit", e.target.value)} /></label>
                <Button size="sm" variant="ghost" onClick={() => set("lineItems", lines.filter((_, index) => index !== i))}>Remove item</Button>
              </fieldset>
            ))}
            {Array.isArray(draft.lineItems) && <Button size="sm" variant="outline" onClick={() => set("lineItems", [...lines, { description: "", quantity: 1, unitPrice: 0, unit: "item" }])}>Add item</Button>}
            <p className="text-xs text-muted-foreground">To correct a measurement, change your captured note or use the Quote editor.</p>
          </div>
        ) : pending ? (
          <div className="space-y-3">
            <dl className="space-y-2 text-sm">{rows.map(([label, value]) => <div key={label}><dt className="text-xs text-muted-foreground">{label}</dt><dd className="whitespace-pre-wrap break-words">{value}</dd></div>)}</dl>
            {measurements.map((item, index) => <p key={index} className="text-sm">{String(item.label)}: {String(item.value)} {String(item.unit)}</p>)}
            {proposedLines.map((line, index) => (
              <div key={index} className="rounded-xl border p-3 text-sm">
                <p>{String(line.description ?? "")}</p>
                <p className="text-xs text-muted-foreground">{String(line.quantity ?? "")} {String(line.unit ?? "item")} × £{Number(line.unitPrice ?? 0).toFixed(2)}</p>
              </div>
            ))}
          </div>
        ) : saved ? (
          <>
            {view.message && <p role="status" className="text-sm text-muted-foreground">{view.message}</p>}
            {!view.customer && publicReply(action.result?.text) && <p className="whitespace-pre-wrap break-words text-sm">{publicReply(action.result?.text)}</p>}
            {view.checks.map(text => <p key={text} className="flex items-center gap-2 text-sm"><Check className="h-3.5 w-3.5 shrink-0" />{text}</p>)}
            {view.pricingRequired && <p className="flex items-center gap-2 text-sm text-muted-foreground"><AlertCircle className="h-4 w-4 shrink-0" />Pricing still required</p>}
            {!view.customer && <dl className="space-y-2 text-sm">{[...rows, ...resultFields(action.result?.text)].map(([label, value], i) => <div key={`${label}-${i}`}><dt className="text-xs text-muted-foreground">{label}</dt><dd className="whitespace-pre-wrap break-words">{value}</dd></div>)}</dl>}
          </>
        ) : action.status === "failed" ? (
          <p role="alert" className="text-sm text-destructive">{publicReply(action.result?.text) || "No changes were saved. Review your note and try again."}</p>
        ) : null}
        {saved && view.href && (
          <Link href={view.href} onClick={onOpen} className="inline-flex items-center gap-1 text-sm font-semibold underline" data-testid={`link-action-result-${action.id}`}>
            Open {view.kind === "Information" ? "record" : view.kind}<ExternalLink className="h-3.5 w-3.5" />
          </Link>
        )}
        {pending && (
          <div className="flex flex-wrap gap-2">
            <Button size="sm" aria-label={`Approve ${action.preview ?? view.title}`} disabled={busy || (editing && invalid)} onClick={() => onDecide("approve", editing ? draft : undefined)} data-testid={`button-approve-${action.id}`}><Check className="mr-1 h-4 w-4" />{editing ? "Approve changes" : "Approve"}</Button>
            <Button size="sm" variant="outline" disabled={busy} onClick={() => { setEditing(!editing); setDraft(structuredClone(action.input)); }} data-testid={`button-edit-${action.id}`}><Pencil className="mr-1 h-4 w-4" />{editing ? "Discard edits" : "Edit"}</Button>
            <Button size="sm" variant="ghost" aria-label={`Cancel ${action.preview ?? view.title}`} disabled={busy} onClick={() => onDecide("cancel")} data-testid={`button-cancel-${action.id}`}><X className="mr-1 h-4 w-4" />Cancel</Button>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
