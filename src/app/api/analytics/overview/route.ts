import { NextRequest, NextResponse } from "next/server";
import { daysInRange } from "@/lib/analytics/utils";
import {
  getContactGrowth,
  getEnrichmentDistribution,
  getPlatformMix,
} from "@/lib/db/queries/analytics";

/**
 * GET /api/analytics/overview?range=30d&timeZone=Europe/Berlin
 * Returns contact growth, enrichment distribution, and platform mix. A day is one of `timeZone`; without
 * a zone that Intl knows, one of this computer's zone.
 */
export async function GET(req: NextRequest) {
  const { searchParams } = req.nextUrl;
  const growth = getContactGrowth(daysInRange(searchParams.get("range")), searchParams.get("timeZone"));

  return NextResponse.json({
    contactGrowth: growth.points,
    contactGrowthUnit: growth.unit,
    enrichmentDistribution: getEnrichmentDistribution(),
    platformMix: getPlatformMix(),
  });
}
