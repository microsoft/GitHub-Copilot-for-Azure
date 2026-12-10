# PHP

- [Detect the framework, document root, and writable paths](detect.md). Discover Linux runtimes with `az webapp list-runtimes --os linux --runtime php -o json`. Select `PHP:<version>` compatible with the user's request, `require.php`, locked packages' PHP requirements/conflicts, and any `config.platform.php` override. Stop if the constraints conflict or cannot be verified.
- [Set startup and app settings](startup-commands.md) for the detected framework. For Symfony read the [build preflight](symfony-build.md).
- CLI: [create and verify a PHP source ZIP](package.md) and enable Oryx Composer build. Oryx's PHP build does not run npm: build any required frontend assets locally with the project's existing build command and verify they are in the ZIP (e.g. Vite's `public/build/manifest.json`).
- azd: PHP has no native azd language. Only use an existing compatible `language: js` upload configuration. Inspect npm scripts and lockfiles if present, preserve the configured frontend build, and confirm the package contains required assets but excludes `vendor`, `.env*`, and cached configuration. Preserve Laravel's required paths. Stop if the package cannot be verified; don't change the service language automatically.

If deployment fails with missing `vendor/autoload.php`, check the Oryx Composer build. If Laravel reports a missing encryption key, check that `APP_KEY` is configured without printing its value.
