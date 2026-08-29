# dsh-model-failover

DSH 模型自动降级插件：套餐超限/余额不足时按**成本优先级链**自动切换模型，套餐窗口重置后自动切回——Web、桌面、IM 三端同时生效，当前对话轮立即用新模型重试，不打断服务。

**自带设置界面**：Web UI / DSH Desktop 的 设置 → **「模型切换」** 顶级 Tab（与 模型/插件/Agent 预设 同级），图形化编辑模型链与策略，保存即热生效（无需重启）。

## 典型场景

你购买了智谱 Coding Plan（5 小时滚动窗口），日常主力 GLM-5.3；超限后切到 MiniMax Token Plan 套餐；两个套餐都耗尽时落到按量付费的 deepseek-v4-flash 保底；智谱窗口重置后自动切回 GLM-5.3，重新优先消耗套餐额度。

## 设置界面

设置 → 「模型切换」顶级 Tab：

- **实时状态**：当前活动模型（顶栏）+ 每条链项内联徽标（正常 / 熔断中(剩余分钟) / 阈值(窗口翻转倒计时) / 窗口用量）+ **最近切换列表**（时间/方向/原因），5 秒自动刷新
- **一键建链**：provider 与 model 均为**受限下拉**——只能选模型页已配置的提供商及其枚举模型，从源头杜绝未注册 ID（存量非法值以 ⚠ 原样显示不静默改写；provider 未枚举到模型时退回手填）；点击已注册模型芯片即加入链尾，策略自动填充（5h 套餐窗口 + 90% 阈值 + 5h 恢复周期 + 30m 退避——与主流 Coding Plan 滚动窗口对齐，额度按套餐实填）
- **链编辑器**：每条链项支持 **套餐窗口 / 按量兜底** 模式一键切换，附自然语言策略摘要（如「窗口 5 小时内约 450 次（90%）后提前切换」）；↑↓ 调整优先级
- **全局项**：切换时通知 IM 主人、单轮降级重试上限
- **保存**：未保存更改标识 + 放弃更改；整节写入 settings.yaml（经 settings 服务校验，服务端规范化后回填），保存即热生效

配置同样可以直接改 settings.yaml 的 `model-failover:` 节（热重载，与 UI 等价）。

## 手动配置（YAML）

```yaml
model-failover:
  chain:
    - provider: glm-coding           # 主力：智谱 coding plan
      model: glm-5.3
      windowHours: 5                 # 套餐窗口（可选，启用主动提前切换）
      maxRequests: 500               # 窗口内请求额度（按套餐实际填）
      threshold: 0.9                 # 用到 90% 即主动降级，不等撞墙
      resetEveryHours: 5             # 熔断后恢复周期（无 Retry-After 头时的近似窗口）
      rebanBackoffMinutes: 30        # 恢复试探又超限？每次多等 30 分钟（自纠退避）
      unavailabilityFailover: true   # 连接失败（Connection error/超时/5xx）时也切换（默认开）
    - provider: minimax              # 第一备选
      model: minimax-text-01
      resetEveryHours: 5
    - provider: deepseek-official    # 按量兜底（永不停摆）
      model: deepseek-v4-flash
  notify: true                       # 切换时经 im-channel 推送各渠道 Owner
  maxFailoverRetriesPerTurn: 3       # 单轮降级重试上限（防连环失败死循环）
```

provider 本体在 dsh 的 llm-pi-ai（第三方 OpenAI/Anthropic 兼容端点）或内置适配器里配置，本插件只引用 `provider/model` 名字。智谱示例（settings.yaml）：

```yaml
llm-pi-ai:
  providers:
    glm-coding:
      displayName: 智谱 Coding Plan
      api: anthropic-messages          # 或 openai-completions，取决于你的接入方式
      baseURL: https://open.bigmodel.cn/api/anthropic
      apiKeyEnv: GLM_KEY
      models:
        - { id: glm-5.3, displayName: GLM-5.3 }
    minimax:
      displayName: MiniMax
      api: anthropic-messages
      baseURL: https://api.minimaxi.com/anthropic
      apiKeyEnv: MINIMAX_KEY
      models:
        - { id: minimax-text-01, displayName: MiniMax Text 01 }
```

对应 API Key 放进环境变量（或 dsh 的 credentials 管理）。

## 工作机制

- **provider 注册校验（软警告）**：链项的 provider 不在 llm 注册表（已注册 ∪ 配置声明）时，编辑器红色警示、`/status` 标注 `providerRegistered:false`、保存响应附带警告——保存始终成功（支持「先写链后配置」），但用户当场可见「请求将无法路由」；HTTP 处理器统一防逃逸包装，任何异常转 500 不逃逸（逃逸会被 cordis 升级为 fatal）
- **连接失败也切换（默认开启）**：连接类错误（dsh 稳定码 `TRANSPORT`/`TIMEOUT`/`SERVER`，实测 "Connection error" 即 `TRANSPORT`）→ 当轮立即切换下一可用项 → 该条目标记**短 TTL（60 秒）**后自动试探恢复——连不上 ≠ 套餐耗尽，不背 5 小时熔断窗口；条目级 `unavailabilityFailover: false` 可关闭
- **被动降级**：LLM 失败命中超限签名（dsh 稳定错误码 `QUOTA` / HTTP 402 / 条目自定义 `quotaPattern` 正则）→ 熔断该链项 → **当前轮立即**用链上下一个可用模型重试（`{kind:'retry'}`，守卫替换时丢弃 `reasoningEffort`，模型切换以 `request/header` change 事件落盘）
- **请求守卫**：任何指向已熔断链项的请求自动替换为活动目标；手动选择健康模型/链外模型不受干扰，配置编辑也不会重置手动选择
- **熔断粒度为 provider（设计决策）**：套餐配额是账号级的，同 provider 的条目一同熔断符合计费事实——请保持**一个 provider 一种计费方式**（套餐与按量不要混挂在同一 provider 名下）
- **窗口恢复（真实窗口 + 自纠）**：恢复时间优先取服务端 `Retry-After`，否则 `resetEveryHours`；到期后下一个真实请求即试探。退避按**耗尽回合**叠加——试探失败（到期后宽限期内又超限）视为同一回合继续叠加 `rebanBackoffMinutes`；正常服务较久后的新超限是全新回合，从基础周期起算。不依赖本地计时起点，靠服务端反馈收敛
- **通知滞回**：恢复试探失败发精准的「试探失败 + 下次试探时间」消息；同一条目多轮试探失败后，回升切换静默只记历史，抑制振荡打扰
- **切换历史**：内存环形缓冲记录最近 50 次目标变化（时间/方向/原因），status API 暴露、设置页展示——排查「为什么切」不再靠翻日志
- **主动切换**：配置了 `windowHours + maxRequests` 的链项按滚动窗口记账（窗口内首个请求为锚点），达到 `maxRequests × threshold` 提前降级，窗口翻转自动回升
- **全局默认**：活动目标变化时写 `agentDefaultModel`（settings.yaml），新会话/Web/IM/桌面全部跟随；重启后按状态文件对齐
- **持久化**：`~/.dsh/model-failover/state.json`（原子写，窗口用量实时去抖落盘）；`DSH_MODEL_FAILOVER_HOME` 可覆盖根目录
- **通知**：切换/回升/全链耗尽时推送 im-channel 各渠道 Owner（无 im-channel 则仅日志）

与 dsh-llm-retry 天然共存：QUOTA 不在其默认重试码中（同模型瞬时限流仍由它处理，跨模型降级由本插件处理）。

## 安装

```powershell
# 加入 web profile（与 dsh-memory 等插件同法）
npm install -g "@dsh-extra/dsh-model-failover@latest"   # 或 file: 本地安装
# 然后把 @dsh-extra/dsh-model-failover 加进 ~/.dsh/profiles/web/package.json 的
# dsh.profile.bundles，并在 settings.yaml 里加上面的 model-failover 配置节
```

开发联调（不动 profile）：`dsh --profile web --patch <patch.yml>`，patch 里 insert 本插件（Windows 路径用 `file:///F:/...` URL 形式）并带 config。

## 开发

```bash
npm install
npm test        # 63 个单测（状态机/持久化/判定/配置转换/模型枚举/编排层集成/真 cordis 冒烟）
npm run build   # tsc → lib/
```

## 已知边界

- 套餐窗口的**锚点是本插件记账的近似值**（窗口内首个请求），与服务商真实窗口可能有偏差；偏差由「超限熔断 + 重熔断退避」兜底自纠，最坏情况是多等一个退避周期
- 主动记账按**请求次数**计（Coding Plan 类套餐的计量方式）；按 token 计额度的套餐暂不支持主动切换，仅被动降级
- pi-ai 路径的第三方端点若返回非标准错误文案，用条目级 `quotaPattern` 正则补充识别（≤200 字符，UI 保存时校验合法性）
- 状态文件按**单进程**设计：若同机多实例共跑同一 `DSH_HOME`，熔断状态为最后写入者生效
