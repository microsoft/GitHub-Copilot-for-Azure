// Match the task directory normalization in @microsoft/vally-exporter-harbor.
export function harborTaskName(stimulusName: string): string {
  return stimulusName.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "unnamed";
}
