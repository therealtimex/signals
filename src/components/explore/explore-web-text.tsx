import { webText } from "@/components/explore/explore-runbook-format";

/** Text that a web page or an agent wrote: plain, cut to length, and kept apart from the text around it. */
export function WebText({ value, max }: { value: string; max: number }) {
  return <bdi>{webText(value, max)}</bdi>;
}
