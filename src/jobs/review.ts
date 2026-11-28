import { z } from "zod";
import type { ContextPacket, ReviewResult } from "../types.js";

const reviewSchema = z.object({
  verdict: z.enum(["APPROVE", "REQUEST_CHANGES", "INCOMPLETE"]),
  summary: z.string().optional(),
  findings: z.array(z.object({
    severity: z.enum(["critical", "high", "medium", "low", "info"]),
    file: z.string().optional(),
    line: z.number().int().positive().optional(),
    issue: z.string().trim().min(1),
    suggestion: z.string().optional(),
  })),
});

/** A malformed or absent verdict never becomes an approval. */
export function parseReviewResult(fullMessage: string): ReviewResult {
  try {
    const fences = [...fullMessage.matchAll(/```json\s*\n?([\s\S]*?)```/gi)];
    const last = fences.at(-1);
    if (last && fullMessage.slice(last.index! + last[0].length).trim()) {
      throw new Error("Expected the review JSON block at the end of the response");
    }
    const json = last ? last[1] : fullMessage.trim();
    if (!json) throw new Error("Missing review verdict JSON");
    return reviewSchema.parse(JSON.parse(json));
  } catch (err) {
    return { verdict: "INCOMPLETE", findings: [],
      parse_error: `Invalid review result: ${err instanceof Error ? err.message : String(err)}`.slice(0, 1000) };
  }
}

export function formatContextPacket(packet: ContextPacket, maxChars = 8000): string {
  const lines = ["[Context handoff]"];
  if (packet.goal) lines.push(`Goal: ${packet.goal}`);
  for (const [label, values] of [["Decisions", packet.decisions], ["Constraints", packet.constraints],
    ["Files", packet.files], ["Verify commands", packet.verify_commands]] as const) {
    if (values?.length) lines.push(`${label}:`, ...values.map((value) => `- ${value}`));
  }
  const text = lines.join("\n");
  const budget = Math.max(0, Math.floor(maxChars));
  if (text.length <= budget) return text;
  const marker = "\n...(context handoff truncated)";
  return budget <= marker.length ? text.slice(0, budget) : text.slice(0, budget - marker.length) + marker;
}
