import { listGoals } from "@/lib/db/queries/goals";
import { pageOrLast, parsePaginationParams } from "@/lib/pagination";
import { GoalsListClient } from "./goals-list-client";

export default async function GoalsPage({
  searchParams,
}: {
  searchParams: Promise<{ status?: string; goalType?: string; page?: string }>;
}) {
  const params = await searchParams;
  const { page: asked, pageSize } = parsePaginationParams(params);

  const { page, data, total } = pageOrLast(asked, pageSize, (page) => listGoals({
    status: params.status,
    goalType: params.goalType,
    page,
    pageSize,
  }));

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-heading-1">Goals</h1>
        <p className="text-muted-foreground mt-1">
          Track demand generation goals and measure workflow impact.
        </p>
      </div>
      <GoalsListClient
        goals={data}
        total={total}
        page={page}
        currentStatus={params.status}
        currentGoalType={params.goalType}
      />
    </div>
  );
}
