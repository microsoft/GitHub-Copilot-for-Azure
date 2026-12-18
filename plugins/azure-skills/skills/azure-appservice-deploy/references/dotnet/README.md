# .NET

- [Select the web project and archive root](detect.md). Support ASP.NET Core, MVC, Web API and server-hosted Blazor; not .NET Framework or standalone WASM.
- Discover Linux runtimes with `az webapp list-runtimes --os linux --runtime dotnet -o json`. Select `DOTNETCORE:<version>` matching `TargetFramework` and user constraints. Don't silently retarget.
- [Use App Service's default startup](startup-commands.md) unless the published assembly needs an explicit `dotnet <Assembly>.dll` command.
- CLI: ZIP source with all project references; exclude `bin` and `obj` at every depth, local secrets and stale archives. Enable Oryx source build, using relative `PROJECT` for multi-project archives.
- azd: verify `language: dotnet` (or `csharp`/`fsharp`), the selected web project path, and a local SDK matching `TargetFramework` and `global.json`. azd runs `dotnet publish` locally; do not enable Oryx or upload a source ZIP.
- Before deploying published output to an existing app, read only `SCM_DO_BUILD_DURING_DEPLOYMENT`. If enabled, explain that changing it can restart the app and get approval to set just that setting to `false` (`az webapp config appsettings set -n "<app>" -g "<rg>" --settings SCM_DO_BUILD_DURING_DEPLOYMENT=false -o none`). Recheck before deploying; stop on lookup/update failure or if the conflict remains. For a new app, check the template doesn't enable remote build.

If deployment fails with `NETSDK1045`, check the SDK pinned by `global.json`; don't retarget. For missing project references, verify the ZIP root and `PROJECT`. For `NU1301`, verify private-feed access without exposing credentials.
