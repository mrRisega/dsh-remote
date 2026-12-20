# Contributing

Thanks for your interest in dsh-remote. Bug reports, documentation improvements and
feature work are all welcome.

## Code of Conduct

Be kind and professional. Harassment, discrimination and personal attacks will not
be tolerated.

## Issues

- **Bugs**: include reproduction steps, expected vs. actual behavior, and your
  environment (Node version, OS, network topology).
- **Feature requests**: describe the use case and the motivation, so we can judge
  whether it fits the project's direction.
- Search existing issues before opening a new one.

## Pull Requests

1. Fork this repository and create a branch from `main`.
2. Match the existing code style: ESM, `node:`-prefixed imports, JSDoc comments,
   Chinese inline comments are fine but not required.
3. **Tests**: changes to `relay-router`, `dsh-remote-web` or the bridge must come
   with tests (`npm test`).
4. Follow conventional commits (`feat:` / `fix:` / `docs:` / `test:` / `chore:`).
5. Describe the motivation and how you verified the change in the PR description.

## Local Development

See the [Gitee development guide](docs/development.md) for the repository layout, safe local tests and handoff checklist.

```bash
npm ci --legacy-peer-deps --ignore-scripts --replace-registry-host=always --no-audit --no-fund
npm test          # router contract tests + plugin tests + bridge tests
npm run check     # syntax and installation script checks
```

## Releases & Plugin Marketplaces

The full rules live in **[docs/release-and-market.md](docs/release-and-market.md)**. The
non-negotiables, because each of them has already broken something in production:

1. **Keep versions aligned** across the root `package.json`, `packages/dsh-remote-web/package.json`,
   and `package-lock.json`. The plugin reads its version from its package manifest.
2. **Commit before you publish** — release code must never live only in a working tree.
3. **Publish both npm packages**, always with `--registry=https://registry.npmjs.org`
   (the machine default is a mirror).
4. **Never pin a version in a marketplace `tarball:` URL.** Entries must use
   `releases/latest/download/<name>.tgz` with a **version-free asset name**, and every release
   must attach those assets — run `npm run release:tarballs` (or let
   `.github/workflows/release-tarballs.yml` do it on a `v*` tag). A pinned URL silently keeps
   shipping the old build to every storefront.
5. **The legacy alias is retired (2026-09-15).** `packages/dsh-remote-ui/` was removed from this
   repo and `dsh-remote-ui` on npm is now deprecated; publish only `dsh-remote-web` (plugin) and
   `@mrrisega/dsh-remote` (installer). The old-name *cleanup* paths in the installer/plugin
   (`PLUGIN_LEGACY_IDS`) stay — they let machines that installed the old name migrate cleanly.
6. **Market copy says "highlights", never "selling points".** Descriptions must stay factual
   and checkable against the code, and must touch only our own entry.
7. **This repo is public — keep `CHANGELOG.md` and commit messages reader-facing.** Write what
   *users* will notice, not how it was implemented: no internal function names, selectors,
   line numbers, severity labels (P1/F2), incident write-ups, or "self-introduced regression"
   post-mortems. Keep one release section under a screen; fold a round's `-beta.N` previews into
   a single entry. Internal detail belongs in commit bodies of the closed-source repo or in
   仓库外的私有发布说明目录. Full rules: **§8 of
   [docs/release-and-market.md](docs/release-and-market.md)**.

## Architecture

```
手机浏览器
  └─ /app/ (PWA) → /_devices → 选设备 → /remote/<deviceId>/<path>
       │
  你的 nginx (HTTPS)
     ├─ /app/            → 静态 PWA (clients/dsh-web/native.html)
     ├─ /_devices /_login /remote/ /_bridge → relay-router
     └─ /_bridge         → relay-router (WebSocket)
                            └→ bridge (clients/dsh-remote) → 127.0.0.1:3080 (dsh web)
```

- `packages/relay-router/` — server-side router: bridge registry, real-time device
  list, transparent HTTP/WS proxy, optional local access-key auth (`/_login`)
  for self-hosting.
- `clients/dsh-remote/` — the desktop bridge daemon (tunnel mode only).
- `clients/dsh-web/` — the phone PWA (login / device selection).
- `packages/dsh-remote-web/` — the dsh web plugin (settings-page panel + bridge
  lifecycle + feedback card).

## Commercial Edition

The multi-user account system, admin console and SaaS operations live in the
closed-source `dsh-remote-enterprise` repository. It is not part of this project.
Self-hosted deployments use their own local credentials. See [self-hosting](docs/self-hosting.md).
