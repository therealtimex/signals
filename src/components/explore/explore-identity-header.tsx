import type {
  ContactExploreContact,
  ContactExploreIdentity,
  ContactExploreOrg,
  ContactExploreRelationship,
} from "@/lib/db/queries/contact-explore";
import { shownAvatarUrl } from "@/lib/avatars/avatar-url";
import { profileValueOrNull } from "@/lib/db/queries/resolve-contact-profile";
import { formatAccountAge, platformLabels } from "@/components/explore/explore-format";
import { ExplorePlatformHandle } from "@/components/explore/explore-platform-handle";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";

type ExploreIdentityHeaderProps = {
  contact: ContactExploreContact;
  primaryIdentity: ContactExploreIdentity | null;
  relationship: ContactExploreRelationship | null;
  org: ContactExploreOrg | null;
};

export function ExploreIdentityHeader({
  contact,
  primaryIdentity,
  relationship,
  org,
}: ExploreIdentityHeaderProps) {
  // Text of only spaces, and a picture address whose form rules it out, are no value on the account,
  // as on the contact's page (#754).
  const avatarUrl = shownAvatarUrl(primaryIdentity?.avatarUrl) ?? contact.avatarUrl;
  const displayName = profileValueOrNull(primaryIdentity?.displayName) ?? contact.name;
  const handle = profileValueOrNull(primaryIdentity?.platformHandle);
  const location = profileValueOrNull(primaryIdentity?.location) ?? contact.location;
  const bio = profileValueOrNull(primaryIdentity?.bio);
  const platformLabel = primaryIdentity
    ? (platformLabels[primaryIdentity.platform] ?? primaryIdentity.platform)
    : null;
  const accountAge =
    primaryIdentity?.platformCreatedAt != null && platformLabel
      ? formatAccountAge(primaryIdentity.platformCreatedAt, platformLabel)
      : null;

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-start gap-3">
        {/* Avatar shows the initial until the image has loaded, and keeps it when it can't. */}
        <Avatar className="size-12">
          {avatarUrl ? <AvatarImage src={avatarUrl} alt="" className="object-cover" /> : null}
          <AvatarFallback className="font-medium text-foreground">
            {displayName.slice(0, 1).toUpperCase()}
          </AvatarFallback>
        </Avatar>
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-medium">{displayName}</span>
            {primaryIdentity?.isVerified && (
              <Badge variant="secondary" className="text-xs">
                Verified
              </Badge>
            )}
            {relationship && <Badge variant="outline">{relationship.label}</Badge>}
            {org && (
              <a
                href={`/dashboard/organizations/${org.id}`}
                className="inline-flex items-center rounded-full border px-2 py-0.5 text-xs hover:bg-muted"
              >
                @ {org.name}
              </a>
            )}
          </div>
          <div className="flex flex-wrap gap-x-2 gap-y-1 text-xs text-muted-foreground">
            {primaryIdentity && handle && (
              <ExplorePlatformHandle
                platform={primaryIdentity.platform}
                handle={handle}
                platformUrl={primaryIdentity.platformUrl}
              />
            )}
            {location && <span>{location}</span>}
            {accountAge && <span>{accountAge}</span>}
          </div>
          {bio && <p className="line-clamp-2 text-sm text-muted-foreground">{bio}</p>}
        </div>
      </div>
    </div>
  );
}
