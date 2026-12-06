---
type: object
cluster: deploy
universe: live
status: verified
verified: 2026-12-06 @ 9993027
entity: .github/workflows/tests.yml
description: "GitHub Actions workflow tests.yml: runs on push, pull request, manual"
---

# Workflow tests.yml

GitHub Actions workflow tests.yml: runs on push, pull request, manual.

## Shape

- Triggers: push, pull request, manual
- Note: Yash's GitHub Actions minutes for private repos ran out Dec 5, 2026; held until Jan 2, 2027.

## If you change this

- **Hits:** whatever the workflow builds or deploys.
- **Does not hit:** the code's behavior until the next build or deploy.

## See

- Source: `.github/workflows/tests.yml`
