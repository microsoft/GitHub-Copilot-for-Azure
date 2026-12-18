# Evals

See [vally-eval](../.github/skills/vally-eval/SKILL.md) on how to run vally eval suites in this repo.

## Harbor image dependencies

Set `tags.harborDependencies` in an eval suite to opt its exported Harbor tasks
into extra image dependencies. The value is a JSON-encoded list of dependency
IDs. For example:

```yaml
tags:
  harborDependencies: '["azd"]'
```

A stimulus can replace the suite's list using the same tag, or set it to `'[]'`
to opt out. Without either tag, no extra dependencies are installed. This tag
does not install tools when running the suite directly in Vally.

`azd` is the Azure Developer CLI. Supported IDs and their Dockerfile install
blocks are defined in the [Harbor exporter](../tests/vally/harbor-export.ts).