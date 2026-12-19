import { createClient } from '@supabase/supabase-js';

async function diagnoseWatchers() {
  const supabaseUrl = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL || '';
  const supabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY || '';

  if (!supabaseUrl || !supabaseKey) {
    console.log("Supabase URL or Service Role Key missing in environment for diagnostic.");
    return;
  }

  const supabase = createClient(supabaseUrl, supabaseKey);

  console.log("=== WATCHERS DIAGNOSTIC REPORT ===");

  // 1. Fetch all watcher records without filters
  const { data: allWatchers, error: fetchErr } = await supabase.from('watchers').select('*');

  if (fetchErr) {
    console.error("Failed to fetch watchers table:", fetchErr.message, fetchErr.code);
    return;
  }

  const watchers = allWatchers || [];
  console.log(`Total watcher records in database: ${watchers.length}`);

  if (watchers.length === 0) {
    console.log("RESULT: The watchers table is completely empty. Users have not started any Market Watcher yet or records were deleted.");
    return;
  }

  // 2. Counts grouped by actual status value
  const statusCounts: Record<string, number> = {};
  let missingUserIdCount = 0;
  let recentCount = 0;
  let qualifyingCount = 0;

  const now = Date.now();
  const ONE_DAY_MS = 24 * 60 * 60 * 1000;

  for (const w of watchers) {
    const st = w.status !== undefined && w.status !== null ? String(w.status).trim() : 'UNDEFINED_OR_NULL';
    statusCounts[st] = (statusCounts[st] || 0) + 1;

    if (!w.user_id) {
      missingUserIdCount++;
    }

    const createdAt = w.created_at || w.started_at;
    if (createdAt) {
      const createdTime = new Date(createdAt).getTime();
      if (!isNaN(createdTime) && (now - createdTime < ONE_DAY_MS)) {
        recentCount++;
      }
    }

    // Qualifies for cron processing: status === 'active' and has user_id and selected_pair
    if (w.status === 'active' && w.user_id && (w.selected_pair || w.pair)) {
      qualifyingCount++;
    }
  }

  console.log("Counts grouped by actual status value:", statusCounts);
  console.log(`Number of records with missing user_id: ${missingUserIdCount}`);
  console.log(`Number of records created/started in the last 24 hours: ${recentCount}`);
  console.log(`Number of records qualifying for cron processing (status === 'active' && user_id && pair): ${qualifyingCount}`);

  // 3. Compare with exact filters used by api/cron/market-watcher.ts
  const { data: activeFiltered, error: filterErr } = await supabase
    .from('watchers')
    .select('*')
    .eq('status', 'active');

  if (filterErr) {
    console.error("Exact filter query (.eq('status', 'active')) error:", filterErr.message);
  } else {
    console.log(`Exact filter query (.eq('status', 'active')) result count: ${activeFiltered?.length || 0}`);
  }
}

diagnoseWatchers();
