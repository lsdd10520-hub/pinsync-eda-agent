'use strict';

const { detectMcuComponents } = require('../knowledge/mcu-profiles');

/**
 * 解析器件电阻值（返回欧姆，未知返回 null）
 * 支持常见文字 "4.7kΩ", "10K", "220R" 及厚声等四位/三位贴片编码 "0603WAF4701T5E"
 */
function parseResistorOhms(comp) {
  const candidates = [comp.value, comp.title, comp.manufacturerPart].filter(Boolean);
  for (const raw of candidates) {
    const s = String(raw).trim();
    // 1. 显式阻值写法 4.7k, 10kΩ, 220Ω, 220R, 4K7
    let m = s.match(/^(\d+(?:\.\d+)?)\s*([kKmM]?)\s*(?:Ω|ohm|R)?$/i);
    if (m) {
      const n = parseFloat(m[1]);
      const unit = m[2].toUpperCase();
      if (unit === 'K') return n * 1e3;
      if (unit === 'M') return n * 1e6;
      return n;
    }
    m = s.match(/^(\d+)([kKrRmM])(\d+)$/);
    if (m) {
      const mult = m[2].toUpperCase() === 'K' ? 1e3 : m[2].toUpperCase() === 'M' ? 1e6 : 1;
      return parseFloat(`${m[1]}.${m[3]}`) * mult;
    }
    // 2. 四位贴片电阻编码，如 0603WAF4701T5E -> 470 * 10^1 = 4700
    m = s.match(/(?:0402|0603|0805|1206)[A-Z]{2,3}(\d{3})(\d)[A-Z]/i);
    if (m) {
      return parseInt(m[1], 10) * Math.pow(10, parseInt(m[2], 10));
    }
    // 3. 含 R 小数编码，如 0603WAF4R70T5E
    m = s.match(/(?:0402|0603|0805|1206)[A-Z]{2,3}(\d+)R(\d+)[A-Z]/i);
    if (m) {
      return parseFloat(`${m[1]}.${m[2]}`);
    }
  }
  return null;
}

/**
 * 判断器件是否电阻/电容/LED/按键/串口桥
 */
function classifyComponent(comp) {
  const des = (comp.designator || '').toUpperCase();
  const txt = `${comp.title} ${comp.value} ${comp.manufacturerPart} ${(comp.tags || []).join(' ')}`.toUpperCase();
  if (/^R\d*/.test(des) || /电阻|RES|WAF\d/.test(txt)) return 'RESISTOR';
  if (/^C\d*/.test(des) || /电容|CAP|CL10|CL21|CC0603/.test(txt)) return 'CAPACITOR';
  if (/^LED/.test(des) || /^D\d/.test(des) && /LED|发光/.test(txt) || /LED|KT-0603|19-217/.test(txt)) return 'LED';
  if (/^SW|^KEY|^K\d/.test(des) || /按键|轻触|开关|TACT|TS-11/.test(txt)) return 'SWITCH';
  if (/CH340|CP210|FT232|PL2303/.test(txt)) return 'UART_BRIDGE';
  if (/AMS1117|ME6211|XC6206|RT9013|LDO/.test(txt)) return 'REGULATOR';
  return 'OTHER';
}

function isGroundNet(name) {
  return /^(GND|AGND|DGND|PGND|VSS|VSSA|0V)$/i.test((name || '').trim());
}

function isFiveVoltNet(name) {
  return /^(VBUS|VBUS_5V|5V|\+5V|VCC_5V|VCC5V|USB_5V|5V0)$/i.test((name || '').trim());
}

function isThreeThreeNet(name) {
  return /^(3V3|3\.3V|\+3V3|\+3\.3V|VCC_3V3|VDD_3V3|VCC3V3|VDD33|3V3_OUT)$/i.test((name || '').trim());
}

function isPositivePowerNet(name) {
  return isFiveVoltNet(name) || isThreeThreeNet(name) || /^(VCC|VDD|VDDA|VBAT|VOUT)$/i.test((name || '').trim());
}

/**
 * 统计每个网络上挂接的器件与语义角色
 */
function buildNetIndex(parsed) {
  const compByDes = new Map();
  for (const c of parsed.components) {
    compByDes.set(c.designator, c);
  }
  const netMap = new Map();
  for (const n of parsed.nets) {
    netMap.set(n.name, n);
  }
  return { compByDes, netMap };
}

/**
 * 对解析后的 .eprj3 工程执行 6 类跨协议电气语义审查
 * @param {ReturnType<import('../parser/eprj3-parser').parseEprj3Project>} parsed
 */
function auditProject(parsed) {
  const issues = [];
  const { compByDes, netMap } = buildNetIndex(parsed);
  const mcus = detectMcuComponents(parsed.components);

  // 辅助：查找某个网络是否通过适当阻值电阻连接到正电源轨（上拉）
  function findPullUpResistor(netName) {
    const net = netMap.get(netName);
    if (!net) return null;
    for (const conn of net.connections) {
      const comp = compByDes.get(conn.designator);
      if (!comp || classifyComponent(comp) !== 'RESISTOR') continue;
      const otherPin = comp.pins.find((p) => p.net && p.net !== netName);
      if (!otherPin) continue;
      if (isPositivePowerNet(otherPin.net)) {
        const ohms = parseResistorOhms(comp);
        if (ohms === null || (ohms >= 300 && ohms <= 100000)) {
          return { resistor: comp.designator, ohms, pullTo: otherPin.net };
        }
      }
    }
    return null;
  }

  // 辅助：查找某个网络是否通过电阻下拉到 GND
  function findPullDownResistor(netName) {
    const net = netMap.get(netName);
    if (!net) return null;
    for (const conn of net.connections) {
      const comp = compByDes.get(conn.designator);
      if (!comp || classifyComponent(comp) !== 'RESISTOR') continue;
      const otherPin = comp.pins.find((p) => p.net && p.net !== netName);
      if (otherPin && isGroundNet(otherPin.net)) {
        return { resistor: comp.designator, ohms: parseResistorOhms(comp) };
      }
    }
    return null;
  }

  // 记录 MCU 引脚占用，以便同时检查多路冲突、UART、I2C、电压域
  const mcuSummary = [];

  for (const { component: mcu, profile } of mcus) {
    const gpioNets = new Map(); // gpio -> { pin, net }
    const powerNets = new Set();

    for (const pin of mcu.pins) {
      const gpio = profile.normalizePinName(pin);

      // 规则 1：检查 5V 网络直连 3.3V MCU 供电脚或非 5V 耐压 GPIO
      if (pin.net && isFiveVoltNet(pin.net)) {
        if (profile.isPowerPin(pin)) {
          issues.push({
            id: `VOLT-PWR-${mcu.designator}-${pin.pinNumber}`,
            rule: 'VOLTAGE_DOMAIN_CLASH',
            severity: 'CRITICAL',
            title: `3.3V 主控电源脚 ${mcu.designator}.${pin.pinNumber}(${pin.pinName}) 误接 5V 电源网络 [${pin.net}]`,
            detail: `${mcu.title} 最大工作电压仅 ${profile.vddMax}V，直接接入 ${pin.net} 会永久烧毁芯片。`,
            location: { designator: mcu.designator, pinNumber: pin.pinNumber, pinName: gpio, net: pin.net },
            suggestion: `将 ${mcu.designator}.${pin.pinNumber}(${pin.pinName}) 改接至 3.3V 稳压输出网络（如 VCC_3V3）。`,
            autoFixable: false,
          });
        } else if (profile.allGpioPattern.test(gpio) && !profile.isFiveVoltTolerant(gpio)) {
          issues.push({
            id: `VOLT-IO-${mcu.designator}-${gpio}`,
            rule: 'VOLTAGE_DOMAIN_CLASH',
            severity: 'CRITICAL',
            title: `非 5V 耐压引脚 ${mcu.designator}.${gpio}(Pin ${pin.pinNumber}) 直接连接到 5V 网络 [${pin.net}]`,
            detail: `${profile.family} 的 ${gpio} 不具备 5V 耐压（FT）能力，直接接 ${pin.net} 存在击穿损坏风险。`,
            location: { designator: mcu.designator, pinNumber: pin.pinNumber, pinName: gpio, net: pin.net },
            suggestion: `若需检测 5V 电源或信号，请经电阻分压或电平转换后接入；或断开 ${gpio} 上的 ${pin.net}。`,
            autoFixable: true,
            fixAction: { type: 'DISCONNECT_AND_NC', designator: mcu.designator, pinNumber: pin.pinNumber, net: pin.net },
          });
        }
      }

      if (profile.isPowerPin(pin) && pin.net) {
        powerNets.add(pin.net);
      }

      // 规则 4：Boot / EN 启动陷阱检查
      for (const strap of profile.bootOrStrapPins) {
        if (strap.match.test(pin.pinName) || strap.match.test(gpio)) {
          const isFloating = !pin.net;
          if (strap.requireDefined && isFloating) {
            issues.push({
              id: `BOOT-${mcu.designator}-${strap.role}`,
              rule: 'BOOT_OR_STRAP_TRAP',
              severity: 'ERROR',
              title: `关键启动/使能引脚 ${mcu.designator}.${strap.role}(Pin ${pin.pinNumber}) 处于悬空状态`,
              detail: strap.desc,
              location: { designator: mcu.designator, pinNumber: pin.pinNumber, pinName: strap.role, net: null },
              suggestion: `为 ${mcu.designator}.${strap.role} 增加 ${strap.resistor} 电阻${strap.recommendPull === 'GND' ? '下拉到 GND' : '上拉到 3.3V'}。`,
              autoFixable: strap.recommendPull === 'GND',
              fixAction: strap.recommendPull === 'GND'
                ? { type: 'ADD_PULLDOWN', designator: mcu.designator, pinNumber: pin.pinNumber, netName: `${mcu.designator}_${strap.role}`, targetNet: 'GND', lcscId: 'C25804' }
                : undefined,
            });
          } else if (pin.net && !isGroundNet(pin.net) && !isThreeThreeNet(pin.net)) {
            const hasPull = strap.recommendPull === 'GND' ? findPullDownResistor(pin.net) : findPullUpResistor(pin.net);
            if (!hasPull && strap.requireDefined) {
              issues.push({
                id: `BOOT-PULL-${mcu.designator}-${strap.role}`,
                rule: 'BOOT_OR_STRAP_TRAP',
                severity: 'WARNING',
                title: `${mcu.designator}.${strap.role}(${pin.net}) 未检测到明确${strap.recommendPull === 'GND' ? '下拉' : '上拉'}电阻`,
                detail: strap.desc,
                location: { designator: mcu.designator, pinNumber: pin.pinNumber, pinName: strap.role, net: pin.net },
                suggestion: `在网络 ${pin.net} 上增加 ${strap.resistor} 电阻接至 ${strap.recommendPull}。`,
                autoFixable: strap.recommendPull === 'GND',
                fixAction: strap.recommendPull === 'GND'
                  ? { type: 'ADD_PULLDOWN_ON_NET', netName: pin.net, targetNet: 'GND', lcscId: 'C25804' }
                  : undefined,
              });
            }
          }
        }
      }

      if (profile.allGpioPattern.test(gpio) && pin.net) {
        gpioNets.set(gpio, { pin, net: pin.net });
      }
    }

    // 规则 6a：MCU 电源去耦电容检查
    for (const pNetName of powerNets) {
      if (isFiveVoltNet(pNetName)) continue;
      const net = netMap.get(pNetName);
      if (!net) continue;
      const hasCap = net.connections.some((conn) => {
        const comp = compByDes.get(conn.designator);
        return comp && classifyComponent(comp) === 'CAPACITOR';
      });
      if (!hasCap) {
        issues.push({
          id: `DECAP-${mcu.designator}-${pNetName}`,
          rule: 'MCU_DECOUPLING_CHECK',
          severity: 'WARNING',
          title: `主控供电网络 [${pNetName}] 附近未检测到去耦电容`,
          detail: `数字芯片 ${mcu.designator} 供电脚缺少 100nF 去耦电容，可能导致高频噪声或上电复位异常。`,
          location: { designator: mcu.designator, net: pNetName },
          suggestion: `在 ${pNetName} 与 GND 之间放置 100nF (0603) 陶瓷电容并紧贴电源引脚摆放。`,
          autoFixable: false,
        });
      }
    }

    // 规则 2：UART TX/RX 未交叉直连检查
    for (const [gpio, info] of gpioNets.entries()) {
      const mcuUart = profile.uartPins[gpio];
      const netName = info.net;
      const net = netMap.get(netName);
      if (!net) continue;

      let mcuDir = mcuUart ? mcuUart.dir : null;
      if (!mcuDir) {
        if (/(?:^|_)TX(?:D?\d*)?(?:$|_)/i.test(netName) && !/RX/i.test(netName)) mcuDir = 'TX';
        else if (/(?:^|_)RX(?:D?\d*)?(?:$|_)/i.test(netName) && !/TX/i.test(netName)) mcuDir = 'RX';
      }
      if (!mcuDir) continue;

      // 查看同一条网络上挂接的其他串口桥芯片/排针引脚语义
      for (const peer of net.connections) {
        if (peer.designator === mcu.designator) continue;
        const peerComp = compByDes.get(peer.designator);
        if (!peerComp) continue;
        const pKind = classifyComponent(peerComp);
        const peerText = `${peer.pinName || ''} ${peerComp.title || ''}`.toUpperCase();
        let peerDir = null;
        if (pKind === 'UART_BRIDGE' || /UART|USB|TTL|DEBUG|SERIAL/i.test(peerComp.designator + ' ' + peerComp.title)) {
          if (/\bTXD\b|\bTX\b/i.test(peer.pinName)) peerDir = 'TX';
          else if (/\bRXD\b|\bRX\b/i.test(peer.pinName)) peerDir = 'RX';
        }
        // 如果网络名为 UART_TX 而串口桥脚为 TXD，说明两颗芯片的 TX 怼在了一起！
        if (peerDir && mcuUart && peerDir === mcuUart.dir) {
          issues.push({
            id: `UART-STRAIGHT-${mcu.designator}-${gpio}-${peer.designator}`,
            rule: 'UART_TX_RX_STRAIGHT',
            severity: 'ERROR',
            title: `串口未交叉：${mcu.designator}.${gpio}(${mcuUart.port}_${mcuUart.dir}) 与 ${peer.designator}.${peer.pinName} 同向直连于 [${netName}]`,
            detail: `UART 通信必须遵循 TX 连 RX、RX 连 TX 交叉原则；当前两端的 ${peerDir} 直接相连会导致完全无法通信。`,
            location: { designator: mcu.designator, pinNumber: info.pin.pinNumber, pinName: gpio, peer: `${peer.designator}.${peer.pinName}`, net: netName },
            suggestion: `将 ${peer.designator}.${peer.pinName} 或 ${mcu.designator}.${gpio} 的连线交叉对调。`,
            autoFixable: true,
            fixAction: { type: 'SWAP_UART_NET', mcuDesignator: mcu.designator, gpio, peerDesignator: peer.designator, peerPinNumber: peer.pinNumber, currentNet: netName },
          });
        } else if (peerText && false) {
          // placeholder
        }
      }
    }

    // 规则 3：I2C 总线缺失上拉电阻检查
    const i2cCandidateNets = new Set();
    for (const [gpio, info] of gpioNets.entries()) {
      const mcuI2c = profile.i2cPins[gpio];
      if (mcuI2c) {
        // 仅当该网络上还连有非 MCU 器件，或网络名明显像 I2C 时检查
        const net = netMap.get(info.net);
        const hasExternalI2cPeer = net && net.connections.some((c) => c.designator !== mcu.designator && (/SCL|SDA|OLED|BME|SHT|AHT|MPU|AT24|I2C/i.test(`${c.pinName} ${c.componentTitle} ${c.designator}`)));
        if (hasExternalI2cPeer || /SCL|SDA|I2C/i.test(info.net)) {
          i2cCandidateNets.add(info.net);
        }
      } else if (/SCL|SDA|I2C\d*_(SCL|SDA)/i.test(info.net)) {
        i2cCandidateNets.add(info.net);
      }
    }
    for (const netName of i2cCandidateNets) {
      const pull = findPullUpResistor(netName);
      if (!pull) {
        issues.push({
          id: `I2C-PULLUP-${netName}`,
          rule: 'I2C_MISSING_PULLUP',
          severity: 'ERROR',
          title: `I2C 总线网络 [${netName}] 缺少上拉电阻`,
          detail: `I2C 为开漏（Open-Drain）总线，缺少 2.2kΩ~10kΩ 上拉电阻会导致总线始终为低电平，传感器/OLED 无法通信。`,
          location: { net: netName },
          suggestion: `在 [${netName}] 与 3.3V 电源轨之间添加一颗 4.7kΩ (0603) 上拉电阻。`,
          autoFixable: true,
          fixAction: { type: 'ADD_PULLUP', netName, targetNet: 'VCC_3V3', lcscId: 'C23162' },
        });
      }
    }

    // 规则 5：引脚复用冲突 & SWD 占用检查
    for (const [gpio, info] of gpioNets.entries()) {
      if (profile.debugPins[gpio]) {
        issues.push({
          id: `DBG-${mcu.designator}-${gpio}`,
          rule: 'PIN_MULTIPLEX_CONFLICT',
          severity: 'WARNING',
          title: `调试/下载引脚 ${mcu.designator}.${gpio}(${profile.debugPins[gpio]}) 被连接到网络 [${info.net}]`,
          detail: `若在网络 [${info.net}] 上连接了非调试器的强驱动外设，可能导致 ST-Link/USB 无法正常烧录或在线调试。`,
          location: { designator: mcu.designator, pinNumber: info.pin.pinNumber, pinName: gpio, net: info.net },
          suggestion: `如非专用下载接口，建议将外设迁移至其他空闲 GPIO。`,
          autoFixable: false,
        });
      }
      const net = netMap.get(info.net);
      if (net) {
        // 检查是否同一条非总线/非电源网络上同时挂了两个不同的 MCU 引脚或两颗主芯片输出脚（短接碰撞）
        const sameMcuPins = net.connections.filter((c) => c.designator === mcu.designator);
        if (sameMcuPins.length > 1) {
          issues.push({
            id: `CONFLICT-SELF-${mcu.designator}-${info.net}`,
            rule: 'PIN_MULTIPLEX_CONFLICT',
            severity: 'ERROR',
            title: `同一主控多个引脚 (${sameMcuPins.map((x) => profile.normalizePinName(x)).join(', ')}) 被短接到同一网络 [${info.net}]`,
            detail: `同一芯片两个 GPIO 直接连在同一网络上，若同时输出不同电平会造成引脚短路或逻辑冲突。`,
            location: { designator: mcu.designator, net: info.net },
            suggestion: `检查是否误连或标错了网络标签，保留一个引脚并释放另一引脚。`,
            autoFixable: false,
          });
        }
        // 检查同一非总线信号网上是否混接了多个外设器件（比如 LED 与串口或按键混用）
        const activePeers = net.connections.filter((c) => {
          if (c.designator === mcu.designator) return false;
          const comp = compByDes.get(c.designator);
          const kind = comp ? classifyComponent(comp) : 'OTHER';
          return kind !== 'RESISTOR' && kind !== 'CAPACITOR';
        });
        if (activePeers.length > 1 && !/SCL|SDA|I2C|MOSI|MISO|SCK|SPI|CAN/i.test(info.net)) {
          issues.push({
            id: `CONFLICT-MULTI-${mcu.designator}-${gpio}`,
            rule: 'PIN_MULTIPLEX_CONFLICT',
            severity: 'ERROR',
            title: `引脚冲突：${mcu.designator}.${gpio} 的网络 [${info.net}] 同时连接了多个非总线器件 (${activePeers.map((p) => p.designator).join(', ')})`,
            detail: `普通单向/专用 GPIO 不应同时驱动或混接多个独立功能模块，否则相互干扰导致功能失效。`,
            location: { designator: mcu.designator, pinNumber: info.pin.pinNumber, pinName: gpio, net: info.net },
            suggestion: `将其中一路外设迁移到空闲 GPIO（如 ${profile.spareCandidatePins.find((cand) => !gpioNets.has(cand)) || '空闲引脚'}）。`,
            autoFixable: false,
          });
        }
      }
    }

    mcuSummary.push({
      designator: mcu.designator,
      title: mcu.title,
      family: profile.family,
      platformDefault: profile.platformDefault,
      usedGpioCount: gpioNets.size,
    });
  }

  // 规则 6b：LED 缺少限流电阻检查（适用于所有工程，包括纯电路板）
  for (const comp of parsed.components) {
    if (classifyComponent(comp) !== 'LED') continue;
    const pinsWithNet = comp.pins.filter((p) => p.net);
    if (pinsWithNet.length < 2) continue;
    const n1 = pinsWithNet[0].net;
    const n2 = pinsWithNet[1].net;
    // 若一端直连电源、另一端直连地或 MCU 引脚且两条网络都没有串联电阻
    const hasResOnEither =
      (netMap.get(n1)?.connections || []).some((c) => classifyComponent(compByDes.get(c.designator) || {}) === 'RESISTOR') ||
      (netMap.get(n2)?.connections || []).some((c) => classifyComponent(compByDes.get(c.designator) || {}) === 'RESISTOR');
    if (!hasResOnEither) {
      issues.push({
        id: `LED-RES-${comp.designator}`,
        rule: 'LED_MISSING_RESISTOR',
        severity: 'WARNING',
        title: `指示灯 ${comp.designator} 未检测到串联限流电阻`,
        detail: `LED 两端网络 [${n1}] 与 [${n2}] 均未见串联电阻，直接驱动可能烧毁 LED 或拉爆 MCU IO 口电流。`,
        location: { designator: comp.designator, nets: [n1, n2] },
        suggestion: `在 ${comp.designator} 串联一颗 220Ω~1kΩ 限流电阻。`,
        autoFixable: false,
      });
    }
  }

  const counts = {
    critical: issues.filter((i) => i.severity === 'CRITICAL').length,
    error: issues.filter((i) => i.severity === 'ERROR').length,
    warning: issues.filter((i) => i.severity === 'WARNING').length,
  };

  return {
    project: parsed.project,
    mcus: mcuSummary,
    summary: {
      totalComponents: parsed.components.length,
      totalNets: parsed.nets.length,
      totalIssues: issues.length,
      passed: counts.critical === 0 && counts.error === 0,
      ...counts,
    },
    issues,
  };
}

/**
 * 将审查结果格式化为清晰易读的中文 Markdown 报告
 */
function formatAuditReportMarkdown(audit) {
  const lines = [];
  lines.push(`# PinSync 原理图电气与语义审查报告：\`${audit.project.name}\``);
  lines.push('');
  lines.push(`- **工程路径**：\`${audit.project.dir}\``);
  lines.push(`- **识别器件**：${audit.summary.totalComponents} 个 ｜ **识别网络**：${audit.summary.totalNets} 条`);
  lines.push(`- **主控芯片**：${audit.mcus.length ? audit.mcus.map((m) => `${m.designator} (${m.title})`).join(', ') : '未检测到内置规则主控'}`);
  lines.push(`- **审查结论**：${audit.summary.passed ? '✅ 通过（0 致命/严重错误）' : '❌ 未通过（存在阻塞级电气隐患）'}（致命 ${audit.summary.critical} / 错误 ${audit.summary.error} / 警告 ${audit.summary.warning}）`);
  lines.push('');

  if (audit.issues.length === 0) {
    lines.push('未发现跨电压域直连、串口未交叉、I2C 缺上拉或引脚冲突等电气语义隐患。');
    return lines.join('\n');
  }

  lines.push('## 问题清单与修复建议');
  lines.push('');
  audit.issues.forEach((iss, idx) => {
    const badge = iss.severity === 'CRITICAL' ? '🔴 CRITICAL' : iss.severity === 'ERROR' ? '🟠 ERROR' : '🟡 WARNING';
    lines.push(`### ${idx + 1}. [${badge}] ${iss.title}`);
    lines.push(`- **规则编号**：\`${iss.rule}\`${iss.autoFixable ? ' ｜ **支持 CLI 一键自动修复**' : ''}`);
    lines.push(`- **原因解析**：${iss.detail}`);
    lines.push(`- **修复建议**：${iss.suggestion}`);
    lines.push('');
  });
  return lines.join('\n');
}

module.exports = {
  auditProject,
  formatAuditReportMarkdown,
  parseResistorOhms,
  classifyComponent,
  isGroundNet,
  isFiveVoltNet,
  isThreeThreeNet,
  isPositivePowerNet,
};
