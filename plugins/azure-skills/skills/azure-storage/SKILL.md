---
name: azure-storage
description: "Azure Storage SDK code with passwordless auth (managed identity and RBAC, no connection strings or keys), and live blob operations via the Azure MCP storage tool. SDK guides: Blob (Python, TypeScript, Java, Rust azure_storage_blob crate), Queue and File Share (Python, TypeScript), Table (Python, Java), Data Lake (Python). USE FOR: upload or download blobs from an app or script, queue producer or consumer code, Table Storage entities, Data Lake SDK code for ADLS Gen2 directories and ACLs, managed identity access to storage, list or download blobs in my storage account. DO NOT USE FOR: SQL, Cosmos DB (use azure-prepare), Event Hubs or Service Bus (use azure-messaging)."
license: MIT
metadata:
  author: Microsoft
  version: "0.0.0-placeholder"
---

# Azure Storage Services

Two jobs: write production-ready Azure Storage SDK code with passwordless auth, and work with live blobs through Azure MCP.

## SDK Code

Pick the quick reference for the service and language:

| Service | SDK quick reference |
|---------|---------------------|
| Blob Storage | [Python](references/sdk/azure-storage-blob-py.md) \| [TypeScript](references/sdk/azure-storage-blob-ts.md) \| [Java](references/sdk/azure-storage-blob-java.md) \| [Rust](references/sdk/azure-storage-blob-rust.md) |
| Queue Storage | [Python](references/sdk/azure-storage-queue-py.md) \| [TypeScript](references/sdk/azure-storage-queue-ts.md) |
| File Shares | [Python](references/sdk/azure-storage-file-share-py.md) \| [TypeScript](references/sdk/azure-storage-file-share-ts.md) |
| Table Storage | [Python](references/sdk/azure-data-tables-py.md) \| [Java](references/sdk/azure-data-tables-java.md) |
| Data Lake | [Python](references/sdk/azure-storage-file-datalake-py.md) |

Package names and install commands for every language, including .NET and Go: [SDK Usage Guide](references/sdk-usage.md).

### Auth rules

- Don't use connection strings, account keys or SAS tokens in app code. Authenticate with an Entra ID token credential.
- Use `DefaultAzureCredential` for local development only. In production, use `ManagedIdentityCredential` (pass the client ID for a user-assigned identity). Rust uses `DeveloperToolsCredential` locally. See [Auth Best Practices](references/auth-best-practices.md).
- Grant the identity a data-plane role on the account or container. Management roles such as Contributor don't grant data access.

| Service | Read | Read and write |
|---------|------|----------------|
| Blob / Data Lake | Storage Blob Data Reader | Storage Blob Data Contributor |
| Queue | Storage Queue Data Reader | Storage Queue Data Contributor (send: Storage Queue Data Message Sender) |
| Table | Storage Table Data Reader | Storage Table Data Contributor |
| File Share (REST/SDK) | Storage File Data Privileged Reader | Storage File Data Privileged Contributor |

## Live Blobs via Azure MCP (Preferred)

When Azure MCP is enabled:

- `azure__storage` with command `storage_account_list` - List storage accounts
- `azure__storage` with command `storage_container_list` - List containers in account
- `azure__storage` with command `storage_blob_list` - List blobs in container
- `azure__storage` with command `storage_blob_get` - Download blob content
- `azure__storage` with command `storage_blob_put` - Upload blob content

**If Azure MCP is not enabled:** In Copilot CLI or Claude Code, ask the user to run `/mcp` and enable Azure MCP; in other hosts, ask the user to enable Azure MCP through the host's MCP configuration.

### CLI fallback

Use `--auth-mode login` so data-plane commands run with the signed-in Entra ID identity instead of account keys.

```bash
az storage account list --output table
az storage container list --account-name ACCOUNT --auth-mode login --output table
az storage blob list --account-name ACCOUNT --container-name CONTAINER --auth-mode login --output table
az storage blob download --account-name ACCOUNT --container-name CONTAINER --name BLOB --file LOCAL_PATH --auth-mode login
az storage blob upload --account-name ACCOUNT --container-name CONTAINER --name BLOB --file LOCAL_PATH --auth-mode login
```
