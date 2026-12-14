import { NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase-admin";

import { getAccessibleDepartmentIds, verifyAuthToken } from "@/lib/auth-helpers";
import { getReportDataSource } from "@/lib/dataSource";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  try {
    const { user, error: authError } = await verifyAuthToken(req);
    
    if (authError || !user) {
      console.error("Auth error in dashboard route:", authError);
      return NextResponse.json({ error: "Unauthorized", details: authError }, { status: 401 });
    }

    // Get Staff Profile to determine role & department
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

    const { searchParams } = new URL(req.url);
    const search = searchParams.get("search");
    const status = searchParams.get("status");
    const category = searchParams.get("category");
    // date could be 'today', 'week', 'month', 'all'
    const dateRange = searchParams.get("dateRange");

    const { reportsTable } = getReportDataSource();

    // Build base query for reports
    let query = supabaseAdmin
      .from(reportsTable)
      .select(`
        *,
        categories (
          id, name_th, department_id,
          departments (
            id, name_th
          )
        ),
        subcategories (
          id, name_th
        )
      `, { count: "exact" })
      .order("created_at", { ascending: false });

    // Enforce permissions
    const accessibleDeptIds = await getAccessibleDepartmentIds(profile.id, profile, supabaseAdmin);

    if (accessibleDeptIds.length === 1 && accessibleDeptIds[0] === -1) {
      return NextResponse.json({ error: "คุณไม่มีสิทธิ์เข้าถึงข้อมูล", code: "NO_PERMISSION" }, { status: 403 });
    }

    let filterOptions = { departments: [] as string[], categories: [] as string[] };
    const departmentFilter = searchParams.get("department");

    if (accessibleDeptIds.length > 0) {
      // Fetch departments and categories in parallel
      const [deptRes, catRes] = await Promise.all([
        supabaseAdmin.from("departments").select("id, name_th").in("id", accessibleDeptIds),
        supabaseAdmin.from("categories").select("id, name_th, department_id").in("department_id", accessibleDeptIds)
      ]);

      const deptData = deptRes.data;
      filterOptions.departments = deptData ? deptData.map(d => d.name_th).filter(Boolean) : [];
        
      const catData = catRes.data;
      let allowedCatIds = catData ? catData.map(c => c.id) : [];
      filterOptions.categories = catData ? Array.from(new Set(catData.map(c => c.name_th).filter(Boolean))) : [];
      
      // Apply department scope if requested
      if (departmentFilter && departmentFilter !== "all") {
        const targetDept = deptData?.find(d => d.name_th === departmentFilter);
        if (targetDept) {
          allowedCatIds = catData ? catData.filter(c => c.department_id === targetDept.id).map(c => c.id) : [];
        } else {
          return NextResponse.json({ error: "Unauthorized department", code: "NO_PERMISSION" }, { status: 403 });
        }
      }
      
      if (allowedCatIds.length > 0) {
        query = query.in("category_id", allowedCatIds);
      } else {
        // If department has no categories, return empty
        query = query.in("category_id", [0]); // Force empty
      }
    } else {
      // Super Admin / Admin: fetch in parallel
      const [deptRes, catRes] = await Promise.all([
        supabaseAdmin.from("departments").select("id, name_th"),
        supabaseAdmin.from("categories").select("id, name_th, department_id")
      ]);

      const deptData = deptRes.data;
      filterOptions.departments = deptData ? deptData.map(d => d.name_th).filter(Boolean) : [];
      
      const catData = catRes.data;
      filterOptions.categories = catData ? Array.from(new Set(catData.map(c => c.name_th).filter(Boolean))) : [];

      if (departmentFilter && departmentFilter !== "all") {
        const targetDept = deptData?.find(d => d.name_th === departmentFilter);
        if (targetDept) {
          const allowedCatIds = catData ? catData.filter(c => c.department_id === targetDept.id).map(c => c.id) : [];
          query = query.in("category_id", allowedCatIds.length > 0 ? allowedCatIds : [0]);
        }
      }
    }

    // Apply filters
    if (status && status !== "all") {
      query = query.eq("status", status);
    }
    if (category && category !== "all") {
      query = query.eq("category_id", parseInt(category, 10));
    }
    if (search) {
      query = query.or(`description.ilike.%${search}%,public_id.ilike.%${search}%`);
    }

    if (dateRange && dateRange !== "all") {
      const now = new Date();
      let startDate = new Date();
      
      if (dateRange === "today") {
        startDate.setHours(0, 0, 0, 0);
      } else if (dateRange === "week" || dateRange === "7days") {
        startDate.setDate(now.getDate() - 7);
      } else if (dateRange === "month" || dateRange === "30days") {
        startDate.setDate(now.getDate() - 30);
      } else if (dateRange === "90days") {
        startDate.setDate(now.getDate() - 90);
      }
      
      query = query.gte("created_at", startDate.toISOString());
    }

    // For dashboard, we might want to get all matching to calculate stats accurately,
    // or run separate queries. Running separate queries for KPIs vs filtered list is safer for performance if data grows,
    // but for V1 we'll fetch up to 1000 records to compute analytics if it's small, OR we can fetch them separately.
    // Let's do a single query for now to simplify, up to 1000 items.
    query = query.limit(1000);

    const { data: reports, error: reportsError, count } = await query;

    if (reportsError) {
      return NextResponse.json({ success: false, message: "Internal Server Error" }, { status: 500 });
    }

    const todayDate = new Date();
    todayDate.setHours(0, 0, 0, 0);

    const kpis = {
      total: reports.length,
      pending: reports.filter(r => r.status === "pending" || r.status === "received").length,
      inProgress: reports.filter(r => r.status === "in_progress").length,
      completed: reports.filter(r => r.status === "completed").length,
      cancelled: reports.filter(r => r.status === "cancelled").length,
      todayNew: reports.filter(r => new Date(r.created_at) >= todayDate).length,
    };

    // Calculate Analytics
    const byCategory: Record<string, number> = {};
    const byStatus: Record<string, number> = {};
    const byDepartment: Record<string, number> = {};

    reports.forEach(r => {
      // Category
      const catName = r.categories?.name_th || "อื่นๆ";
      byCategory[catName] = (byCategory[catName] || 0) + 1;

      // Status
      const stat = r.status;
      byStatus[stat] = (byStatus[stat] || 0) + 1;

      // Department
      const deptName = r.categories?.departments?.name_th || "ไม่ระบุ";
      byDepartment[deptName] = (byDepartment[deptName] || 0) + 1;
    });

    // Generate Trend Data (Group by date)
    const trendMap: Record<string, number> = {};
    
    // Determine the date range to populate 0 values
    let daysToLookBack = 7;
    if (dateRange === "month" || dateRange === "30days") daysToLookBack = 30;
    if (dateRange === "90days") daysToLookBack = 90;
    if (dateRange === "all" || !dateRange) daysToLookBack = 7; // Default for trend chart
    
    const nowForTrend = new Date();
    for (let i = daysToLookBack - 1; i >= 0; i--) {
      const d = new Date(nowForTrend);
      d.setDate(d.getDate() - i);
      const dateStr = d.toLocaleDateString('th-TH', { day: 'numeric', month: 'short' });
      trendMap[dateStr] = 0;
    }

    reports.forEach(r => {
      const d = new Date(r.created_at);
      const dateStr = d.toLocaleDateString('th-TH', { day: 'numeric', month: 'short' });
      if (trendMap[dateStr] !== undefined) {
        trendMap[dateStr]++;
      }
    });

    const trend = Object.entries(trendMap).map(([date, count]) => ({ date, count }));

    return NextResponse.json({
      reports,
      kpis,
      filterOptions,
      analytics: {
        category: Object.entries(byCategory).map(([name, value]) => ({ name, value })),
        status: Object.entries(byStatus).map(([name, value]) => ({ name, value })),
        department: Object.entries(byDepartment).map(([name, value]) => ({ name, value })),
        trend
      }
    });

  } catch (error: any) {
    console.error("Error fetching dashboard data:", error);
    return NextResponse.json(
      { error: "Internal Server Error" },
      { status: 500 }
    );
  }
}
