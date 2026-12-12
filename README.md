# dsh-active-workspace-pin

让 DeepSeek Harness 自动把正在进行的工作区排在侧栏最前面。一轮开始、一轮结束、宿主刚启动或最近会话被扫描到时都会更新顺序，其它工作区的相对次序保持不变。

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

## 目录结构

```text
dsh-active-workspace-pin/
├─ host/index.js      插件主体
├─ cordis.patch.yml   配置
├─ test/              测试脚本
├─ package.json
└─ README.md
```

## 安装

按 DSH 插件常规方式把目录加入 desktop profile 的本地依赖并列入 bundle，重启宿主即可生效。

## 许可

MIT，见 LICENSE。
