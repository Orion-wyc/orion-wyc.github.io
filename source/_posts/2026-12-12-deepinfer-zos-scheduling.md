---
title: DeepInfer ZOS（零开销调度）原理解析：从 Decode 到 Prefill 的全流程异步重叠
date: 2026-12-12 17:46
categories:
  - 推理服务
tags:
  - DeepInfer
  - ZOS
  - LLM推理
  - 推理系统
  - 源码分析
math: true
---

# DeepInfer ZOS（零开销调度）原理解析：从 Decode 到 Prefill 的全流程异步重叠

## 一、ZOS 调度概述：通过跨步流水重叠消除设备气泡

### 1.1 同步调度瓶颈与 ZOS 核心思路

在 LLM 推理引擎中，随着算子融合与图模式（CUDA Graph / ACL Graph）不断压缩单步设备计算耗时，CPU 侧的请求调度、输入元数据打包与采样后处理耗时在端到端步长中的占比逐步升高。

在传统的同步推理循环中，每一步必须严格串行执行：

$$\text{Schedule}(t) \rightarrow \text{Forward}(t) \rightarrow \text{Sample}(t) \rightarrow \text{GPU-CPU Sync}(t) \rightarrow \text{PostProcess}(t) \rightarrow \text{Schedule}(t+1)$$

由于 `PostProcess(t)` 需要读取第 $t$ 步的采样结果来更新序列状态、验证投机草稿并判断请求是否终止，主机（CPU）在发射 `Sample(t)` 后必须阻塞等待设备完成。从第 $t$ 步 `Sample(t)` 结束，到主机完成 `PostProcess(t)` 与 `Schedule(t+1)` 并重新发射第 $t+1$ 步前向算子的窗口期内，设备计算流处于空等状态，形成**设备侧空闲气泡（Bubble）**。

DeepInfer 通过 **ZOS（Zero Overhead Scheduling，零开销调度）** 消除这一气泡。其核心思路为**跨步流水重叠**：在第 $t$ 步前向与采样算子异步提交至设备流后，主机不再等待第 $t$ 步的采样结果回传，而是紧接着执行第 $t+1$ 步的调度并提交第 $t+1$ 步前向计算；在设备流执行第 $t+1$ 步前向期间，主机并行完成第 $t$ 步的同步、状态提交与输出交付。

### 1.2 Host-Device 流水对比图

![DeepInfer 同步调度与 ZOS 零开销调度 Host-Device 流水对比](/img/posts/deepinfer-zos-scheduling/zos-vs-sync-pipeline.svg)

### 1.3 异步重叠引入的核心挑战

跨步重叠隐藏了主机侧耗时，同时也打破了一项关键前提：**当第 $t+1$ 步执行调度时，第 $t$ 步的后处理与状态提交尚未运行**。CPU 侧维护的序列与调度状态整体滞后一步，由此引出三类核心问题：

1. **输入 token 未知**：CPU 尚未获取第 $t$ 步主模型采出的 token，也未知晓投机解码（MTP）接受了多少草稿以及新生成的草稿 token。
2. **变长输入与 KV 长度未知**：开启 MTP 变长验证时，CPU 尚未取得第 $t$ 步的草稿接受数与置信度，无法在调度期精确确定第 $t+1$ 步各序列的输入长度与累计 KV 长度。
3. **两步并发在途的资源与队列冲突**：在 KV 块分配、位置索引上限、显存抢占（Preemption）、请求中止（Abort）以及 Prefill 分块队列流转上，调度器必须同时应对“第 $t$ 步尚未提交状态、第 $t+1$ 步已调度下发”的并发窗口。

早期基线中，DeepInfer 仅对 Decode 阶段启用 ZOS；在后续演进中，Prefill 阶段也完整接入了该异步框架。下文先从设计思想与算法原理切入，分别拆解 Decode 与 Prefill 阶段的 ZOS 机制，最后再展开 DeepInfer 的工程架构与源码实现。

---

## 二、Decode 阶段 ZOS 设计原理

### 2.1 解决 CPU 滞后一步问题的核心设计思路

针对 CPU 状态滞后带来的三类问题，Decode 阶段 ZOS 采用以下三项设计，将串行依赖转移至设备端计算与调度器在途追踪中完成：

- **显存内直连拼词（解决输入 token 未知）**
  第 $t$ 步采样与 MTP 预测产生的 token 已驻留在设备显存中。与其回传 CPU 拼接后再重新拷贝至设备，不如直接保留在设备端；第 $t+1$ 步发射前向之前，由设备算子依据连续两步的批次槽位映射关系，将上一步输出直接写入下一步的输入张量，仅本步新加入批的序列由 CPU 提供初始输入。
- **粗算在主机、精算在设备（解决 MTP 变长长度未知）**
  启用 MTP 变长调度时，CPU 必须在调度阶段确定全局总 token 预算（用于多卡数据并行对齐与图尺寸桶选择）。为此，系统采用**“双代错位”**策略：主机侧使用较早一轮（$N-2$ 轮）已回传的历史接收率估算全局总预算；而第 $N-1$ 轮每条序列的精细草稿配额切分及真实 KV 长度修正，则延后至第 $N$ 步前向之前，由设备算子读取显存中最新的置信度与实际接受数现场完成。
- **乐观预留、延迟提交与抢占丢弃（解决两步并发在途的资源一致性）**
  两步同时在途时，调度器按每条序列最大可能的推进宽度提前计入在途 token 数，KV 块表与位置索引上限均按“已提交 + 在途 + 投机宽度”预留，避免显存与位置越界。待设备结果返回后再正式确认有效长度并完成状态提交；若第 $t$ 步仍在途时某序列在第 $t+1$ 步因显存紧张触发抢占重算，调度器会立即释放其全部 KV 块、清空滚动状态并退回等待队列，随后延迟到达的第 $t$ 步后处理识别出该序列已进入重算状态，直接丢弃过期输出并跳过状态提交。

### 2.2 为什么同步点卡在 Forward 与 Sample 之间？

Decode ZOS 最核心的流水设计，并不是“把第 $t+1$ 步前向和采样全部发出去再处理第 $t$ 步”，而是将单步拆解为 **`Forward(t+1) → Sync(t) → PostProcess(t) → Sample(t+1)`** 的四拍交错结构——把针对第 $t$ 步采样结果的同步点 **`Sync(t)`** 显式插入在第 $t+1$ 步前向发射之后、采样发射之前。原因在于前向与采样对主机状态的依赖完全不同：

- **前向阶段不依赖复杂的主机逻辑**：主模型前向只需要输入 token 与序列长度，这两者都可以完全留在显存内由轻量设备算子算出来，且主模型前向占据单步设备耗时的绝大部分，正好为紧随其后的 `Sync(t)` 与 `PostProcess(t)` 提供充裕的重叠窗口（通常 `Forward(t+1)` 开始执行时，`Sample(t)` 已接近完成，同步几乎不阻塞）；
- **采样阶段强依赖上一步提交后的主机状态**：采样需要读取最新的结构化输出状态机、MTP 槽位指针、停止条件与上一轮输出 token。必须先经由 `Sync(t) → PostProcess(t)` 完成第 $t$ 步状态提交并刷新采样元数据，再发射第 $t+1$ 步采样，才能保证采样看到完全一致的最新状态。

将同步点 `Sync(t)` 精准卡在 `Forward(t+1)` 与 `Sample(t+1)` 之间，既用主模型前向掩盖了主机同步与后处理开销，又守住了采样前的一致性边界。

> **为什么 `Sync(t)` 不会阻塞等待 `Forward(t+1)`？**
> 这里的 `Sync(t)` 是细粒度的**事件同步（Event Sync）**，而非整条计算流的**流同步（Stream Sync）**。第 $t$ 步采样末尾会在计算流中打下一个事件锚点 `E(t)`，因此发射 `Forward(t+1)` 后，设备流内的排队顺序为 `Sample(t) → E(t) → Forward(t+1)`。主机等待事件 `E(t)` 只需确认锚点之前的 `Sample(t)` 执行完毕即立刻解除阻塞，完全不会等待锚点之后的 `Forward(t+1)`——这正是 `PostProcess(t)` 能够与 `Forward(t+1)` 真正并行重叠的底层前提。同理，开启 MTP 变长调度时回读设备端精细长度也采用事件同步，仅等待前向开头极轻量的长度修正算子完成，同样不会等待主模型前向结束。

其概念时序如下：

```mermaid
sequenceDiagram
    participant ENG as 推理引擎 (Host)
    participant SCH as 调度器 (Host)
    participant WRK as 执行器 (Host)
    participant DEV as 计算流 (Device)

    Note over ENG,DEV: Step t（冷启动：无在途历史步）
    ENG->>SCH: 调度 Step t
    SCH-->>ENG: 批次与元数据 (t)
    ENG->>WRK: 提交 Step t
    WRK->>DEV: 发射前向 Forward(t) [禁止同步]
    WRK->>DEV: 发射采样 Sample(t) + 记录完成事件 E(t)
    WRK-->>ENG: 缓存 Step t 在途状态，本轮无输出返回

    Note over ENG,DEV: Step t+1（CPU 滞后一步调度，前向与上步状态提交并行）
    ENG->>SCH: 调度 Step t+1 [Step t 尚未提交]
    SCH-->>ENG: 批次与元数据 (t+1)
    ENG->>WRK: 提交 Step t+1
    WRK->>DEV: 传输跨步映射 + 设备长度修正 + 显存拼词 + 发射 Forward(t+1)
    par 设备算 Forward(t+1) 与 主机消化 Step t 并行
        DEV->>DEV: 执行 Forward(t+1)
    and
        WRK->>DEV: 等待采样事件 E(t) 完成
        WRK->>ENG: 执行 PostProcess(t)：完成状态提交与输出构造
    end
    WRK->>DEV: 回读设备算出的 Step t+1 精细长度
    WRK->>SCH: 合并最新主机状态与精细长度，刷新采样元数据
    WRK->>DEV: 发射 Sample(t+1) + 记录完成事件 E(t+1)
    WRK-->>ENG: 缓存 Step t+1 状态，返回 Step t 输出

    Note over ENG,DEV: 队列空闲时显式排空尾批
    ENG->>WRK: 排空在途请求 (Flush)
    WRK->>DEV: 等待 E(t+1) 完成
    WRK->>ENG: 执行 PostProcess(t+1)，交付尾批输出
```

整个四阶段执行节拍可抽象为如下算法伪代码：

```text
Algorithm 1: ZOS 四阶段异步步进执行 (ExecuteModelStep)
Input : 当前步批次 B_{t+1}、上一步在途状态 S_t（冷启动时为空）
Output: 上一步的用户输出 Out_t（冷启动时为空）

// 阶段 1：无同步发射当前步前向
if B_{t+1} 为非占位 Decode 步 and S_t ≠ ∅ then
    R ← BuildBatchRemap(B_{t+1}, S_t.batch)              // 构造跨步槽位映射
    LaunchDeviceLengthCorrection(R, S_t.dev_stats)        // 设备端修正输入与 KV 长度
    LaunchDeviceTokenGatherAndMeta(R, S_t.dev_tokens)     // 显存内拼词并原地生成注意力元数据
end if
LaunchForward(B_{t+1})                                    // 禁止隐式同步，支持零拷贝图重放

// 阶段 2：与设备前向并行，消化上一步结果
Out_t ← ∅
if S_t ≠ ∅ then
    WaitEvent(S_t.sample_done_evt)                        // 等待第 t 步采样落盘
    Out_t ← PostProcessAndCommit(S_t)                     // 正式提交序列、KV、MTP 与统计状态
end if

// 阶段 3：汇合最新状态并发射当前步采样
if 阶段 1 执行了设备长度修正 then
    WaitEvent(length_ready_evt)                           // 回读设备算出的最新输入长度
    RefreshSamplingMetadata(B_{t+1}, committed_state)     // 同步结构化状态机、MTP 槽位等字段
end if
LaunchSample(B_{t+1})                                     // 禁止隐式同步
E_{t+1} ← RecordEvent()
ReleaseDeferredResources()                                // 回收上一轮延迟释放的池化对象

// 阶段 4：缓存本步在途状态，交付上步输出
S_{t+1} ← {batch: B_{t+1}, sample_done_evt: E_{t+1}, ...}
return Out_t
```

### 2.3 核心机制详解

#### （1）跨步批次重映射（Batch Remap）

连续两步之间，批次内的请求集合与排列顺序会动态变化。例如第 $t$ 步批内为 `[ReqA, ReqB]`，第 $t+1$ 步时 `ReqB` 结束而 `ReqC` 新进入，批内变为 `[ReqA, ReqC]`。第 $t$ 步的采样输出仍按旧槽位顺序驻留在显存中，因此主机在发射前向之前会比对两步的序列 ID，构建一张轻量级跨步映射表 $R$：

- **延续序列（$R[i] = j \ge 0$）**：当前第 $i$ 条序列对应上一步的第 $j$ 号槽位，其输入 token、置信度与实际草稿接受数均从显存第 $j$ 槽位读取；
- **新增或填充序列（$R[i] = -1$）**：当前第 $i$ 条序列为新加入请求或图补齐槽位，直接消费主机传入的初始输入。

若两步之间没有任何序列交集，则无需跨步拼接，直接走常规主机输入路径。

#### （2）设备侧长度修正与显存内拼词

当开启投机解码（MTP，设单步最大草稿数为 $K$，则最大输入宽度为 $K+1$）时，主机在调度第 $t+1$ 步时只能按最坏情况暂估长度。设备侧在开算前通过两个轻量算子完成精确修正与输入拼装：

```text
Algorithm 2: 设备侧长度修正与显存内拼词
Input : 跨步映射 R、主机基线长度 base_k[i]、上步显存置信度 conf[j]、上步实际接受草稿数 acc[j]、
        上步显存输出 tokens_prev[j]、新序列主机输入 tokens_fresh[i]、全局预算 total_q
Output: 修正后的输入长度 q[i]、累计 KV 长度 k[i]、扁平输入张量 input_ids

// 1. 变长 MTP 配额分配（仅开启变长验证时）
if 启用 MTP 变长调度 then
    基于 conf[R[i]] 计算各延续序列的累积接受概率
    通过全局 Top-K 将 (total_q - batch_size) 个草稿配额分配给高置信度序列 → 得到精确 q[i]
    异步写回 q[i] 至主机锁页内存并记录 length_ready_evt
end if

// 2. 精确修正累计 KV 长度
for each 序列 i in batch (并行) do
    k[i] ← base_k[i] + q[i]                               // 加上本步真实输入长度
    if R[i] = j ≥ 0 then
        k[i] ← k[i] - (K - acc[j])                        // 扣回第 t 步未命中的草稿数
    end if
end for

// 3. 显存内直连拼词（D2D Gather）
for each 序列 i in batch (并行) do
    if R[i] = j ≥ 0 then
        从 tokens_prev[j] 读取主模型采样 token 与新预测草稿，按 q[i] 写入 input_ids
    else
        从 tokens_fresh[i] 拷贝初始输入写入 input_ids
    end if
end for
```

**数值推导示例**：设最大草稿数 $K = 3$（单步最多送入 $1 + 3 = 4$ 个 token）。
1. 第 $t-1$ 步结束后，某序列已提交 KV 长度为 **100**；第 $t$ 步送入 4 个 token，调度器按乐观上界计入 4 个在途 token。
2. 调度第 $t+1$ 步时，主机假设第 $t$ 步 3 个草稿全部命中，且为第 $t+1$ 步暂估输入宽度 4，得到暂估累计长度 $100 + 4 + 4 = 108$；传给设备前先剥除暂估宽度 4，得到基线 `base_k = 104`。
3. 第 $t+1$ 步开算前，设备变长算子为本步分配输入长度 $q = 3$，加上基线得到 $104 + 3 = 107$；同时显存记录显示第 $t$ 步实际仅接受 2 个草稿（有 $3 - 2 = 1$ 个草稿未命中），扣回 1 后得到精确的累计 KV 长度 **$106$**（即 $100$ 历史 + 第 $t$ 步有效 $3$ + 第 $t+1$ 步输入 $3$）。

修正后的长度与拼好的输入张量直接在显存中原地生成注意力元数据。配合图模式的**设备侧共享输入存储**，图重放前不再需要将整套元数据从主机拷贝到设备，进一步消除了发射开销。

#### （3）乐观预留、延迟状态提交与抢占丢弃

两步并发在途要求调度器在“最坏预留”与“异常回退”两个方向上都保持严格一致：

- **最坏上界预留**：为序列分配物理 KV 块时，按以下上界计算所需块数：
  $$\text{base} = \max(\text{len}_{\text{seq}},\; \text{len}_{\text{committed}} + 1 + \text{len}_{\text{inflight}}), \quad \text{lookahead} = \max(K_{\text{seq}},\; \text{future\_tokens})$$
  同时，运行时最大位置上限额外预留一轮在途跨度，确保两步并发时物理块与位置索引（如 RoPE 缓冲）均不越界。
- **延迟状态提交**：第 $t$ 步后处理到达后，先按本步送入宽度推进缓存位置，统计实际接受的草稿与新生成 token 数，再将有效长度正式提交至已提交 KV 计数，未命中的草稿不计入有效缓存。
- **在途被抢占时的过期结果丢弃**：若第 $t$ 步仍在途时，第 $t+1$ 步因 KV 空间不足触发抢占重算，调度器会立刻释放该序列的全部 KV 块表、清空滚动状态并将其退回等待队列。当延迟的第 $t$ 步后处理最终执行时，系统检测到该序列已处于“等待队列且块表为空”的重算态，便直接丢弃第 $t$ 步的过期输出并跳过状态提交，防止旧步结果污染已重置的序列或破坏跨步配对计数。
- **对象延迟释放**：每步后处理产出的输出对象与池化元数据在返回当步仍可能被上层调用方读取，引擎将其回收延后一轮，放到下一步发射采样后的同步窗口中集中释放。

---

## 三、Prefill 阶段 ZOS 扩展原理

### 3.1 扩展 Prefill 异步重叠的动因与关键差异

早期实现中，一旦遇到 Prefill 步骤，引擎就会退化回同步阻塞等待。这在两类高频场景下会造成明显的设备气泡：

1. **Chunked Prefill**：长 Prompt 被切分为多个连续分块（Chunk）执行时，相邻分块之间每步都会阻塞等待主机后处理；
2. **P/D 分离架构中的 Prefill 节点**：P 节点持续运行 Prefill，不支持异步重叠意味着 P 节点完全无法享受 ZOS 收益；此外，混跑实例在最后一个 Prefill 分块切换到首步 Decode 时也会产生等待气泡。

将 Prefill 统一纳入 ZOS 流水后，它与 Decode 共用同一套延迟后处理节奏，但因两阶段状态机不同，Prefill ZOS 必须额外处理三项差异：

- **无草稿预测，但需衔接首 token**：Prefill 阶段没有投机草稿，主机计算的输入与 KV 长度本身就是精确值，无需设备侧重算长度；但在最后一个分块结束、紧接首步 Decode 时，首步 Decode 仍需直接从显存读取 Prefill 刚刚采出的首 token（$t_0$）。
- **队列归属在在途窗口期内悬空**：Decode 序列始终留在运行队列中；而 Prefill 序列在同步模式下需等到后处理末尾，才根据是否完成全部分块决定退回等待队列头部还是进入运行队列。开启异步后，第 $t$ 步后处理尚未执行，若调度器不提前接管归队，第 $t+1$ 步调度时在等待队列和运行队列中都找不到这条在途序列。
- **更严格的安全边界**：Prefill 在途期间设备流正在读写本地 KV 块、滑窗状态槽与多模态共享内存，在空闲排空、请求中止（Abort）以及末块刚入运行队列就被抢占时，必须严格保护内存与状态一致性。

### 3.2 Prefill 在途调度流水与跨步时序

```mermaid
sequenceDiagram
    participant ENG as 推理引擎 (Host)
    participant SCH as 调度器 (Host)
    participant WRK as 执行器 (Host)
    participant DEV as 计算流 (Device)

    Note over ENG,DEV: Step t：执行 Prefill（中间分块或最后一个分块）
    ENG->>SCH: 调度 Step t
    SCH->>SCH: 登记在途 Prefill 名单、步号与在途长度
    SCH-->>ENG: Prefill 批次 (t)
    ENG->>WRK: 提交 Prefill Step t
    Note right of WRK: Prefill 长度精确，跳过设备长度修正
    WRK->>DEV: 常规输入打包 + 发射 Forward(t) + Sample(t)
    WRK-->>ENG: 缓存 Step t 在途状态

    Note over ENG,DEV: Step t+1：Step t 尚未提交，衔接下一分块或首步 Decode
    ENG->>SCH: 调度 Step t+1 入口
    SCH->>SCH: 序幕提前推演归队（未完回等待队头，已完进运行队列）
    SCH-->>ENG: 下一分块或首步 Decode 批次 (t+1)
    ENG->>WRK: 提交 Step t+1
    alt Step t+1 为首步 Decode
        WRK->>DEV: 跳过长度修正，仅建立映射并在显存读取 Prefill 首 token (t0)
    else Step t+1 为下一段 Prefill 分块
        WRK->>DEV: 常规输入打包 + 发射 Forward(t+1)
    end
    par 设备算 Forward(t+1) 与 主机提交 Step t 并行
        DEV->>DEV: 执行 Forward(t+1)
    and
        WRK->>DEV: 等待 Step t 采样事件完成
        WRK->>ENG: PostProcess(t) 提交状态 [检测到已提前归队，跳过重复入队]
    end
    WRK->>DEV: 发射 Sample(t+1)
    WRK-->>ENG: 返回 Step t 输出
```

### 3.3 核心机制与边界保护

#### （1）长度修正跳过与首步 Decode 轻量衔接

- **Prefill 本身跳过设备修正**：所有 Prefill 步均跳过设备侧长度修正与显存拼词，走常规输入打包路径。
- **末块 Prefill 到首步 Decode 的轻量过渡**：当上一步为 Prefill、当前步为首步 Decode 时，执行器关闭设备侧长度重算（因为上一步没有草稿接受数误差，主机计算的初始 Decode 长度已经精确），仅保留跨步映射与上一步采样结果指针，让显存拼词算子直接把 Prefill 采出的首 token（$t_0$）无缝拷入首步 Decode 的输入张量。
- **冷启动兼容**：首步 Decode 尚未产生上一轮真实 MTP 草稿，输入准备与变长调度模块会显式区分“上一步是否为 Decode”，避免将末块预填的占位草稿误当作真实草稿而虚增首步预算。

#### （2）提前推演归队、双步滑动窗口与幂等提交

为解决在途 Prefill 队列悬空及连续分块并发重叠的问题，调度器采用**“在途登记 → 序幕提前归队 → 后处理幂等去重”**三步机制，并用两个在途计数器（总在途长度 `total_inflight` 与最近一步在途长度 `last_inflight`）维护连续分块的滑动偏移：

```text
Algorithm 3: Prefill ZOS 提前归队、双步偏移维护与幂等状态提交
State : 在途名单 inflight_list、在途步号 inflight_step_id、
        每条序列的 (committed_len, total_inflight, last_inflight)

// 1. 调度入口：若存在上一步在途 Prefill，先按预期进展提前归队
Procedure SchedulePrologue():
    if inflight_list = ∅ then return
    for each seq in inflight_list do
        if seq 已终止 then
            放入 running 交由常规清理
        else
            expected_len ← seq.committed_len + seq.last_inflight
            if expected_len 已覆盖全部 Prompt (最后一个分块) then
                放入 running（若启用 MTP 则预填占位草稿，支持本轮直接调度首步 Decode）
            else
                推回 waiting 队头（紧随其后的分块切分起点为 committed_len + total_inflight）
            end if
        end if
    end for
    清空 inflight_list 与 inflight_step_id

// 2. 延迟后处理：幂等状态提交与滑动窗口扣减
Procedure CommitPrefillOutputs(step_outputs):
    if seq 已处于「等待队列且块表为空」(末块进入 running 后被抢占重算) then
        丢弃本步过期输出，跳过状态提交
        return
    end if
    already_requeued ← (step_outputs.step_id ≠ inflight_step_id)
    if not already_requeued then
        清空 inflight_list，按常规逻辑将序列放回 waiting 或 running
    end if
    seq.committed_len ← seq.committed_len + step_outputs.chunk_len
    // 滑动窗口扣减在途计数（最多两步并发在途）
    if seq.total_inflight == seq.last_inflight then
        seq.total_inflight ← 0;  seq.last_inflight ← 0    // 仅本步在途，全部归零
    else
        seq.total_inflight ← seq.last_inflight            // 仍有下一步在途，收窄为下一步宽度
    end if
```

**双 Chunk 连续重叠走查**：假设一条 2000 token 的 Prompt 切分为两段 1000 token 的分块连续执行：
1. **调度 Chunk 1 后**：`committed = 0`，`total_inflight = 1000`，`last_inflight = 1000`。
2. **调度 Chunk 2 时**（Chunk 1 尚未提交）：序幕将序列推回等待队头，切分起点为 $0 + 1000 = 1000$；调度完 Chunk 2 后：`total_inflight = 2000`，`last_inflight = 1000`。
3. **Chunk 1 延迟提交时**：已提交长度推进至 $1000$；因 `total_inflight != last_inflight`，系统将 `total_inflight` 收窄为 `last_inflight`（$1000$）。任意时刻 `committed + total_inflight` 均精确等于真实累计进度（$1000 + 1000 = 2000$）。

#### （3）三类安全边界保护

1. **未完成计数与空闲排空（Flush）**：调度器将仍在途的 Prefill 序列计入未完成请求总数，防止引擎因等待队列和运行队列短暂为空而提前退出；当无本地可运行请求或服务准备停机时，显式排空尾批在途请求并交付全部输出。
2. **中止请求（Abort）前强制排空**：若待中止请求仍在 Prefill 在途名单中，设备流可能仍在写入其 KV 块、滑窗状态槽或多模态共享内存。引擎必须先执行一次排空等待在途写入落定，同时克隆保留同批其他正常序列的输出（避免被对象池复写），随后再安全释放被中止请求的资源。
3. **末块在途被抢占保护**：若最后一个 Prefill 分块经序幕进入运行队列后，在紧接着的首步 Decode 调度中因显存不足被抢占重算，延迟到达的 Prefill 后处理同样通过“等待队列且块表为空”的特征识别重算态，直接丢弃该步输出，防止已缓存长度被旧结果错误推进。

### 3.4 Decode ZOS 与 Prefill ZOS 机制对比

| 维度 | Decode 阶段 ZOS | Prefill 阶段 ZOS（扩展） |
|---|---|---|
| **后处理重叠时机** | 延迟到下一步前向之后、采样之前 | 与 Decode 统一：同样延迟到下一步前向之后 |
| **设备侧长度修正** | 执行变长配额分配与 KV 长度扣减 | Prefill 本身跳过；紧随其后的首步 Decode 仅做映射与首 token 拼词，不重算长度 |
| **输入构造方式** | 老序列直接在显存内 D2D 拼接上一步输出 | Prefill 走常规主机打包；首步 Decode 在显存内直接读取 Prefill 采出的首 token |
| **在途队列管理** | 序列始终留在运行队列，按最大步幅计入在途长度 | 登记在途名单与步号；下一轮调度入口提前推演归队，后处理按步号幂等去重 |
| **多步并发在途控制** | 按“已提交 + 在途 + 投机宽度”上界预留物理块 | 维护双步滑动窗口（总在途 / 最近一步在途），精确推进连续分块偏移 |
| **Abort 与抢占边界** | 抢占重算后在后处理阶段识别重算态并丢弃过期提交 | 命中在途 Prefill 的 Abort 必须先排空并克隆保留同批正常输出；末块被抢占同样丢弃过期提交 |

---

## 四、DeepInfer 工程实现与源码剖析

理解了上述算法与设计原理后，再看 DeepInfer 的代码落点就会非常清晰。整个 ZOS 体系收束为四层协作链路：**Engine 控制层 → Scheduler 排班层 → Worker 流水层 → Device 执行层**。

### 4.1 架构分层与核心类图

```mermaid
classDiagram
    class LLMEngine {
        +step()
        +post_process()
        +pre_sampler_sync()
        +flush_inflight_reqs()
        +abort_request()
    }

    class DeferredRelease {
        +collect_sequence_metadata()
        +collect_request_outputs()
        +release()
    }

    class Scheduler {
        +deque waiting
        +deque running
        +vector _prefill_inflight
        +int64 _prefill_inflight_step_id
        +schedule()
        +_schedule_zos_prologue()
        +process_outputs()
    }

    class Sequence {
        +KvCacheState cache
        +SequenceScheduleState schedule
        +get_num_blocks()
    }

    class SequenceScheduleState {
        +int total_inflight_tokens
        +int last_inflight_tokens
        +start_inflight_step()
        +finish_inflight_step()
    }

    class Worker {
        +WorkerStepState prev_step_state
        +execute_model_step()
        +_correct_seqlens_qk()
        +_post_process_step()
        +flush_inflight_reqs()
    }

    class WorkerStepState {
        +SchedulerOutputs scheduler_outputs
        +SamplerOutput sampler_output
        +bool is_prompt
        +Event sample_end_evt
    }

    class MetadataZOS {
        +Tensor remap
        +Tensor seqlens_q
        +Tensor seqlens_k
        +Tensor prev_sampled_token_ids
        +Tensor prev_num_accepted_tokens
    }

    class ModelRunner {
        +execute_main_model()
        +execute_sample()
        +post_process()
    }

    class CudaGraphRunner {
        +bool input_on_device
        +replay()
    }

    LLMEngine *-- DeferredRelease
    LLMEngine *-- Scheduler
    LLMEngine --> Worker
    Scheduler o-- Sequence
    Sequence *-- SequenceScheduleState
    Worker o-- WorkerStepState
    Worker --> MetadataZOS
    Worker *-- ModelRunner
    ModelRunner *-- CudaGraphRunner
```

### 4.2 Decode ZOS 关键实现落点

- **四阶段流水编排**：`Worker.execute_model_step()` 持有上一步状态 `prev_step_state`（类型为 `WorkerStepState`），统一驱动 Algorithm 1 的四个阶段。前向发射与采样发射均处于 `forbid_cuda_sync()` 上下文保护下，任何隐式设备同步都会直接报错暴露；阶段 2 的 `sample_end_evt.synchronize()` 与阶段 3 回读长度的 `ready_evt.synchronize()` 均为事件级同步，确保主机只等待对应锚点而不会阻塞在 `Forward(t+1)` 上。
- **跨步映射与设备侧输入准备**：
  - 主机侧通过 C++ `prepare_zos_inputs()` 构建锁页映射表与基线长度，由异步拷贝流送入设备；
  - 设备侧由 TileLang 算子链完成长度修正（变长配额分配 + KV 长度扣减）、显存内 D2D 拼词（含可选 Engram 特征拼接）以及注意力元数据的原地构造（入口为 `prepare_decode_v4_zos()`），算出的新输入长度通过映射锁页内存异步写回主机；
  - `MTPVarlen::schedule()` 在主机侧依据 `schedule_cnt == process_cnt + 1` 识别滞后窗口，用 $N-2$ 轮历史接受率确定全局总预算。
- **CUDA Graph 零拷贝重放**：开启 ZOS 后，`CudaGraphRunner` 以 `input_on_device=True` 初始化。图捕获阶段直接让图绑定显存与设备侧元数据来源共享同一块存储，运行时原地更新后即可直接 `replay()`，省去常规模式下整套元数据的 H2D 拷贝。
- **采样前汇合与延迟释放**：阶段 2 提交完第 $t$ 步状态且阶段 1 的长度回读事件就绪后，C++ `update_metadata_for_sampling_zos()` 调用 `SequenceMetadata::refresh_for_sampling()` 将最新提交的采样相关状态刷新至当前元数据。随后 `LLMEngine.pre_sampler_sync()` 触发 `DeferredRelease.release()` 回收上一轮延后清理的池化对象与引用。

> **参考源码**
> - 流水编排与状态容器：`DeepInfer/deepinfer/worker/worker.py`、`DeepInfer/deepinfer/worker/zos_status.py`
> - C++ 映射、变长预算与采样刷新：`DeepInfer/csrc/engine/zos.cpp`、`DeepInfer/csrc/engine/mtp_varlen.hpp`、`DeepInfer/csrc/engine/sequence.hpp`
> - 设备侧算子与图重放：`DeepInfer/deepinfer/model_executor/input_metadata/prepare_tensor_input_zos.py`、`DeepInfer/deepinfer/model_executor/layers/tilelang_ops/`、`DeepInfer/deepinfer/worker/cuda_graph_runner.py`
> - 延迟释放：`DeepInfer/deepinfer/engine/llm_engine.py`（`DeferredRelease`）

### 4.3 Prefill ZOS 关键实现落点

- **Worker 侧分支切换**：`Worker.execute_model_step()` 对 Prefill 步直接跳过 `_correct_seqlens_qk()`；当上一步为 Prefill、本步为首步 Decode 时，`_correct_seqlens_qk()` 置 `need_gpu_qk_correction=False` 并以 `nextn=0` 构造 `MetadataZOS`，仅保留跨步映射与首 token 指针。同时，`prepare_token_inputs()` 通过 `bootstrap` 标志放行无草稿冷启动，`MTPVarlen::schedule()` 通过 `prev_step_is_decode` 过滤末块预填的占位草稿。
- **Scheduler 侧在途追踪与序幕**：`Scheduler::schedule()` 在非 `COMPLETION` 引擎的 Prefill 步末尾登记 `_prefill_inflight` 与 `_prefill_inflight_step_id`；下一轮入口调用 `_schedule_zos_prologue()` 提前归队；延迟执行的 `Scheduler::process_outputs()` 比对步号设置 `prologue_done` 实现幂等去重，并通过 `SequenceScheduleState::finish_inflight_step()` 维护双步滑动窗口。
- **边界保护落点**：
  - `Scheduler::get_num_unfinished_seqs()` 计入 `_prefill_inflight.size()`；离线入口 `LLM._run_engine()` 与在线核心 `EngineCore._advance()` 在连续步进时传 `flush_worker=False`，空闲或停机时通过 `has_deferred_outputs()` 触发 `flush_inflight_reqs()`；
  - `LLMEngine.abort_request()` 命中 `prefill_inflight` 时先调用 `flush_inflight_reqs()` 并经 `_clone_abort_outputs()` 保留同批正常输出，再调用 C++ `abort_sequence()`（C++ 侧亦以 `TORCH_CHECK` 兜底）；
  - `process_outputs()` 与 `process_MTPInfo()` 均以 `status == SequenceStatus::WAITING && block_table.empty()` 识别抢占重算态并跳过状态提交。

> **参考源码**
> - Worker 衔接：`DeepInfer/deepinfer/worker/worker.py`、`DeepInfer/csrc/engine/zos.cpp`
> - Scheduler 在途追踪与抢占保护：`DeepInfer/csrc/engine/scheduler.hpp`、`DeepInfer/csrc/engine/sequence.hpp`
> - Abort 排空与入口控制：`DeepInfer/deepinfer/engine/llm_engine.py`、`DeepInfer/deepinfer/entrypoints/llm.py`、`DeepInfer/deepinfer_custom/entrypoints/engine_core.py`
> - 单元测试：`DeepInfer/tests/engine/test_prefill_zos.py`

### 4.4 系统级配套配置与运行约束

开启环境变量 `DEEPINFER_ZERO_OVERHEAD_SCHEDULING=1` 后，外围链路同步启用三项配套约束，防止辅助逻辑破坏异步重叠：

1. **DP 集合通信切至 Gloo CPU 组**：多卡数据并行下，各卡调度器的步型投票、MTP 全局预算对齐与完成度探测切换至 `PG.cpu_data_parallel_group()`，避免抢占或阻塞设备计算流。
2. **位置上界预留**：`ModelConfig._get_runtime_max_model_len()` 将 `scheduler_overhead` 从 `nextn` 扩大至 `nextn + (nextn + 1)`，覆盖两步并发在途时的位置索引上限。
3. **非阻塞计时与真实步长统计**：后处理阶段以 `non_blocking=True` 刷新设备计时器，避免统计打点引入隐式同步；由于单步输出延迟一轮交付，`StatsLogger._collect()` 改用相邻两次 `step()` 的真实间隔 `last_step_interval` 计算吞吐指标，防止延迟回调导致统计失真。

> **参考源码**
> - 开关与参数：`DeepInfer/deepinfer/environ.py`、`DeepInfer/deepinfer/engine/arg_utils.py`、`DeepInfer/deepinfer/config.py`
> - DP CPU 组与统计：`DeepInfer/deepinfer/engine/llm_engine.py`、`DeepInfer/deepinfer/worker/model_runner.py`、`DeepInfer/deepinfer/engine/stats_logger.py`

### 4.5 核心源码导览表

| 分层 | 文件路径 | 核心职责 |
|---|---|---|
| Engine 控制层 | `DeepInfer/deepinfer/engine/llm_engine.py` | 调度步进、回调注入、`DeferredRelease`、`abort_request` 先行排空、`flush_inflight_reqs` |
| Scheduler 排班层 | `DeepInfer/csrc/engine/scheduler.hpp`、`sequence.hpp` | `_prefill_inflight`、`_schedule_zos_prologue`、`prologue_done`、`SequenceScheduleState`、在途块预留与抢占丢弃 |
| Worker 流水层 | `DeepInfer/deepinfer/worker/worker.py`、`zos_status.py` | `execute_model_step` 四阶段流水、`_correct_seqlens_qk`、`WorkerStepState`、`MetadataZOS` |
| C++ 准备与变长调度 | `DeepInfer/csrc/engine/zos.cpp`、`mtp_varlen.hpp` | 跨步映射准备、采样前元数据刷新、双代 MTP 预算与 `prev_step_is_decode` 区分 |
| Device 执行层 | `DeepInfer/deepinfer/model_executor/input_metadata/prepare_tensor_input_zos.py`、`cuda_graph_runner.py` | 设备侧长度修正与 D2D 拼词算子编排、`input_on_device` 共享显存零拷贝图重放 |
