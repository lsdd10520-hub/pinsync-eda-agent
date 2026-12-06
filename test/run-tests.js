'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { startWebServer } = require('../src/server/web-server');

const {
  parseEprj3Project,
  auditProject,
  extractPinBindings,
  generateFirmwareFiles,
  applyAutoFixesViaCli,
  remapPinsViaCli,
  diffProjectsAndGenerateEco,
  parseNaturalRemapInstruction,
} = require('../src/agent/pinsync-agent');
const { copyDirRecursive } = require('../src/autofix/sch-patcher');
const { LcedaCliBridge } = require('../src/bridge/lceda-cli');

const ROOT = path.resolve(__dirname, '..');
const TMP_ROOT = path.join(ROOT, 'runs/tmp/e2e-tests');

function cleanTmp() {
  if (fs.existsSync(TMP_ROOT)) fs.rmSync(TMP_ROOT, { recursive: true, force: true });
  fs.mkdirSync(TMP_ROOT, { recursive: true });
}

async function testCase1AuditAndCliAutoFix() {
  console.log('\n[Test 1] Case 1: STM32 缺陷原理图解析审查 + lceda-pro CLI 一键修复');
  const case1Dir = path.join(ROOT, 'examples/case1-stm32-audit-fix');
  const parsed = parseEprj3Project(case1Dir);
  assert.strictEqual(parsed.components.length, 10, 'case1 应包含 10 个器件');

  const audit = auditProject(parsed);
  assert.strictEqual(audit.summary.passed, false, 'case1 修复前审查不应通过');

  const rulesHit = new Set(audit.issues.map((i) => i.rule));
  assert(rulesHit.has('VOLTAGE_DOMAIN_CLASH'), '应检出非5V耐压脚误接5V (PA0 -> VBUS_5V)');
  assert(rulesHit.has('UART_TX_RX_STRAIGHT'), '应检出 CH340C TXD 与 MCU PA9(TX) 同向未交叉');
  assert(rulesHit.has('I2C_MISSING_PULLUP'), '应检出 I2C1_SCL/SDA 缺少上拉电阻');
  assert(rulesHit.has('BOOT_OR_STRAP_TRAP'), '应检出 BOOT0 悬空陷阱');
  console.log('  ✓ 检出全部 4 类预期电气语义缺陷:', [...rulesHit].join(', '));

  // 在临时副本上真实执行 CLI 自动修复
  const copyDir = path.join(TMP_ROOT, 'case1-fixed');
  copyDirRecursive(case1Dir, copyDir);
  const fixRes = await applyAutoFixesViaCli(copyDir);
  assert(fixRes.applied.length >= 4, 'CLI 应至少执行 4 项修复动作');
  assert.strictEqual(fixRes.ercCheck.ercErrorCount, 0, '修复后原理图 ERC 错误应为 0');
  assert.strictEqual(fixRes.auditAfter.summary.passed, true, '修复后 PinSync 审查应全部通过 (0 critical/error)');
  console.log('  ✓ CLI 修复并重验通过！应用动作数:', fixRes.applied.length, '修复后 summary:', fixRes.auditAfter.summary);
}

async function testCase2Esp32Codegen() {
  console.log('\n[Test 2] Case 2: ESP32-S3 规范工程审查 + 多框架固件直出');
  const case2Dir = path.join(ROOT, 'examples/case2-esp32s3-codegen');
  const parsed = parseEprj3Project(case2Dir);
  const audit = auditProject(parsed);
  assert.strictEqual(audit.summary.passed, true, 'case2 规范工程不应有致命/严重错误');

  const model = extractPinBindings(parsed);
  assert.strictEqual(model.mcu.family, 'ESP32-S3');

  const espidf = generateFirmwareFiles(model, { platform: 'espidf' });
  assert(espidf.files['board_pins.h'].includes('PIN_LED_NET') && espidf.files['board_pins.h'].includes('GPIO_NUM_4'));
  assert(espidf.files['board_pins.h'].includes('PIN_I2C_SCL') && espidf.files['board_pins.h'].includes('GPIO_NUM_9'));
  assert(espidf.files['board_pins.h'].includes('PIN_I2C_SDA') && espidf.files['board_pins.h'].includes('GPIO_NUM_8'));
  assert(espidf.files['board_init.c'].includes('i2c_param_config'));

  const arduino = generateFirmwareFiles(model, { platform: 'arduino' });
  assert(arduino.files['board_init.hpp'].includes('Wire.begin(PIN_I2C_SDA, PIN_I2C_SCL)'));
  assert(arduino.files['HARDWARE_PINOUT.md'].includes('GPIO4'));
  console.log('  ✓ ESP-IDF 与 Arduino 代码生成 100% 匹配原理图引脚:', model.bindings.map((b) => `${b.netName}=${b.gpio}`).join(', '));
}

async function testCase3RemapAndEcoSync() {
  console.log('\n[Test 3] Case 3: STM32 挪脚改版 (PA5 -> PA6) CLI 闭环与 ECO 同步');
  const rev1Dir = path.join(ROOT, 'examples/case3-stm32-remap-eco/rev1-before');
  const rev2Dir = path.join(ROOT, 'examples/case3-stm32-remap-eco/rev2-after');

  // 1. 测试版本对比 ECO
  const ecoDiff = diffProjectsAndGenerateEco(rev1Dir, rev2Dir, { platform: 'stm32hal' });
  assert(ecoDiff.changes.some((c) => c.type === 'REMAPPED' && c.netName === 'LED_STATUS' && c.oldGpio === 'PA5' && c.newGpio === 'PA6'));
  assert(ecoDiff.generated.files['board_pins.h'].includes('GPIO_PIN_6'), 'rev2 生成代码应为 GPIO_PIN_6');

  // 2. 测试自然语言解析 + 真实 CLI 在临时副本上执行增量改版
  const workCopy = path.join(TMP_ROOT, 'case3-live-remap');
  copyDirRecursive(rev1Dir, workCopy);
  const modelBefore = extractPinBindings(parseEprj3Project(workCopy));
  const askParsed = await parseNaturalRemapInstruction('把 LED_STATUS 从 PA5 挪到 PA6', modelBefore);
  assert.strictEqual(askParsed.mappings[0].fromPin, 'PA5');
  assert.strictEqual(askParsed.mappings[0].toPin, 'PA6');

  const outDir = path.join(TMP_ROOT, 'case3-eco-out');
  const remapRes = await remapPinsViaCli(workCopy, askParsed.mappings, { platform: 'stm32hal', outDir });
  assert.strictEqual(remapRes.ercCheck.ercErrorCount, 0, '改版后原理图 ERC 错误应为 0');
  const updatedHeader = fs.readFileSync(path.join(outDir, 'board_pins.h'), 'utf8');
  assert(updatedHeader.includes('#define PIN_LED_STATUS_PIN          GPIO_PIN_6'));
  assert(fs.existsSync(path.join(outDir, 'ECO_CHANGELOG.md')));

  // 异常场景测试：禁止挪脚到已被占用的引脚
  await assert.rejects(
    () => remapPinsViaCli(workCopy, [{ fromPin: 'PA6', toPin: 'PB0', net: 'LED_STATUS' }]),
    /已被网络/,
    '应拦截并报错：目标引脚已被占用'
  );
  console.log('  ✓ CLI 挪脚改版、固件同步更新、ECO 生成及冲突引脚拦截测试全部通过！');
}

async function testWebStudioAndMcpServer() {
  console.log('\n[Test 4] PinSync Web Studio API 与 stdio MCP Server 端到端测试...');
  // 1. Web Studio HTTP API (ephemeral port)
  const web = await startWebServer({ port: 0, host: '127.0.0.1' });
  try {
    const projRes = await (await fetch(`${web.url}/api/projects`)).json();
    assert.strictEqual(projRes.ok, true);
    assert(projRes.projects.length >= 3, '应至少列出 3 个内置示例工程');

    await (await fetch(`${web.url}/api/reset-sandbox`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ caseId: 'case1-stm32-audit-fix' }),
    })).json();

    const inspRes = await (await fetch(`${web.url}/api/inspect`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ caseId: 'case1-stm32-audit-fix' }),
    })).json();
    assert.strictEqual(inspRes.ok, true);
    assert.strictEqual(inspRes.chipLayout.pins.length, 48);
    assert(inspRes.audit.summary.totalIssues >= 4);

    const cgRes = await (await fetch(`${web.url}/api/codegen`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ caseId: 'case2-esp32s3-codegen', platform: 'espidf' }),
    })).json();
    assert.strictEqual(cgRes.ok, true);
    assert(cgRes.files['board_pins.h'].includes('GPIO_NUM_8'));
  } finally {
    await new Promise((r) => web.server.close(r));
  }

  // 2. stdio MCP Server JSON-RPC
  await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(ROOT, 'bin/pinsync.js'), 'mcp'], {
      cwd: ROOT,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error('MCP Server 测试超时'));
    }, 15000);

    let buf = '';
    const responses = new Map();
    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const lines = buf.split('\n');
      buf = lines.pop() || '';
      for (const line of lines) {
        if (!line.trim()) continue;
        const msg = JSON.parse(line);
        responses.set(msg.id, msg);
      }

      if (responses.has(1) && responses.has(2) && responses.has(3)) {
        clearTimeout(timer);
        try {
          const init = responses.get(1);
          assert.strictEqual(init.result.serverInfo.name, 'pinsync-eda-agent');
          const list = responses.get(2);
          assert.strictEqual(list.result.tools.length, 5, 'MCP 应暴露 5 个硬件协同工具');
          const call = responses.get(3);
          assert(!call.result.isError);
          assert(call.result.content[0].text.includes('VOLTAGE_DOMAIN_CLASH'));
          child.kill();
          resolve();
        } catch (err) {
          child.kill();
          reject(err);
        }
      }
    });

    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });

    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } }) + '\n');
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) + '\n');
    child.stdin.write(JSON.stringify({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'pinsync_audit_project',
        arguments: { projectPath: path.join(ROOT, 'examples/case1-stm32-audit-fix') },
      },
    }) + '\n');
  });

  console.log('  ✓ Web Studio HTTP API 与 stdio MCP Server（5 工具）测试全部通过！');
}

(async () => {
  cleanTmp();
  const bridge = new LcedaCliBridge();
  const doc = await bridge.doctor();
  console.log('LCEDA CLI Doctor:', JSON.stringify(doc));
  assert(bridge.executable, '必须存在可用的 lceda-pro CLI');

  await testCase1AuditAndCliAutoFix();
  await testCase2Esp32Codegen();
  await testCase3RemapAndEcoSync();
  await testWebStudioAndMcpServer();

  cleanTmp();
  console.log('\n✅ 全部端到端测试（Case 1 / Case 2 / Case 3 + Web Studio + MCP）100% 通过！');
})().catch((err) => {
  console.error('\n❌ 测试失败:', err);
  process.exit(1);
});
