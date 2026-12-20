---
id: case-config-drift
title: Nginx upstream config drift after rollback
domain: network
tags: ["nginx", "config", "drift"]
status: verified
---
# Nginx upstream config drift after rollback

## Summary

A rollback left an old Nginx upstream config active, causing intermittent 502 responses and retry timeouts.

## Key Points

- **signals**：domain=network; component=nginx; symptom=502; cause=config-drift
- **path**：config/nginx/upstream.conf
- **error_code**：ERR_UPSTREAM_TIMEOUT_502
- **summary**：回滚后 Nginx upstream 配置漂移，导致 502 和重试超时。
- **match**：error=502; component=nginx
