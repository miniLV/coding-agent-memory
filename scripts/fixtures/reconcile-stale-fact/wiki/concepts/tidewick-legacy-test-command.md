---
name: tidewick-legacy-test-command
description: The pre-0.4.0 tidewick test command retained for history.
as_of: 2026-11-20
status: superseded
superseded_by: concepts/tidewick-test-command
---

# Tidewick Legacy Test Command

## 适用场景

- 维护 0.3.x 或审计旧测试命令时。

## 结论

- 0.3.x 的 `make test` 需要 `TIDEWICK_DATA_DIR=./data`。

## 证据

- [[sources/ai-chats/2026-11-20]]

## 时效与边界

- 仅适用于 0.3.x；0.4.0 起已被取代。

## 历史

- 2026-11-27：由 [[concepts/tidewick-test-command]] 取代；旧命令保留供审计。
