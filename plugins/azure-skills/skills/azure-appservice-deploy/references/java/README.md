# Java

- [Detect the build tool, Java version, module, server, and artifact](detect.md). Discover matching Linux runtimes with `az webapp list-runtimes --os linux -o json`, selecting Java SE for a runnable JAR, Tomcat for a compatible WAR, or JBoss EAP for a compatible WAR/EAR.
- [Use platform startup](startup-commands.md); preserve platform port binding and configure a custom startup only when required.
- CLI: run the existing Maven/Gradle wrapper where present (`./mvnw clean package` / `.\mvnw.cmd clean package`, `./gradlew clean build` / `.\gradlew.bat clean build`), or the matching installed tool. Require a successful local build with the compatible JDK, and select the fresh deployable artifact from that module, not sources, test, or plain non-runnable JARs. Upload with `--type jar`, `war`, or `ear`; don't ZIP source or enable Oryx.
- azd: verify `language: java`, deployable module path and local JDK. Let azd build the artifact. If azd doesn't support the project's build, stop rather than converting the project.
- Before deploying a prebuilt artifact via CLI or azd, run the [read-only run-from-package check](../deploy-azcli.md#check-run-from-package). If `SCM_DO_BUILD_DURING_DEPLOYMENT` is enabled, explain the restart impact and get approval to remove only that flag with `az webapp config appsettings delete --setting-names SCM_DO_BUILD_DURING_DEPLOYMENT -n "<app>" -g "<rg>" -o none`. Recheck before deploying; stop on any lookup/update failure or unresolved conflict. For a new app, check the template instead.

If deployment fails with `no main manifest attribute`, select the executable JAR rather than a plain JAR. For a WAR that returns 404 on every path, check `javax`/`jakarta` compatibility with the chosen server.
