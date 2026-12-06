---
type: object
cluster: deploy
universe: live
status: verified
verified: 2026-12-06 @ 9993027
entity: cloudflare/wrangler.toml
description: "Cloudflare Worker bentopdf-cors-proxy: bindings KV, Workers AI"
---

# Cloudflare Worker bentopdf-cors-proxy

Cloudflare Worker bentopdf-cors-proxy: bindings KV, Workers AI.

## Shape

- Name: `bentopdf-cors-proxy`
- Bindings: KV, Workers AI (`RATE_LIMIT_KV`)
- Routes and domains: `cors-proxy.bentopdf.com/*`

## If you change this

- **Hits:** the live Worker on deploy; every binding listed.
- **Does not hit:** the code's behavior until the next build or deploy.

## See

- Source: `cloudflare/wrangler.toml`
