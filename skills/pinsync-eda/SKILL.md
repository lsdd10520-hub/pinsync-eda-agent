---
name: pinsync-eda
description: >-
  使用 PinSync 嵌入式软硬协同助手审查嘉立创EDA .eprj3 原理图的跨协议电气语义隐患、
  生成 STM32 HAL / ESP-IDF / Arduino 嵌入式引脚代码，或通过 lceda-pro CLI 执行改版挪脚与软硬联动同步。
  适用场景：原理图审查、I2C上拉检查、串口交叉检查、5V耐压检查、自动生成 board_pins.h、硬件改版引脚同步。
---

# PinSync 嵌入式软硬协同助手 Skill

当用户在嘉立创EDA专业版（`lceda-pro`）开发单片机或物联网板卡，需要审查 `.eprj3` 原理图隐患、自动修复、导出嵌入式引脚代码或进行改版挪脚同步时，按以下流程调用本项目：

## 1. 环境检查

```bash
node bin/pinsync.js doctor
```

确认输出中 `cliExecutable` 已被检测到，且所需大模型厂商环境变量（如 `DEEPSEEK_API_KEY`）已在 `.env` 中配置。

## 2. 原理图电气与语义审查（支持离线规则 + AI 解读）

```bash
node bin/pinsync.js audit <项目.eprj3目录> --ai --provider deepseek
```

检出项目包括：
- 非 5V 耐压引脚直连 5V 电源/信号（`VOLTAGE_DOMAIN_CLASH`）
- UART TX/RX 同向直连未交叉（`UART_TX_RX_STRAIGHT`）
- I2C 总线缺少上拉电阻（`I2C_MISSING_PULLUP`）
- MCU `BOOT0` / `EN` 悬空启动陷阱（`BOOT_OR_STRAP_TRAP`）
- 引脚复用冲突与 LED 限流电阻检查

## 3. 通过嘉立创EDA CLI 一键修复

```bash
node bin/pinsync.js fix <项目.eprj3目录> --apply-cli
```

此步骤通过 `lceda-pro` 无头会话调用 `SCH_Source*` 接口写入修复并调用 `SCH_Drc.check` 复验 ERC，同时保持与本地 `.eprj3` 目录同步。

## 4. 一键生成嵌入式固件代码

```bash
node bin/pinsync.js codegen <项目.eprj3目录> --platform auto --out runs/firmware
```

生成 `board_pins.h`、`board_init.c`（或 `board_init.hpp`）与 `HARDWARE_PINOUT.md`。

## 5. 硬件挪脚改版 + 软硬联动同步（ECO）

```bash
node bin/pinsync.js remap <项目.eprj3目录> --ask "把 LED_STATUS 从 PA5 挪到 PA6" --out runs/eco
```
