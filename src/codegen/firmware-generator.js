'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { detectMcuComponents } = require('../knowledge/mcu-profiles');
const { classifyComponent, isGroundNet, isPositivePowerNet } = require('../analyzer/electrical-rules');

function sanitizeMacro(name) {
  return String(name || 'SIG')
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '') || 'SIG';
}

/**
 * 从解析后的 .eprj3 拓扑提取主控引脚映射表（用于代码生成和 ECO 比对）
 * @param {ReturnType<import('../parser/eprj3-parser').parseEprj3Project>} parsed
 */
function extractPinBindings(parsed) {
  const mcus = detectMcuComponents(parsed.components);
  if (mcus.length === 0) {
    throw new Error('工程中未检测到受支持的主控 MCU（如 STM32F103 / ESP32-S3 / CH32V203）。');
  }

  const compByDes = new Map(parsed.components.map((c) => [c.designator, c]));
  const netByName = new Map(parsed.nets.map((n) => [n.name, n]));

  const { component: mcu, profile } = mcus[0];
  const bindings = [];

  for (const pin of mcu.pins) {
    const gpio = profile.normalizePinName(pin);
    if (!profile.allGpioPattern.test(gpio)) continue;
    if (!pin.net) continue;

    const netName = pin.net;
    // 跳过纯电源/地/晶振等非业务逻辑引脚
    if (isGroundNet(netName) || isPositivePowerNet(netName)) continue;
    if (/OSC|XTAL|BOOT|NRST|RESET/i.test(pin.pinName)) continue;

    const net = netByName.get(netName);
    const peers = (net?.connections || []).filter((c) => c.designator !== mcu.designator);

    let role = 'GPIO';
    let bus = null;
    let signal = null;
    let activeLevel = 'HIGH';
    let peerSummary = peers.map((p) => `${p.designator}.${p.pinName || p.pinNumber}`).join(', ');

    // 1. 检查总线复用（I2C / UART / SPI）
    const i2cHint = profile.i2cPins[gpio];
    const uartHint = profile.uartPins[gpio];
    const spiHint = profile.spiPins[gpio];

    if (i2cHint || /I2C|SCL|SDA/i.test(netName)) {
      role = 'I2C';
      bus = i2cHint ? i2cHint.port : 'I2C0';
      signal = /SCL/i.test(netName) ? 'SCL' : /SDA/i.test(netName) ? 'SDA' : (i2cHint?.signal || 'I2C');
    } else if (uartHint || /UART|USART|TXD|RXD/i.test(netName)) {
      role = 'UART';
      bus = uartHint ? uartHint.port : 'UART1';
      signal = /TX/i.test(netName) ? 'TX' : /RX/i.test(netName) ? 'RX' : (uartHint?.dir || 'UART');
    } else if (spiHint && /SPI|SCK|MISO|MOSI|NSS|CS/i.test(netName)) {
      role = 'SPI';
      bus = spiHint.port;
      signal = spiHint.signal;
    } else {
      // 2. 从连通外设语义判断 LED / BUTTON / ADC
      const hasLed = peers.some((p) => classifyComponent(compByDes.get(p.designator) || {}) === 'LED') || /LED/i.test(netName);
      const hasSwitch = peers.some((p) => classifyComponent(compByDes.get(p.designator) || {}) === 'SWITCH') || /KEY|BTN|BUTTON|SW\d/i.test(netName);

      // 也检查跨限流电阻串联的 LED
      let indirectLed = false;
      for (const p of peers) {
        const pc = compByDes.get(p.designator);
        if (pc && classifyComponent(pc) === 'RESISTOR') {
          const otherPin = pc.pins.find((x) => x.net && x.net !== netName);
          if (otherPin && netByName.has(otherPin.net)) {
            const nextPeers = netByName.get(otherPin.net).connections;
            for (const np of nextPeers) {
              const npc = compByDes.get(np.designator);
              if (npc && classifyComponent(npc) === 'LED') {
                indirectLed = true;
                const ledOther = npc.pins.find((x) => x.net && x.net !== otherPin.net);
                if (ledOther && isPositivePowerNet(ledOther.net)) activeLevel = 'LOW';
              }
            }
          }
        }
      }

      if (hasLed || indirectLed) {
        role = 'GPIO_OUT_LED';
      } else if (hasSwitch) {
        role = 'GPIO_IN_BUTTON';
        activeLevel = 'LOW';
      } else if (/ADC|BAT|VOLT|NTC|AIN/i.test(netName) && profile.adcPins.has(gpio)) {
        role = 'ADC';
      }
    }

    bindings.push({
      macroName: sanitizeMacro(netName),
      netName,
      gpio,
      pinNumber: pin.pinNumber,
      role,
      bus,
      signal,
      activeLevel,
      peerSummary,
    });
  }

  bindings.sort((a, b) => a.gpio.localeCompare(b.gpio));
  const fingerprint = crypto
    .createHash('sha1')
    .update(JSON.stringify(bindings.map((b) => [b.gpio, b.netName, b.role])))
    .digest('hex')
    .slice(0, 10);

  return {
    project: parsed.project,
    mcu: {
      designator: mcu.designator,
      title: mcu.title,
      family: profile.family,
      platformDefault: profile.platformDefault,
    },
    fingerprint,
    bindings,
  };
}

function splitStm32Pin(gpio) {
  const m = gpio.match(/^P([A-D])(\d{1,2})$/);
  if (!m) return { port: 'GPIOA', pin: 'GPIO_PIN_0', num: 0 };
  return { port: `GPIO${m[1]}`, pin: `GPIO_PIN_${m[2]}`, num: parseInt(m[2], 10) };
}

function extractEspGpioNum(gpio) {
  const m = gpio.match(/(\d+)/);
  return m ? parseInt(m[1], 10) : 0;
}

/**
 * 根据引脚绑定与目标平台生成 board_pins.h / board_init.* / HARDWARE_PINOUT.md
 * @param {ReturnType<typeof extractPinBindings>} model
 * @param {{ platform?: 'auto' | 'stm32hal' | 'espidf' | 'arduino' }} [options]
 */
function generateFirmwareFiles(model, options = {}) {
  const targetPlatform =
    !options.platform || options.platform === 'auto'
      ? model.mcu.platformDefault
      : options.platform;

  if (!['stm32hal', 'espidf', 'arduino'].includes(targetPlatform)) {
    throw new Error(`不支持的目标代码平台: ${targetPlatform}（可选: stm32hal, espidf, arduino）`);
  }

  const hLines = [];
  hLines.push('#ifndef BOARD_PINS_H');
  hLines.push('#define BOARD_PINS_H');
  hLines.push('');
  hLines.push('/*');
  hLines.push(` * 由 PinSync 嵌入式软硬协同助手自动生成 — 请勿手动修改引脚映射`);
  hLines.push(` * 工程名称: ${model.project.name}`);
  hLines.push(` * 主控芯片: ${model.mcu.designator} (${model.mcu.title})`);
  hLines.push(` * 目标框架: ${targetPlatform}`);
  hLines.push(` * 拓扑指纹: ${model.fingerprint}`);
  hLines.push(' */');
  hLines.push('');

  if (targetPlatform === 'stm32hal') {
    hLines.push('#include "main.h"');
    hLines.push('');
    for (const b of model.bindings) {
      const { port, pin } = splitStm32Pin(b.gpio);
      hLines.push(`/* ${b.netName} -> ${b.gpio} (Pin ${b.pinNumber}) [${b.role}] ${b.peerSummary ? '连接: ' + b.peerSummary : ''} */`);
      hLines.push(`#define PIN_${b.macroName}_PORT         ${port}`);
      hLines.push(`#define PIN_${b.macroName}_PIN          ${pin}`);
      if (b.role === 'GPIO_OUT_LED' || b.role === 'GPIO_IN_BUTTON') {
        hLines.push(`#define PIN_${b.macroName}_ACTIVE_LOW   ${b.activeLevel === 'LOW' ? 1 : 0}`);
      }
      hLines.push('');
    }
  } else {
    if (targetPlatform === 'espidf') {
      hLines.push('#include "driver/gpio.h"');
      hLines.push('');
    }
    for (const b of model.bindings) {
      const num = extractEspGpioNum(b.gpio);
      hLines.push(`/* ${b.netName} -> ${b.gpio} (Pin ${b.pinNumber}) [${b.role}] ${b.peerSummary ? '连接: ' + b.peerSummary : ''} */`);
      if (targetPlatform === 'espidf') {
        hLines.push(`#define PIN_${b.macroName}              GPIO_NUM_${num}`);
      } else {
        hLines.push(`#define PIN_${b.macroName}              ${num}`);
      }
      if (b.role === 'GPIO_OUT_LED' || b.role === 'GPIO_IN_BUTTON') {
        hLines.push(`#define PIN_${b.macroName}_ACTIVE_LOW   ${b.activeLevel === 'LOW' ? 1 : 0}`);
      }
      hLines.push('');
    }
  }

  hLines.push('#endif /* BOARD_PINS_H */');
  hLines.push('');

  // 生成外设初始化代码
  const initLines = [];
  let initFileName = 'board_init.c';

  if (targetPlatform === 'stm32hal') {
    initLines.push('#include "board_pins.h"');
    initLines.push('');
    initLines.push('void PinSync_Board_GPIO_Init(void) {');
    initLines.push('    GPIO_InitTypeDef GPIO_InitStruct = {0};');
    const ports = new Set(model.bindings.map((b) => splitStm32Pin(b.gpio).port));
    for (const p of ports) {
      initLines.push(`    __HAL_RCC_${p}_CLK_ENABLE();`);
    }
    initLines.push('');
    for (const b of model.bindings) {
      if (b.role === 'GPIO_OUT_LED' || b.role === 'GPIO') {
        const { port, pin } = splitStm32Pin(b.gpio);
        initLines.push(`    /* ${b.netName} (${b.gpio}) */`);
        initLines.push(`    HAL_GPIO_WritePin(PIN_${b.macroName}_PORT, PIN_${b.macroName}_PIN, ${b.activeLevel === 'LOW' ? 'GPIO_PIN_SET' : 'GPIO_PIN_RESET'});`);
        initLines.push(`    GPIO_InitStruct.Pin = PIN_${b.macroName}_PIN;`);
        initLines.push('    GPIO_InitStruct.Mode = GPIO_MODE_OUTPUT_PP;');
        initLines.push('    GPIO_InitStruct.Pull = GPIO_NOPULL;');
        initLines.push('    GPIO_InitStruct.Speed = GPIO_SPEED_FREQ_LOW;');
        initLines.push(`    HAL_GPIO_Init(${port}, &GPIO_InitStruct);`);
        initLines.push('');
      } else if (b.role === 'GPIO_IN_BUTTON') {
        const { port, pin } = splitStm32Pin(b.gpio);
        initLines.push(`    /* ${b.netName} (${b.gpio}) */`);
        initLines.push(`    GPIO_InitStruct.Pin = PIN_${b.macroName}_PIN;`);
        initLines.push('    GPIO_InitStruct.Mode = GPIO_MODE_INPUT;');
        initLines.push(`    GPIO_InitStruct.Pull = ${b.activeLevel === 'LOW' ? 'GPIO_PULLUP' : 'GPIO_PULLDOWN'};`);
        initLines.push(`    HAL_GPIO_Init(${port}, &GPIO_InitStruct);`);
        initLines.push('');
      }
    }
    initLines.push('}');
    initLines.push('');
  } else if (targetPlatform === 'espidf') {
    initLines.push('#include "board_pins.h"');
    initLines.push('#include "driver/i2c.h"');
    initLines.push('#include "driver/uart.h"');
    initLines.push('');
    initLines.push('void pinsync_board_init(void) {');
    const outs = model.bindings.filter((b) => b.role === 'GPIO_OUT_LED' || b.role === 'GPIO');
    const ins = model.bindings.filter((b) => b.role === 'GPIO_IN_BUTTON');
    if (outs.length > 0) {
      initLines.push('    gpio_config_t out_conf = {');
      initLines.push('        .mode = GPIO_MODE_OUTPUT,');
      initLines.push(`        .pin_bit_mask = ${outs.map((b) => `(1ULL << PIN_${b.macroName})`).join(' | ')},`);
      initLines.push('        .pull_down_en = GPIO_PULLDOWN_DISABLE,');
      initLines.push('        .pull_up_en = GPIO_PULLUP_DISABLE,');
      initLines.push('    };');
      initLines.push('    gpio_config(&out_conf);');
      initLines.push('');
    }
    if (ins.length > 0) {
      initLines.push('    gpio_config_t in_conf = {');
      initLines.push('        .mode = GPIO_MODE_INPUT,');
      initLines.push(`        .pin_bit_mask = ${ins.map((b) => `(1ULL << PIN_${b.macroName})`).join(' | ')},`);
      initLines.push('        .pull_up_en = GPIO_PULLUP_ENABLE,');
      initLines.push('        .pull_down_en = GPIO_PULLDOWN_DISABLE,');
      initLines.push('    };');
      initLines.push('    gpio_config(&in_conf);');
      initLines.push('');
    }
    const scl = model.bindings.find((b) => b.role === 'I2C' && b.signal === 'SCL');
    const sda = model.bindings.find((b) => b.role === 'I2C' && b.signal === 'SDA');
    if (scl && sda) {
      initLines.push('    i2c_config_t i2c_conf = {');
      initLines.push('        .mode = I2C_MODE_MASTER,');
      initLines.push(`        .sda_io_num = PIN_${sda.macroName},`);
      initLines.push(`        .scl_io_num = PIN_${scl.macroName},`);
      initLines.push('        .sda_pullup_en = GPIO_PULLUP_ENABLE,');
      initLines.push('        .scl_pullup_en = GPIO_PULLUP_ENABLE,');
      initLines.push('        .master.clk_speed = 400000,');
      initLines.push('    };');
      initLines.push('    i2c_param_config(I2C_NUM_0, &i2c_conf);');
      initLines.push('    i2c_driver_install(I2C_NUM_0, I2C_MODE_MASTER, 0, 0, 0);');
    }
    initLines.push('}');
    initLines.push('');
  } else {
    initFileName = 'board_init.hpp';
    initLines.push('#pragma once');
    initLines.push('#include <Arduino.h>');
    initLines.push('#include <Wire.h>');
    initLines.push('#include "board_pins.h"');
    initLines.push('');
    initLines.push('inline void pinSyncBoardInit() {');
    for (const b of model.bindings) {
      if (b.role === 'GPIO_OUT_LED' || b.role === 'GPIO') {
        initLines.push(`  pinMode(PIN_${b.macroName}, OUTPUT);`);
      } else if (b.role === 'GPIO_IN_BUTTON') {
        initLines.push(`  pinMode(PIN_${b.macroName}, ${b.activeLevel === 'LOW' ? 'INPUT_PULLUP' : 'INPUT'});`);
      }
    }
    const scl = model.bindings.find((b) => b.role === 'I2C' && b.signal === 'SCL');
    const sda = model.bindings.find((b) => b.role === 'I2C' && b.signal === 'SDA');
    if (scl && sda) {
      initLines.push(`  Wire.begin(PIN_${sda.macroName}, PIN_${scl.macroName});`);
    }
    initLines.push('}');
    initLines.push('');
  }

  // 生成中文硬件引脚表
  const mdLines = [];
  mdLines.push(`# 硬件引脚分配表：\`${model.project.name}\``);
  mdLines.push('');
  mdLines.push(`- **主控**：${model.mcu.designator}（${model.mcu.title}）`);
  mdLines.push(`- **目标代码平台**：\`${targetPlatform}\` ｜ **拓扑指纹**：\`${model.fingerprint}\``);
  mdLines.push('');
  mdLines.push('| 引脚号 | MCU GPIO | 网络名 | 功能角色 | 有效电平 / 方向 | 外设连接器件 |');
  mdLines.push('| :---: | :---: | :--- | :--- | :---: | :--- |');
  for (const b of model.bindings) {
    mdLines.push(
      `| ${b.pinNumber} | \`${b.gpio}\` | \`${b.netName}\` | ${b.role}${b.bus ? ` (${b.bus})` : ''} | ${b.signal || b.activeLevel} | ${b.peerSummary || '-'} |`
    );
  }
  mdLines.push('');

  return {
    platform: targetPlatform,
    fingerprint: model.fingerprint,
    files: {
      'board_pins.h': hLines.join('\n'),
      [initFileName]: initLines.join('\n'),
      'HARDWARE_PINOUT.md': mdLines.join('\n'),
    },
  };
}

/**
 * 将生成的固件头文件与初始化源码写入输出目录
 */
function writeFirmwareOutput(outDir, generated) {
  fs.mkdirSync(outDir, { recursive: true });
  const written = [];
  for (const [name, content] of Object.entries(generated.files)) {
    const full = path.join(outDir, name);
    fs.writeFileSync(full, content, 'utf8');
    written.push(full.replace(/\\/g, '/'));
  }
  return written;
}

module.exports = {
  extractPinBindings,
  generateFirmwareFiles,
  writeFirmwareOutput,
};
