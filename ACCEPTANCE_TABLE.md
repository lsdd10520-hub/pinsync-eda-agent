# PinSync 目标验收表

> 对应【报名立项】核心目标与交付核验要求，逐项列出用户任务、EDA 接入方式、测试场景及可复现验收命令。

| 编号 | 立项目标 | 用户任务与接入方式 | 测试案例 / 验证场景 | 运行命令 | 预期可核验输出 |
| :---: | :--- | :--- | :--- | :--- | :--- |
| **G1** | `.eprj3` 原理图原生解析 | 直接读取 `.eprj3` 文件夹与 `.esch2` 日志流，按 `ticket` 归并、变换引脚绝对坐标并构建并查集连通图 | Case 1 / Case 2 / Case 3 全部 `.eprj3` 工程 | `node bin/pinsync.js audit examples/case1-stm32-audit-fix` | 准确提取全部器件位号、LCSC 编号、引脚编号及网络列表 |
| **G2** | 跨协议电气与语义审查 | 结合 `STM32F103` / `ESP32-S3` / `CH32V203` 规格库审查跨电压域、UART 未交叉、I2C 缺上拉、BOOT0/EN 悬空、引脚冲突 | **异常场景**：Case 1（含 4 处人为植入缺陷）<br>**正常场景**：Case 2（规范设计） | `npm run audit:case1`<br>`node bin/pinsync.js audit examples/case2-esp32s3-codegen` | Case 1 精准检出 4 类错误；Case 2 审查通过（0 致命/严重错误） |
| **G3** | CLI 自动修复与 ERC 闭环 | 通过 `lceda-pro` CLI 无头会话调用 `SCH_Source*` 接口写入补丁，`waitForPersistReady` + `SCH_Drc.check` 复验 | Case 1 临时副本一键修复 | `npm test`（Test 1）或 `node bin/pinsync.js fix <副本> --apply-cli` | 自动断开 PA0 误接 5V、交叉交换 CH340 串口、补充 I2C 上拉与 BOOT0 下拉，ERC 错误=0 |
| **G4** | 原理图直出嵌入式代码 | 根据主控外设拓扑识别 LED 有效电平、按键、I2C、UART、ADC，生成 `board_pins.h` 与驱动初始化骨架 | Case 2（`espidf` / `arduino`）<br>Case 3（`stm32hal`） | `npm run codegen:case2` | 输出 `board_pins.h`、`board_init.*` 与 `HARDWARE_PINOUT.md`，引脚与原理图 100% 一致 |
| **G5** | 改版挪脚与软硬联动同步 | 通过 `lceda-pro` CLI 增量重映射引脚（`PA5 -> PA6`）并拦截被占用引脚异常，同步更新固件与 `ECO_CHANGELOG.md` | **正常场景**：Case 3 改版同步<br>**异常场景**：挪脚至已占用的 `PB0` | `npm test`（Test 3）与 `npm run remap:case3` | `.esch2` 与 `board_pins.h` 同步变为 `PA6`/`GPIO_PIN_6`，输出 ECO 对比单；冲突挪脚被拦截 |
| **G6** | 多厂商大模型横向实测 | 同一组测试案例切换不同厂商模型接口运行解读与调试要点，记录耗时、模型名与通过状态 | 配置 `.env` 中的厂商 API Key 后批量实测 | `npm run benchmark` | 在 `runs/model-verification-log.json` 输出各厂商实测日志与对比表 |
| **G7** | Web Studio 可视化工作台 | 浏览器可视化展示 LQFP-48 / ESP32-S3 引脚着色图、CLI 一键修图、多平台代码生成与交互式 ECO 演示 | 沙箱隔离运行 Case 1/2/3 与冲突拦截演示 | `npm run ui`（访问 `http://127.0.0.1:3456`） | 交互式引脚 SVG 实时高亮隐患与更新状态，`examples/` 原始工程不受污染 |
| **G8** | 标准 stdio MCP 服务 | 作为标准 MCP 工具服务器暴露 5 个硬件工程工具，支持 Antigravity / Cursor / Claude Desktop 挂载 | JSON-RPC `initialize` → `tools/list` → `tools/call` | `npm run mcp` 或 `npm test`（Test 4） | 返回 5 个完整 JSON Schema 工具并可执行 `.eprj3` 真实审查与改图 |
