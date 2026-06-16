# Ethereum Glamsterdam EIP对L2影响评估

# 概述

Ethereum Glamsterdam Upgrade，此次网络升级主要引入了基于区块的访问列表和 ePBS 技术。其名称由“Amsterdam”（执行层升级，以之前的 Devconnect 位置命名）和“Gloas”（共识层升级，以一颗恒星命名）两部分组合而成。本文档主要评估Glamsterdam EIP对Manlte network影响，是否需要针对性适配。

# 核心结论

|影响类别|对Mantle影响|原因|
|---|---|---|
|L1 block 格式变更 \(EIP\-7928/EIP\-8159/EIP\-7843\)，header新增字段|**宕机**|op\-node 依赖 `types.Header` 解析 L1 block，header 新增字段会导致本地hash校验失败， derivation 推导中断|
|L1 calldata gas 费用变更（EIP\-7976）|**极端场景下rollup失败**<br>|L1 calldata 费用调整，batcher 如果 fallback 到 calldata 模式提交 batch ，历史版本gas 估算偏低导致 tx 被reject 或 underprice ，最终导致L2 data 上链延迟。**blob 模式不受影响**|
|自建1层节点|||
|L1 Blobpool变更（EIP\-8070）<br>|**L2 blob推导失败**<br>|op\-node 通过 beacon API 拉取 blob 时可能返回空， derivation 失败，运维确保自建的 L1 beacon 节点禁用 sparse blobpool，保留完整 blob 数据|

对fee相关的影响：

1. 对用户而言，升级除降低每个交易的基本gas21000之外，对许多操作都做了大小不一的提高，抑或引入新的gas计费项，绝大多数简单操作的交易（无新状态/新地址创建）将感受到gas的下降，其他的交易或多或少会有gas提高；若基于mantle上大多都是复杂的套利和defi交易进行判断，L2收入或有轻微提高，但无法断言。

2. 对L2成本而言，鉴于我们绝大多数时候都使用blob提交，batch summit方面的成本不受本次升级影响，state proposal方面的成本或有小幅的提高，密切关注并调整即可。

# 全量 EIP 影响评估

注：Mantle Elysium对齐（表示该EIP对Mantle网络运行无重大影响，在Manlte下一次Elysium升级中将会merge Ethereum最新code，激活所有特性）

|\#|EIP|功能说明|对 Mantle 影响|对Fee的影响|适配方案|涉及仓库|
|---|---|---|---|---|---|---|
|**Scheduled for Inclusion**|||||||
|1|[EIP\-7732](https://eips.ethereum.org/EIPS/eip-7732)<br>|**Enshrined Proposer\-Builder Separation \(ePBS\):** 将 PBS 写入协议层，proposer 不再直接构建 execution payload，改由 in\-protocol builder 通过签名 bid 提交，Payload Timeliness Committee 负责验证 payload 是否按时披露|暂时无影响，需持续关注**ePBS **beacon\-APIs 对blob查询是否有变更，如果变更，op\-node对应适配<br>|无|无<br>|mantle\-v2|
|2|[EIP\-7928](https://eips.ethereum.org/EIPS/eip-7928)|**Block\-Level Access Lists \(BALs\):** 在区块中记录所有被访问的账户和存储槽及其执行后的值，实现并行磁盘读取、并行 tx 执行、并行 state root 计算<br>|**P0 宕机**<br>L1 block header 新增`block_access_list_hash`字段 （实际EIP\-8159引入，支持BALs），op\-node 本地重新计算L1 block hash， 少了这些字段会导致hash 不匹配，derivation 直接报错停止|无，暂无eip（e\.g\. 8057\)被安排进来改变state warm/code状态。<br>|op\-geth merge最新ethereum 代码，补齐header字段，mantle\-v2 block  hash计算规则更新|op\-geth \+ mantle\-v2|
|**Considered for Inclusion**|||||||
|3|[EIP\-2780](https://eips.ethereum.org/EIPS/eip-2780)|**Reduce Intrinsic Transaction Gas:** 交易基础 gas 从 21,000 降至 4,500，新增 25,000 gas 账户创建附加费，让 gas 定价更贴近实际状态操作成本|无<br>|交易普遍性更便宜，如向新地址转账，则收31756gas，旧地址，收7756gas|Mantle Elysium对齐<br>|op\-geth|
|4|[EIP\-7688](https://eips.ethereum.org/EIPS/eip-7688)|**Forward Compatible Consensus Data Structures:** 共识数据结构从 SSZ Container 迁移到 ProgressiveContainer/ProgressiveList，保证跨升级 Merkle 证明稳定性|无|无|无||
|5|[EIP\-7708](https://eips.ethereum.org/EIPS/eip-7708)<br>|**ETH Transfers Emit a Log:** 所有 ETH 转账和销毁操作自动发出兼容 ERC\-20 Transfer 事件签名的 log，弥补原生 ETH 转移缺少链上事件的空白<br>|无，L1 生效后每笔 ETH 转账多出 log → L1 deposit tx receipt 中 log 数量和 index 变化 → op\-node `l1_block_info.go` 按 log index 解析 deposit event 是按照TransactionDeposited事件Hash，无影响|LOG3 征收1756gas|无||
|6|[EIP\-7778](https://eips.ethereum.org/EIPS/eip-7778)|**Block Gas Accounting without Refunds:** 修改 gas 记账方式，refund 不再减少计入 block gas limit 的 gas 消耗（但仍退还给用户），防止通过 refund 绕过区块计算限制|无<br>|无，对用户来讲fee无变化<br>|Mantle Elysium对齐<br>|op\-geth|
|7<br>|[EIP\-7843](https://eips.ethereum.org/EIPS/eip-7843)<br>|**SLOTNUM Opcode:** 新增 `SLOTNUM` \(0x4b\) opcode，返回当前区块对应的 beacon chain slot number，供合约直接访问 slot 信息|**P0 宕机**<br>L1 block header 新增`SlotNumber`字段 ，op\-node 本地重新计算L1 block hash， 少了这些字段会导致hash 不匹配，derivation 直接报错停止|无|op\-geth merge最新ethereum 代码，补齐header字段，mantle\-v2 block hash计算规则更新|op\-geth|
|8|[EIP\-7904](https://eips.ethereum.org/EIPS/eip-7904)|**General Repricing:** 提高 13 个低定价计算操作和预编译 \(MODEXP/ECADD/ECMUL/SHA256 等\) 的 gas cost，使其对齐实际计算复杂度，为提高 block gas limit 铺路|无<br>|对普通用户影响甚微，其中显著增加的是DIV，SDIV和椭圆曲线点加，对zk相关可能影响，gas稍有提高，但程度有限|Mantle Elysium对齐|op\-geth|
|9|[EIP\-7954](https://eips.ethereum.org/EIPS/eip-7954)|**Increase Maximum Contract Size:** 合约代码大小限制从 24 KiB 提升到 32 KiB，initcode 从 48 KiB 提升到 64 KiB，允许部署更复杂的合约|无<br>|无<br>|Mantle Elysium对齐<br>|op\-geth|
|10|[EIP\-7976](https://eips.ethereum.org/EIPS/eip-7976)|**Increase Calldata Floor Cost:** 将 calldata gas 最低价格从 10/40 \(zero/non\-zero byte\) 提升到 64/64，block 最大尺寸减少约 37%|**P1 极端场景rollup失败**<br>L1 calldata 每 zero byte gas 从 4→64，batcher 如果 fallback 到 calldata 模式提交 batch → gas 估算偏低导致 tx 被 reject 或 underprice → L2 data 上链延迟。**blob 模式不受影响**<br>|可能对L1BaseFeeScalar和L1BlobBaseFeeScalar有影响，影响程度取决于batcher使用calldata 提交的频率，考虑到目前L1 blob fee过高的频率很低，即batcher 使用calldata的频率很低，影响很小，无需调整参数。|op\-geth merge最新ethereum 代码，更新calldata计费方式，mantle\-v2依赖更新<br>|op\-geth \+ mantle\-v2|
|11|[EIP\-7981](https://eips.ethereum.org/EIPS/eip-7981)|**Increase Access List Cost:** 为 access list 增加数据成本定价并纳入 floor 计算，防止绕过 EIP\-7623 的最低定价，block 最大尺寸再降约 21%|无<br>|对普通用户而言无影响，因为基本不会用access list，对mev searcher来讲，会使用更多的gas|Mantle Elysium对齐|op\-geth|
|12|[EIP\-7997](https://eips.ethereum.org/EIPS/eip-7997)|**Deterministic Factory Predeploy:** 在所有链上预部署确定性合约工厂，使 CREATE2 部署地址跨链一致|无|无|Mantle Elysium对齐|op\-geth|
|13|[EIP\-8024](https://eips.ethereum.org/EIPS/eip-8024)|**Backward Compatible SWAPN, DUPN, EXCHANGE:** 新增三个 EVM 指令，允许访问超过当前 16 层栈深度限制的栈位置，是 EOF 栈操作功能的向后兼容引入|无|无|Mantle Elysium对齐|op\-geth \+ mantle\-v2|
|14|[EIP\-8037](https://eips.ethereum.org/EIPS/eip-8037)|**State Creation Gas Cost Increase:** 增加状态创建操作的 gas cost，引入独立的状态 gas 维度计量，动态目标约 100 GiB/年的状态增长|无<br>|创建新状态新合约的用户可能感受到交易gas的提高。|Mantle Elysium对齐|op\-geth|
|15|[EIP\-8038](https://eips.ethereum.org/EIPS/eip-8038)|**State\-Access Gas Cost Increase:** 增加 SLOAD/SSTORE/EXTCODESIZE/EXTCODECOPY 等状态访问操作的 gas cost，反映以太坊 state 膨胀后的实际 IO 开销|无|gas普提，但具体影响多少TBD<br>|Mantle Elysium对齐|op\-geth|
|16|[EIP\-8045](https://eips.ethereum.org/EIPS/eip-8045)|**Exclude Slashed Validators from Proposing:** 将被 slash 的 validator 从 proposer 选举中过滤掉，避免无效 slot 浪费|无|无|**无**||
|17|[EIP\-8061](https://eips.ethereum.org/EIPS/eip-8061)|**Increase Exit and Consolidation Churn:** 移除 exit 上限使退出吞吐量与总质押量成正比，并引入独立的 consolidation churn 参数|无|无|**无**||
|18|[EIP\-8070](https://eips.ethereum.org/EIPS/eip-8070)<br>|**Sparse Blobpool:** EL 节点通过 custody\-aligned sampling 减少约 4x blob 带宽，仅 15% 概率获取完整 blob payload，其余用 cell 采样|**P1 可能导致safe推导失败**<br>L1 节点启用 sparse mode 后仅 15% 概率保留完整 blob ，op\-node 通过 beacon API 拉取 blob 时可能返回空， derivation 失败|无|运维确保 Mantle 运营的 L1 beacon 节点**禁用** sparse blobpool，保留完整 blob 数据|运维配置|
|19|[EIP\-8080](https://eips.ethereum.org/EIPS/eip-8080)|**Let Exits Use the Consolidation Queue:** 允许 validator 退出走 consolidation queue（当其更短时），所有 validator 均可享受更快退出，最大退出吞吐量提升约 2\.5x|无<br>|无|无<br>||
|20|[EIP\-7975](https://eips.ethereum.org/EIPS/eip-7975)|**eth/70 \- Partial Block Receipt Lists:** P2P 协议新增分页支持，通过 `lastBlockIncomplete` 和 `firstBlockReceiptIndex` 参数允许分批下载大型 receipt 列表|无|无|Mantle Elysium对齐<br>|op\-geth|
|21|[EIP\-8159](https://eips.ethereum.org/EIPS/eip-8159)<br>|**eth/71 \- Block Access List Exchange:** P2P 协议新增两个消息类型用于请求和交换 block\-level access lists，是 EIP\-7928 BAL 的数据传播基础设施|**P0 宕机**<br>EIP\-7928的基础设施，L1 block header 新增`block_access_list_hash`字段 ，op\-node 本地重新计算L1 block hash， 少了这些字段会导致hash 不匹配，derivation 直接报错停止|无|op\-geth merge最新ethereum 代码，补齐header字段，mantle\-v2 block  hash计算规则更新|op\-geth|
|**Proposed for Inclusion**|||||||
|22|[EIP\-7610](https://eips.ethereum.org/EIPS/eip-7610)|**Revert Creation in Case of Non\-Empty Storage:** 在目标地址存在非零 nonce、非零 code 或非空 storage 时阻止合约创建，关闭残留存储地址上的部署漏洞|无<br>|无|Mantle Elysium对齐<br>|op\-geth|

# 参考

https://forkcast\.org/upgrade/glamsterdam

https://eips\.ethereum\.org/EIPS/eip\-7773



