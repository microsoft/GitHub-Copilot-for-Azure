# Steps

> Note: {plugin-name} is the discovered plugin's name from `plugin.json`, not its directory name.

1. Install the target plugin

Offer this link. VS Code asks the user to confirm the marketplace and the plugin before installing. For VS Code Insiders, replace `vscode://` with `vscode-insiders://`.

```
vscode://chat-plugin/install?source=microsoft%2Fazure-skills&plugin={plugin-name}
```

If the link doesn't work, install from the Agent Customizations editor:

1. Run **Chat: Open Customizations** from the Command Palette.
2. Select **Browse**, then choose the `azure-skills` marketplace from the source menu. If it isn't listed, select **Configure Marketplaces** and add `microsoft/azure-skills`.
3. Search for `{plugin-name}`, review its publisher and included skills, hooks, and MCP servers, then select **Install**.
4. Choose **User** to use it across workspaces, or **Workspace** to share it with the project through source control.

If **Browse** isn't available, check that `chat.customizations.marketplace.enabled` and `chat.plugins.enabled` are on and that the organization allows **Editor preview features**.

2. Complete setup and verify

Complete any setup the plugin README requires. Installing a plugin doesn't grant access to Azure resources.

Start a fresh chat with the same harness and workspace, then confirm:

- **Discovery**: the plugin appears under **Plugins** in the Agent Customizations editor, enabled and without validation errors.
- **Invocation**: a representative task loads the skill without naming it. Check the response's **References** or the Agent Debug Logs.
