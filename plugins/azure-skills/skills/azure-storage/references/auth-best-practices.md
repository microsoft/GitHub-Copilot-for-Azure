# Azure Authentication Best Practices

> Source: [Microsoft — Passwordless connections for Azure services](https://learn.microsoft.com/azure/developer/intro/passwordless-overview) and [Azure Identity client libraries](https://learn.microsoft.com/dotnet/azure/sdk/authentication/).

## Golden Rule

Default to **official Azure SDKs with Microsoft Entra ID (`TokenCredential`)** and **least-privilege Azure RBAC** (such as `Storage Blob Data Contributor` for Blob Storage read/write) using an account/service endpoint URI. Use a single deterministic credential (`ManagedIdentityCredential` or `WorkloadIdentityCredential`) in Azure-hosted production, and prefer `ChainedTokenCredential` (with explicit developer credentials) or a local-only/narrowed `DefaultAzureCredential` (`DeveloperToolsCredential` in Rust) for local development.

**Do not add unrequested connection-string, shared-key, or SAS fallback branches** (such as optional `AZURE_STORAGE_CONNECTION_STRING` checks or `StorageSharedKeyCredential` fallbacks for Azurite or local development). Only handle non-default scenarios when explicitly required by the user:

- **Sovereign clouds:** Use Entra ID credentials with `AuthorityHost` / `AZURE_AUTHORITY_HOST`.
- **Cross-cloud access:** Use a target-cloud Entra ID service principal (`ClientCertificateCredential` or `ClientSecretCredential` configured with the target `AuthorityHost`).
- **Explicitly requested delegated/secret access:** Use User Delegation SAS (Entra-backed) or Key Vault–backed secrets only when explicitly required.

## Authentication by Environment

| Environment | Recommended Credential | Why |
|---|---|---|
| **Production (Azure-hosted)** | `ManagedIdentityCredential` or `WorkloadIdentityCredential` | Deterministic; no secrets to manage; auto-rotated by Azure |
| **Production (on-premises / cross-cloud)** | `ClientCertificateCredential`, `ClientSecretCredential` (with target `AuthorityHost`), or `WorkloadIdentityCredential` | Deterministic; supports sovereign/cross-cloud Entra ID without fallback chain overhead |
| **CI/CD pipelines** | `AzurePipelinesCredential` / `WorkloadIdentityCredential` | Scoped to pipeline identity |
| **Local development** | `ChainedTokenCredential` (explicit dev credentials) or local-only/narrowed `DefaultAzureCredential` (`DefaultAzureCredentialOptions` `Exclude*` flags or `AZURE_TOKEN_CREDENTIALS` in .NET `Azure.Identity` 1.16+; `DeveloperToolsCredential` in Rust) | Deterministic local developer auth without broad production fallback chains |

## Why Not `DefaultAzureCredential` in Production?

1. **Unpredictable fallback chain** — walks through multiple credential types, adding latency and making failures harder to diagnose.
2. **Broad surface area** — checks environment variables, CLI tokens, and other sources that should not exist in production.
3. **Non-deterministic** — which credential actually authenticates depends on the environment, making behavior inconsistent across deployments.
4. **Performance** — each failed credential attempt adds network round-trips before falling back to the next.

## Production Patterns

### .NET

```csharp
using Azure.Identity;

var credential = Environment.GetEnvironmentVariable("AZURE_FUNCTIONS_ENVIRONMENT") == "Development"
    ? new DefaultAzureCredential()                          // local dev — uses CLI/VS credentials
    : new ManagedIdentityCredential();                      // production — deterministic, no fallback chain
// For user-assigned identity: new ManagedIdentityCredential("<client-id>")
```

### TypeScript / JavaScript

```typescript
import { DefaultAzureCredential, ManagedIdentityCredential } from "@azure/identity";

const credential = process.env.NODE_ENV === "development"
  ? new DefaultAzureCredential()                          // local dev — uses CLI/VS credentials
  : new ManagedIdentityCredential();                      // production — deterministic, no fallback chain
// For user-assigned identity: new ManagedIdentityCredential("<client-id>")
```

### Python

```python
import os
from azure.identity import DefaultAzureCredential, ManagedIdentityCredential

credential = (
    DefaultAzureCredential()                              # local dev — uses CLI/VS credentials
    if os.getenv("AZURE_FUNCTIONS_ENVIRONMENT") == "Development"
    else ManagedIdentityCredential()                      # production — deterministic, no fallback chain
)
# For user-assigned identity: ManagedIdentityCredential(client_id="<client-id>")
```

### Java

```java
import com.azure.identity.DefaultAzureCredentialBuilder;
import com.azure.identity.ManagedIdentityCredentialBuilder;

var credential = "Development".equals(System.getenv("AZURE_FUNCTIONS_ENVIRONMENT"))
    ? new DefaultAzureCredentialBuilder().build()          // local dev — uses CLI/VS credentials
    : new ManagedIdentityCredentialBuilder().build();      // production — deterministic, no fallback chain
// For user-assigned identity: new ManagedIdentityCredentialBuilder().clientId("<client-id>").build()
```

## Local Development Setup

For local development, prefer `ChainedTokenCredential` with explicit developer credentials (for example `AzureCliCredential` and `AzureDeveloperCliCredential`) or a narrowed `DefaultAzureCredential` (for example via `DefaultAzureCredentialOptions` `Exclude*` flags or `AZURE_TOKEN_CREDENTIALS` in .NET `Azure.Identity` 1.16+; `DeveloperToolsCredential` in Rust):

1. **Azure CLI** — `az login`
2. **Azure Developer CLI** — `azd auth login`
3. **Azure PowerShell** — `Connect-AzAccount`
4. **Visual Studio / VS Code** — sign in via Azure extension

```typescript
import { AzureCliCredential, AzureDeveloperCliCredential, ChainedTokenCredential } from "@azure/identity";

// Local development — explicit developer credentials only
const credential = new ChainedTokenCredential(
  new AzureCliCredential(),
  new AzureDeveloperCliCredential(),
);
```

## Environment-Aware Pattern

Detect the runtime environment and select the appropriate credential. The key principle: use a single deterministic credential (`ManagedIdentityCredential` or `WorkloadIdentityCredential`) in Azure-hosted production, and `ChainedTokenCredential` or a local-only/narrowed `DefaultAzureCredential` when running locally.

> **Tip:** Azure Functions sets `AZURE_FUNCTIONS_ENVIRONMENT` to `"Development"` when running locally. For App Service or containers, use any environment variable you control (e.g. `NODE_ENV`, `ASPNETCORE_ENVIRONMENT`).

```typescript
import { AzureCliCredential, AzureDeveloperCliCredential, ChainedTokenCredential, ManagedIdentityCredential } from "@azure/identity";

function getCredential() {
  if (process.env.NODE_ENV === "development") {
    return new ChainedTokenCredential(
      new AzureCliCredential(),
      new AzureDeveloperCliCredential(),
    );
  }
  return process.env.AZURE_CLIENT_ID
    ? new ManagedIdentityCredential(process.env.AZURE_CLIENT_ID)  // user-assigned
    : new ManagedIdentityCredential();                            // system-assigned
}
```

## Offline Testing & Local Development Without Secrets

Do **not** add an unrequested `AZURE_STORAGE_CONNECTION_STRING`, `StorageSharedKeyCredential`, or SAS fallback branch in production client construction to support Azurite or offline runs.

- **Local runs against Azure:** Configure the storage account endpoint URI (for example `https://<account>.blob.core.windows.net/`) with `ChainedTokenCredential` (explicit developer credentials) or a local-only/narrowed `DefaultAzureCredential` (`DeveloperToolsCredential` in Rust), and assign your developer identity `Storage Blob Data Contributor`.
- **Offline unit and integration tests:** Introduce an **injectable wrapper/test double around the official SDK client** (for example, an application-level interface wrapping `BlobContainerClient` / `BlobClient` operations) so production code stays strictly Entra ID-only while tests run deterministically in memory.

## Security Checklist

- [ ] Default to official Azure SDKs with Microsoft Entra ID (`TokenCredential`) and least-privilege RBAC (e.g., `Storage Blob Data Contributor`)
- [ ] Use a single deterministic credential (`ManagedIdentityCredential` or `WorkloadIdentityCredential`) in Azure-hosted production
- [ ] For local development, use `ChainedTokenCredential` (explicit developer credentials) or a local-only/narrowed `DefaultAzureCredential` (`DeveloperToolsCredential` in Rust)
- [ ] Never hardcode credentials, connection strings, or keys, and do not add unrequested connection-string, shared-key, or SAS fallback branches (including for Azurite/local dev)
- [ ] Use an injectable wrapper/test double around the official SDK client for offline tests
- [ ] For explicitly required sovereign/cross-cloud or secret-backed scenarios, use `AuthorityHost` / target-cloud Entra ID service principals, User Delegation SAS, or Azure Key Vault
- [ ] Rotate secrets and certificates on a schedule
- [ ] Enable Microsoft Defender for Cloud on production resources

## Further Reading

- [Passwordless connections overview](https://learn.microsoft.com/azure/developer/intro/passwordless-overview)
- [Managed identities overview](https://learn.microsoft.com/entra/identity/managed-identities-azure-resources/overview)
- [Azure RBAC overview](https://learn.microsoft.com/azure/role-based-access-control/overview)
- [.NET authentication guide](https://learn.microsoft.com/dotnet/azure/sdk/authentication/)
- [Python identity library](https://learn.microsoft.com/python/api/overview/azure/identity-readme)
- [JavaScript identity library](https://learn.microsoft.com/javascript/api/overview/azure/identity-readme)
- [Java identity library](https://learn.microsoft.com/java/api/overview/azure/identity-readme)
