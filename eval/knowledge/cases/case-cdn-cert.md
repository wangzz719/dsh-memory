---
id: case-cdn-cert
title: CDN certificate expiry caused 5xx
domain: cdn
tags: ["cdn", "cert", "5xx"]
status: verified
---
# CDN certificate expiry caused 5xx

## Summary

An expired CDN certificate caused a wave of 5xx responses until the certificate was renewed.

## Key Points

- **signals**：domain=cdn; component=cdn; error=5xx; cause=cert-expiry
- **summary**：CDN certificate expiry produced 5xx responses.
- **match**：error=5xx; cause=cert-expiry
- **earlier_checks**：Check certificate expiry time before changing origin config.
