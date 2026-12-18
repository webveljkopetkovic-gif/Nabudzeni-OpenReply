import { NextRequest, NextResponse } from "next/server";
import { runCleanup } from "@/lib/ops/cleanup";

/** Daily: deletes rows that are only kept for a while. See lib/ops/cleanup.ts. */
export async function GET(request: NextRequest) {
  const cronSecret = process.env.CRON_SECRET || process.env.NEXTAUTH_SECRET;
  if (request.headers.get("authorization") !== `Bearer ${cronSecret}`) {
    return NextResponse.json(
      { success: false, error: "Unauthorized" },
      { status: 401 }
    );
  }
  return NextResponse.json({ success: true, data: await runCleanup() });
}
