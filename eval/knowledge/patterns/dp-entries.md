# Diagnostic patterns

## DP-001-capacity-precheck

- **status**：active
- **domain**：capacity
- **tags**：capacity, precheck, deploy
- **signals**：topic=deployment; change=drill
- **summary**：Check capacity before a deploy drill.
- **摘要**：部署演练前先做容量预检，避免接收集群饱和。
- **match**：symptom=saturation

## DP-002-retry-storm

- **status**：active
- **domain**：network
- **tags**：retry, storm, timeout
- **signals**：topic=retry; error=timeout
- **summary**：A retry storm amplifies upstream timeout and saturates the receiving cluster.
- **match**：error=timeout; component=nginx
