---
type: object
cluster: deploy
universe: live
status: verified
verified: 2026-12-06 @ 9993027
entity: .github/workflows/trivy-scan.yml
description: "GitHub Actions workflow trivy-scan.yml: runs on push, pull request, manual, schedule 0 6 * * 1"
---

# Workflow trivy-scan.yml

GitHub Actions workflow trivy-scan.yml: runs on push, pull request, manual, schedule 0 6 * * 1.

## Shape

- Triggers: push, pull request, manual, schedule 0 6 * * 1; branches main, main
- Note: Yash's GitHub Actions minutes for private repos ran out Dec 5, 2026; held until Jan 2, 2027.

## If you change this

- **Hits:** whatever the workflow builds or deploys.
- **Does not hit:** the code's behavior until the next build or deploy.

## See

- Source: `.github/workflows/trivy-scan.yml`
