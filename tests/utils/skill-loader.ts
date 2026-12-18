/**
 * Skill Loader Utility
 * 
 * Loads and parses SKILL.md files from the output/{plugin}/skills directory.
 * Extracts frontmatter metadata and content.
 */

import * as fs from "fs";
import * as path from "path";
import { fileURLToPath } from "url";
import matter from "gray-matter";
import { encode } from "html-entities";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const DEFAULT_SKILL_CHAR_BUDGET = 20000;

function outputRoot(): string {
  return process.env.VALLY_PLUGIN_OUTPUT_ROOT
    ? path.resolve(process.env.VALLY_PLUGIN_OUTPUT_ROOT)
    : path.resolve(__dirname, "../../output");
}

export type SkillMetadata = {
  /**
   * The directory name containing the plugin files in the shared plugins directory.
   */
  pluginDirname: string;
  name: string;
  description: string;
  [key: string]: unknown;
};

export type SkillRef = {
  /**
   * The directory name containing the plugin files in the shared plugins directory.
   */
  pluginDirname: string;
  name: string;
}

export type LoadedSkill = {
  metadata: SkillMetadata;
  content: string;

  /**
   * Absolute path to the skill's directory.
   */
  path: string;

  /**
   * Absolute path to the skill's SKILL.md file.
   */
  filePath: string;
};

export type Plugin = {
  /**
   * The directory name containing the plugin files in the shared plugins directory.
   * 
   * Plugin directory name can be different from from the plugin's name.
   * For example, the directory name of "azure" plugin is "azure-skills". 
   * Some external marketplaces already depend on it.
   * For example, see https://github.com/github/awesome-copilot/blob/30472ecf0fe34cc561df958c08501ecc5ca80ea4/.github/plugin/marketplace.json#L142
   * Given a plugin's directory name, we can easily retrieve its plugin name by reading the plugin.json file.
   * Discover a plugin directory name from the plugin name is much harder.
   * Therefore we maintain references to plugins by their directory names.
   */
  dirname: string;
  skills: SkillRef[];
};

/**
 * Load a skill by name
 */
export async function loadSkill(skillRef: SkillRef): Promise<LoadedSkill> {
  const skillPath = path.join(
    outputRoot(),
    skillRef.pluginDirname,
    "skills",
    skillRef.name
  );
  const skillFile = path.join(skillPath, "SKILL.md");

  if (!fs.existsSync(skillFile)) {
    throw new Error(`SKILL.md not found for skill: ${skillRef.name} at ${skillFile} in plugin ${skillRef.pluginDirname}`);
  }

  const fileContent = fs.readFileSync(skillFile, "utf-8");
  const { data: metadata, content } = matter(fileContent);

  return {
    metadata: {
      pluginDirname: skillRef.pluginDirname,
      name: (metadata.name as string) || skillRef.name,
      description: (metadata.description as string) || "",
      ...metadata
    },
    content: content.trim(),
    path: skillPath,
    filePath: skillFile
  };
}

/**
 * @returns SkillRef objects in a given plugin.
 */
export function listSkills(pluginDirname: string): SkillRef[] {
  const skillsDir = path.join(outputRoot(), pluginDirname, "skills");

  const items = fs.readdirSync(skillsDir, { withFileTypes: true });
  return items
    .filter((item) => item.isDirectory())
    .filter((item) => {
      const skillMdPath = path.join(skillsDir, item.name, "SKILL.md");
      return fs.existsSync(skillMdPath);
    })
    .map((item) => {
      return {
        pluginDirname: pluginDirname,
        name: item.name
      }
    });
}

export function listPlugins(): Plugin[] {
  const pluginsDir = outputRoot();

  const items = fs.readdirSync(pluginsDir, { withFileTypes: true });
  return items
    .filter((item) => item.isDirectory())
    .map((item) => {
      return {
        dirname: item.name,
        skills: listSkills(item.name)
      }
    });
}

/**
 * Load all skills from the plugins referenced by the required skills.
 * This mimics what users get after they install the plugins.
 * Reject the selection if its formatted skill descriptions exceed the character budget.
 */
export async function getSkillsForTest(
  requiredSkills: SkillRef[] = [],
  charBudget = DEFAULT_SKILL_CHAR_BUDGET,
): Promise<{
  pluginDirectories: string[],
  skillsLoaded: SkillRef[],
  skillDirectories: string[]
}> {
  const pluginDirnames = [...new Set(requiredSkills.map(skill => skill.pluginDirname))];
  // Keep the default Azure MCP package available to runs without a skill target.
  const pluginDirectories = (pluginDirnames.length > 0 ? pluginDirnames : ["azure-skills"])
    .map(plugin => path.join(outputRoot(), plugin));
  for (const directory of pluginDirectories) {
    fs.accessSync(path.join(directory, "plugin.json"), fs.constants.R_OK);
    fs.accessSync(path.join(directory, "hooks.json"), fs.constants.R_OK);
  }
  if (process.env.NO_SKILLS === "true" || pluginDirnames.length === 0) {
    return { pluginDirectories, skillsLoaded: [], skillDirectories: [] };
  }
  if (!Number.isSafeInteger(charBudget) || charBudget <= 0) {
    throw new Error(`SKILL_CHAR_BUDGET must be a positive integer; got ${charBudget}.`);
  }

  const skillsLoaded = pluginDirnames.flatMap(listSkills);
  const missingSkills = requiredSkills.filter(required =>
    !skillsLoaded.some(skill => skill.pluginDirname === required.pluginDirname && skill.name === required.name)
  );
  if (missingSkills.length > 0) {
    throw new Error(`Required skills not found: ${missingSkills.map(skill => `${skill.pluginDirname}/${skill.name}`).join(", ")}`);
  }

  let charCount = 0;
  for (const skillRef of skillsLoaded) {
    const { metadata } = await loadSkill(skillRef);
    // Include the XML markup and the newline separating skill descriptions.
    charCount += getFormattedSkillDescription(metadata.name, metadata.description).length + 1;
  }
  if (charCount > charBudget) {
    throw new Error(`Skill descriptions exceed SKILL_CHAR_BUDGET (${charBudget}): ${charCount} characters across selected plugins (${pluginDirnames.join(", ")}).`);
  }

  return {
    pluginDirectories,
    skillsLoaded,
    skillDirectories: pluginDirectories.map(directory => path.join(directory, "skills")),
  };
}

function getFormattedSkillDescription(name: string, description: string): string {
  return `<skill>
  <name>${encode(name, { level: "xml" })}</name>
  <description>${encode(description, { level: "xml" })}</description>
  <location>Custom</location>
</skill>`;
}