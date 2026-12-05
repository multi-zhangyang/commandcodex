import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { SessionBinding } from "../types.js";
import { withFileLock } from "./file-lock.js";

const bindingSchema = z.object({
  conversation_id: z.string().trim().min(1),
  worker: z.string().trim().min(1),
  session_id: z.string().trim().min(1),
  cwd: z.string().min(1),
  turn_count: z.number().int().nonnegative(),
  last_job_id: z.string(),
  latest_job_id: z.string().optional(),
  last_session_turn_job_id: z.string().optional(),
  last_session_usage: z.object({
    input_tokens: z.number().optional(),
    cached_input_tokens: z.number().optional(),
    output_tokens: z.number().optional(),
  }).optional(),
  last_session_usage_job_id: z.string().optional(),
  last_permission_mode: z.enum(["inherit", "read-only", "workspace-write", "bypass"]).optional(),
  last_network_access: z.boolean().optional(),
  last_git_fingerprint: z.string().optional(),
  last_git_files: z.array(z.string()).optional(),
  created_at: z.string().datetime(),
  updated_at: z.string().datetime(),
});

function writeFileAtomic(filePath: string, content: string): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.${path.basename(filePath)}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`,
  );
  fs.writeFileSync(tmpPath, content, "utf8");
  fs.renameSync(tmpPath, filePath);
}

/**
 * Persistent 1:1 mapping between an Antigravity conversation_id and its paired worker session_id.
 */
export class BindingStore {
  constructor(readonly filePath: string) {}

  private loadMap(preserveCorruption = false): Record<string, SessionBinding> {
    const map: Record<string, SessionBinding> = Object.create(null);
    let raw: string;
    try {
      raw = fs.readFileSync(this.filePath, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return map;
      if (preserveCorruption) throw err;
      console.error(`[commandcodex] Failed to read bindings file (${this.filePath}):`, err);
      return map;
    }
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Expected a binding map");
      let invalid = 0;
      for (const [key, value] of Object.entries(parsed)) {
        const binding = bindingSchema.safeParse(value);
        if (binding.success && binding.data.conversation_id === key) map[key] = binding.data;
        else invalid++;
      }
      if (invalid) throw new Error(`Skipped ${invalid} invalid binding row(s)`);
    } catch (err) {
      console.error(
        `[commandcodex] Failed to read bindings file (${this.filePath}):`,
        err instanceof Error ? err.message : String(err),
      );
      if (preserveCorruption) {
        const backup = `${this.filePath}.corrupt-${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
        fs.copyFileSync(this.filePath, backup, fs.constants.COPYFILE_EXCL);
      }
    }
    return map;
  }

  private saveMap(map: Record<string, SessionBinding>): void {
    writeFileAtomic(this.filePath, `${JSON.stringify(map, null, 2)}\n`);
  }

  get(conversationId: string): SessionBinding | undefined {
    const map = this.loadMap();
    return map[conversationId];
  }

  set(binding: SessionBinding): void {
    const validated = bindingSchema.parse(binding);
    withFileLock(`${this.filePath}.lock`, () => {
      const map = this.loadMap(true);
      for (const existing of Object.values(map)) {
        if (existing.conversation_id !== validated.conversation_id &&
            existing.worker === validated.worker && existing.session_id === validated.session_id) {
          throw new Error(`Worker session is already bound to conversation "${existing.conversation_id}"`);
        }
      }
      map[validated.conversation_id] = validated;
      this.saveMap(map);
    });
  }

  /** Merge pointers atomically without replacing a pairing established by another process. */
  update(conversationId: string, update: (binding: SessionBinding) => SessionBinding): void {
    withFileLock(`${this.filePath}.lock`, () => {
      const map = this.loadMap(true);
      if (!map[conversationId]) return;
      const binding = bindingSchema.parse(update(map[conversationId]));
      if (binding.conversation_id !== conversationId || binding.worker !== map[conversationId].worker ||
          binding.session_id !== map[conversationId].session_id) {
        throw new Error("Binding updates cannot change pairing identity; use set instead");
      }
      map[conversationId] = binding;
      this.saveMap(map);
    });
  }

  delete(conversationId: string): boolean {
    return withFileLock(`${this.filePath}.lock`, () => {
      const map = this.loadMap(true);
      if (!Object.hasOwn(map, conversationId)) return false;
      delete map[conversationId];
      this.saveMap(map);
      return true;
    });
  }

  list(): SessionBinding[] {
    const map = this.loadMap();
    return Object.values(map).sort((a, b) =>
      b.updated_at.localeCompare(a.updated_at),
    );
  }
}
