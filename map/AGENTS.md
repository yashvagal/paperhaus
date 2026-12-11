# Paperhaus map

Paperhaus: Yash's iLovePDF-style toolkit, a fork of BentoPDF (public). The code stays the source of truth; cards cite it.

## Shelf

| Cluster                            | Covers                                  |
| ---------------------------------- | --------------------------------------- |
| [site](objects/site/_index.md)     | Pages and screens: 60                   |
| [deploy](objects/deploy/_index.md) | Build, hosting and scheduled configs: 9 |

## Names that collide

- Most of the code is upstream BentoPDF; Yash's changes are the branding and deploy layer.

## Before any push

A push to main deploys the app to Cloudflare Pages (project "paperhaus", build `node kit/build.mjs`) in about 10 minutes, behind Cloudflare Access. The public marketing page (Vercel project "paperhaus") only rebuilds from `website/`. The workflows (codeql, seo-audit, sign-reminders, tests) run free because the repo is public. Run `npx tsc --noEmit` and `npm run test:run` before pushing.

## Route

| If                                                               | Go to                                        |
| ---------------------------------------------------------------- | -------------------------------------------- |
| learning how to read the map                                     | [CONTEXT.md](CONTEXT.md)                     |
| changing a table or config                                       | its cluster's `_index.md`, then the card     |
| changing a schedule or callback                                  | [processes/CONTEXT.md](processes/CONTEXT.md) |
| about to change anything: what moves, and what outside points in | [effects/CONTEXT.md](effects/CONTEXT.md)     |
