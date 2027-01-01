import { useState } from "react";
import { useRestoreDocumentLogo } from "@workspace/api-client-react";
import {
  Button,
} from "@workspace/memphis-bold/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@workspace/memphis-bold/components/ui/dialog";
import { useToast } from "@workspace/memphis-bold/hooks/use-toast";

type DocumentLogoRestorationActionProps = {
  documentId: number;
  documentType: "Quotation" | "Invoice";
  documentReference: string;
  customerName: string;
  companyName: string;
  issued: boolean;
  onRestored: () => void;
};

export function DocumentLogoRestorationAction({
  documentId,
  documentType,
  documentReference,
  customerName,
  companyName,
  issued,
  onRestored,
}: DocumentLogoRestorationActionProps) {
  const [open, setOpen] = useState(false);
  const { toast } = useToast();
  const restore = useRestoreDocumentLogo({
    mutation: {
      onSuccess: () => {
        setOpen(false);
        onRestored();
        toast({
          title: "Company logo restored",
          description: `New ${documentType.toLowerCase()} downloads will use ${companyName}'s verified logo.`,
        });
      },
      onError: () => {
        toast({
          title: "Could not restore the company logo",
          description: "Verify the logo in Business settings, then try again.",
          variant: "destructive",
        });
      },
    },
  });

  return (
    <>
      <Button
        variant="outline"
        onClick={() => setOpen(true)}
        disabled={restore.isPending}
      >
        Restore company logo
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Restore logo on this {documentType.toLowerCase()}?</DialogTitle>
            <DialogDescription>
              {issued
            ? "Future PDFs and the active customer proposal page, if available, will show the verified company logo. Previously sent or downloaded copies remain unchanged."
                : "New PDFs generated from this saved document will use the verified company logo."}
            </DialogDescription>
          </DialogHeader>
          <div className="rounded-xl border border-border bg-card p-4 text-sm">
            <p><span className="font-semibold">Document:</span> {documentReference}</p>
            <p className="mt-1"><span className="font-semibold">Customer:</span> {customerName || "Customer on saved document"}</p>
            <p className="mt-1"><span className="font-semibold">Logo:</span> {companyName}</p>
          </div>
          <p className="text-sm text-muted-foreground">
            This adds an auditable logo-restoration record. It does not change the
            document number, dates, prices, VAT, terms, status, acceptance or
            original branding snapshot.
          </p>
          <DialogFooter>
            <Button variant="outline" onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button
              onClick={() => restore.mutate({ id: documentId, data: { confirmed: true } })}
              disabled={restore.isPending}
            >
              {restore.isPending ? "Restoring…" : "Confirm restoration"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
