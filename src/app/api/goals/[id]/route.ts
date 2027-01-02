import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { db } from "@/lib/db/client";
import { getGoal, updateGoal, deleteGoal } from "@/lib/db/queries/goals";
import { addProgress, GoalNotSavedError, saveGoalForm } from "@/lib/goals/save-goal-form";

const knownTexts = z.array(z.string()).min(1).optional();
/** For the fields that the form sends, each value that it knew as the stored one: more than one after a save without an answer. */
const openedWithSchema = z.object({
  name: knownTexts,
  goalType: knownTexts,
  platform: z.array(z.string().nullable()).min(1).optional(),
  targetValue: z.array(z.number()).min(1).optional(),
  unit: knownTexts,
  deadline: z.array(z.number().nullable()).min(1).optional(),
});

const updateGoalSchema = z.object({
  name: z.string().min(1).optional(),
  goalType: z.enum(["audience_growth", "lead_generation", "content_engagement", "pipeline_progression"]).optional(),
  targetValue: z.number().int().positive().optional(),
  currentValue: z.number().int().optional(),
  unit: z.string().min(1).optional(),
  platform: z.enum(["x", "linkedin"]).nullable().optional(),
  deadline: z.number().int().nullable().optional(),
  status: z.enum(["active", "achieved", "missed", "paused"]).optional(),
  /** From the dashboard (#941). Any other shape of these two is ignored. */
  openedWith: openedWithSchema.optional().catch(undefined),
  addProgress: z.object({ amount: z.number().int().safe(), to: z.number().int().nullable().optional() }).optional().catch(undefined),
});

export async function GET(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const goal = getGoal(id);
  if (!goal) {
    return NextResponse.json({ error: "Goal not found" }, { status: 404 });
  }
  return NextResponse.json(goal);
}

export async function PUT(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  try {
    const body = await req.json();
    const { openedWith, addProgress: added, ...data } = updateGoalSchema.parse(body);

    const goal = db.transaction(() => {
      const saved = openedWith ? saveGoalForm(id, data, openedWith) : updateGoal(id, data);
      // A new total in the same call is the total.
      return saved && added && data.currentValue === undefined ? addProgress(id, added) : saved;
      // It reads before it writes, so it waits for another writer first.
    }, { behavior: "immediate" });
    if (!goal) {
      return NextResponse.json({ error: "Goal not found" }, { status: 404 });
    }
    return NextResponse.json(goal);
  } catch (error) {
    if (error instanceof GoalNotSavedError) {
      return NextResponse.json({ error: error.message, code: error.code, details: { stored: error.stored } }, { status: 409 });
    }
    if (error instanceof z.ZodError) {
      return NextResponse.json({ error: error.errors }, { status: 400 });
    }
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}

export async function DELETE(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const deleted = deleteGoal(id);
  if (!deleted) {
    return NextResponse.json({ error: "Goal not found" }, { status: 404 });
  }
  return NextResponse.json({ success: true });
}
