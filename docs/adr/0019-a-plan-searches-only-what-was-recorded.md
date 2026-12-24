# 一条 Plan 只检索录制里有的查询，缺的那条去补录而不是编一个

`report` 套件把 Regression Set 的十道题跑成完整 Run，于是 Plan 的契约第一次压到了 Cassette 上：Plan 至少要三条子查询（`PLAN_BOUNDS.minQueries`），而十道题当初是按两条录的。两条路——给 Plan 塞一条没人录过的查询，让那次搜索在回放里必然失败；或者把题集的 `queries` 补到三条并用 `pnpm eval:seed` 重录。

选后者。回放里的一次假失败会被 `sourceFail` 记成一次真实的检索失败，从此这个套件每一轮都带着一处与产品无关的红字，而「这条查询是通的」就不再是可断言的事——失败被夹在夹具里，等于把一个静默的损耗写进了基线。

重录的代价是十份 `search.json` 各多一段 provider 响应体；`expected.json` 一字未改，因为脚本化的 provider 对任何查询都给同样四页，证据集合不变。

## Consequences

- 题集的 `queries` 是 Cassette 的键：**加一条查询就是重录一道题**，这条规矩从此也被 `report` 套件依赖，不再只是 eval 的注释。
- `report` 的 Plan 与 eval 的检索读同一份 `queries`：两个套件对同一道题搜索同样的东西，比较才有意义。
- 若某天 Plan 的边界再变宽（比如要五条），代价是再重录一次整个题集；这条连接不该被 `?? "一个占位查询"` 绕过。
