import { Button } from "@/components/ui/button";

/** Under a field for which another value is stored than the form knew. */
export function StoredNow({ id, name, text, onUse }: { id: string; name: string; text: string; onUse: () => void }) {
  return (
    <div className="grid justify-items-start gap-1 text-sm">
      <p id={id} className="whitespace-pre-wrap wrap-anywhere text-destructive">Stored now: {text || "nothing"}</p>
      <Button type="button" variant="outline" size="xs" aria-label={`Use the stored value for ${name}`} onClick={onUse}>Use the stored value</Button>
    </div>
  );
}
