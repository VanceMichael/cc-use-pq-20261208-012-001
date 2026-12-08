# 柑橘装柜交接台

用于离线核对仓库分选、装箱和装柜设备送来的二进制交接包。分选机登记可供应的筐，装箱机逐筐扣减果数与重量，装柜机按箱序占用货物。经办人核对封签、装柜包摘要和申报时间后签放，接收方可离线解码回执，逐箱核对来源。所有内置样本和规则都是合成示例。

## 运行

使用 Node.js 22.15 或本系列更新版本。按锁文件预装开发依赖后执行：

    npm test
    npm run build
    npm run demo
    npm start

服务只监听 127.0.0.1，默认端口 4176。可以设置 `PORT` 和独立的 `CITRUS_QUAY_DB` 文件路径。业务数据使用随 Node.js 提供的 SQLite。外部网络无需可用。

## 数据交接

- `POST /shipments` 接收 JSON 出口批次、设备角色和办理窗口。
- `POST /packets/inspect` 检查二进制格式。 `POST /packets` 核验并记账，两者接收 `application/octet-stream`。
- `GET /shipments/{shipment}` 查询库存与装柜状态。其下 `bins`、`cartons`、`packets` 和 `loads` 支持用 `after`、`limit` 分页。
- `POST /shipments/{shipment}/loads/{load}/cancel` 撤销未签放装柜。 `POST /shipments/{shipment}/loads/{load}/release` 签放，额外提交经办人编号。
- `GET /shipments/{shipment}/loads/{load}/receipt` 下载二进制回执。 `POST /receipts/verify` 解码和核验回执内容及内部一致性。

## 尾部损坏与复称紧急通道

分选机整包尾部损坏、运输校验无法通过时，损坏字节不记账、不占用库存，仍由原机按原流程重传完整 CQP1 整包。与此同时，复称岗的**独立复称记录**可以先行登记已实际称量确认的筐份额：

- `POST /shipments/{shipment}/reweighs` 提交 JSON 复称记录：`id`（复称记录号）、`station`（复称岗编号）、可选 `operator`、`at`（复称时间）、可选 `packetId`（对应原分选包号）、可选 `batch`（证明所载批次）、`scope`（`{type:'prefix',size:n}` 表示原包前 N 筐，或 `{type:'list'}` 表示指定筐清单）与 `items`（每项 `ordinal`、`binId`、可选 `orchard`/`grade`、`count`、`grams`）。同号同内容重投返回原接收结果（`outcome:'duplicate'`），同号异内容返回 `REWEIGH_ID_CONFLICT`。
- 被证明的筐以 `provenance:'reweigh'` 的临时筐入账，立即出现在 `GET .../bins` 与批次摘要中，可走原有 `POST /packets` 装箱扣减（等级未核定时记为 `U`，由装箱包申报等级负责，整包归并时再核对）。未被复称证明的份额（例如损坏尾部的筐）不建立任何台账记录，在台账重开后的查询与扣减中同样不可用，装箱仍返回 `BIN_PENDING`。
- `GET /shipments/{shipment}/reweighs` 分页列出复称记录（含状态与最近拒绝原因）；`GET /shipments/{shipment}/reweighs/{record}` 返回记录、条目和该记录的全部拒绝明细；`GET /shipments/{shipment}/evidence-rejections`（别名 `/rejections`）列出所有已留存的拒绝原因。`/reweighs` 与 `/evidence` 互为别名集合。
- 原机完整分选包到达 `POST /packets` 时，系统按 `packetId` 与临时筐关联，核对复称证明与整包的**批次、编号、检查范围（前序序号）及等级**：吻合则把临时筐归并到整包（补齐果园/等级/瑕疵/申报总数与筐序），并按 `portions` 已扣减量重算余额——紧急装箱已用的果数与重量保留，不会被整包申报总数补回；证明状态转为 `reconciled`，整包尾部新增筐正常入账。
- 任一维度不吻合时，整包事务回滚（整包不计入 `packets`、不产生半账），但拒绝原因以独立事务写入 `evidence_rejections` 并在上述查询入口持续可见，错误码为 `EVIDENCE_BATCH_MISMATCH`、`EVIDENCE_ID_MISMATCH`、`EVIDENCE_SCOPE_MISMATCH` 或 `EVIDENCE_GRADE_MISMATCH`；若提交复称时完整整包已在库，提交本身即按同一套核对拒绝，并把记录标记为 `rejected`。
- 没有复称证明的旧设备完整包仍走原有 `/packets` 流程，行为与校验完全不变；台账版本从 1 自动迁移到 2（重建 `bins` 以放宽 `packet` 可空与等级 `U`，并新增复称表）。

同包号已确认的同字节重投返回原接收结果。内容冲突、未报前序或无效状态用业务错误区分，失败事务不侦测为已入账。单份二进制输入最多 512 KiB，内层记录和记录数也各有预算。设备包标记为 CQP1，放行回执标记为 CQR1。校验和与摘要用于运输完整性检查；经办人及设备角色来自交接台的登记数据。
