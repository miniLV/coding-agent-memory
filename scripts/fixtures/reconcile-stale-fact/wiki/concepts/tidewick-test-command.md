---
name: tidewick-test-command
description: How to run tidewick's test suite from 0.4.0 onward.
as_of: 2026-11-27
status: current
superseded_by:
---

# Tidewick Test Command

## 适用场景

- 需要运行 tidewick 的测试，或判断 `make test` 为什么失败时。

## 结论

- 从 0.4.0 起，`make test` 不再需要 `TIDEWICK_DATA_DIR`。
- `config.py` 用 `__file__` 定位数据目录。

## 证据

- [[sources/ai-chats/2026-11-27]]

## 时效与边界

- 截至 2026-11-27，适用于 0.4.0+。
- 0.3.x 的行为不同，见 `## 历史`。

## 历史

- 2026-11-20：0.3.x 的 `make test` 需要 `TIDEWICK_DATA_DIR=./data`；未设置时读取数据目录失败。
- 2026-11-27：0.4.0 移除了该要求；当前结论以此为准。
