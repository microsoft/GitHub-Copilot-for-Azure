import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DEFAULT_SKILL_CHAR_BUDGET, getSkillsForTest, loadSkill, type SkillRef } from "../skill-loader.ts";

describe("skill loader", () => {
  const exampleSkill: SkillRef = { pluginDirname: "example-plugin", name: "example-skill" };
  let outputRoot: string;

  beforeEach(() => {
    outputRoot = fs.mkdtempSync(path.join(os.tmpdir(), "skill-output-"));
    vi.stubEnv("VALLY_PLUGIN_OUTPUT_ROOT", outputRoot);
    vi.stubEnv("NO_SKILLS", undefined);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(outputRoot, { recursive: true, force: true });
  });

  function writeSkill(skill: SkillRef, description = "Example"): string {
    const pluginDirectory = path.join(outputRoot, skill.pluginDirname);
    const skillDirectory = path.join(outputRoot, skill.pluginDirname, "skills", skill.name);
    fs.mkdirSync(skillDirectory, { recursive: true });
    fs.writeFileSync(path.join(pluginDirectory, "plugin.json"), JSON.stringify({ name: skill.pluginDirname }));
    fs.writeFileSync(path.join(pluginDirectory, "hooks.json"), JSON.stringify({ hooks: {} }));
    fs.writeFileSync(
      path.join(skillDirectory, "SKILL.md"),
      `---\nname: ${skill.name}\ndescription: ${description}\n---\n\nCandidate content.\n`,
      "utf8"
    );
    return skillDirectory;
  }

  test("loads every skill from the plugins containing the required skills", async () => {
    const additionalSkill = { pluginDirname: "another-plugin", name: "additional-skill" };
    const siblingSkill = { pluginDirname: exampleSkill.pluginDirname, name: "sibling-skill" };
    const additionalSibling = { pluginDirname: additionalSkill.pluginDirname, name: "another-sibling" };
    const exampleDirectory = writeSkill(exampleSkill);
    const additionalDirectory = writeSkill(additionalSkill);
    writeSkill(siblingSkill);
    writeSkill(additionalSibling);
    writeSkill({ pluginDirname: "unrelated-plugin", name: "unrelated-skill" });

    const { pluginDirectories, skillsLoaded, skillDirectories } = await getSkillsForTest([exampleSkill, additionalSkill]);

    expect(pluginDirectories).toEqual([path.join(outputRoot, "example-plugin"), path.join(outputRoot, "another-plugin")]);
    expect(skillDirectories).toEqual([path.dirname(exampleDirectory), path.dirname(additionalDirectory)]);
    expect(skillsLoaded).toHaveLength(4);
    expect(skillsLoaded).toEqual(expect.arrayContaining([exampleSkill, siblingSkill, additionalSkill, additionalSibling]));
  });

  test("does not inject skills when none are required or NO_SKILLS is set", async () => {
    writeSkill({ ...exampleSkill, pluginDirname: "azure-skills" });
    const noSkills = { skillsLoaded: [], skillDirectories: [] };

    const fallback = { ...noSkills, pluginDirectories: [path.join(outputRoot, "azure-skills")] };
    await expect(getSkillsForTest()).resolves.toEqual(fallback);
    await expect(getSkillsForTest([])).resolves.toEqual(fallback);
    vi.stubEnv("NO_SKILLS", "true");
    writeSkill(exampleSkill);
    await expect(getSkillsForTest([exampleSkill])).resolves.toEqual({
      ...noSkills,
      pluginDirectories: [path.join(outputRoot, "example-plugin")],
    });
  });

  test("throws when a required skill does not exist in the specified plugin", async () => {
    writeSkill(exampleSkill);
    writeSkill({ pluginDirname: "wrong-plugin", name: "other-skill" });
    await expect(getSkillsForTest([exampleSkill, { ...exampleSkill, pluginDirname: "wrong-plugin" }])).rejects.toThrow(
      "Required skills not found: wrong-plugin/example-skill"
    );
  });

  test("checks the combined character count, including sibling skills and XML escaping", async () => {
    const siblingSkill = { ...exampleSkill, name: "sibling-skill" };
    const anotherSkill = { pluginDirname: "another-plugin", name: "another-skill" };
    for (const skill of [exampleSkill, siblingSkill, anotherSkill]) {
      writeSkill(skill, "A & B");
    }

    // Each skill uses 115 characters after formatting, escaping, and adding a newline.
    const requiredSkills = [exampleSkill, anotherSkill];
    await expect(getSkillsForTest(requiredSkills, 345)).resolves.toMatchObject({
      skillsLoaded: expect.arrayContaining([exampleSkill, siblingSkill, anotherSkill]),
    });
    await expect(getSkillsForTest(requiredSkills, 344)).rejects.toThrow(
      "Skill descriptions exceed SKILL_CHAR_BUDGET (344): 345 characters"
    );
  });

  test("enforces the default character budget when no override is given", async () => {
    writeSkill(exampleSkill, "x".repeat(DEFAULT_SKILL_CHAR_BUDGET));
    await expect(getSkillsForTest([exampleSkill])).rejects.toThrow(
      `Skill descriptions exceed SKILL_CHAR_BUDGET (${DEFAULT_SKILL_CHAR_BUDGET})`
    );
  });

  test("loads skills from an overridden plugin output root", async () => {
    const skillDirectory = writeSkill(exampleSkill);
    const skill = await loadSkill(exampleSkill);
    expect(skill.content).toBe("Candidate content.");
    expect(skill.path).toBe(skillDirectory);
  });
});