# Steps

1. Add `azure-skills` marketplace

Run this slash command in Copilot CLI

```
/plugin marketplace add microsoft/azure-skills
```

2. Install the target plugin

Run this slash command in Copilot CLI

```
/plugin install {plugin-name}@azure-skills
```

> Note: {plugin-name} is the discovered plugin's name, not its directory name.

VS Code also discovers plugins installed by Copilot CLI, so the user doesn't need to install them again there.
