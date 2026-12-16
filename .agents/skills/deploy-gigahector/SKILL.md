---
name: deploy-gigahector
description: Build and deploy main to gigahector via local SSH (pm2 + Caddy behind Cloudflare Tunnel) and record deployment status.
---

# Deploy Gigahector

Deploy the current `main` branch to `gigahector` and verify health.

## Steps

1. Ensure local `main` is clean and pushed to `origin main`.
2. Run `./scripts/deploy-gigahector.sh` from `/Users/jarred/.gemini/antigravity/scratch/webnvim`.
3. If SSH to `gigahector` fails or times out (Cloudflare Tunnel SSH TTL), stop immediately without retrying. Record the exact error, timestamp, and current `main` SHA under `Needs Human` in the Project Tracking State Ticket, and resume autonomous ticket work.
4. On success, verify HTTP and WebSocket readiness through `pm2` and Caddy (`localhost:8085`), and update the `gigahector Deployment Status` section of the Project Tracking State Ticket with the deployed commit SHA and timestamp.

## Completion Criterion

Either `main` is verified running on `gigahector` and logged in the State Ticket, or an SSH TTL failure is logged under `Needs Human` without blocking further work.
