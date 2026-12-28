import { describe, expect, it } from "vitest";
import {
  validateCompletedGraderEarlyTerminate,
  validateEarlyTerminatePatterns,
  validateRubric,
} from "../validate-stimulus.js";

describe("validateCompletedGraderEarlyTerminate", () => {
  it("accepts a tool-call budget alongside completed", () => {
    expect(validateCompletedGraderEarlyTerminate('[{"type":"tool-call-count","count":8}]')).toBeUndefined();
  });

  it.each([
    '[{"type":"tool-call-count","count":8},{"type":"skill-call","skill":"azure-advisor"}]',
    '[{"type":"tool-call-count","count":-1}]',
  ])("rejects incompatible conditions: %s", (value) => {
    expect(validateCompletedGraderEarlyTerminate(value)).toMatch(/only valid tool-call-count limits/);
  });
});

describe("validateEarlyTerminatePatterns", () => {
  it("accepts JavaScript-compatible regular expressions", () => {
    const value = JSON.stringify([{
      type: "tool-call-result",
      toolPattern: "^(bash|powershell|pwsh)$",
      argsPattern: "pod-evidence\\.(sh|ps1)",
    }]);

    expect(validateEarlyTerminatePatterns(value)).toBeUndefined();
  });

  describe("validateRubric", () => {
    it("accepts non-empty string criteria", () => {
      expect(validateRubric([
        "Identify the evidence-backed cause.",
        "Recommend a safe remediation.",
      ])).toBeUndefined();
    });

    it("rejects YAML mappings created by unquoted colons", () => {
      expect(validateRubric([
        { "Identify the cause": "the package layout is incorrect" },
      ])).toBe("rubric must be a non-empty array of non-empty strings");
    });

    it("rejects empty criteria", () => {
      expect(validateRubric([""])).toBe(
        "rubric must be a non-empty array of non-empty strings",
      );
    });
  });

  it("accepts supported leading inline regular expression flags", () => {
    const value = JSON.stringify([{
      type: "tool-call-result",
      toolPattern: "^(bash|powershell|pwsh)$",
      argsPattern: "(?i)pod-evidence\\.(sh|ps1)",
    }]);

    expect(validateEarlyTerminatePatterns(value)).toBeUndefined();
  });

  it("accepts supported whole-pattern scoped flags", () => {
    const value = JSON.stringify([{
      type: "assistant-message-match",
      contentPattern: "(?i:ready to proceed|ready to deploy)",
    }]);

    expect(validateEarlyTerminatePatterns(value)).toBeUndefined();
  });

  it("rejects unsupported inline regular expression flags", () => {
    const value = JSON.stringify([{
      type: "tool-call-result",
      toolPattern: "^(bash|powershell|pwsh)$",
      argsPattern: "(?x)pod-evidence\\.(sh|ps1)",
    }]);

    expect(validateEarlyTerminatePatterns(value)).toBe(
      "tags.earlyTerminate[0].argsPattern must be a valid JavaScript regular expression",
    );
  });
});
