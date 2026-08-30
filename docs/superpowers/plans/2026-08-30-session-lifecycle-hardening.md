# 会话生命周期与桌面端重连加固实施计划

> **执行方式：** 按 `superpowers:executing-plans` 逐任务执行；每个行为改动先用 TDD 做 RED，再实现 GREEN。

## 目标

修复两个会话生命周期风险：

1. app-server 在 turn 执行期间仍接受 `session.start`，会替换正在运行的会话；后台线程读取可变字段后，旧轮次可能写入新会话。
2. Windows 桌面端重启后清掉当前会话身份，且重启期间不稳定地产生断开→连接状态，导致 renderer 无法可靠恢复原会话。

完成后要求：

- 正在执行 turn 时，新的 `session.start` 明确返回 `turn in progress`，不替换活动会话。
- turn worker 固定使用启动该轮时的 `SessionRunner` 与 session id，不依赖可变全局字段。
- 后端退出、重启都先进入 disconnected，再进入 connected；重启保留当前会话 id，renderer 能重新 initialize、startSession 并 resume。
- 现有 Java、Vitest、TypeScript 回归不退化。

## Task 1：app-server 防止会话替换并固定 turn 上下文

**产物确认：** 开工前确认 `AppServer.java` 当前没有 turn 期间的 `session.start` 守卫，并确认测试目录没有覆盖该场景的用例。

1. 在 `AppServerSessionTest` 增加一个可控的 fake runner：`runTurn` 用 latch 阻塞，记录实际执行 runner、persist 次数和 session id。
2. 编写回归测试：启动会话 A，提交 turn，等待 worker 已进入；再提交 `session.start`，精确断言返回 `-32000` / `turn in progress`，并断言会话 A 仍负责该轮。
3. 运行该单测，确认现状精确变红（RED）。
4. 在 `handleSessionStart` 中检查 `turnThread.isAlive()`，活动轮次期间拒绝替换会话，并写中文注释说明这是为了避免后台轮次写入新会话。
5. 在 `handleTurn` 创建 worker 前捕获 `SessionRunner`、session id 与 renderer；worker 全程使用捕获值，避免读取可变字段。
6. 重新运行该单测与相关 `AppServer*` 单测，确认 GREEN。

## Task 2：桌面端重启/断开状态保持可恢复

**产物确认：** 开工前确认 `wraith:restartBackend` 当前会清空 `currentSessionId`，且现有“重连后恢复”E2E 没有真正调用重启。

1. 将 shell E2E 的重连用例改成真实流程：完成一轮并得到活动会话，调用 preload 的 `window.wraith.restartBackend()`，等待新的 `session.start` 与 `session.resume` 记录，断言原 session id 被恢复。
2. 运行该 E2E，确认当前实现不能满足断言（RED）。
3. 修改主进程生命周期：替换/重启旧 backend 前先广播 disconnected、设置 `backendConnected=false`、拒绝旧 RPC；新进程建立后再广播 connected。
4. 重启时保留 `currentSessionId` 与 workspace 上下文，只清理本轮 turn id；让 renderer 的 disconnected→connected effect 负责重新 initialize/startSession/resume。
5. 必要时补充纯函数/状态测试，确保断开事件幂等，旧进程退出事件不会把新进程标成 disconnected。
6. 运行该 E2E、相关 renderer/Vitest 测试与 TypeScript 检查，确认 GREEN。

## Task 3：文档与全量验证

1. 在 Windows 开发文档记录“后端重启会保留当前会话并自动恢复；重启期间输入会暂时不可用”的可观察行为与手工验收步骤。
2. 按仓库硬规矩运行：
   - `mvn -DskipTests=false test`
   - `cd desktop && npx vitest run`
   - `cd desktop && npx tsc --noEmit`
3. 检查 `git diff`，确认没有 `.env`、`target/` 或临时文件。
4. 提交信息使用中文并说明原因。
