---
name: ctyun-dashboard
description: Use this skill when working on the ctyun-dashboard app, fixing cloud automation issues, updating the frontend or backend, or validating server behavior and regression coverage.
---

# ctyun-dashboard

This repository is a Node.js dashboard for managing multiple cloud desktop accounts across CTYun and YDPC ecosystems. The app exposes a local web UI and a long-running server that coordinates cloud sessions, tasks, keepalive logic, and dashboard state.

## Project layout
- Server entry: `server.js`
- Frontend: `app/static/index.html`, `app/static/app.js`, `app/static/style.css`
- Auth / storage logic: `app/auth_manager.js`
- Cloud drivers: `app/ctyun_encryption.js`, `app/ydpc/*`, `app/ecloud/*`, `app/teleagent/*` (TeleAgent manager API + CLINK session keepalive)
- Task scheduler: `app/tasks/*`
- Runtime state: `data/`
- Automated checks: `tests/*`

## Working rules
1. Start with the smallest relevant search and read only the exact files needed for the bug or feature.
2. Prefer root-cause fixes over patching symptoms. Trace the request from the UI/API boundary to the implementation that actually mutates state or emits protocol traffic.
3. Preserve the existing architecture: keep browser code, server routes, and protocol drivers separated and consistent with the project’s patterns.
4. Do not add test-only production methods or mock-only assertions. Validate real behavior with the project’s existing checks.
5. Credentials and sensitive data must remain stored in the local `data/` area and be encrypted at rest when persisted.

## Common commands
- Install dependencies: `npm install`
- Syntax validation: `node tests/syntax_check.js`
- Full targeted verification: `npm test`
- Run the app locally: `node server.js`

## Regression and verification
- Before claiming a fix, run the relevant validation command and inspect the full output.
- If you change behavior in the server or protocol logic, also verify the project’s regression checks still pass.
- Keep the fix minimal and aligned with the surrounding code style.

## Typical task flow
1. Locate the exact route, controller, or UI action affected.
2. Understand the data flow and failing condition before changing code.
3. Add or adjust a real regression check if the change is behaviorally meaningful.
4. Run the smallest relevant validation command.
5. Confirm the result with observed test output before finalizing.

## Important product context
- This project is intended for cloud desktop automation and keepalive workflows.
- The backend is mostly native Node.js; Python is used only in the dedicated ecloud sidecar components when required.
- The UI is plain HTML/CSS/JS and does not use a bundler or framework.
- The service is designed to run as a long-lived local dashboard on a configurable port, defaulting to `8571`.
