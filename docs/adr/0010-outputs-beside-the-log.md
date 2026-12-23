# 日志只记 hash，产物进 `step_outputs`

`run_events` 里只留 `outputHash`，Step 的产物（plan 的查询与大纲、retrieve 的 `Retrieval`、synthesize 的 Draft Report）落在 `step_outputs` 侧表：`(run_id, step_id, kind, input_hash, output_hash, schema_version, payload_json)`。

两条理由，一条是职责，一条是带宽。日志回答「发生了什么、按什么顺序」，它要被 SSE 一帧一帧推给客户端，要让「列出这个 Run 的全部事件」在毫秒级返回；一份报告正文塞进去，这两件事都会变形。而 `step_outputs` 是「这个 Run 算出了什么」，它被 `resume` 读取、被 `msa report show` 打印、被 S3 的溯源闸门逐句核对——它需要的是一次完整读取，不是逐条推送。

`payload_json` 带 `schema_version`，因为报告结构一定会在 S3 变；没有版本号的前向迁移只能猜。`output_hash` 同时存在事件与侧表，是两边的**接头**：从日志可以断定「这一步产出过东西」，从侧表可以取到东西，两边对不上就是错误，而不是「大概还在」。

## Consequences

- `resume` 的短路判据从「有 `step.ended` 且 succeeded」变成「有 `step.ended` 且 succeeded **且** `step_outputs` 里有这个 `(run_id, step_id)`」——只有事件没有产物是损坏状态，必须重跑而不是信任。
- 迁移 `0004` 新建这张表；报告不另建表，它只是一类 payload。
