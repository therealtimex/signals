import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { badRequestResponse, toErrorResponse } from "@/lib/api/errors";
import { countNamedAudience } from "@/lib/db/queries/launch-audience";

const bodySchema = z.object({ contactIds: z.array(z.string().min(1)).min(1) });

/**
 * How many people a launch for these contacts would have now. It stores nothing; it is a POST because
 * the IDs of a large choice don't fit in an address. The answer holds numbers only.
 */
export async function POST(req: NextRequest) {
  try {
    const { contactIds } = bodySchema.parse(await req.json());
    return NextResponse.json(countNamedAudience(contactIds));
  } catch (error) {
    if (error instanceof SyntaxError) return badRequestResponse("Invalid JSON body");
    return toErrorResponse(error);
  }
}
