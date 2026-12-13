import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  ApprovalSnapshotSchema,
  approvalCommand,
  approvalPrompt,
  HUMAN_APPROVAL_COMMANDS,
  requireHumanApproval,
  sanitizePromptTitle,
} from "./approval-policy.js";
import { LocalServiceError } from "./errors.js";

describe("approval-policy", () => {
  describe("ApprovalSnapshotSchema", () => {
    it("accepts 64-character lowercase hex sha256 digests", () => {
      expect(ApprovalSnapshotSchema.safeParse("0".repeat(64)).success).toBe(true);
      expect(ApprovalSnapshotSchema.safeParse("0123456789abcdef".repeat(4)).success).toBe(true);
    });

    it("rejects non-hex, uppercase, wrong length, whitespace, and non-string values", () => {
      for (const invalid of [
        "",
        "a".repeat(63),
        "a".repeat(65),
        "A".repeat(64),
        "g".repeat(64),
        `${"a".repeat(63)}\n`,
        ` ${"a".repeat(64)}`,
        123,
        null,
        undefined,
      ]) {
        expect(ApprovalSnapshotSchema.safeParse(invalid).success).toBe(false);
      }
    });
  });

  describe("requireHumanApproval", () => {
    const taskId = randomUUID();

    it("allows human caller for any action including approve and approve_plan", () => {
      expect(() =>
        requireHumanApproval("human", { action: "approve_plan", task_id: taskId }),
      ).not.toThrow();
      expect(() =>
        requireHumanApproval("human", { action: "approve", task_id: taskId }),
      ).not.toThrow();
      expect(() =>
        requireHumanApproval("human", { action: "assign", task_id: taskId }),
      ).not.toThrow();
    });

    it("allows agent caller for non-approval actions", () => {
      for (const action of ["assign", "request_revision", "unblock", "return_to_draft"] as const) {
        expect(() => requireHumanApproval("agent", { action, task_id: taskId })).not.toThrow();
      }
    });

    it("rejects agent caller on approve_plan and approve with exact CLI command hints", () => {
      expect(() =>
        requireHumanApproval("agent", { action: "approve_plan", task_id: taskId }),
      ).toThrowError(LocalServiceError);

      try {
        requireHumanApproval("agent", { action: "approve_plan", task_id: taskId });
      } catch (err) {
        expect(err).toBeInstanceOf(LocalServiceError);
        expect(err).toMatchObject({ code: "human_approval_required" });
        expect((err as Error).message).toContain(
          `${HUMAN_APPROVAL_COMMANDS.approve_plan} ${taskId}`,
        );
      }

      try {
        requireHumanApproval("agent", { action: "approve", task_id: taskId });
      } catch (err) {
        expect(err).toBeInstanceOf(LocalServiceError);
        expect(err).toMatchObject({ code: "human_approval_required" });
        expect((err as Error).message).toContain(`${HUMAN_APPROVAL_COMMANDS.approve} ${taskId}`);
      }
    });

    it("names the --if-snapshot command to run only after an explicit human reply", () => {
      for (const action of ["approve_plan", "approve"] as const) {
        expect(() => requireHumanApproval("agent", { action, task_id: taskId })).toThrowError(
          `${HUMAN_APPROVAL_COMMANDS[action]} ${taskId} --if-snapshot <approval_snapshot>`,
        );
      }
    });

    it("safely quotes task_id containing whitespace or special characters", () => {
      try {
        requireHumanApproval("agent", { action: "approve", task_id: "id with\nnewline" });
      } catch (err) {
        const message = (err as Error).message;
        expect(message).not.toContain("\n");
        expect(message).toContain("'id with\\nnewline'");
      }
    });
  });

  describe("approve gate text", () => {
    const taskId = randomUUID();
    const snapshot = "0123456789abcdef".repeat(4);

    it("builds the exact human command from fixed names, the UUID and the snapshot", () => {
      expect(approvalCommand("approve_plan", taskId, snapshot)).toBe(
        `catenext task approve ${taskId} --if-snapshot ${snapshot}`,
      );
      expect(approvalCommand("approve", taskId, snapshot)).toBe(
        `catenext review approve ${taskId} --if-snapshot ${snapshot}`,
      );
      expect(approvalCommand("approve", "x; rm -rf /", "a b")).toBe(
        "catenext review approve 'x; rm -rf /' --if-snapshot 'a b'",
      );
    });

    it("formats the stderr prompt with kind, uuid8, title, transition and snapshot prefix", () => {
      expect(
        approvalPrompt({
          action: "approve_plan",
          task_id: taskId,
          title: "Harden gate",
          status: "DRAFT",
          snapshot,
        }),
      ).toBe(
        `Approve plan ${taskId.slice(0, 8)} "Harden gate" (DRAFT->TODO), snapshot 0123456789ab? [y/N] `,
      );
      expect(
        approvalPrompt({
          action: "approve",
          task_id: taskId,
          title: "t",
          status: "NEEDS_REVIEW",
          snapshot,
        }),
      ).toContain("Approve handoff");
    });

    it("sanitizes titles: no newlines, ANSI/C1/bidi controls, or unescaped quotes", () => {
      const title = sanitizePromptTitle('a"b\\c\n\u001b[2J\u202eRLO\u2066x\u009b');
      expect(title).toBe('a\\"b\\\\c\\n[2JRLOx');
      const unsafe = [...title].filter((ch) => {
        const code = ch.charCodeAt(0);
        return (
          code < 0x20 || (code >= 0x7f && code <= 0x9f) || /[\u202a-\u202e\u2066-\u2069]/.test(ch)
        );
      });
      expect(unsafe).toEqual([]);
      const long = sanitizePromptTitle(`${"x".repeat(200)}"`);
      expect([...long]).toHaveLength(80);
      expect(long.endsWith("…")).toBe(true);
    });
  });
});
