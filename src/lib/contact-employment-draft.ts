import type { ContactEmploymentDTO } from "@/lib/db/queries/contact-dto";

export type DraftContactEmployment = {
  id?: string;
  orgId?: string;
  orgName?: string;
  title?: string;
  startedAt?: number | null;
  endedAt?: number | null;
  isCurrent?: boolean;
  /** Only of a job that comes back. A stored job keeps its own. */
  scope?: "shared" | "local_only";
  /** Of a stored job that the person left as the form showed it. */
  isUnchanged?: true;
};

/** A company that was rejected for the contact, with the jobs there that a person wants back (#747). */
export type LinkAgain = { orgId: string; orgName: string; jobs: DraftContactEmployment[] };

export function emptyDraftEmployment(): DraftContactEmployment {
  return {
    orgName: "",
    title: "",
    isCurrent: true,
  };
}

/** The rows of a form to send. A form asks for the company of a row with anything in it, so only untouched new rows are left out here. */
export function draftsWithCompany(employments: DraftContactEmployment[]): DraftContactEmployment[] {
  return employments.filter((employment) => employment.orgId?.trim() || employment.orgName?.trim());
}

/** The rows of the form of a contact to send. A stored job that is still as in `known` goes without its values: it stays as it is by then. */
export function draftsToSend(employments: DraftContactEmployment[], known: DraftContactEmployment[] = []): DraftContactEmployment[] {
  return draftsWithCompany(employments).map((employment) => {
    // An empty title of a new job is none.
    if (!employment.id) return employment.title?.trim() ? employment : { ...employment, title: undefined };
    const job = known.find(({ id }) => id === employment.id);
    const isUnchanged = job && JSON.stringify(job) === JSON.stringify(employment);
    return isUnchanged ? { id: job.id, orgId: job.orgId, isUnchanged } : employment;
  });
}

export function draftFromContactEmployment(
  employment: ContactEmploymentDTO,
): DraftContactEmployment {
  return {
    id: employment.id,
    orgId: employment.orgId,
    orgName: employment.orgName,
    // Without a title there is nothing to send, unless one is typed.
    title: employment.title ?? undefined,
    startedAt: employment.startedAt,
    endedAt: employment.endedAt,
    isCurrent: employment.isCurrent,
  };
}

type StoredEmployment = { employments?: ContactEmploymentDTO[]; company?: string | null; title?: string | null; orgId?: string };

/** The rows with which a form opens. */
export function initialDrafts({ employments = [], company, title, orgId }: StoredEmployment, linkAgain?: LinkAgain): DraftContactEmployment[] {
  const stored = employments.length > 0
    ? employments.map(draftFromContactEmployment)
    : draftFromLegacyCompany(company, title).map((employment) => ({ ...employment, orgId }));
  return [...stored, ...(linkAgain?.jobs ?? [])];
}

/** Without a removed job, the company alone, as a current role. */
export function toLinkAgain({ orgId, orgName, jobs }: {
  orgId: string;
  orgName: string;
  jobs: (Pick<ContactEmploymentDTO, "title" | "startedAt" | "endedAt" | "isCurrent"> & { scope: "shared" | "local_only" })[];
}): LinkAgain {
  const removed = jobs.map(({ title, ...job }): DraftContactEmployment => ({
    ...job, orgId, orgName, title: title ?? undefined,
  }));
  return { orgId, orgName, jobs: removed.length > 0 ? removed : [{ orgId, orgName, isCurrent: true }] };
}

export function draftFromLegacyCompany(company?: string | null, title?: string | null): DraftContactEmployment[] {
  if (!company?.trim()) return [];
  return [
    {
      orgName: company,
      title: title ?? "",
      isCurrent: true,
    },
  ];
}
