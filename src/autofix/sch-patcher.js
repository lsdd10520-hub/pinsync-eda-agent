'use strict';

const fs = require('fs');
const path = require('path');
const { LcedaCliBridge } = require('../bridge/lceda-cli');
const { resolveProjectPaths, parseEprj3Project } = require('../parser/eprj3-parser');
const { auditProject } = require('../analyzer/electrical-rules');
const { isThreeThreeNet } = require('../analyzer/electrical-rules');

function copyDirRecursive(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name);
    const d = path.join(dst, entry.name);
    if (entry.isDirectory()) copyDirRecursive(s, d);
    else fs.copyFileSync(s, d);
  }
}

/**
 * 在嘉立创EDA白名单工程根目录下安全执行对目标 .eprj3 的无头 CLI 会话操作
 * 若目标工程原本不在白名单根目录下，则先拷贝至临时工作目录运行落盘，再同步回原工程路径
 */
async function withCliProjectSession(targetPath, fn, options = {}) {
  const bridge = new LcedaCliBridge(options);
  const { projectDir, eprj3File, projectName } = resolveProjectPaths(targetPath);

  // 先用空会话获取 allowed projectsRoots，判断当前路径是否在白名单内
  let workDir = projectDir;
  let workEprj3 = eprj3File;
  let isTempCopy = false;
  let session = null;

  const tempBare = await bridge.openSession(undefined, true);
  let projectsRoots = [];
  try {
    projectsRoots = await bridge.invokeScript(
      tempBare.sessionId,
      'return await eda.sys_FileSystem.getProjectsPaths();',
      undefined,
      20000
    );
  } finally {
    await bridge.closeSession(tempBare.sessionId).catch(() => {});
  }

  const normDir = projectDir.toLowerCase();
  const inWhitelist = (projectsRoots || []).some((r) => normDir.startsWith(String(r).replace(/\\/g, '/').toLowerCase()));

  if (!inWhitelist && projectsRoots && projectsRoots.length > 0) {
    const root = String(projectsRoots[0]).replace(/\\/g, '/');
    const stamp = `__pinsync_tmp_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    workDir = `${root}/${stamp}`;
    workEprj3 = `${workDir}/${projectName}.eprj3`;
    copyDirRecursive(projectDir, workDir);
    isTempCopy = true;
  }

  try {
    session = await bridge.openSession(workEprj3, true);
    // 等待工程与原理图文档树在无头渲染进程全部加载完毕
    await bridge.invokeScript(
      session.sessionId,
      `
      await eda.dmt_Project.waitForReady(undefined, 60000);
      for (let i = 0; i < 40; i++) {
        const cur = await eda.dmt_Project.getCurrentProjectInfo();
        const sch = await eda.dmt_Schematic.getAllSchematicsInfo().catch(() => []);
        if (cur && cur.uuid && sch && sch.length > 0 && sch[0].page && sch[0].page.length > 0) {
          return cur;
        }
        await new Promise(r => eda.sys_Timer.setTimeoutTimer('w-' + Math.random(), 400, r));
      }
      throw new Error('打开工程或加载原理图树超时: ' + __CLI__.args.path);
      `,
      { path: workEprj3 },
      60000
    );

    const result = await fn(bridge, session.sessionId, { workDir, workEprj3 });

    // 关闭会话后若使用了临时目录，则把最新落盘工程同步回原目录
    await bridge.closeSession(session.sessionId).catch(() => {});
    session = null;

    if (isTempCopy) {
      copyDirRecursive(workDir, projectDir);
    }
    return result;
  } finally {
    if (session) {
      await bridge.closeSession(session.sessionId).catch(() => {});
    }
    if (isTempCopy && fs.existsSync(workDir)) {
      fs.rmSync(workDir, { recursive: true, force: true });
    }
  }
}

/**
 * 找出工程里现有的 3.3V 正电源网络名
 */
function detect3v3PowerNetName(parsed) {
  const hit = parsed.nets.find((n) => isThreeThreeNet(n.name));
  if (hit) return hit.name;
  const vcc = parsed.nets.find((n) => /^(VCC|VDD|3V3)$/i.test(n.name));
  return vcc ? vcc.name : 'VCC_3V3';
}

/**
 * 围绕审查报告中的可自动修复缺陷生成并下发 lceda-pro Source API 修复补丁
 */
async function applyAutoFixesViaCli(targetPath, options = {}) {
  const parsedBefore = parseEprj3Project(targetPath);
  const auditBefore = auditProject(parsedBefore);
  const fixable = auditBefore.issues.filter((i) => i.autoFixable && i.fixAction);

  if (fixable.length === 0) {
    return {
      applied: [],
      auditBefore,
      auditAfter: auditBefore,
      ercCheck: null,
      message: '未发现需要自动修复的缺陷。',
    };
  }

  const powerNet3v3 = detect3v3PowerNetName(parsedBefore);

  // 计算页面空白处起始坐标（在已有器件最右侧或最下方空白区）
  let maxX = 200;
  let minY = 200;
  for (const c of parsedBefore.components) {
    if (c.x > maxX) maxX = c.x;
    if (c.y < minY) minY = c.y;
  }

  // 构建待执行补丁指令列表
  const patches = [];
  let slotIndex = 0;

  for (const iss of fixable) {
    const act = iss.fixAction;
    if (act.type === 'DISCONNECT_AND_NC') {
      patches.push({
        issueId: iss.id,
        kind: 'DISCONNECT_AND_NC',
        designator: act.designator,
        pinNumber: String(act.pinNumber),
      });
    } else if (act.type === 'SWAP_UART_NET') {
      // 在串口桥上寻找另一条收发网络对调（例如 TXD 与 RXD 对调）
      const peerComp = parsedBefore.components.find((c) => c.designator === act.peerDesignator);
      if (peerComp) {
        const currentPin = peerComp.pins.find((p) => String(p.pinNumber) === String(act.peerPinNumber));
        const isTx = /TX/i.test(currentPin?.pinName || '');
        const matePin = peerComp.pins.find((p) =>
          String(p.pinNumber) !== String(act.peerPinNumber) &&
          (isTx ? /\bRXD\b|\bRX\b/i.test(p.pinName) : /\bTXD\b|\bTX\b/i.test(p.pinName))
        );
        if (currentPin && matePin && currentPin.net && matePin.net && currentPin.net !== matePin.net) {
          // 避免对同一个 peer 对重复添加两条交换补丁
          const dup = patches.some(
            (p) => p.kind === 'SWAP_PEER_PINS' && p.designator === peerComp.designator
          );
          if (!dup) {
            patches.push({
              issueId: iss.id,
              kind: 'SWAP_PEER_PINS',
              designator: peerComp.designator,
              pinA: String(currentPin.pinNumber),
              netA: currentPin.net,
              pinB: String(matePin.pinNumber),
              netB: matePin.net,
            });
          }
        }
      }
    } else if (act.type === 'ADD_PULLUP') {
      patches.push({
        issueId: iss.id,
        kind: 'ADD_RESISTOR_BETWEEN',
        lcscId: act.lcscId || 'C23162',
        net1: act.netName,
        net2: powerNet3v3,
        x: Math.min(980, Math.max(760, maxX + 100)),
        y: Math.max(240, 620 - slotIndex * 80),
        tag: `R_PU_${slotIndex + 1}`,
      });
      slotIndex++;
    } else if (act.type === 'ADD_PULLDOWN' || act.type === 'ADD_PULLDOWN_ON_NET') {
      patches.push({
        issueId: iss.id,
        kind: 'ADD_PULLDOWN_TO_PIN',
        designator: act.designator,
        pinNumber: act.pinNumber ? String(act.pinNumber) : null,
        net1: act.netName,
        net2: act.targetNet || 'GND',
        lcscId: act.lcscId || 'C25804',
        x: Math.min(980, Math.max(760, maxX + 100)),
        y: Math.max(240, 620 - slotIndex * 80),
        tag: `R_PD_${slotIndex + 1}`,
      });
      slotIndex++;
    }
  }

  const cliResult = await withCliProjectSession(
    targetPath,
    async (bridge, sessionId) => {
      return await bridge.invokeScript(
        sessionId,
        `
        const patches = __CLI__.args.patches;
        const curProj = await eda.dmt_Project.getCurrentProjectInfo();
        const schematics = await eda.dmt_Schematic.getAllSchematicsInfo();
        const schematicName = schematics[0].name;
        const pageName = schematics[0].page[0].name;
        const pageUuid = schematics[0].page[0].uuid;
        const identity = { projectId: curProj.uuid, schematicName, pageName };

        async function wirePinToNet(primitiveId, pinGeo, netName) {
          const stub = 20;
          let x2 = pinGeo.x, y2 = pinGeo.y;
          if (pinGeo.side === 'left') x2 -= stub;
          else if (pinGeo.side === 'right') x2 += stub;
          else if (pinGeo.side === 'top') y2 += stub;
          else if (pinGeo.side === 'bottom') y2 -= stub;
          else x2 += stub;

          const w = await eda.sch_SourcePrimitiveWire.add({ ...identity, line: [[pinGeo.x, pinGeo.y], [x2, y2]], net: netName });
          if (!w.ok) throw new Error('Wire add failed: ' + JSON.stringify(w.error));
          const lbl = await eda.sch_SourcePrimitiveAttribute.addNetLabel({ ...identity, net: netName, x: x2, y: y2 });
          if (!lbl.ok) throw new Error('addNetLabel failed: ' + JSON.stringify(lbl.error));
        }

        async function fetchDeviceByLcsc(lcscId) {
          const r = await eda.lib_Device.getByLcscIds(lcscId);
          const item = Array.isArray(r) ? r[0] : r;
          if (!item || !item.uuid) throw new Error('Cannot find device ' + lcscId);
          const sysLib = await eda.lib_LibrariesList.getSystemLibraryUuid();
          return { name: item.name, libraryUuid: item.libraryUuid || sysLib };
        }

        const applied = [];
        for (const p of patches) {
          if (p.kind === 'DISCONNECT_AND_NC') {
            const compRes = await eda.sch_SourcePrimitiveComponent.get({ ...identity, designator: p.designator });
            if (!compRes.ok) throw new Error('Get comp failed: ' + JSON.stringify(compRes.error));
            const primitiveId = compRes.value.primitiveId;
            const pinItem = compRes.value.pins.find(x => String(x.pinNumber) === p.pinNumber);
            if (!pinItem) throw new Error('Pin not found: ' + p.designator + '.' + p.pinNumber);
            await eda.sch_SourcePrimitiveWire.removePinWires({ ...identity, primitiveId, pinId: pinItem.pinId });
            await eda.sch_SourcePin.setNoConnect({ ...identity, primitiveId, pinId: pinItem.pinId, noConnect: true });
            applied.push({ issueId: p.issueId, action: 'Disconnected and marked NC on ' + p.designator + '.' + p.pinNumber });
          } else if (p.kind === 'SWAP_PEER_PINS') {
            const compRes = await eda.sch_SourcePrimitiveComponent.get({ ...identity, designator: p.designator });
            if (!compRes.ok) throw new Error('Get comp failed: ' + JSON.stringify(compRes.error));
            const primitiveId = compRes.value.primitiveId;
            const pinA = compRes.value.pins.find(x => String(x.pinNumber) === p.pinA);
            const pinB = compRes.value.pins.find(x => String(x.pinNumber) === p.pinB);
            const geos = (await eda.sch_SourcePin.getGeometry({ ...identity, primitiveId })).value;
            const geoA = geos.find(x => String(x.pinNumber) === p.pinA);
            const geoB = geos.find(x => String(x.pinNumber) === p.pinB);
            await eda.sch_SourcePrimitiveWire.removePinWires({ ...identity, primitiveId, pinId: pinA.pinId });
            await eda.sch_SourcePrimitiveWire.removePinWires({ ...identity, primitiveId, pinId: pinB.pinId });
            await wirePinToNet(primitiveId, geoA, p.netB);
            await wirePinToNet(primitiveId, geoB, p.netA);
            applied.push({ issueId: p.issueId, action: 'Swapped ' + p.designator + ' pins ' + p.pinA + '/' + p.pinB + ' nets (' + p.netA + ' <-> ' + p.netB + ')' });
          } else if (p.kind === 'ADD_RESISTOR_BETWEEN') {
            const dev = await fetchDeviceByLcsc(p.lcscId);
            const addRes = await eda.sch_SourcePrimitiveComponent.add({
              ...identity,
              libraryUuid: dev.libraryUuid,
              name: dev.name,
              x: p.x,
              y: p.y,
            });
            if (!addRes.ok) throw new Error('Add pullup resistor failed: ' + JSON.stringify(addRes.error));
            const pid = addRes.value.primitiveId;
            const geos = (await eda.sch_SourcePin.getGeometry({ ...identity, primitiveId: pid })).value;
            await wirePinToNet(pid, geos[0], p.net1);
            await wirePinToNet(pid, geos[1], p.net2);
            applied.push({ issueId: p.issueId, action: 'Added pull-up resistor ' + addRes.value.designator + ' (' + dev.name + ') between ' + p.net1 + ' and ' + p.net2 });
          } else if (p.kind === 'ADD_PULLDOWN_TO_PIN') {
            if (p.designator && p.pinNumber) {
              const compRes = await eda.sch_SourcePrimitiveComponent.get({ ...identity, designator: p.designator });
              const pid = compRes.value.primitiveId;
              const pinItem = compRes.value.pins.find(x => String(x.pinNumber) === p.pinNumber);
              const geos = (await eda.sch_SourcePin.getGeometry({ ...identity, primitiveId: pid })).value;
              const geo = geos.find(x => String(x.pinNumber) === p.pinNumber);
              if (pinItem && pinItem.noConnect) {
                await eda.sch_SourcePin.setNoConnect({ ...identity, primitiveId: pid, pinId: pinItem.pinId, noConnect: false });
              }
              await wirePinToNet(pid, geo, p.net1);
            }
            const dev = await fetchDeviceByLcsc(p.lcscId);
            const addRes = await eda.sch_SourcePrimitiveComponent.add({
              ...identity,
              libraryUuid: dev.libraryUuid,
              name: dev.name,
              x: p.x,
              y: p.y,
            });
            if (!addRes.ok) throw new Error('Add pulldown resistor failed: ' + JSON.stringify(addRes.error));
            const rPid = addRes.value.primitiveId;
            const rGeos = (await eda.sch_SourcePin.getGeometry({ ...identity, primitiveId: rPid })).value;
            await wirePinToNet(rPid, rGeos[0], p.net1);
            await wirePinToNet(rPid, rGeos[1], p.net2);
            applied.push({ issueId: p.issueId, action: 'Added pull-down resistor ' + addRes.value.designator + ' (' + dev.name + ') for ' + p.net1 + ' -> ' + p.net2 });
          }
        }

        const persisted = await eda.sch_SourceDocument.waitForPersistReady({ projectId: curProj.uuid, timeoutMs: 60000 });
        if (!persisted.ok) throw new Error('Persist failed: ' + JSON.stringify(persisted.error));

        const tabId = await eda.dmt_EditorControl.openDocument(pageUuid);
        await eda.dmt_EditorControl.waitForDocumentReady(tabId, 60000);
        await eda.sch_Document.waitForAllDocsConsistent({ timeoutMs: 60000 });
        const ercVerbose = await eda.sch_Drc.check(true, false, true);
        const ercErrors = (ercVerbose || []).filter(e => e.type === 'error' || e.type === 'fatalError');
        return { applied, ercErrorCount: ercErrors.length, ercTotalItems: (ercVerbose || []).length };
        `,
        { patches },
        120000
      );
    },
    options
  );

  const parsedAfter = parseEprj3Project(targetPath);
  const auditAfter = auditProject(parsedAfter);

  return {
    applied: cliResult.applied,
    ercCheck: {
      ercErrorCount: cliResult.ercErrorCount,
      ercTotalItems: cliResult.ercTotalItems,
    },
    auditBefore,
    auditAfter,
  };
}

module.exports = {
  withCliProjectSession,
  applyAutoFixesViaCli,
  copyDirRecursive,
};
