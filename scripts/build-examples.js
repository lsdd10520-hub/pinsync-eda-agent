'use strict';

const fs = require('fs');
const path = require('path');
const { LcedaCliBridge } = require('../src/bridge/lceda-cli');
const { copyDirRecursive } = require('../src/autofix/sch-patcher');
const { remapPinsViaCli } = require('../src/eco/pin-remap-sync');

const partsInfo = JSON.parse(
  fs.readFileSync(path.resolve(__dirname, '../runs/tmp/case-parts.json'), 'utf8')
).found;

/**
 * 构建单个 .eprj3 案例并导出原理图至目标目录
 */
async function buildSingleExample(bridge, projectsRoot, targetOutDir, projectName, friendlyName, specList) {
  const workDir = `${projectsRoot}/${projectName}`;
  const workEprj3 = `${workDir}/${projectName}.eprj3`;
  if (fs.existsSync(workDir)) fs.rmSync(workDir, { recursive: true, force: true });

  // 1. 先创建空白 .eprj3 工程
  const bare = await bridge.openSession(undefined, true);
  try {
    await bridge.invokeScript(
      bare.sessionId,
      `return await eda.dmt_Project.createProject(__CLI__.args.friendlyName, __CLI__.args.projectName, undefined, undefined, 'PinSync test case', undefined, EDMT_ProjectFileFormat.EPRJ3);`,
      { friendlyName, projectName },
      30000
    );
  } finally {
    await bridge.closeSession(bare.sessionId).catch(() => {});
  }

  // 2. 打开该 .eprj3 并放置全部器件与导线标签
  const sess = await bridge.openSession(workEprj3, true);
  try {
    const res = await bridge.invokeScript(
      sess.sessionId,
      `
      const { parts, specs } = __CLI__.args;
      await eda.dmt_Project.waitForReady(undefined, 60000);
      let curProj = null;
      for (let i = 0; i < 30; i++) {
        curProj = await eda.dmt_Project.getCurrentProjectInfo();
        if (curProj && curProj.uuid) break;
        await new Promise(r => eda.sys_Timer.setTimeoutTimer('w-' + Math.random(), 400, r));
      }
      if (!curProj) throw new Error('Project failed to load');

      let schematics = await eda.dmt_Schematic.getAllSchematicsInfo();
      for (let i = 0; i < 20; i++) {
        if (schematics && schematics.length && schematics[0].page?.length) break;
        await new Promise(r => eda.sys_Timer.setTimeoutTimer('ws-' + Math.random(), 400, r));
        schematics = await eda.dmt_Schematic.getAllSchematicsInfo();
      }
      if (!schematics || !schematics.length || !schematics[0].page?.length) {
        const bName = await eda.dmt_Board.createBoard();
        if (!bName) throw new Error('createBoard failed');
        await eda.dmt_Project.waitForReady(curProj.uuid, 60000);
        schematics = await eda.dmt_Schematic.getAllSchematicsInfo();
      }
      const schematicName = schematics[0].name;
      const pageName = schematics[0].page[0].name;
      const pageUuid = schematics[0].page[0].uuid;
      const identity = { projectId: curProj.uuid, schematicName, pageName };

      for (const spec of specs) {
        const p = parts[spec.role];
        if (!p) throw new Error('Missing part role: ' + spec.role);
        const addRes = await eda.sch_SourcePrimitiveComponent.add({
          ...identity,
          libraryUuid: p.libraryUuid,
          name: p.name,
          x: spec.x,
          y: spec.y,
          rotation: spec.rotation || 0,
          designator: spec.designator,
        });
        if (!addRes.ok) throw new Error('Add ' + spec.designator + ' failed: ' + JSON.stringify(addRes.error));
        const pid = addRes.value.primitiveId;
        const pinGeos = (await eda.sch_SourcePin.getGeometry({ ...identity, primitiveId: pid })).value || [];
        const stub = spec.stub || 20;

        for (const pin of pinGeos) {
          const kNum = String(pin.pinNumber);
          const kName = String(pin.pinName);
          let target = spec.nets[kNum] ?? spec.nets[kName] ?? spec.defaultNet;
          if (!target || target === 'FLOAT') continue; // 故意留作真实悬空
          if (target === 'NC') {
            await eda.sch_SourcePin.setNoConnect({ ...identity, primitiveId: pid, pinId: pin.pinId, noConnect: true });
            continue;
          }
          let x2 = pin.x, y2 = pin.y;
          if (pin.side === 'left') x2 -= stub;
          else if (pin.side === 'right') x2 += stub;
          else if (pin.side === 'top') y2 += stub;
          else if (pin.side === 'bottom') y2 -= stub;
          else x2 += stub;

          const w = await eda.sch_SourcePrimitiveWire.add({ ...identity, line: [[pin.x, pin.y], [x2, y2]], net: target });
          if (!w.ok) throw new Error('Wire failed: ' + JSON.stringify(w.error));
          const l = await eda.sch_SourcePrimitiveAttribute.addNetLabel({ ...identity, net: target, x: x2, y: y2 });
          if (!l.ok) throw new Error('NetLabel failed: ' + JSON.stringify(l.error));
        }
      }

      const persisted = await eda.sch_SourceDocument.waitForPersistReady({ projectId: curProj.uuid, timeoutMs: 60000 });
      if (!persisted.ok) throw new Error('Persist failed: ' + JSON.stringify(persisted.error));

      const tabId = await eda.dmt_EditorControl.openDocument(pageUuid);
      await eda.dmt_EditorControl.waitForDocumentReady(tabId, 60000);
      await eda.sch_Document.waitForAllDocsConsistent({ timeoutMs: 60000 });
      const ercVerbose = await eda.sch_Drc.check(true, false, true);
      const ercErrors = (ercVerbose || []).filter(e => e.type === 'error' || e.type === 'fatalError');
      return { placed: specs.length, ercErrors: ercErrors.length, ercTotal: (ercVerbose || []).length };
      `,
      { parts: partsInfo, specs: specList },
      120000
    );

    await bridge.closeSession(sess.sessionId).catch(() => {});

    if (fs.existsSync(targetOutDir)) fs.rmSync(targetOutDir, { recursive: true, force: true });
    copyDirRecursive(workDir, targetOutDir);
    console.log(`Built ${projectName}:`, res);
  } finally {
    await bridge.closeSession(sess.sessionId).catch(() => {});
    if (fs.existsSync(workDir)) fs.rmSync(workDir, { recursive: true, force: true });
  }
}

(async () => {
  const bridge = new LcedaCliBridge();
  const bare = await bridge.openSession(undefined, true);
  let projectsRoot;
  try {
    const roots = await bridge.invokeScript(bare.sessionId, 'return await eda.sys_FileSystem.getProjectsPaths();', undefined, 20000);
    projectsRoot = String(roots[0]).replace(/\\/g, '/');
  } finally {
    await bridge.closeSession(bare.sessionId).catch(() => {});
  }

  const examplesDir = path.resolve(__dirname, '../examples');

  // === 案例 1：故意埋入 4 大电气缺陷的 STM32 + CH340C + OLED 板 ===
  const case1Specs = [
    {
      designator: 'U1', role: 'stm32', x: 520, y: 450, stub: 25, defaultNet: 'NC',
      nets: {
        '24': 'VCC_3V3', '36': 'VCC_3V3', '48': 'VCC_3V3', '9': 'VCC_3V3', '1': 'VCC_3V3',
        '23': 'GND', '35': 'GND', '47': 'GND', '8': 'GND',
        '10': 'VBUS_5V',      // 缺陷1：PA0 非5V耐压脚误接 5V！
        '30': 'UART1_TX',     // PA9 (TX)
        '31': 'UART1_RX',     // PA10 (RX)
        '42': 'I2C1_SCL',     // PB6 (SCL) -> 缺上拉！
        '43': 'I2C1_SDA',     // PB7 (SDA) -> 缺上拉！
        '15': 'LED_STATUS',   // PA5
        '44': 'FLOAT',        // 缺陷4：BOOT0 悬空！
      }
    },
    {
      designator: 'U2', role: 'ams1117', x: 200, y: 620,
      nets: { '3': 'VBUS_5V', '1': 'GND', '2': 'VCC_3V3', '4': 'VCC_3V3' }
    },
    { designator: 'C1', role: 'c_10u', x: 200, y: 500, nets: { '1': 'VBUS_5V', '2': 'GND' } },
    { designator: 'C2', role: 'c_10u', x: 320, y: 500, nets: { '1': 'VCC_3V3', '2': 'GND' } },
    { designator: 'C3', role: 'c_100n', x: 320, y: 430, nets: { '1': 'VCC_3V3', '2': 'GND' } },
    {
      designator: 'U3', role: 'ch340c', x: 200, y: 280, stub: 25, defaultNet: 'NC',
      nets: {
        '16': 'VBUS_5V', '1': 'GND', '4': 'CH340_V3',
        '2': 'UART1_TX',      // 缺陷2：CH340C TXD 连到 UART1_TX（与 MCU PA9 TX 撞车未交叉！）
        '3': 'UART1_RX',      // CH340C RXD 连到 UART1_RX
      }
    },
    { designator: 'C4', role: 'c_100n', x: 340, y: 230, nets: { '1': 'CH340_V3', '2': 'GND' } },
    {
      designator: 'J1', role: 'hdr_4p', x: 860, y: 550,
      nets: { '1': 'VCC_3V3', '2': 'GND', '3': 'I2C1_SCL', '4': 'I2C1_SDA' } // 缺陷3：I2C 缺上拉
    },
    { designator: 'LED1', role: 'led_red', x: 850, y: 340, rotation: 180, nets: { '1': 'LED_STATUS', '2': 'LED1_K' } },
    { designator: 'R1', role: 'r_220', x: 960, y: 340, nets: { '1': 'LED1_K', '2': 'GND' } },
  ];

  // === 案例 2：完全规范的 ESP32-S3-WROOM-1 物联网节点 ===
  const case2Specs = [
    {
      designator: 'U1', role: 'esp32s3', x: 520, y: 450, stub: 25, defaultNet: 'NC',
      nets: {
        '2': 'VCC_3V3',
        '1': 'GND', '40': 'GND', '41': 'GND',
        '3': 'ESP_EN',
        '12': 'I2C_SDA',      // IO8
        '17': 'I2C_SCL',      // IO9
        '37': 'UART0_TX',     // TXD0
        '36': 'UART0_RX',     // RXD0
        '4': 'LED_NET',       // IO4
        '5': 'KEY_BOOT_USER', // IO5
      }
    },
    { designator: 'U2', role: 'ams1117', x: 180, y: 630, nets: { '3': 'VBUS_5V', '1': 'GND', '2': 'VCC_3V3', '4': 'VCC_3V3' } },
    { designator: 'C1', role: 'c_10u', x: 180, y: 520, nets: { '1': 'VBUS_5V', '2': 'GND' } },
    { designator: 'C2', role: 'c_100n', x: 290, y: 520, nets: { '1': 'VCC_3V3', '2': 'GND' } },
    // EN 上拉复位阻容
    { designator: 'R_EN', role: 'r_10k', x: 220, y: 380, nets: { '1': 'VCC_3V3', '2': 'ESP_EN' } },
    { designator: 'C_EN', role: 'c_100n', x: 220, y: 310, nets: { '1': 'ESP_EN', '2': 'GND' } },
    // I2C 4.7k 上拉电阻 + 4P 传感器排针
    { designator: 'R_SCL', role: 'r_4k7', x: 840, y: 620, nets: { '1': 'VCC_3V3', '2': 'I2C_SCL' } },
    { designator: 'R_SDA', role: 'r_4k7', x: 840, y: 550, nets: { '1': 'VCC_3V3', '2': 'I2C_SDA' } },
    { designator: 'J1', role: 'hdr_4p', x: 980, y: 580, nets: { '1': 'VCC_3V3', '2': 'GND', '3': 'I2C_SCL', '4': 'I2C_SDA' } },
    // 指示灯 + 按键
    { designator: 'LED1', role: 'led_red', x: 840, y: 400, rotation: 180, nets: { '1': 'LED_NET', '2': 'LED_NET_K' } },
    { designator: 'R_LED', role: 'r_220', x: 950, y: 400, nets: { '1': 'LED_NET_K', '2': 'GND' } },
    { designator: 'R_KEY', role: 'r_10k', x: 840, y: 270, nets: { '1': 'VCC_3V3', '2': 'KEY_BOOT_USER' } },
    { designator: 'SW1', role: 'btn', x: 960, y: 270, nets: { '1': 'KEY_BOOT_USER', '3': 'GND', '2': 'NC', '4': 'NC' } },
  ];

  // === 案例 3 (rev1-before)：规范 STM32 最小外设板（LED_STATUS 在 PA5，后续改版移到 PA6） ===
  const case3Rev1Specs = [
    {
      designator: 'U1', role: 'stm32', x: 520, y: 450, stub: 25, defaultNet: 'NC',
      nets: {
        '24': 'VCC_3V3', '36': 'VCC_3V3', '48': 'VCC_3V3', '9': 'VCC_3V3', '1': 'VCC_3V3',
        '23': 'GND', '35': 'GND', '47': 'GND', '8': 'GND',
        '44': 'BOOT0_NET',
        '15': 'LED_STATUS',   // PA5（准备改版迁出到 PA6 以释放 SPI1_SCK）
        '18': 'KEY_USER',     // PB0
        '42': 'I2C1_SCL',     // PB6
        '43': 'I2C1_SDA',     // PB7
      }
    },
    { designator: 'U2', role: 'ams1117', x: 180, y: 620, nets: { '3': 'VBUS_5V', '1': 'GND', '2': 'VCC_3V3', '4': 'VCC_3V3' } },
    { designator: 'C1', role: 'c_100n', x: 180, y: 500, nets: { '1': 'VCC_3V3', '2': 'GND' } },
    { designator: 'R_BOOT', role: 'r_10k', x: 220, y: 360, nets: { '1': 'BOOT0_NET', '2': 'GND' } },
    { designator: 'R_SCL', role: 'r_4k7', x: 850, y: 620, nets: { '1': 'VCC_3V3', '2': 'I2C1_SCL' } },
    { designator: 'R_SDA', role: 'r_4k7', x: 850, y: 550, nets: { '1': 'VCC_3V3', '2': 'I2C1_SDA' } },
    { designator: 'J1', role: 'hdr_4p', x: 980, y: 580, nets: { '1': 'VCC_3V3', '2': 'GND', '3': 'I2C1_SCL', '4': 'I2C1_SDA' } },
    { designator: 'LED1', role: 'led_red', x: 850, y: 400, rotation: 180, nets: { '1': 'LED_STATUS', '2': 'LED1_K' } },
    { designator: 'R_LED', role: 'r_220', x: 960, y: 400, nets: { '1': 'LED1_K', '2': 'GND' } },
    { designator: 'SW1', role: 'btn', x: 850, y: 270, nets: { '1': 'KEY_USER', '3': 'GND', '2': 'NC', '4': 'NC' } },
  ];

  await buildSingleExample(
    bridge,
    projectsRoot,
    path.join(examplesDir, 'case1-stm32-audit-fix'),
    'case1-stm32-audit-fix',
    'case1-stm32-audit-fix',
    case1Specs
  );

  await buildSingleExample(
    bridge,
    projectsRoot,
    path.join(examplesDir, 'case2-esp32s3-codegen'),
    'case2-esp32s3-codegen',
    'case2-esp32s3-codegen',
    case2Specs
  );

  const rev1Dir = path.join(examplesDir, 'case3-stm32-remap-eco/rev1-before');
  const rev2Dir = path.join(examplesDir, 'case3-stm32-remap-eco/rev2-after');
  await buildSingleExample(
    bridge,
    projectsRoot,
    rev1Dir,
    'case3-stm32-remap',
    'case3-stm32-remap',
    case3Rev1Specs
  );

  // 通过真实 CLI 增量挪脚生成 rev2-after（PA5 -> PA6）
  if (fs.existsSync(rev2Dir)) fs.rmSync(rev2Dir, { recursive: true, force: true });
  copyDirRecursive(rev1Dir, rev2Dir);
  const remapRes = await remapPinsViaCli(
    rev2Dir,
    [{ fromPin: 'PA5', toPin: 'PA6', net: 'LED_STATUS' }],
    { platform: 'stm32hal' }
  );
  console.log('Generated case3 rev2-after via CLI remap:', remapRes.resolvedMaps, 'ERC errors:', remapRes.ercCheck.ercErrorCount);
})();
