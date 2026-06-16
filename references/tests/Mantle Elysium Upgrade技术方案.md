# Mantle Elysium Upgrade技术方案

# 一、项目背景

以太坊已规划下一次硬分叉升级 **Glamsterdam，**其名称由“Amsterdam”（执行层升级，以之前的 Devconnect 位置命名）和“Gloas”（共识层升级，以一颗恒星命名）两部分组合而成，目前处于 Devnet 迭代阶段，Devnet 0 已于 2026\-04 中旬上线（含 ePBS \+ BAL）。此次升级核心改动包括：

- **共识层（CL）**: ePBS（EIP\-7732, Enshrined Proposer\-Builder Separation）

- **执行层（EL）**:

    - BAL（EIP\-7928, Block\-Level Access Lists）\+ 配套的 eth/71 协议（EIP\-8159）和 header 新字段 `block_access_list_hash`

    - SLOTNUM opcode（EIP\-7843）\+ header 新字段 `slot_number`

    - General Repricing（EIP\-7904）、Calldata Floor（EIP\-7976）、Contract Size（EIP\-7954）等 gas / 容量调整

    - 多维 gas（EIP\-8037, State Creation Gas Cost Increase）

为应对以太坊此次升级，保障 Mantle Network 在 L1 升级过程中**平稳运行不宕机**，并跟进上游 go\-ethereum v1\.17\.x 系列代码演进，需进行对应升级——代号 **Mantle Elysium**。

**两阶段实施策略：**

本次 Elysium 升级**分两个阶段推进**，保活先行、对齐随后：

|阶段|目标|范围|当前状态|
|---|---|---|---|
|**阶段一**<br>保活 \+ 代码栈对齐|L1 Glamsterdam 激活后 Mantle L2 节点**不宕机**——能继续解析 L1 block / 派生 L2 / 提交 batch|- op\-geth merge ethereum v1\.17\.2 \+ v1\.17\.3<br>- mantle\-v2 op\-node 适配 L1 header 新字段（SlotNumber \+ BlockAccessListHash）<br>- Beacon API version 升级<br>- **不激活 Amsterdam fork**，L2 EVM 行为保持 Arsia/Limb 不变|**🔵 进行中**|
|**阶段二**<br>EVM 特性激活|L2 EVM 行为与 L1 Glamsterdam 对齐<br>|激活 Amsterdam fork（`MantleElysiumTime → AmsterdamTime`），打开 SLOTNUM opcode / MODEXP 新 gas / secp256r1 新 gas / ETH transfer log / gas repricing / EIP\-7610 等 EVM 特性；同步适配 ZKP 证明（kona / op\-succinct）支持新 EVM 特性|⚪ 待启动|

**底层逻辑**：阶段一与阶段二解耦的核心原因——L1 header 新字段（EIP\-7843 SlotNumber / EIP\-8159 BAL hash）会改变 header RLP，**不适配就宕机**，属于 P0 致命，必须在 L1 主网激活前完成；而 EVM 特性（新 opcode / gas repricing）只是 L2 落后于 L1，**不影响节点运行**，可以从容地在后续 fork 中激活并配套 ZKP 证明验证。先保命，再对齐。

> 本文档聚焦**阶段一**的技术实现与验证。阶段二的 EVM 对齐细节将在后续独立技术方案中展开。

# 二、影响范围

本次升级影响 Mantle Network 多个模块，代号 **Elysium**。**下表为阶段一（保活 \+ 代码栈对齐）的影响范围**；阶段二激活 EVM 特性时会额外深度触及 L2 EVM、ZKP 证明等模块：

|模块|改动概览|
|---|---|
|**op\-geth**|merge ethereum **v1\.17\.2 \+ v1\.17\.3** 全量代码（含 Amsterdam EVM 框架、BlockAccessListHash 字段、SlotNumber 字段、Engine API V5 等）；加入 `MantleElysiumTime` fork 字段及 rules；继承 ethereum 中所有 Mantle 自留 patch；修复测试编译错误|
|**mantle\-v2 / op\-node**|`RPCHeader` 新增 `SlotNumber`（EIP\-7843）\+ `BlockAccessListHash`（EIP\-8159），`CreateGethHeader()` 同步赋值；`computeBlockHash` 自动正确（依赖底层 `types.Header.Hash()`）；L2 Engine API适配；Beacon API version 升级跟随上游|
|**op\-batcher**|**阶段一适配 Glamsterdam calldata 计价**：rollup 交易（含 blob 交易）在 `sendTx` 时统一用 `params.Rules{IsAmsterdam: true}` 调 `core.FloorDataGas` 计算 floor data gas 作为 gasLimit，确保 L1 Glamsterdam 升级后 EIP\-7976 新 calldata floor 计价下 batch 交易 gas 充足、不被 underprice reject|
|**ZKP 证明**|**阶段一**：Arsia ZKP 路径不受影响，不激活 Amsterdam EVM，**kona需适配L1 block验证**<br>**阶段二**：激活 EVM 特性后需同步升级 ZKP 证明支持新 opcode / gas 模型|
|**reth 客户端**|**阶段一需对应适配 engine api 变更\(Engine API V5 \)**|
|**L1 自建客户端**|Glamsterdam 包含 EIP\-8070（Sparse Blobpool），L1 节点若启用 sparse mode 会有 \~85% 概率不保存完整 blob，导致 op\-node 拉取 blob 失败。**运维需禁用 sparse blobpool 或切换至 archive 模式拉 blob**|

# 三、时间线

## 3\.1 以太坊 Glamsterdam 升级安排

|里程碑|日期|状态|
|---|---|---|
|**Glamsterdam代码封版**|TBD|—|
|Sepolia / Holesky/ Hoodi 测试网激活|TBD|—|
|主网激活|TBD|—|

> 以太坊已明确转向**里程碑驱动**而非日历驱动的升级节奏，主网激活时间未定。

## 3\.2 Mantle Elysium 升级时间线

### 阶段一：保活 \+ 代码栈对齐

|里程碑|内容|进度 （🔵 进行中）|
|---|---|---|
|M1|op\-geth merge v1\.17\.3 \+ AssembleBlock 重构修复、forkchoice reorg 修复、测试编译错误闭环|2026\-05 ✅ 完成|
|M2|mantle\-v2 RPCHeader 适配（SlotNumber \+ BlockAccessListHash）、Beacon API version 升级|2026\-05 ✅ 完成|
|M3|op\-batcher floorDataGas 适配 Glamsterdam calldata 计价（统一 `IsAmsterdam` rules）|2026\-05 ✅ 完成|
|M4|kona/op\-succinct 适配Glamsterdam|2026\-05 ✅ 完成|
|M5|reth 客户端适配 engine api 变更（与 op\-geth 保活行为对齐）|待定|
|M6|L1 Glamsterdam Sepolia 激活后保活回归测试|待定|
|M7|Mantle Elysium Sepolia 升级（保活版本）|待定|
|M8|主网升级（L1 Glamsterdam 主网激活之前完成 P0 保活）|待定|

### 阶段二：EVM 特性激活

|里程碑|内容|进度（⚪ 待启动）|
|---|---|---|
|M9|激活 Amsterdam fork，打开 Glamsterdam EVM 特性（opcode / gas repricing / ETH log 等）|待定|
|M10|ZKP 证明（kona / op\-succinct）适配新 EVM 特性（Mantle 无 cannon fault proof）|待定|
|M11|EVM 对齐版本 Sepolia → 主网升级|待定|

# 四、技术实现细节

> 本章节描述**阶段一**（保活 \+ 代码栈对齐）的技术实现。阶段二 EVM 特性激活的实现细节将在后续技术方案中展开。

相关PR：

- op\-geth: https://github\.com/mantle\-xyz/op\-geth/pull/164

- mantle\-v2: https://github\.com/mantle\-xyz/mantle\-v2/pull/352

## 4\.1 执行层核心技术细节

### 4\.1\.1 上游 Glamsterdam 核心改动

> 下表「阶段一处理」列说明各 EIP 在**当前阶段一**的状态；带 EVM 语义的 EIP 统一在**阶段二激活 Amsterdam fork** 时打开。

> 上游基准release：https://github\.com/ethereum/go\-ethereum/releases/tag/v1\.17\.3

|EIP|上游改动|阶段一处理 ｜ 阶段二激活|
|---|---|---|
|**EIP\-7843**（SLOTNUM）|`types.Header` 新增 `SlotNumber *uint64`（RLP optional）；新增 `SLOTNUM` \(0x4b\) opcode；Engine API ExecutableData/BlockParams 同步新增 SlotNumber|**阶段一**: header 字段保活已支持<br>**阶段二**: 激活 SLOTNUM opcode|
|**EIP\-7928**（BAL）|`core/types/bal/` 新增 BAL 数据结构与编码；`vm.StateDB.Finalise()` 返回 `*bal.StateAccessList`|**阶段一**: 数据结构已落地，业务路径不启用<br>**阶段二**: 可选启用 BAL 加速|
|**EIP\-8159**（BAL hash \+ eth/71）|`types.Header` 新增 `BlockAccessListHash *common.Hash`（RLP optional）；P2P 协议 eth/71|**阶段一**: header 字段保活已支持 <br>**阶段二**: eth/71 P2P 评估|
|**EIP\-7732**（ePBS）|Engine API V5/V6 调整；Payload 字段无破坏性变更（对 EL 透明）|**阶段一**: 已支持 V5/V6 协商，Mantle Limb / Elysium 自动选版本（保活必需）|
|**EIP\-7708**（ETH Transfer Log）|`core/evm.go:151` 在 ETH transfer 时插入 log（受 `IsAmsterdam` 守卫）|**阶段一**: 不激活 Amsterdam → 路径不进入 <br>**阶段二**: 激活后 emit log|
|**EIP\-7976**（Calldata Floor）|`FloorDataGas()` 签名变更，参数加 `rules` \+ `accessList`|**阶段一**: API 适配已完成（编译对齐）<br>**阶段二**: fork 激活生效|
|**EIP\-7934**（Block Size Limit）|`commitTransactions` 流程加入 `txFitsSize` 检查（不依赖 fork timestamp，始终生效）|**阶段一**: 已生效（Mantle gas limit 28M 下数学上不会触发）|
|**EIP\-7610**（Reject Non\-Empty Storage Creation）|CREATE/CREATE2 加强 nonce\+code\+storage 碰撞检查|**阶段一**: 受 `IsAmsterdam` 守卫，不激活 <br>**阶段二**: 激活后生效|
|**EIP\-8037**（Multi\-dim Gas）|上游延期至 BAL Devnet 3 之后|上游未定稿，暂未并入，阶段二再评估|

### 4\.1\.2 ChainConfig 新增 Elysium fork

```Go
// params/config.go
MantleElysiumTime *uint64 `json:"mantleElysiumTime,omitempty"`

func (c *ChainConfig) IsMantleElysium(time uint64) bool {
    return isTimestampForked(c.MantleElysiumTime, time)
}

func (c *ChainConfig) IsOptimismWithMantleElysium(time uint64) bool {
    return c.IsOptimism() && c.IsMantleElysium(time)
}

// Rules 同步新增
type Rules struct {
    ...
    IsMantleElysium bool
}
```

`core/genesis.go` 中 `ApplyMantleUpgrades` 已加入 Elysium time 字段。

- **阶段一**：`MantleElysiumTime`和`AmsterdamTime` 保持 `nil`，不激活，所有 `rules.IsAmsterdam` 守卫的 EVM 新行为不进入，L2 EVM 行为与现网 Arsia/Limb 完全一致

- **阶段二**：放开 `cfg.AmsterdamTime = cfg.MantleElysiumTime`，同时配套 ZKP 证明适配，完成 EVM 对齐

## 4\.2 mantle\-v2 核心技术实现细节

### 4\.2\.1 op\-node适配

#### **4\.2\.1\.1 RPCHeader **

L1 Glamsterdam 激活后，beacon chain 在 EL block header 末尾**追加两个 RLP optional 字段**：

|字段|来源 EIP|类型|
|---|---|---|
|`block_access_list_hash`|EIP\-8159|`*common.Hash`|
|`slot_number`|EIP\-7843|`*uint64`|

`op-node` 通过 `RPCHeader` 反序列化 L1 header 并本地重算 hash 校验。如果新字段未支持，则**本地重算的 hash ≠ L1 实际 hash → derivation 失败 → safe 区块停滞**。

**改造点**: `mantle-v2/op-service/sources/types.go`

```Go
type RPCHeader struct {
    ParentHash  common.Hash      `json:"parentHash"`
    UncleHash   common.Hash      `json:"sha3Uncles"`
    Coinbase    common.Address   `json:"miner"`
    Root        common.Hash      `json:"stateRoot"`
    TxHash      common.Hash      `json:"transactionsRoot"`
    ReceiptHash common.Hash      `json:"receiptsRoot"`
    Bloom       eth.Bytes256     `json:"logsBloom"`
    Difficulty  hexutil.Big      `json:"difficulty"`
    Number      hexutil.Uint64   `json:"number"`
    GasLimit    hexutil.Uint64   `json:"gasLimit"`
    GasUsed     hexutil.Uint64   `json:"gasUsed"`
    Time        hexutil.Uint64   `json:"timestamp"`
    Extra       hexutil.Bytes    `json:"extraData"`
    MixDigest   common.Hash      `json:"mixHash"`
    Nonce       types.BlockNonce `json:"nonce"`

    BaseFee          *hexutil.Big `json:"baseFeePerGas,omitempty" rlp:"optional"`
    WithdrawalsRoot  *common.Hash `json:"withdrawalsRoot,omitempty" rlp:"optional"`
    BlobGasUsed      *hexutil.Uint64 `json:"blobGasUsed,omitempty" rlp:"optional"`
    ExcessBlobGas    *hexutil.Uint64 `json:"excessBlobGas,omitempty" rlp:"optional"`
    ParentBeaconRoot *common.Hash `json:"parentBeaconBlockRoot,omitempty" rlp:"optional"`
    RequestsHash     *common.Hash `json:"requestsHash,omitempty" rlp:"optional"`

    // BlockAccessListHash was added by EIP-8159 and is ignored in legacy headers.
    BlockAccessListHash *common.Hash `json:"blockAccessListHash,omitempty" rlp:"optional"`

    // SlotNumber was added by EIP-7843 and is ignored in legacy headers.
    SlotNumber *hexutil.Uint64 `json:"slotNumber,omitempty" rlp:"optional"`

    Hash common.Hash `json:"hash"`
}

func (hdr *RPCHeader) CreateGethHeader() *types.Header {
    return &types.Header{
        ...
        BlockAccessListHash: hdr.BlockAccessListHash,
        SlotNumber:          (*uint64)(hdr.SlotNumber),
    }
}
```

**底层逻辑**:

- 两个字段都是 RLP optional：legacy L1 block（Glamsterdam 之前）不含此字段，反序列化跳过；Glamsterdam 之后的 L1 block 携带字段，正确解析

- `computeBlockHash()` 不需要额外改动——它调用底层 `types.Header.Hash()`，而 op\-geth 已升级到 v1\.17\.3，`types.Header` 已包含这两个字段

- `,omitempty` 修饰避免 legacy header 序列化输出空字段

#### 4\.2\.1\.2 Engine API 升级

||历史版本|新版本|
|---|---|---|
|区块构建|engine\_forkchoiceUpdatedV3|engine\_forkchoiceUpdatedV3|
|查询payload|engine\_getPayloadV4|**engine\_getPayloadV5**|
|插入payload|engine\_newPayloadV4|engine\_newPayloadV4|

执行层中将Osaka版本Engine api **GetPayload强制指定为V5**，op\-node需要做对应适配，其余接口未变

```SQL
func (c *Config) GetPayloadVersion(timestamp uint64) eth.EngineAPIMethod {
**    if c.IsMantleLimb(timestamp) {**
**       return eth.*****GetPayloadV5***
*    *} else if c.IsIsthmus(timestamp) || c.IsMantleSkadi(timestamp) {
       return eth.*GetPayloadV4*
*    *} else if c.IsEcotone(timestamp) {
       // Cancun
       return eth.*GetPayloadV3*
*    *} else {
       return eth.*GetPayloadV2*
*    *}
}
```

#### 4\.2\.1\.3 mantle\-v2 ChainConfig 同步

`mantle-v2` 中的 `rollup.Config` \+ `genesis-l2.json` \+ `chain-config.env` 同步加入 `MantleElysiumTime`：

```Go
// op-node/rollup/types.go
type Config struct {
    ...
    MantleElysiumTime *uint64 `json:"mantle_elysium_time,omitempty"`
}
```

阶段一`MantleElysiumTime` 默认 `nil`（不激活），区块推导逻辑中，新版本在Arsia和Elysium升级之间，兼容主网blobbasefee bug，计算方式依旧按照错误数值计算。

```Shell
if isMantleArsiaActivated && !isMantleElysiumActivated {
    **arsiaL1ChainConfig := eth.MantleArsiaL1ChainConfigByChainID(eth.ChainIDFromBig(rollupCfg.L1ChainID))**
**    if arsiaL1ChainConfig == nil {**
**       arsiaL1ChainConfig = l1ChainConfig**
**    }**
**    l1BlockInfo.BlobBaseFee = block.BlobBaseFee(arsiaL1ChainConfig)**
} else {
    l1BlockInfo.BlobBaseFee = block.BlobBaseFee(l1ChainConfig)
}
```

#### **4\.2\.1\.4 L1 beacon api**

TODO

已知问题，目前L1 共识层客户端glamsterdam版本还在开发中，部分节点客户端无法查询blob交易数据，导致glamsterdam升级之后，L2 safe block无法推导，需要等L1 版本确定再搭建测试网验证

### 4\.2\.2 op\-batcher 适配

**Glamsterdam calldata 计价**

L1 Glamsterdam 激活后，EIP\-7976 将 calldata floor 计价提高（每 token 成本上调）。op\-batcher 提交 rollup 交易（无论 blob 还是 calldata 类型）时都需要预先计算 floor data gas 作为 gasLimit——若按旧计价估算会偏低，导致 batch 交易 `underpriced` 被 L1 拒绝，进而 rollup 数据上链延迟。

**核心改造点**: `op-batcher/batcher/driver.go` 的 `sendTx`

```Go
// sendTx uses the txmgr queue to send the given transaction candidate after setting its gaslimit.
func (l *BatchSubmitter) sendTx(txdata txData, isCancel bool, candidate *txmgr.TxCandidate, ...) {
    // use Amsterdam rules to cal floorDataGas
    floorDataGas, err := core.FloorDataGas(params.Rules{IsAmsterdam: true}, candidate.TxData, nil)
    if err != nil {
        // We log instead of return an error here because the txmgr will do its own gas estimation.
        l.Log.Warn("Failed to calculate floor data gas", "err", err)
    } else {
        candidate.GasLimit = floorDataGas
    }
    queue.Send(...)
}
```

**底层逻辑**:

- `sendTx` 是 blob 候选（`blobTxCandidate`）与 calldata 候选（`calldataTxCandidate`）的**共同出口**，二者都经此设置 gasLimit

- **强制传 ****`params.Rules{IsAmsterdam: true}`**——即统一按 Glamsterdam/Amsterdam 最新 calldata floor 计价估算。这是有意的"就高不就低"策略：

    - 对 **blob 交易**：floor data gas 仅作 gasLimit 兜底，blob 真实成本走 blob fee，略微高估的 gasLimit 影响 \< 5K gas，可忽略

    - 对 **calldata 交易**：直接按新计价给足 gas，L1 升级前后都不会 underprice

- DA 类型选择（calldata vs blob 成本比较）在 `channel_config_provider.go:computeSingleCalldataTxCost` 用 EIP\-7623 token cost 模型估算

|维度|状态|
|---|---|
|floorDataGas 计算|`sendTx` 统一 `params.Rules{IsAmsterdam: true}`（阶段一适配核心）|
|Blob 提交模式|保持 Arsia 已支持的 cell proofs blob（Version1）|
|DA 类型|**仅 calldata / blobs / auto 三种**（`op-batcher/flags/types.go` 枚举），Mantle 已**移除 EigenDA 提交方式**|
|FloorDataGas API|已跟随上游 `core.FloorDataGas(rules, data, accessList)` 新签名|

## 4\.3 Bugfix \& 优化

- **bugfix：**

    - preconfChecker\.applyTx 新增 txFitsSize 检查区块大小，如果区块超过8M，进入下一个区块模拟，之前的逻辑会导致边界case下预确认结果与实际不一致，继续在当前区块模拟，实际打包到到下一个块

        - 最终逻辑统一为只在当前区块模拟，超额拒绝，返回ErrPreconfBlockFull

    - preconfChecker\.applyTxWithResetEnv 捕捉DA footprint 超额error，将交易放进下一个模拟，原有逻辑直接报错

        - 最终逻辑统一为只在当前区块模拟，超额拒绝，返回ErrPreconfBlockFull

    - Miner\.commitFIFOTransactions中如果区块剩余DA空间不足以覆盖某笔预确认交易da开销，跳过该交易继续执行，该操作打乱了预确认交易入块顺序，可能导致实际执行结果和预确认结果不一致，修复为，直接停止打包后续所有交易

    - 修复WebSocket FilterAPI\.NewPreconfTransaction 内部goroutine竞态冲突

    - 修复历史遗留bug，depostiTx 通过ethclient查询之后，查询交易From\(\), Mint\(\)，以及Sender\(\)等方法会panic

        - 单测：TestDepositTx，https://github\.com/mantlenetworkio/op\-geth/blob/mantle\-elysium/core/types/deposit\_test\.go\#L100

- **优化：**

    - 清理commitBlobTransaction方法中多余校验

    - 清理commitTransactions中无效的blockDABytes变量

    - 移除预确认和普通出块流程中新增的中间层校验（processTransactionForCommit、commitSingleTransaction、commitTxResult struct）,还原以太坊原本交易打包校验逻辑

    - 统一DA footprint验证逻辑

    - 预确认执行过程中新增 env\.gasPool\.Gas\(\) \< tx\.Gas\(\) 预检查，在EVM执行前拦截 gas 不足的交易

## 4\.4 deposit Tx gasPool返还问题

- 在op\-geth 1\.5\.6版本中，EVM执行中gasPool计算和区块头header gasUsed走的是2条路线，互不影响，因此对于deposit交易来说，可以做到**gasPool扣除交易整体gasLimit，交易执行结束不返还未使用gas到gasPool**，且交易计算实际gasUsed正常，区块header计算总gasUsed正常。

- Ethereum v1\.17\.3对gasPool做了重构，将内存中gasPool和区块头header gasUsed计算统一成一套逻辑，因此**deposit Tx在执行结束必须将未使用的gas返回给gasPool**，否则会导致区块头实际gasUsed计算和历史版本不一致，新老版本分叉。

- 上面问题导致op\-geth 1\.6\.x 版本merge上游代码之后，deposit Tx必须将未使用的gas返回给gasPool，sequencer可以打包更多的交易，在**区块打满的边界case下，1\.6\.x打包的区块，1\.5\.6版本无法验证**

- **实际场景分析：**目前rpc节点实际运行版本是1\.5\.5，只有sequencer是1\.5\.6版本，在1\.5\.5这个版本中，deposit交易执行时gasPool并没有扣除交易gasLimit，条件更加宽松，相较于1\.6\.x的sequencer扣除之后返回，1\.5\.5可以做到正常兼容，其次1\.6\.x的代码逻辑和revm表现也一致（deposit TX先扣后返还，不做refund），因此revm和reth也不需要做任何改动，可以直接发布，实际运维操作层面来看**无分叉风险**

# 五、生产环境应急预案

**场景一: L1 Glamsterdam 激活后，内外部未及时更新新版本**

**影响**: ** **op\-node 立刻 derivation 停滞

**根因**: 老版本未支持 header 新字段 `SlotNumber` / `BlockAccessListHash`解析，无法同步L1 block

**应急动作**:

1. 紧急替换新版本v1\.6\.x op\-node/op\-geth

2. 验证 safe 区块恢复推进



**场景二: L1 节点 Sparse Blobpool 启用导致 blob 拉取失败**

**影响:**: safe 区块不增长

**根因**: L1 自建 beacon 节点启用了 EIP\-8070 Sparse Blobpool，custody\-aligned sampling 后只保留 \~15% 的完整 blob。

**应急动作**:

1. 检查 L1 自建客户端 flag

2. 临时切换外部商用 beacon RPC 节点



**场景三: L1 Glamsterdam 激活后，op\-batcher 未及时更新，因 EIP\-7976 Calldata Floor 提交 batch 失败**

**影响**: op\-batcher rollup 交易长时间不上链。

**根因**: 运行的是**未适配版本**的 op\-batcher（floorDataGas 仍按旧 calldata 计价估算）。EIP\-7976 后 calldata token 成本上调，旧版 gas estimation 偏低导致 batch 交易被 underprice。

**应急动作**:

1. 确认 op\-batcher 已升级到 新版本v1\.6\.x，如果未更新，及时发版

2. 验证 rollup恢复

# 六、功能自测

## 6\.1 阶段一自测报告

[Mantle Elysium 一阶段自测报告](https://skfc4x16la.larksuite.com/wiki/TjHEwCVeYiccRok0200uwshgsyc)

## 6\.2 QA 测试计划 \& 环境信息

todo

## 附录

[Ethereum Glamsterdam EIP对L2影响评估](https://skfc4x16la.larksuite.com/wiki/YNmvwoNk4iphCRk1tJnuZUpwsic)

