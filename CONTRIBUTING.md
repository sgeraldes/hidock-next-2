# Contributing to HiDock Next

You can help by reporting a problem, suggesting an improvement, improving the documentation, or opening a pull request.

## Before starting

- Search the [existing issues](https://github.com/sgeraldes/hidock-next-2/issues) and [pull requests](https://github.com/sgeraldes/hidock-next-2/pulls).
- Discuss broad changes in an issue before implementation. Describe the problem and the outcome you want.
- Use the [support guide](SUPPORT.md) to find the right channel. Follow the [code of conduct](CODE_OF_CONDUCT.md).

## Develop and validate

Follow the [source setup](README.md#build-from-source) and the [Electron contribution guide](apps/electron/CONTRIBUTING.md). For changes to the app, run these checks from `apps/electron`:

```bash
npm run typecheck
npm run lint
npm run test:run
npm run build
```

Exercise the affected workflow in the running app when the change affects user behavior. Use sample data and record the environment, commands, and outcome in the pull request. For UI changes, include relevant [accessibility checks](ACCESSIBILITY.md) and use sample data in screenshots.

Use mocks for USB development and follow the [safe hardware validation workflow](docs/devices/README.md#safe-development-and-hardware-validation) for any physical device checks. Describe which device model, firmware version, and behaviors you verified.

## Open a pull request

Keep the change focused. Link the relevant issue if one exists, describe what changes for users, and report the checks you ran and any gaps in validation. Describe compatibility or migration effects when they apply.

Use a synthetic reproduction or share only relevant, redacted diagnostic excerpts. Keep recordings, transcripts, databases, complete logs, credentials, and personal data out of the repository and its public discussions. Report vulnerabilities through the [security policy](SECURITY.md).

Contributions are made under the repository's [MIT License](LICENSE).
