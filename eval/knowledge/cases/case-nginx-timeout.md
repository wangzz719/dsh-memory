---
id: case-nginx-timeout
title: Nginx upstream timeout after capacity change
domain: network
tags: ["nginx", "timeout", "capacity"]
status: verified
---
# Nginx upstream timeout after capacity change

## Summary

An Nginx cluster showed upstream timeout spikes after a capacity change; the receiving data center had insufficient replicas.

## Key Points

- **signals**：domain=network; symptom=timeout; component=nginx; change=capacity
- **summary**：Upstream timeout spike after a capacity change in the receiving data center.
- **摘要**：容量变更后 Nginx 上游超时，接收机房副本不足。
- **match**：symptom=timeout; component=nginx
- **earlier_checks**：Check replica count and per-replica load before blaming upstream.
