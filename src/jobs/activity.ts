import type { JobMeta } from "../types.js";

export function activityFields(meta: JobMeta, now = Date.now()) {
  const last = Date.parse(meta.last_activity_at ?? meta.created_at);
  return {
    permission_mode: meta.permission_mode,
    binding_origin: meta.binding_origin ?? (meta.conversation_id?.startsWith("cwd:") ? "cwd" : "conversation"),
    timeline_sequence: meta.timeline_sequence,
    last_activity_at: meta.last_activity_at,
    current_activity: meta.current_activity,
    idle_seconds: meta.status === "running" ? Math.max(0, (now - last) / 1000) : undefined,
  };
}
