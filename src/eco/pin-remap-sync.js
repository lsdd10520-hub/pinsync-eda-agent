'use strict';

const fs = require('fs');
const path = require('path');
const { parseEprj3Project } = require('../parser/eprj3-parser');
const { detectMcuComponents } = require('../knowledge/mcu-profiles');
const { extractPinBindings, generateFirmwareFiles, writeFirmwareOutput } = require('../codegen/firmware-generator');
const { withCliProjectSession } = require('../autofix/sch-patcher');

/**
 * 对比两个 .eprj3 版本之间的主控引脚映射变化，并生成新固件与 ECO_CHANGELOG.md
 */
function diffProjectsAndGenerateEco(oldTargetPath, newTargetPath, options = {}) {
  const oldParsed = parseEprj3Project(oldTargetPath);
  const newParsed = parseEprj3Project(newTargetPath);

  const oldModel = extractPinBindings(oldParsed);
  const newModel = extractPinBindings(newParsed);

  const oldByNet = new Map(oldModel.bindings.map((b) => [b.netName, b]));
  const newByNet = new Map(newModel.bindings.map((b) => [b.netName, b]));

  const changes = [];
  for (const [netName, nb] of newByNet.entries()) {
    const ob = oldByNet.get(netName);
    if (!ob) {
      changes.push({ type: 'ADDED', netName, oldGpio: '-', newGpio: nb.gpio, role: nb.role });
    } else if (ob.gpio !== nb.gpio) {
      changes.push({ type: 'REMAPPED', netName, oldGpio: ob.gpio, newGpio: nb.gpio, role: nb.role });
    }
  }
  for (const [netName, ob] of oldByNet.entries()) {
    if (!newByNet.has(netName)) {
      changes.push({ type: 'REMOVED', netName, oldGpio: ob.gpio, newGpio: '-', role: ob.role });
    }
  }

  const generated = generateFirmwareFiles(newModel, { platform: options.platform || 'auto' });
  const oldGenerated = generateFirmwareFiles(oldModel, { platform: options.platform || 'auto' });

  const ecoLines = [];
  ecoLines.push(`# ECO 软硬协同变更单 (Engineering Change Order)`);
  ecoLines.push('');
  ecoLines.push(`- **旧版工程**：\`${oldModel.project.name}\`（指纹 \`${oldModel.fingerprint}\`）`);
  ecoLines.push(`- **新版工程**：\`${newModel.project.name}\`（指纹 \`${newModel.fingerprint}\`）`);
  ecoLines.push(`- **主控芯片**：${newModel.mcu.designator} (${newModel.mcu.title}) ｜ **目标代码平台**：\`${generated.platform}\``);
  ecoLines.push('');
  ecoLines.push('## 1. 原理图引脚重映射清单');
  ecoLines.push('');
  if (changes.length === 0) {
    ecoLines.push('两次版本之间主控 GPIO 引脚分配无变化。');
  } else {
    ecoLines.push('| 变更类型 | 网络名称 | 原 MCU 引脚 | 新 MCU 引脚 | 功能角色 |');
    ecoLines.push('| :---: | :--- | :---: | :---: | :--- |');
    for (const ch of changes) {
      ecoLines.push(`| ${ch.type} | \`${ch.netName}\` | \`${ch.oldGpio}\` | \`${ch.newGpio}\` | ${ch.role} |`);
    }
  }
  ecoLines.push('');
  ecoLines.push('## 2. 固件 `board_pins.h` 宏定义同步差异');
  ecoLines.push('');
  ecoLines.push('```diff');
  const oldLines = oldGenerated.files['board_pins.h'].split('\n');
  const newLines = generated.files['board_pins.h'].split('\n');
  const oldSet = new Set(oldLines);
  const newSet = new Set(newLines);
  for (const l of oldLines) {
    if (l.startsWith('#define PIN_') && !newSet.has(l)) ecoLines.push(`- ${l}`);
  }
  for (const l of newLines) {
    if (l.startsWith('#define PIN_') && !oldSet.has(l)) ecoLines.push(`+ ${l}`);
  }
  ecoLines.push('```');
  ecoLines.push('');

  const ecoMarkdown = ecoLines.join('\n');
  let writtenFiles = [];
  if (options.outDir) {
    writtenFiles = writeFirmwareOutput(options.outDir, generated);
    const ecoPath = path.join(options.outDir, 'ECO_CHANGELOG.md');
    fs.writeFileSync(ecoPath, ecoMarkdown, 'utf8');
    writtenFiles.push(ecoPath.replace(/\\/g, '/'));
  }

  return {
    changes,
    oldFingerprint: oldModel.fingerprint,
    newFingerprint: newModel.fingerprint,
    platform: generated.platform,
    ecoMarkdown,
    writtenFiles,
    generated,
  };
}

/**
 * 通过 lceda-pro CLI 在原工程上执行增量引脚重映射（挪脚改版）并同步更新固件与 ECO 变更单
 * @param {string} targetPath
 * @param {Array<{ fromPin: string, toPin: string, net?: string }>} mappings
 * @param {{ platform?: string, outDir?: string, executable?: string }} [options]
 */
async function remapPinsViaCli(targetPath, mappings, options = {}) {
  const parsedBefore = parseEprj3Project(targetPath);
  const mcus = detectMcuComponents(parsedBefore.components);
  if (mcus.length === 0) {
    throw new Error('工程中未检测到受支持的主控 MCU，无法执行引脚重映射。');
  }
  const { component: mcu, profile } = mcus[0];
  const oldModel = extractPinBindings(parsedBefore);
  const oldGenerated = generateFirmwareFiles(oldModel, { platform: options.platform || 'auto' });

  const resolvedMaps = mappings.map((m) => {
    const fromNorm = m.fromPin.toUpperCase().trim();
    const toNorm = m.toPin.toUpperCase().trim();
    const srcPin = mcu.pins.find((p) => profile.normalizePinName(p) === fromNorm || String(p.pinNumber) === fromNorm);
    const dstPin = mcu.pins.find((p) => profile.normalizePinName(p) === toNorm || String(p.pinNumber) === toNorm);
    if (!srcPin) throw new Error(`源引脚不存在于 ${mcu.designator}: ${m.fromPin}`);
    if (!dstPin) throw new Error(`目标引脚不存在于 ${mcu.designator}: ${m.toPin}`);
    const netName = m.net || srcPin.net;
    if (!netName) throw new Error(`源引脚 ${m.fromPin} 未连接任何网络`);
    if (dstPin.net && !dstPin.noConnect && dstPin.net !== netName) {
      throw new Error(`目标引脚 ${m.toPin} 已被网络 [${dstPin.net}] 占用，请先释放或选择其他空闲引脚`);
    }
    return {
      mcuDesignator: mcu.designator,
      fromGpio: profile.normalizePinName(srcPin),
      fromPinNumber: String(srcPin.pinNumber),
      toGpio: profile.normalizePinName(dstPin),
      toPinNumber: String(dstPin.pinNumber),
      net: netName,
    };
  });

  const cliExec = await withCliProjectSession(
    targetPath,
    async (bridge, sessionId) => {
      return await bridge.invokeScript(
        sessionId,
        `
        const maps = __CLI__.args.maps;
        const curProj = await eda.dmt_Project.getCurrentProjectInfo();
        const schematics = await eda.dmt_Schematic.getAllSchematicsInfo();
        const schematicName = schematics[0].name;
        const pageName = schematics[0].page[0].name;
        const pageUuid = schematics[0].page[0].uuid;
        const identity = { projectId: curProj.uuid, schematicName, pageName };

        const compRes = await eda.sch_SourcePrimitiveComponent.get({ ...identity, designator: maps[0].mcuDesignator });
        if (!compRes.ok) throw new Error('Get MCU failed: ' + JSON.stringify(compRes.error));
        const primitiveId = compRes.value.primitiveId;
        const pinsList = compRes.value.pins;
        const geos = (await eda.sch_SourcePin.getGeometry({ ...identity, primitiveId })).value;

        for (const m of maps) {
          const srcPinItem = pinsList.find(x => String(x.pinNumber) === m.fromPinNumber);
          const dstPinItem = pinsList.find(x => String(x.pinNumber) === m.toPinNumber);
          const dstGeo = geos.find(x => String(x.pinNumber) === m.toPinNumber);
          if (!srcPinItem || !dstPinItem || !dstGeo) throw new Error('Pin lookup failed for remap: ' + JSON.stringify(m));

          await eda.sch_SourcePrimitiveWire.removePinWires({ ...identity, primitiveId, pinId: srcPinItem.pinId });
          await eda.sch_SourcePin.setNoConnect({ ...identity, primitiveId, pinId: srcPinItem.pinId, noConnect: true });

          if (dstPinItem.noConnect) {
            await eda.sch_SourcePin.setNoConnect({ ...identity, primitiveId, pinId: dstPinItem.pinId, noConnect: false });
          }
          const stub = 25;
          let x2 = dstGeo.x, y2 = dstGeo.y;
          if (dstGeo.side === 'left') x2 -= stub;
          else if (dstGeo.side === 'right') x2 += stub;
          else if (dstGeo.side === 'top') y2 += stub;
          else if (dstGeo.side === 'bottom') y2 -= stub;
          else x2 += stub;

          const w = await eda.sch_SourcePrimitiveWire.add({ ...identity, line: [[dstGeo.x, dstGeo.y], [x2, y2]], net: m.net });
          if (!w.ok) throw new Error('Wire add failed: ' + JSON.stringify(w.error));
          const lbl = await eda.sch_SourcePrimitiveAttribute.addNetLabel({ ...identity, net: m.net, x: x2, y: y2 });
          if (!lbl.ok) throw new Error('addNetLabel failed: ' + JSON.stringify(lbl.error));
        }

        const persisted = await eda.sch_SourceDocument.waitForPersistReady({ projectId: curProj.uuid, timeoutMs: 60000 });
        if (!persisted.ok) throw new Error('Persist failed: ' + JSON.stringify(persisted.error));

        const tabId = await eda.dmt_EditorControl.openDocument(pageUuid);
        await eda.dmt_EditorControl.waitForDocumentReady(tabId, 60000);
        await eda.sch_Document.waitForAllDocsConsistent({ timeoutMs: 60000 });
        const ercVerbose = await eda.sch_Drc.check(true, false, true);
        const ercErrors = (ercVerbose || []).filter(e => e.type === 'error' || e.type === 'fatalError');
        return { ercErrorCount: ercErrors.length, ercTotalItems: (ercVerbose || []).length };
        `,
        { maps: resolvedMaps },
        120000
      );
    },
    options
  );

  const parsedAfter = parseEprj3Project(targetPath);
  const newModel = extractPinBindings(parsedAfter);
  const generated = generateFirmwareFiles(newModel, { platform: options.platform || 'auto' });

  const ecoLines = [];
  ecoLines.push(`# ECO 软硬协同变更单 (CLI 增量改版)`);
  ecoLines.push('');
  ecoLines.push(`- **工程名称**：\`${newModel.project.name}\` ｜ **主控**：${newModel.mcu.designator} (${newModel.mcu.title})`);
  ecoLines.push(`- **指纹变更**：\`${oldModel.fingerprint}\` -> \`${newModel.fingerprint}\``);
  ecoLines.push(`- **原理图 ERC 复验**：错误数 \`${cliExec.ercErrorCount}\`（总提示 ${cliExec.ercTotalItems}）`);
  ecoLines.push('');
  ecoLines.push('## 1. 引脚重映射记录');
  ecoLines.push('');
  ecoLines.push('| 网络名 | 原引脚 | 新引脚 | 状态 |');
  ecoLines.push('| :--- | :---: | :---: | :---: |');
  for (const m of resolvedMaps) {
    ecoLines.push(`| \`${m.net}\` | \`${m.fromGpio}\` (Pin ${m.fromPinNumber}) | \`${m.toGpio}\` (Pin ${m.toPinNumber}) | 已同步改线并重跑 ERC |`);
  }
  ecoLines.push('');
  ecoLines.push('## 2. 固件 `board_pins.h` 同步变更对比');
  ecoLines.push('');
  ecoLines.push('```diff');
  const oldLines = oldGenerated.files['board_pins.h'].split('\n');
  const newLines = generated.files['board_pins.h'].split('\n');
  const oldSet = new Set(oldLines);
  const newSet = new Set(newLines);
  for (const l of oldLines) {
    if (l.startsWith('#define PIN_') && !newSet.has(l)) ecoLines.push(`- ${l}`);
  }
  for (const l of newLines) {
    if (l.startsWith('#define PIN_') && !oldSet.has(l)) ecoLines.push(`+ ${l}`);
  }
  ecoLines.push('```');
  ecoLines.push('');

  const ecoMarkdown = ecoLines.join('\n');
  let writtenFiles = [];
  if (options.outDir) {
    writtenFiles = writeFirmwareOutput(options.outDir, generated);
    const ecoPath = path.join(options.outDir, 'ECO_CHANGELOG.md');
    fs.writeFileSync(ecoPath, ecoMarkdown, 'utf8');
    writtenFiles.push(ecoPath.replace(/\\/g, '/'));
  }

  return {
    resolvedMaps,
    ercCheck: cliExec,
    oldFingerprint: oldModel.fingerprint,
    newFingerprint: newModel.fingerprint,
    platform: generated.platform,
    ecoMarkdown,
    writtenFiles,
    generated,
  };
}

module.exports = {
  diffProjectsAndGenerateEco,
  remapPinsViaCli,
};
