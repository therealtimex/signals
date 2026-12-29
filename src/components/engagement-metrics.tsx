import { Eye, Heart, MessageCircle, Quote, Repeat2, Share2, type LucideIcon } from "lucide-react";
import {
  getEngagementMetrics,
  type EngagementMetric,
} from "@/lib/platforms/content-platform";
import { likeIcon } from "@/lib/platforms/platform-icons";
import { cn } from "@/lib/utils";

const METRIC_ICONS: Record<EngagementMetric["key"], LucideIcon> = {
  likes: Heart,
  replies: MessageCircle,
  comments: MessageCircle,
  retweets: Repeat2,
  quotes: Quote,
  shares: Share2,
  impressions: Eye,
};

function metricIcon(key: EngagementMetric["key"], platform: string | null | undefined): LucideIcon {
  if (key === "likes") return likeIcon(platform);
  return METRIC_ICONS[key];
}

/** A dash for the eye, words for a screen reader. */
export function NotRead() {
  return (
    <>
      <span aria-hidden="true">—</span>
      <span className="sr-only">not read</span>
    </>
  );
}

interface EngagementMetricsProps {
  snapshot: Record<string, unknown> | null | undefined;
  platform: string | null | undefined;
  /** "sm" for dense table rows, "md" for the content detail card, which also shows the views. */
  size?: "sm" | "md";
  className?: string;
}

/** Engagement counters for a content post, labelled for the platform it was published to. */
export function EngagementMetrics({
  snapshot,
  platform,
  size = "sm",
  className,
}: EngagementMetricsProps) {
  const dense = size === "sm";
  const metrics = getEngagementMetrics(platform, snapshot, { views: !dense });
  if (metrics.length === 0) return null;

  return (
    <div
      className={cn(
        "flex items-center text-muted-foreground",
        dense ? "gap-3 text-xs" : "flex-wrap gap-x-6 gap-y-2 text-sm",
        className
      )}
    >
      {metrics.map(({ key, label, value }) => {
        const Icon = metricIcon(key, platform);
        return (
          <span
            key={key}
            className={cn("flex items-center", dense ? "gap-1" : "gap-1.5")}
            title={label}
            aria-label={`${label}: ${value ?? "not read"}`}
          >
            <Icon className={dense ? "size-3" : "size-4"} aria-hidden="true" />
            {value ?? <NotRead />}
          </span>
        );
      })}
    </div>
  );
}
