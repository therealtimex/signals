import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";

const priorityColors: Record<string, string> = {
  low: "bg-chart-1/15 text-chart-ink-1 border-chart-1/25",
  medium: "bg-chart-2/15 text-chart-ink-2 border-chart-2/25",
  high: "bg-chart-4/15 text-chart-ink-4 border-chart-4/25",
  urgent: "bg-destructive/10 text-destructive border-destructive/25",
};

export function PriorityBadge({ priority }: { priority: string }) {
  return (
    <Badge variant="outline" className={cn("font-medium", priorityColors[priority] ?? "bg-muted/15 text-muted-foreground border-muted")}>
      {priority}
    </Badge>
  );
}
