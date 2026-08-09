import { NextResponse } from "next/server";
import { getSession } from "@/lib/auth/session";
import { errorResponse } from "@/lib/auth/guard";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const session = await getSession();
    return NextResponse.json({ user: session });
  } catch (err) {
    return errorResponse(err);
  }
}
