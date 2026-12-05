import { useParams } from "wouter";
import { EnquiryWorkspace } from "@/components/enquiries/enquiry-workspace";

export default function EnquiryDetail() {
  const params = useParams<{ id: string }>();
  const id = Number(params.id);
  return <EnquiryWorkspace selectedId={Number.isFinite(id) && id > 0 ? id : undefined} />;
}
