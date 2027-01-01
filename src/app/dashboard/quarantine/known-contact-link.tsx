import Link from "next/link";

export function KnownContactLink({ contact }: { contact: { id: string; name: string } }) {
  return (
    <>
      This LinkedIn profile is on the contact{" "}
      <Link href={`/dashboard/contacts/${contact.id}`} className="text-primary hover:underline">
        {contact.name || "without a name"}
      </Link>.
    </>
  );
}
