# dsh-active-workspace-pin

让 DeepSeek Harness 自动把正在进行的工作区排在侧栏最前面。一轮开始、一轮结束、宿主刚启动或最近会话被扫描到时都会更新顺序，其它工作区的相对次序保持不变。

## 当前内核兼容性

- 已验证内核：`@deepseek-ai/dsh` **0.4.0-rc.1**（安装目录内 `cordis` 4.3.0）。
- `package.json` 声明 `engines.dsh: "^0.4.0-rc.1"`：接受 `0.4.0-rc.1` 及以上的 `0.4.x`，拒绝更早的预发布和 `0.5.x`（0.x 的 caret 上界是 `<0.5.0-0`）。宿主 `dsh-app-boot` 的 `evaluatePluginCompatibility` 读取该字段。
- 工作区存储域升级为 v3 后 `Workspace.path` 已移除：目录归属改读 `workspaceRegistry.environments.mainDirectory(workspace.defaultEnvironmentId)`，成员判定优先用 `workspace.accounts(sessionId)`；旧内核仍回退 `workspace.path` 与 `sessionIds`。多个工作区共用同一主目录时按 cwd 兜底会视为归属不唯一并跳过，避免误置顶。
- 会话事件仍通过 Cordis `session/event` 的全局监听收取。轮询与启动扫描改用当前的内核 API `session.readEvents(from)`（异步，返回 Promise）；仅在旧内核没有 `readEvents` 时回退到同步的 `snapshotEvents(from)`，新内核上不再调用已废弃的同步接口。
- 委托/子代理会话按当前 `SessionHeader.delegationDepth` 顶层字段识别并跳过；`origin` 与 `parentSession` 仍由内核写入。
- 置顶仍只调用 `workspaceRegistry.list()` 与 `workspaceRegistry.insertBefore(id, beforeId)`，写入失败会记日志并返回失败，不会更新本地镜像。

## 功能

- 一轮开始时立即置顶；一轮结束时延迟置顶，避免频繁移动。
- 启动阶段分多次扫描最近会话，识别当前工作区。
- 非当前工作区之间保持原有相对顺序。
- 全局写盘冷却（默认 2.5 秒）；短时间内的多次请求只保留最后一次。
- 纯 Host 半边插件，不注入 Web 半边。

## 配置

配置写在 `cordis.patch.yml`；该插件的 patch loader 会整体替换 config，因此新增键需要显式写入。

| 键 | 默认值 | 说明 |
| --- | --- | --- |
| pinOnTurnStart | true | 一轮开始时置顶 |
| pinOnTurnEnd | true | 一轮结束时置顶 |
| settleMs | 120 | 一轮结束延迟 |
| pinOnStartup | true | 启动时扫描并置顶 |
| startupScanDelaysMs | [1500,4000,10000] | 启动后扫描时点 |
| skipDelegated | true | 跳过委托的事件 |
| pollFallback | true | 事件缺失时轮询兜底 |
| pollMs | 800 | 轮询间隔 |
| cooldownMs | 2500 | 全局写盘冷却 |
| sameWorkspaceCooldownMs | 8000 | 同一工作区重复置顶冷却 |
| maxLogBytes | 2097152 | 日志文件上限 |
| log | true | 是否写日志 |
| debug | false | 是否写调试日志 |

未知键被忽略；无效数值会被钳制到下限；字符串形式的布尔值会被规范化。

## 日志与排障

- 日志路径：`<DSH_HOME>/logs/active-workspace-pin.log`。
- 加载标记：`<DSH_HOME>/logs/active-workspace-pin-loaded.json`。
- 模块加载、配置读取与事件注册是三件独立的事；排障时先看加载标记，再看日志中的 `config-invalid` 与 `session/event`。
- 事件监听需要全局模式，普通监听收不到宿主广播的会话事件。
- 当前内核上正常日志会出现 `subscribed via ctx.on`，随后是 `pin <workspace> (bus:turn/start|bus:turn/end|poll:...)` 或 `skip ...`；若出现 `session read failed`，说明该会话的 `readEvents` 抛错，插件会跳过这一轮并在下一轮重试。

## 测试

单元测试全部使用 mock 会话，不依赖宿主安装：

```bash
npm test
```

等价于 `node --test test/*.test.mjs`，覆盖轮询增量读取、异步 `readEvents`（禁止调用 `snapshotEvents`）、委托会话跳过、并发冷却、日志轮转、配置校验、旧实例 disposer 等。

针对当前内核的真实契约与集成检查是独立脚本，不属于默认 `npm test`：

```bash
npm run test:kernel -- "D:/Agent/DeepSeek Harness/resources/app/dsh/node_modules"
# 或直接指定：
node test/kernel-contract.mjs "D:/Agent/DeepSeek Harness/resources/app/dsh/node_modules"
# 也可设 DSH_KERNEL_DIR 指向同一 node_modules 目录
```

脚本从给定目录加载真实 `dsh-app-boot`、`cordis`、`dsh-session-store`、`dsh-session`、`dsh-session-data`、`dsh-workspace`：用宿主自己的 `evaluatePluginCompatibility` 校验 `engines.dsh`，解析并组合 `cordis.patch.yml`，检查导出契约，再用真实 Cordis 上下文、真实 `SessionStore` 与真实 `Session` 跑一轮“预存会话启动扫描 + 真实事件总线置顶 + 委托会话跳过 + Fiber 释放后不再写入”。`SessionStore` 的持久化依赖在脚本里用最小语义替身 `workspaceRegistry.list()/insertBefore()` 代替，以验证插件对注册表的调用顺序。不会读写安装目录或真实用户数据，临时 `DSH_HOME` 在 `finally` 中清理。

## 目录结构

```text
dsh-active-workspace-pin/
├─ host/index.js            插件主体
├─ cordis.patch.yml         配置
├─ test/
│  ├─ bugs.test.mjs         单元测试
│  └─ kernel-contract.mjs   真实内核契约/集成检查（手动运行）
├─ package.json
└─ README.md
```

## 安装

按 DSH 插件常规方式把目录加入 desktop profile 的本地依赖并列入 bundle，重启宿主即可生效。升级后请确认 profile 引用的副本与本目录版本一致。

## 许可

MIT，见 LICENSE。
