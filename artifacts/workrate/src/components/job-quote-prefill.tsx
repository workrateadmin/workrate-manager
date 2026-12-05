import { useEffect, useRef } from "react";
import { useGetJob, getGetJobQueryKey } from "@workspace/api-client-react";
import type { JobPrefillSource } from "@/lib/quote-flow";

/** Loads a job once and hands its real details to the caller. Renders nothing. */
export function JobQuotePrefill({ jobId, onLoad }: { jobId: number; onLoad: (job: JobPrefillSource) => void }) {
  const { data: job } = useGetJob(jobId, { query: { enabled: jobId > 0, queryKey: getGetJobQueryKey(jobId) } });
  const onLoadRef = useRef(onLoad);
  onLoadRef.current = onLoad;
  const appliedFor = useRef<number | null>(null);
  useEffect(() => {
    if (job && appliedFor.current !== job.id) {
      appliedFor.current = job.id;
      onLoadRef.current(job);
    }
  }, [job]);
  return null;
}
