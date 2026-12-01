# Repository Guidance

- Use [README.md](README.md) for setup, deployment, and environment configuration. For app changes, follow the [ctyun-dashboard skill](.github/skills/ctyun-dashboard/skill.md).
- Keep the existing boundaries: `server.js` owns HTTP/API wiring; `app/static/` is plain HTML/CSS/JavaScript; `app/tasks/` owns task execution and scheduling; platform protocol drivers remain separate under `app/ydpc/`, `app/ecloud/`, and `app/ecloud_engine/`.
- Keep task enablement decisions in the existing `resolveTaskEnabled` / `TaskScheduler.taskGate` path. The Python ecloud sidecar performs individual operations; do not introduce a second scheduler there.
- Preserve observable failure behavior: use request timeouts, surface scheduler and network errors, and report task success only after platform confirmation. Keep the mobile-public probe's `true` / `false` / `null` distinction; a single endpoint returning 401 must not trigger re-login.
- Treat `data/`, account credentials, session tokens, and local credential override files as sensitive runtime data. Do not commit them or write complete secrets to logs; preserve the existing encrypted persistence behavior.
- Run `npm run check` for syntax-only changes and `npm test` for behavior changes; use `npm run test:mutation` when relevant. The `smoke` and `verify` scripts reference `analysis/smoke_check.js`, which is absent in the repository, so do not rely on them as clean-checkout validation.
- When changing task, protocol, or server behavior, update or add focused coverage in [tests/regression.test.js](tests/regression.test.js).