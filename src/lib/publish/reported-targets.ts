import { resolveTargetById } from "@/lib/db/queries/platform-targets";
import type { PublishJobView } from "@/lib/db/queries/publish-jobs";
import type { PublishJobTarget } from "@/lib/publish/types";

/** A profile that was merged into another one counts as that one. */
const profileOf = ({ targetId }: PublishJobTarget) => targetId && (resolveTargetById(targetId)?.id ?? targetId);

/** Whether two targets are the same profile. Where one of them names none, the platform decides. */
function isSameProfile(one: PublishJobTarget, other: PublishJobTarget): boolean {
  if (one.platform !== other.platform) return false;
  const [profile, otherProfile] = [profileOf(one), profileOf(other)];
  return !profile || !otherProfile || profile === otherProfile;
}

/**
 * The targets of a job for whose profile no agent's report that the post is published is recorded, on this
 * attempt or on another one. `jobs` are all jobs of the post.
 */
export function targetsNotPublished(job: PublishJobView, jobs: PublishJobView[]): PublishJobTarget[] {
  const published = jobs.flatMap(({ targetsParsed }) => targetsParsed.filter(({ status }) => status === "published"));
  return job.targetsParsed.filter((target) => !published.some((other) => isSameProfile(target, other)));
}

/** Whether an agent's report that the post is published is recorded for every profile of a job. */
export function isPublishedEverywhere(job: PublishJobView, jobs: PublishJobView[]): boolean {
  return job.targetsParsed.length > 0 && targetsNotPublished(job, jobs).length === 0;
}
