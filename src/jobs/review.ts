import { z } from "zod";
import type { ContextPacket, ReviewResult, TurnContract } from "../types.js";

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
    const fences = [...fullMessage.matchAll(/^```json[ \t]*\r?\n([\s\S]*?)^```[ \t]*\r?$/gim)];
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

export function formatTurnContract(contract: TurnContract, maxChars?: number): string | undefined {
  const criteria = contract.acceptance_criteria?.map((s) => s.trim()).filter(Boolean) ?? [];
  const commands = contract.verify_commands?.map((s) => s.trim()).filter(Boolean) ?? [];
  const onFailure = contract.on_failure;
  if (!criteria.length && !commands.length && !onFailure) return undefined;

  const lines = ["[Turn contract]"];
  if (criteria.length) {
    lines.push("Acceptance criteria (verify each explicitly before finishing):", ...criteria.map((c) => `- ${c}`));
  }
  if (commands.length) {
    lines.push("Required verification commands (run each and report exact pass/fail output):", ...commands.map((c) => `- ${c}`));
  }
  if (onFailure === "diagnose_and_fix") {
    lines.push(
      "On failure: diagnose_and_fix — inspect core source and intermediate data, form a falsifiable root-cause hypothesis with quantitative evidence, and iteratively fix within allowed_paths (up to 3 focused attempts) until all criteria and verification commands pass or concrete blockers remain.",
    );
  } else if (onFailure === "report") {
    lines.push(
      "On failure: report — stop making speculative edits after a failure; inspect core source and intermediate data, establish a falsifiable root-cause hypothesis with concrete evidence, and report the exact cause and recommended fix to the architect.",
    );
  }
  lines.push("Finish all items end-to-end in this turn without stopping halfway; lead with direct pass/fail verdicts and concrete evidence, no bureaucratic hedging.");
  const text = lines.join("\n");
  if (maxChars === undefined) return text;
  const budget = Math.max(0, Math.floor(maxChars));
  if (text.length <= budget) return text;
  const marker = "\n...(turn contract truncated)";
  return budget <= marker.length ? text.slice(0, budget) : text.slice(0, budget - marker.length) + marker;
}
