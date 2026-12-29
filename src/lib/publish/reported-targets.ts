import { resolveTargetById } from "@/lib/db/queries/platform-targets";
import type { PublishJobView } from "@/lib/db/queries/publish-jobs";
import type { PublishJobTarget } from "@/lib/publish/types";

type Profile = Pick<PublishJobTarget, "platform" | "targetId">;

/** A profile that was merged into another one counts as that one. */
const profileOf = ({ targetId }: Profile) => targetId && (resolveTargetById(targetId)?.id ?? targetId);

/** Whether two targets are the same profile. Where one of them names none, the platform decides. */
export function isSameProfile(one: Profile, other: Profile): boolean {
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

export type RecordedPost = Pick<PublishJobTarget, "platform" | "targetId" | "platformPostId" | "platformUrl"> & { jobId: string };

/** The posts that are recorded as published for the profiles of these targets. `jobs` are all jobs of the post. */
export function recordedPosts(targets: PublishJobTarget[], jobs: PublishJobView[]): RecordedPost[] {
  return jobs.flatMap(({ id: jobId, targetsParsed }) => targetsParsed.flatMap((entry) => {
    const { platform, targetId, platformPostId, platformUrl } = entry;
    const isMeant = entry.status === "published" && targets.some((target) => isSameProfile(target, entry));
    return isMeant ? [{ platform, targetId, platformPostId, platformUrl, jobId }] : [];
  }));
}

/** Whether an agent's report that the post is published is recorded for every profile of a job. */
export function isPublishedEverywhere(job: PublishJobView, jobs: PublishJobView[]): boolean {
  return job.targetsParsed.length > 0 && targetsNotPublished(job, jobs).length === 0;
}
