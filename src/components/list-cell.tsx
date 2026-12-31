import type { ComponentProps } from "react";
import { TableCell } from "@/components/ui/table";
import { cn } from "@/lib/utils";

/** Under 1024 px, a list has no columns: each row is a small card with the same cells, placed by their classes. */
export const LIST_ROW = "max-lg:grid max-lg:items-center max-lg:gap-x-2 max-lg:py-2";

/** A cell of a list. Without columns, screen readers get the name of the column with the value. */
export function ListCell({ label, className, children, ...props }: ComponentProps<typeof TableCell> & { label: string }) {
  return (
    <TableCell className={cn("max-lg:min-w-0 max-lg:py-0.5", className)} {...props}>
      <span className="sr-only lg:hidden">{`${label}: `}</span>
      {children}
    </TableCell>
  );
}
