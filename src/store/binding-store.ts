import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { SessionBinding } from "../types.js";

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

  private loadMap(): Record<string, SessionBinding> {
    if (!fs.existsSync(this.filePath)) {
      return {};
    }
    try {
      const raw = fs.readFileSync(this.filePath, "utf8");
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, SessionBinding>;
      }
      return {};
    } catch (err) {
      console.error(
        `[commandcodex] Failed to read bindings file (${this.filePath}):`,
        err instanceof Error ? err.message : String(err),
      );
      return {};
    }
  }

  private saveMap(map: Record<string, SessionBinding>): void {
    writeFileAtomic(this.filePath, `${JSON.stringify(map, null, 2)}\n`);
  }

  get(conversationId: string): SessionBinding | undefined {
    const map = this.loadMap();
    return map[conversationId];
  }

  set(binding: SessionBinding): void {
    const map = this.loadMap();
    map[binding.conversation_id] = binding;
    this.saveMap(map);
  }

  delete(conversationId: string): boolean {
    const map = this.loadMap();
    if (!(conversationId in map)) {
      return false;
    }
    delete map[conversationId];
    this.saveMap(map);
    return true;
  }

  list(): SessionBinding[] {
    const map = this.loadMap();
    return Object.values(map).sort((a, b) =>
      b.updated_at.localeCompare(a.updated_at),
    );
  }
}
