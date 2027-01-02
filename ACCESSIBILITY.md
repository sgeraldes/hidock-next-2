# Accessibility

HiDock Next aims to support keyboard navigation and assistive technology in the Electron app. Accessibility reports help us identify barriers in specific versions and workflows.

## Report a barrier

Use the [bug report form](https://github.com/sgeraldes/hidock-next-2/issues/new?template=01-bug-report.yml). Include the app and operating system versions, the affected screen or workflow, the steps to reach it, and what you expected to happen. If relevant, include the input method, assistive technology and version, or display settings you were using. Use sample data and redact private information from any screenshots or diagnostics.

## Check UI changes

- Verify that you can reach and operate affected controls using the keyboard and that focus stays visible and moves in a logical order.
- Verify the names, roles, and states of affected controls with a screen reader when applicable. Check that important status changes are announced.
- Check that affected text and controls remain legible at increased display scaling, with sufficient contrast and cues beyond color where needed.

Record the checks you performed and the environment in the pull request.
