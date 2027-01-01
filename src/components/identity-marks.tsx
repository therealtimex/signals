import { PlatformMark } from "@/components/platform-mark";
import type { ContactDTO } from "@/lib/db/queries/contact-dto";
import { identityProfileHref } from "@/lib/contact-identity-handle";
import { platformLabel } from "@/lib/platforms/platform-label";

const MARKS_MAX = 3;

/** The first accounts of a contact, and how many more there are. The contact's page has them all. */
export function IdentityMarks({ identities }: Pick<ContactDTO, "identities">) {
  const more = identities.slice(MARKS_MAX).map(({ platform }) => platformLabel(platform));
  return (
    <div className="flex w-max items-center gap-1">
      {identities.slice(0, MARKS_MAX).map((identity) => {
        const href = identityProfileHref(identity);
        const mark = <PlatformMark platform={identity.platform} size="sm" />;
        return href ? (
          <a key={identity.id} href={href} target="_blank" rel="noopener noreferrer" onClick={(event) => event.stopPropagation()}>
            {mark}
          </a>
        ) : (
          <span key={identity.id}>{mark}</span>
        );
      })}
      {more.length > 0 ? (
        <span className="text-xs text-muted-foreground" title={more.join(", ")}>
          <span aria-hidden="true">+{more.length}</span>
          <span className="sr-only">{`${more.length} more: ${more.join(", ")}`}</span>
        </span>
      ) : null}
    </div>
  );
}
