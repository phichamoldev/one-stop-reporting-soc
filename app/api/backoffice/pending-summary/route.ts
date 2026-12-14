import { NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { getAccessibleDepartmentIds, verifyAuthToken } from "@/lib/auth-helpers";
import { getReportDataSource } from "@/lib/dataSource";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  try {
    const { user, error: authError } = await verifyAuthToken(req);
    
    if (authError || !user) {
      console.error("Auth error in pending-summary route:", authError);
      return NextResponse.json({ error: "Unauthorized", details: authError }, { status: 401 });
    }

    const { data: profile, error: profileError } = await supabaseAdmin
      .from("staff_users")
      .select("id, role, department_id, status")
      .or(`id.eq.${user.id},auth_user_id.eq.${user.id}`)
      .maybeSingle();

    if (profileError || !profile) {
      return NextResponse.json({ error: "Staff profile not found" }, { status: 403 });
    }

    if (profile.status !== "active") {
      return NextResponse.json({ error: "Staff account is inactive" }, { status: 403 });
    }

    const accessibleDeptIds = await getAccessibleDepartmentIds(profile.id, profile, supabaseAdmin);

    if (accessibleDeptIds.length === 1 && accessibleDeptIds[0] === -1) {
      return NextResponse.json({ error: "No permission", code: "NO_PERMISSION" }, { status: 403 });
    }

    const { reportsTable } = getReportDataSource();
    let query = supabaseAdmin
      .from(reportsTable)
      .select("id, public_id, description, category_id, status, created_at")
      .eq("status", "pending")
      .order("created_at", { ascending: false });

    if (accessibleDeptIds.length > 0) {
      const { data: catData } = await supabaseAdmin
        .from("categories")
        .select("id")
        .in("department_id", accessibleDeptIds);
        
      const catIds = catData ? catData.map(c => c.id) : [];
      if (catIds.length > 0) {
        query = query.in("category_id", catIds);
      } else {
        query = query.in("category_id", [0]);
      }
    }

    query = query.limit(7);
    const { data: reports, error: reportsError } = await query;

    if (reportsError) {
      console.error("[pending-summary] Supabase query error:", reportsError);
      return NextResponse.json({ success: false, message: "Internal Server Error" }, { status: 500 });
    }

    return NextResponse.json({ reports });

  } catch (error: any) {
    console.error("[pending-summary] Uncaught exception:", error);
    return NextResponse.json(
      { error: "Failed to load pending summary" },
      { status: 500 }
    );
  }
}
