import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";

// Jeff, 2026-11-03: permanent delete of user accounts — used by User Management's
// "Remove" and by its "Inactive users" window. Deleting the login from Supabase Auth
// (auth.admin.deleteUser) needs the service-role key, so it lives here.
//
// What a delete takes with it (database foreign keys, checked 2026-11-03): the
// profile, store memberships, page overrides, clock in/out events and their edit
// history, leave requests, availability, study/quiz/training progress, message
// receipts, push subscriptions and uploaded documents are all deleted with the
// account. Things the person merely CREATED (announcements, formula items, quiz
// questions, support requests, roster entries, …) stay, just with no author.
// time_discrepancy_hides.hidden_by has no cascade — an account that hid
// time-discrepancy rows can't be deleted until that is dealt with, which is reported
// per person below rather than failing the whole batch.
//
// Auth: verify_jwt stays ON; the caller must also be an active admin or developer, OR (Jeff,
// 2026-12-12: "可以讓有staff information權限的人去delete user") someone with Staff Information access
// (shop_manager by default, or any role given that page in User Management) who is not an
// accountant / training / 2D-code account. Such a caller can delete only a person who works ONLY at
// stores the caller also belongs to, and never an admin / developer / shop manager account.
// Never deletes the caller themself, and only a developer can delete a developer.
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "POST only" }, 405);

  try {
    const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);

    // getUser() asks Supabase Auth whether this session is still live. That matters:
    // signing out revokes the session on the server, but a token from it still passes
    // the platform's own signature check until it expires - so without this, a
    // signed-out browser tab could still run these functions (2026-11-03: exactly
    // what a stale, signed-out tab did while testing).
    const token = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
    const { data: userData, error: userError } = await admin.auth.getUser(token);
    if (userError || !userData?.user) {
      return json({ error: "Your sign-in has expired. Sign out, sign in again, then retry." }, 401);
    }
    const callerId = userData.user.id;
    const { data: caller, error: callerError } = await admin.from("profiles").select("role, is_active").eq("id", callerId).single();
    if (callerError) return json({ error: `Could not check your permissions: ${callerError.message}` }, 500);
    if (!caller || !caller.is_active) {
      return json({ error: "Only an admin can permanently delete users." }, 403);
    }
    const callerIsAdmin = ["admin", "developer"].includes(caller.role);

    // Every store a person belongs to: their primary store plus their user_stores rows.
    const storeIdsOf = async (profileId: string) => {
      const ids = new Set<string>();
      const { data: prof } = await admin.from("profiles").select("primary_store_id").eq("id", profileId).maybeSingle();
      if (prof?.primary_store_id) ids.add(prof.primary_store_id);
      const { data: rows } = await admin.from("user_stores").select("store_id").eq("profile_id", profileId);
      (rows ?? []).forEach((r: { store_id: string }) => ids.add(r.store_id));
      return ids;
    };

    let callerStores = new Set<string>();
    if (!callerIsAdmin) {
      if (["accountant", "training", "qr_code_maker"].includes(caller.role)) {
        return json({ error: "Only an admin can permanently delete users." }, 403);
      }
      // Staff Information access = the role's default (shop_manager has it) unless a per-person override says otherwise.
      const { data: override } = await admin
        .from("permission_overrides")
        .select("allowed")
        .eq("profile_id", callerId)
        .eq("page_key", "shop_management.staff_information")
        .maybeSingle();
      const hasAccess = override ? override.allowed : caller.role === "shop_manager";
      if (!hasAccess) {
        return json({ error: "Only an admin, or someone with Staff Information access, can permanently delete users." }, 403);
      }
      callerStores = await storeIdsOf(callerId);
    }

    const { user_ids } = await req.json();
    if (!Array.isArray(user_ids) || user_ids.length === 0 || user_ids.length > 200) {
      return json({ error: "user_ids (1–200 ids) is required." }, 400);
    }

    const deleted: string[] = [];
    const failed: { id: string; name: string; error: string }[] = [];
    for (const id of user_ids.map(String)) {
      const { data: target } = await admin.from("profiles").select("first_name, last_name, email, role").eq("id", id).maybeSingle();
      const name = `${target?.first_name ?? ""} ${target?.last_name ?? ""}`.trim() || target?.email || id;
      if (id === callerId) {
        failed.push({ id, name, error: "You can't delete your own account." });
        continue;
      }
      if (target?.role === "developer" && caller.role !== "developer") {
        failed.push({ id, name, error: "Only a developer can delete a developer account." });
        continue;
      }
      if (!callerIsAdmin) {
        if (["admin", "developer", "shop_manager"].includes(target?.role ?? "")) {
          failed.push({ id, name, error: "Only an admin can delete an admin, developer or shop manager account." });
          continue;
        }
        const targetStores = await storeIdsOf(id);
        if (targetStores.size === 0 || Array.from(targetStores).some((sid) => !callerStores.has(sid))) {
          failed.push({
            id,
            name,
            error: "This person is also on a store you don't belong to (or has none) — ask an admin to delete them.",
          });
          continue;
        }
      }
      const { error } = await admin.auth.admin.deleteUser(id);
      if (error) {
        const blocked = /database error|foreign key|violates/i.test(error.message);
        failed.push({
          id,
          name,
          error: blocked
            ? "This account has records that block deletion (e.g. it hid time-discrepancy entries). Leave it inactive instead."
            : error.message,
        });
      } else {
        deleted.push(id);
      }
    }
    return json({ deleted, failed });
  } catch (err) {
    return json({ error: String(err) }, 500);
  }
});
