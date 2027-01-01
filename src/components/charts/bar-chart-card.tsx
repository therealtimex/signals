"use client";

import { Bar, BarChart, CartesianGrid, XAxis, YAxis } from "recharts";
import { axisCount, barNames, barNameWidth, standingBarAxis } from "@/components/charts/axis-label";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import {
  ChartContainer,
  ChartTooltip,
  ChartTooltipContent,
  type ChartConfig,
} from "@/components/ui/chart";

interface BarChartCardProps {
  title: string;
  description?: string;
  data: Record<string, unknown>[];
  dataKeys: { key: string; label: string; color: string; stacked?: boolean }[];
  xAxisKey: string;
  className?: string;
  layout?: "vertical" | "horizontal";
  yAxisFormatter?: (value: number) => string;
}

export function BarChartCard({
  title,
  description,
  data,
  dataKeys,
  xAxisKey,
  className,
  layout = "horizontal",
  yAxisFormatter,
}: BarChartCardProps) {
  const config: ChartConfig = {};
  for (const dk of dataKeys) {
    config[dk.key] = { label: dk.label, color: dk.color };
  }

  if (data.length === 0) {
    return (
      <Card className={className}>
        <CardHeader>
          <CardTitle className="text-heading-3">{title}</CardTitle>
          {description && <CardDescription>{description}</CardDescription>}
        </CardHeader>
        <CardContent>
          <div className="flex items-center justify-center h-[200px] text-muted-foreground text-sm">
            No data available
          </div>
        </CardContent>
      </Card>
    );
  }

  const isVertical = layout === "vertical";
  const values = data.map((row) => row[xAxisKey]);
  const name = barNames(values);

  return (
    <Card className={className}>
      <CardHeader>
        <CardTitle className="text-heading-3">{title}</CardTitle>
        {description && <CardDescription>{description}</CardDescription>}
      </CardHeader>
      <CardContent>
        <ChartContainer
          config={config}
          className="h-[250px] w-full"
          // Each lying bar has a line of its own for its name.
          style={isVertical ? { height: Math.max(250, data.length * 20 + 40) } : undefined}
        >
          <BarChart
            data={data}
            layout={isVertical ? "vertical" : "horizontal"}
            margin={{ left: 4, right: 4 }}
          >
            <CartesianGrid vertical={!isVertical} horizontal={isVertical} />
            {/* No fragments here: Recharts 2 doesn't see an axis inside one with React 19. */}
            {isVertical ? (
              <XAxis
                type="number"
                tickLine={false}
                axisLine={false}
                allowDecimals={yAxisFormatter !== undefined}
                tickFormatter={yAxisFormatter ?? axisCount}
              />
            ) : (
              <XAxis
                dataKey={xAxisKey}
                tickLine={false}
                axisLine={false}
                tickMargin={8}
                {...standingBarAxis(values)}
              />
            )}
            {isVertical ? (
              <YAxis
                dataKey={xAxisKey}
                type="category"
                tickLine={false}
                axisLine={false}
                tickMargin={8}
                interval={0}
                width={barNameWidth(values.map(name))}
                tickFormatter={name}
              />
            ) : (
              <YAxis
                tickLine={false}
                axisLine={false}
                tickMargin={8}
                width={48}
                allowDecimals={yAxisFormatter !== undefined}
                tickFormatter={yAxisFormatter ?? axisCount}
              />
            )}
            <ChartTooltip content={<ChartTooltipContent />} />
            {dataKeys.map((dk) => (
              <Bar
                key={dk.key}
                dataKey={dk.key}
                fill={`var(--color-${dk.key})`}
                radius={[4, 4, 0, 0]}
                stackId={dk.stacked ? "stack" : undefined}
              />
            ))}
          </BarChart>
        </ChartContainer>
      </CardContent>
    </Card>
  );
}
