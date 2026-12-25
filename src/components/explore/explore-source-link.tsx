import type { ReactNode } from "react";
import { ExternalLink } from "lucide-react";

/** A link that an agent took from the web: new tab, no opener, no referrer. Get `link` from `webLink`. */
export function SourceLink({ link, children }: { link: { href: string; host: string }; children: ReactNode }) {
  return (
    <a
      href={link.href}
      target="_blank"
      rel="noopener noreferrer nofollow"
      className="text-primary underline-offset-4 hover:underline"
    >
      {children}
      <ExternalLink className="ml-1 inline size-3" aria-hidden />
      <span className="sr-only"> (opens {link.host} in a new tab)</span>
    </a>
  );
}
