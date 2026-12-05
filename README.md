# PinSync 嵌入式软硬协同助手（`pinsync-eda-agent`）

#嘉立创EDA AI生态热身赛

**PinSync** 是一款面向单片机与物联网硬件开发者的 **AI Agent 与嵌入式软硬协同工具**，深度接入 **嘉立创EDA专业版 CLI（`lceda-pro`）** 与 **`.eprj3` 文件夹工程格式**。

它专门解决电子初学者和硬件工程师在画板与写代码之间最容易踩的三大痛点：
1. **原理图“暗病”审不出来**：传统 ERC 只检查线连没连上，查不出“I2C 忘加 4.7kΩ 上拉电阻”、“串口 TX 连 TX 没交叉”、“把 5V 电源/信号直接怼进 3.3V 非耐压引脚”、“BOOT0/EN 悬空导致板子时好时坏”。
2. **对照原理图手敲引脚代码容易眼花**：从 `.eprj3` 拓扑自动提取外设引脚映射，一键生成 `STM32 HAL` / `ESP-IDF` / `Arduino` 的 `board_pins.h` 与初始化源码。
3. **硬件改版挪脚后忘了改固件**：支持自然语言或指令驱动 `lceda-pro` CLI 在原工程上修改引脚连线、自动重跑 ERC，并同步更新固件头文件与 **ECO 变更对照单**。

---

## 一、环境要求与快速安装

1. **运行环境**：Node.js `>= 18.0.0`（零第三方 npm 依赖，`git clone` 后开箱即用）。
2. **嘉立创EDA专业版桌面客户端**：`v4.1.70` 及以上（推荐最新版，实测基于 `v4.1.123`）。
   - 如果 `lceda-pro` 未在系统 `PATH` 中，程序会自动扫描常见安装目录；也可在 `.env` 中设置 `LCEDA_PRO_PATH`。
3. **配置模型 API（可选，用于 AI 诊断解读与多模型横向对比）**：
   ```bash
   cp .env.example .env
   # 编辑 .env，填入你持有的厂商 API Key（例如 DEEPSEEK_API_KEY=...）
   ```
   > 安全提示：`.env` 已列入 `.gitignore`，严禁将个人 API Key 提交到公开仓库。不填 Key 时，所有核心解析、电气审查、CLI 修复、代码生成与端到端测试依然可 100% 离线确定性运行。

4. **环境自检**：
   ```bash
   node bin/pinsync.js doctor
   ```

---

## 二、3 个可运行测试案例与复现说明

本仓库在 `examples/` 下内置了 **3 个通过 `lceda-pro` CLI 真实生成的 `.eprj3` 工程**，全部可通过命令行一键复现验证：

### 案例 1：存在 4 类典型缺陷的 STM32 + CH340C + OLED 板（审查 + CLI 自动修复）
- **工程路径**：`examples/case1-stm32-audit-fix`
- **预设缺陷**：
  1. `U1.PA0`（非 5V 耐压脚）误接 `VBUS_5V`；
  2. `CH340C.TXD` 与 `STM32.PA9(TX)` 同向直连于 `UART1_TX` 未交叉；
  3. `I2C1_SCL` / `I2C1_SDA` 挂接 OLED 接口却缺少 4.7kΩ 上拉电阻；
  4. `U1.BOOT0` 悬空未下拉。
- **运行命令**：
  ```bash
  npm run audit:case1
  # 如需附加 DeepSeek AI 诊断解读（需在 .env 配置 DEEPSEEK_API_KEY）：
  node bin/pinsync.js audit examples/case1-stm32-audit-fix --ai --provider deepseek
  ```
- **预期结果**：输出审查报告，准确命中 `VOLTAGE_DOMAIN_CLASH`、`UART_TX_RX_STRAIGHT`、`I2C_MISSING_PULLUP`、`BOOT_OR_STRAP_TRAP` 四项阻断级问题；配合 `fix --apply-cli`（在 `npm test` 中自动对副本执行）可通过 `lceda-pro` CLI 自动清除并复验 ERC=0。

### 案例 2：规范的 ESP32-S3 物联网节点（审查通过 + 多框架固件代码生成）
- **工程路径**：`examples/case2-esp32s3-codegen`
- **运行命令**：
  ```bash
  node bin/pinsync.js audit examples/case2-esp32s3-codegen
  npm run codegen:case2
  # 也可切换为 Arduino 框架：
  node bin/pinsync.js codegen examples/case2-esp32s3-codegen --platform arduino --out runs/case2-arduino
  ```
- **预期结果**：审查 0 致命/严重错误；在 `runs/case2-firmware` 下生成 `board_pins.h`（包含 `PIN_LED_NET = GPIO_NUM_4`、`PIN_I2C_SDA = GPIO_NUM_8`、`PIN_I2C_SCL = GPIO_NUM_9` 等）、`board_init.c` 与 `HARDWARE_PINOUT.md`。

### 案例 3：STM32 硬件改版挪脚与软硬联动同步（`PA5 -> PA6` ECO 闭环）
- **工程路径**：`examples/case3-stm32-remap-eco/rev1-before` 与 `rev2-after`
- **运行命令**：
  ```bash
  # 对比改版前后两个 .eprj3 版本并生成同步代码与 ECO 变更单：
  npm run remap:case3
  ```
- **预期结果**：在 `runs/case3-eco` 输出最新 `board_pins.h`（`LED_STATUS` 自动更新为 `GPIO_PIN_6`）与 `ECO_CHANGELOG.md` 变更对照单；直接调用 `remap` 子命令还支持自然语言指令驱动 `lceda-pro` CLI 实时改线并拦截冲突引脚。

### 一键运行全量自动化验收测试
```bash
npm test
```
将依次完成 3 个案例的解析、审查、真实 CLI 自动修复、代码生成、CLI 挪脚改版及异常引脚碰撞拦截断言。

---

## 三、多厂商大模型接入与横向验证（`benchmark`）

`PinSync` 内置统一模型适配器（`src/llm/model-client.js`），支持 **同一组测试用例** 横向验证以下厂商：
- `deepseek`（DeepSeek：`deepseek-chat`）
- `deepseek_reasoner`（DeepSeek Reasoner：`deepseek-reasoner`）
- `gemini`（Google Gemini：`gemini-2.5-flash`）
- `openai`（OpenAI：`gpt-4o-mini`）
- `qwen`（阿里云通义千问：`qwen-plus`）
- `anthropic`（Anthropic Claude：`claude-3-5-sonnet-latest`）
- `siliconflow`（SiliconFlow：`deepseek-ai/DeepSeek-V3`）
- `custom`（自定义 OpenAI 兼容中转/私有端点）

在 `.env` 中填入对应 Key 后执行：
```bash
npm run benchmark
# 或指定单个/多个厂商：
node bin/pinsync.js benchmark --providers deepseek,deepseek_reasoner
```
每次实测结果与耗时、模型版本均会写入 `runs/model-verification-log.json`，并自动生成实测对比报告 [MODEL_VERIFICATION.md](./MODEL_VERIFICATION.md)。

---

## 四、PinSync Web Studio 可视化工作台 & MCP 工具服务

### 1. 启动 Web Studio（零依赖本地图形工作台）
```bash
npm run ui
# 默认打开 http://127.0.0.1:3456 （支持 --port 自定义端口）
```
- **交互式芯片封装图**：自动绘制当前 MCU（如 `LQFP-48` / `ESP32-S3-WROOM-1`）引脚封装图，红色高亮隐患引脚、蓝色标出外设总线。
- **沙箱安全隔离**：所有在网页端触发的 CLI 自动修图和挪脚改版均只写入 `runs/ui-sandbox/<case>/`，绝不污染 `examples/` 原始用例，可随时点击右上角「恢复初始样例」。
- **内置一键演示按钮**：支持一键演示 `PA5 -> PA6` 正常改版同步，以及 `PA5 -> PB0` 被占用引脚冲突安全拦截。

### 2. 挂载为标准 MCP Server（Antigravity / Cursor / Claude Desktop）
PinSync 提供标准 stdio JSON-RPC MCP 服务（支持换行分隔与 `Content-Length` 双分帧）：
```json
{
  "mcpServers": {
    "pinsync-eda": {
      "command": "node",
      "args": ["<你的仓库路径>/bin/pinsync.js", "mcp"]
    }
  }
}
```
暴露 5 个工具：`pinsync_audit_project`、`pinsync_auto_fix_project`、`pinsync_generate_firmware`、`pinsync_remap_pins`、`pinsync_diff_eco`。

---

## 五、3 分钟参赛演示视频录制脚本（无需露脸/专业剪辑）

1. **0:00 ~ 0:30 · 痛点引入 & 启动工作台**：运行 `npm run ui` 打开浏览器 `http://127.0.0.1:3456`，展示真实加载的 Case 1 STM32 `.eprj3` 封装图，点击红色高亮引脚查看 5V 灌入/I2C 缺上拉/UART 反接/BOOT0 悬空隐患。
2. **0:30 ~ 1:20 · 一键 CLI 自动修图闭环**：点击「调用 lceda-pro CLI 一键修复原理图」，展示后台真实调起嘉立创EDA无头 CLI 加阻改线并重跑官方 ERC=0，界面隐患计数实时清零。
3. **1:20 ~ 2:00 · 跨平台固件代码生成**：切换至 Case 2 ESP32-S3 工程，进入「多平台驱动代码生成」Tab，分别切换 `ESP-IDF` 与 `Arduino` 生成 `board_pins.h` 与初始化代码。
4. **2:00 ~ 2:45 · 自然语言挪脚 + 冲突拦截**：切换至 Case 3 STM32 工程，先点击「演示冲突拦截 (PA5→PB0)」展示 `409 Conflict` 安全拦截，再点击「演示正常改版 (PA5→PA6)」展示 C 代码与 `ECO_CHANGELOG.md` 同步更新。
5. **2:45 ~ 3:00 · 命令行测试收尾**：切回终端运行 `npm test`，展示 Case 1~3 + Web Studio + MCP 全部绿色通过。

---

## 六、项目目录结构

```text
pinsync-eda-agent/
├── bin/pinsync.js               # CLI / UI / MCP 统一命令行入口
├── src/
│   ├── bridge/lceda-cli.js      # lceda-pro CLI 自动探测与会话/脚本执行封装
│   ├── parser/eprj3-parser.js   # .eprj3 / .esch2 最终一致性日志流解析与并查集网表提取
│   ├── knowledge/mcu-profiles.js# STM32F103 / ESP32-S3 / CH32V203 引脚规则库
│   ├── analyzer/electrical-rules.js # 6 类跨协议电气语义审查引擎
│   ├── codegen/firmware-generator.js# STM32 HAL / ESP-IDF / Arduino 代码生成器
│   ├── autofix/sch-patcher.js   # 基于 Source API 的 CLI 自动修复补丁器
│   ├── eco/pin-remap-sync.js    # 硬件挪脚改版 + 软硬联动 ECO 同步引擎
│   ├── server/                  # Web Studio 本地 HTTP 服务与交互式芯片封装前端
│   ├── mcp/mcp-server.js        # 标准 stdio MCP 工具服务器
│   ├── llm/model-client.js      # 多厂商大模型统一适配器（含 custom 中转）
│   └── agent/pinsync-agent.js   # Agent 编排与多模型基准评测
├── skills/pinsync-eda/SKILL.md  # 标准 Agent Skill 定义
├── examples/                    # 3 个真实 .eprj3 测试案例
├── scripts/build-examples.js    # 案例工程可复现生成脚本
├── test/run-tests.js            # 端到端验收测试套件（Tests 1~4）
├── ACCEPTANCE_TABLE.md          # 目标验收表（G1~G8）
└── README.md
```
