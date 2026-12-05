'use strict';

const fs = require('fs');
const path = require('path');

/**
 * 坐标标准化键（保留两位小数，消除浮点旋转误差）
 */
function roundCoord(v) {
  return Math.round(Number(v) * 100) / 100;
}

function ptKey(x, y) {
  return `${roundCoord(x)},${roundCoord(y)}`;
}

/**
 * 简单并查集
 */
class UnionFind {
  constructor() {
    this.parent = new Map();
  }
  find(x) {
    if (!this.parent.has(x)) this.parent.set(x, x);
    let root = x;
    while (this.parent.get(root) !== root) {
      root = this.parent.get(root);
    }
    let cur = x;
    while (cur !== root) {
      const next = this.parent.get(cur);
      this.parent.set(cur, root);
      cur = next;
    }
    return root;
  }
  union(a, b) {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra !== rb) this.parent.set(rb, ra);
  }
}

/**
 * 递归查找目录下所有匹配后缀的文件
 */
function findFilesByExt(dir, ext, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      findFilesByExt(full, ext, out);
    } else if (entry.name.toLowerCase().endsWith(ext)) {
      out.push(full);
    }
  }
  return out;
}

/**
 * 定位 .eprj3 工程根目录与工程文件
 * @param {string} targetPath 工程目录或 .eprj3 文件路径
 */
function resolveProjectPaths(targetPath) {
  const abs = path.resolve(targetPath);
  if (!fs.existsSync(abs)) {
    throw new Error(`工程路径不存在: ${abs}`);
  }
  const stat = fs.statSync(abs);
  let projectDir = abs;
  let eprj3File = null;
  if (stat.isFile()) {
    projectDir = path.dirname(abs);
    eprj3File = abs;
  } else {
    const files = fs.readdirSync(abs).filter((f) => f.toLowerCase().endsWith('.eprj3'));
    if (files.length === 0) {
      throw new Error(`目录下未找到 .eprj3 文件: ${abs}`);
    }
    eprj3File = path.join(abs, files[0]);
  }
  return {
    projectDir: projectDir.replace(/\\/g, '/'),
    eprj3File: eprj3File.replace(/\\/g, '/'),
    projectName: path.basename(eprj3File, '.eprj3'),
  };
}

/**
 * 解析单个 .esch2 文件的日志记录流，按 DOCHEAD 分块并执行 ticket 最终一致性归并
 * @param {string} content
 */
function parseEsch2Stream(content) {
  const blocks = [];
  let current = null;

  const lines = content.split(/\r?\n/);
  for (const rawLine of lines) {
    let line = rawLine.trim();
    if (!line) continue;
    if (line.endsWith('|')) line = line.slice(0, -1);
    const sep = line.indexOf('||');
    if (sep < 0) continue;

    let outer;
    try {
      outer = JSON.parse(line.slice(0, sep));
    } catch (_) {
      continue;
    }

    const innerRaw = line.slice(sep + 2).trim();
    let inner = null;
    if (innerRaw && innerRaw !== '""') {
      try {
        inner = JSON.parse(innerRaw);
      } catch (_) {
        inner = innerRaw;
      }
    }

    if (outer.type === 'DOCHEAD') {
      current = {
        head: inner || {},
        records: new Map(),
        deleted: false,
      };
      blocks.push(current);
      continue;
    }

    if (!current) continue;
    if (outer.type === 'DELETE_DOC') {
      current.deleted = true;
      continue;
    }

    const recKey = `${outer.type}::${outer.id || ''}`;
    const ticket = typeof outer.ticket === 'number' ? outer.ticket : 0;
    const prev = current.records.get(recKey);
    if (!prev || ticket >= prev.ticket) {
      current.records.set(recKey, {
        type: outer.type,
        id: outer.id || '',
        ticket,
        inner,
      });
    }
  }

  return blocks
    .filter((b) => !b.deleted)
    .map((b) => {
      const byType = {};
      for (const rec of b.records.values()) {
        if (rec.inner === null || rec.inner === '') continue; // 删除墓碑
        if (!byType[rec.type]) byType[rec.type] = [];
        byType[rec.type].push({ id: rec.id, ticket: rec.ticket, ...rec.inner });
      }
      return { head: b.head, byType };
    });
}

/**
 * 解析 SYMBOL 文档块为结构化符号与引脚定义
 */
function extractSymbol(block) {
  const meta = (block.byType.META || [])[0] || {};
  const attrs = block.byType.ATTR || [];
  const pinsRaw = block.byType.PIN || [];

  const attrsByParent = new Map();
  const topAttrs = {};
  for (const a of attrs) {
    if (!a.parentId) {
      if (a.key) topAttrs[a.key] = a.value;
    } else {
      if (!attrsByParent.has(a.parentId)) attrsByParent.set(a.parentId, {});
      if (a.key) attrsByParent.get(a.parentId)[a.key] = a.value;
    }
  }

  const pins = pinsRaw.map((p) => {
    const pAttrs = attrsByParent.get(p.id) || {};
    return {
      pinObjId: p.id,
      partId: p.partId || '',
      x: Number(p.x || 0),
      y: Number(p.y || 0),
      rotation: Number(p.rotation || 0),
      length: Number(p.length || 0),
      pinNumber: String(pAttrs['Pin Number'] ?? ''),
      pinName: String(pAttrs['Pin Name'] ?? ''),
      pinType: String(pAttrs['Pin Type'] ?? ''),
    };
  });

  return {
    uuid: block.head.uuid,
    title: meta.title || topAttrs.Symbol || '',
    docType: meta.docType,
    tags: meta.tags || [],
    pins,
  };
}

/**
 * 判断某点 (px, py) 是否严格落在水平/垂直线段内部（用于 T 型连接）
 */
function pointOnOrthoSegment(px, py, x1, y1, x2, y2, eps = 0.05) {
  if (Math.abs(x1 - x2) < eps && Math.abs(px - x1) < eps) {
    const minY = Math.min(y1, y2);
    const maxY = Math.max(y1, y2);
    return py > minY - eps && py < maxY + eps;
  }
  if (Math.abs(y1 - y2) < eps && Math.abs(py - y1) < eps) {
    const minX = Math.min(x1, x2);
    const maxX = Math.max(x1, x2);
    return px > minX - eps && px < maxX + eps;
  }
  return false;
}

/**
 * 解析完整 .eprj3 工程的所有原理图图页，输出器件、引脚连接与网络拓扑
 * @param {string} targetPath 工程目录或 .eprj3 文件路径
 */
function parseEprj3Project(targetPath) {
  const { projectDir, eprj3File, projectName } = resolveProjectPaths(targetPath);

  let projectMeta = {};
  try {
    const rawMeta = fs.readFileSync(eprj3File, 'utf8');
    projectMeta = JSON.parse(rawMeta);
  } catch (_) {
    // 兼容非标准 JSON 首行格式
  }

  const schDir = path.join(projectDir, 'sch');
  const esch2Files = findFilesByExt(schDir, '.esch2');
  if (esch2Files.length === 0) {
    throw new Error(`工程中未找到任何 .esch2 原理图文件: ${projectDir}`);
  }

  const symbolsByUuid = new Map();
  const devicesByUuid = new Map();
  const schPages = [];

  for (const file of esch2Files) {
    const content = fs.readFileSync(file, 'utf8');
    const blocks = parseEsch2Stream(content);
    for (const b of blocks) {
      const dt = b.head.docType;
      if (dt === 'SYMBOL') {
        const sym = extractSymbol(b);
        symbolsByUuid.set(sym.uuid, sym);
      } else if (dt === 'DEVICE') {
        const meta = (b.byType.META || [])[0] || {};
        devicesByUuid.set(b.head.uuid, {
          uuid: b.head.uuid,
          title: meta.title || '',
          tags: meta.tags || [],
          attributes: meta.attributes || {},
        });
      } else if (dt === 'SCH_PAGE') {
        schPages.push({ file: file.replace(/\\/g, '/'), block: b });
      }
    }
  }

  const allComponents = [];
  const allSheets = [];
  const globalNetsMap = new Map(); // netName -> { name, nodes: [] }
  const floatingPins = [];

  for (const { file, block } of schPages) {
    const meta = (block.byType.META || [])[0] || {};
    const sheetName = meta.title || path.basename(file, '.esch2');
    const sheetUuid = block.head.uuid;
    const compsRaw = block.byType.COMPONENT || [];
    const attrsRaw = block.byType.ATTR || [];
    const wiresRaw = block.byType.WIRE || [];
    const linesRaw = block.byType.LINE || [];

    const attrsByParent = new Map();
    const noConnectCoords = new Set();

    for (const a of attrsRaw) {
      if (a.key === 'NO_CONNECT' && String(a.value).toLowerCase() === 'yes') {
        if (a.x !== null && a.x !== undefined && a.y !== null && a.y !== undefined) {
          noConnectCoords.add(ptKey(a.x, a.y));
        }
      }
      if (a.parentId) {
        if (!attrsByParent.has(a.parentId)) attrsByParent.set(a.parentId, {});
        if (a.key) attrsByParent.get(a.parentId)[a.key] = a.value;
      }
    }

    // 解析导线与网络标签
    const wireNetNames = new Map();
    for (const w of wiresRaw) {
      const wAttrs = attrsByParent.get(w.id) || {};
      if (wAttrs.NET) wireNetNames.set(w.id, String(wAttrs.NET));
    }
    // 有些 ATTR 直接挂在 lineGroup 或 parentId 上
    for (const a of attrsRaw) {
      if (a.key === 'NET' && a.parentId && a.value) {
        wireNetNames.set(a.parentId, String(a.value));
      }
    }

    const uf = new UnionFind();
    const groupNames = new Map(); // root -> netName
    const segments = [];

    const assignName = (nodeKey, name) => {
      if (!name) return;
      const root = uf.find(nodeKey);
      if (!groupNames.has(root)) groupNames.set(root, name);
    };

    for (const ln of linesRaw) {
      if (ln.startX === undefined || ln.endX === undefined) continue;
      const k1 = `pt:${ptKey(ln.startX, ln.startY)}`;
      const k2 = `pt:${ptKey(ln.endX, ln.endY)}`;
      uf.union(k1, k2);
      const netName = wireNetNames.get(ln.lineGroup) || '';
      if (netName) {
        assignName(k1, netName);
      }
      segments.push({
        x1: roundCoord(ln.startX),
        y1: roundCoord(ln.startY),
        x2: roundCoord(ln.endX),
        y2: roundCoord(ln.endY),
        netName,
      });
    }

    // 处理悬浮网络标签（未挂到 wire 但坐标与某端点重合）
    for (const a of attrsRaw) {
      if (a.key === 'NET' && a.value && a.x !== null && a.y !== null) {
        const k = `pt:${ptKey(a.x, a.y)}`;
        assignName(k, String(a.value));
      }
    }

    // 解析图页上放置的器件并计算绝对引脚坐标
    const sheetPins = [];
    for (const c of compsRaw) {
      const cAttrs = attrsByParent.get(c.id) || {};
      const symUuid = cAttrs.Symbol || '';
      const devUuid = cAttrs.Device || '';
      const sym = symbolsByUuid.get(symUuid);
      const dev = devicesByUuid.get(devUuid);

      // 跳过图框等无引脚特殊符号
      if (!sym || sym.pins.length === 0 || sym.docType === 20 || /^Drawing-Symbol/i.test(sym.title)) {
        continue;
      }

      const designator = String(cAttrs.Designator || '');
      const devAttrs = dev ? dev.attributes : {};
      const mergedProps = { ...devAttrs, ...cAttrs };

      // 处理电源/地网络符号组件（1 引脚且 docType 为电源/地或 Designator 为空且 Value 为电源/地名）
      const isNetFlagComp =
        sym.pins.length === 1 &&
        (!designator || /^(VCC|VDD|GND|AGND|PGND|3V3|5V|VBUS)/i.test(designator) || sym.docType === 19 || sym.docType === 18);

      const cx = Number(c.x || 0);
      const cy = Number(c.y || 0);
      const rot = Number(c.rotation || 0);
      const rad = (rot * Math.PI) / 180;
      const cos = Math.cos(rad);
      const sin = Math.sin(rad);

      // 多 Part 筛选
      const targetPartId = c.partId || '';
      const hasMultiParts = new Set(sym.pins.map((p) => p.partId).filter(Boolean)).size > 1;
      const relevantPins = hasMultiParts && targetPartId
        ? sym.pins.filter((p) => !p.partId || p.partId === targetPartId)
        : sym.pins;

      const compPins = relevantPins.map((p) => {
        const lx = c.isMirror ? -p.x : p.x;
        const ly = p.y;
        const absX = roundCoord(cx + lx * cos - ly * sin);
        const absY = roundCoord(cy + lx * sin + ly * cos);
        const coordKey = ptKey(absX, absY);
        const noConnect = noConnectCoords.has(coordKey);
        const nodeKey = `pt:${coordKey}`;
        uf.find(nodeKey);

        const pinObj = {
          pinNumber: p.pinNumber,
          pinName: p.pinName,
          pinType: p.pinType,
          x: absX,
          y: absY,
          coordKey,
          nodeKey,
          noConnect,
          net: null,
          designator,
          componentTitle: dev?.title || sym.title,
        };
        sheetPins.push(pinObj);
        return pinObj;
      });

      if (isNetFlagComp && compPins.length === 1) {
        const flagNet = String(cAttrs.Net || cAttrs.Name || cAttrs.Value || sym.title || '').trim();
        if (flagNet) assignName(compPins[0].nodeKey, flagNet);
        continue;
      }

      allComponents.push({
        id: c.id,
        uniqueId: String(cAttrs['Unique ID'] || ''),
        designator,
        partId: targetPartId,
        title: dev?.title || sym.title,
        value: String(mergedProps.Value || ''),
        supplierPart: String(mergedProps['Supplier Part'] || ''),
        manufacturerPart: String(mergedProps['Manufacturer Part'] || ''),
        footprint: String(mergedProps.Footprint || mergedProps['Supplier Footprint'] || ''),
        tags: dev?.tags || sym.tags || [],
        sheet: sheetName,
        sheetUuid,
        x: roundCoord(cx),
        y: roundCoord(cy),
        rotation: rot,
        isMirror: Boolean(c.isMirror),
        pins: compPins,
      });
    }

    // 处理 T 型连接（含引脚或线段端点落在正交线段中间）
    const allPoints = new Set();
    for (const seg of segments) {
      allPoints.add(`pt:${ptKey(seg.x1, seg.y1)}`);
      allPoints.add(`pt:${ptKey(seg.x2, seg.y2)}`);
    }
    for (const sp of sheetPins) {
      allPoints.add(sp.nodeKey);
    }

    for (const key of allPoints) {
      const [px, py] = key.slice(3).split(',').map(Number);
      for (const seg of segments) {
        if (pointOnOrthoSegment(px, py, seg.x1, seg.y1, seg.x2, seg.y2)) {
          uf.union(key, `pt:${ptKey(seg.x1, seg.y1)}`);
        }
      }
    }

    // 把具有相同显式网络名的连通分量合并到一起
    const nameToFirstRoot = new Map();
    // 先传播 groupNames 到并查集最新 root
    const resolvedRootNames = new Map();
    for (const [k, name] of groupNames.entries()) {
      const r = uf.find(k);
      if (!resolvedRootNames.has(r)) resolvedRootNames.set(r, name);
    }
    for (const [r, name] of resolvedRootNames.entries()) {
      if (nameToFirstRoot.has(name)) {
        uf.union(nameToFirstRoot.get(name), r);
      } else {
        nameToFirstRoot.set(name, r);
      }
    }

    // 最终确定每个 root 的网络名
    const finalRootName = new Map();
    for (const [k, name] of groupNames.entries()) {
      const r = uf.find(k);
      if (!finalRootName.has(r)) finalRootName.set(r, name);
    }

    // 为所有器件引脚绑定网络名并聚合到全局网络表
    let autoNetSeq = 1;
    const anonRootNames = new Map();
    for (const comp of allComponents) {
      if (comp.sheetUuid !== sheetUuid) continue;
      for (const pin of comp.pins) {
        const root = uf.find(pin.nodeKey);
        let netName = finalRootName.get(root) || '';
        if (!netName) {
          // 统计这个 root 上连了几只引脚或几条线段
          if (!anonRootNames.has(root)) {
            anonRootNames.set(root, `N$AUTO_${sheetName}_${autoNetSeq++}`);
          }
          netName = anonRootNames.get(root);
        }

        // 先检查这个 root 是否只有 1 个引脚且没有任何线段连接（即完全未接线的悬空引脚）
        const hasTouchingSegment = segments.some(
          (s) =>
            uf.find(`pt:${ptKey(s.x1, s.y1)}`) === root ||
            uf.find(`pt:${ptKey(s.x2, s.y2)}`) === root
        );
        const pinsInRoot = sheetPins.filter((sp) => uf.find(sp.nodeKey) === root);

        if (!hasTouchingSegment && pinsInRoot.length <= 1 && !finalRootName.has(root)) {
          pin.net = null;
          floatingPins.push({
            sheet: sheetName,
            designator: comp.designator,
            componentTitle: comp.title,
            pinNumber: pin.pinNumber,
            pinName: pin.pinName,
            pinType: pin.pinType,
            noConnect: pin.noConnect,
            x: pin.x,
            y: pin.y,
          });
        } else {
          pin.net = netName;
          if (!globalNetsMap.has(netName)) {
            globalNetsMap.set(netName, { name: netName, connections: [] });
          }
          globalNetsMap.get(netName).connections.push({
            sheet: sheetName,
            designator: comp.designator,
            componentTitle: comp.title,
            value: comp.value,
            supplierPart: comp.supplierPart,
            pinNumber: pin.pinNumber,
            pinName: pin.pinName,
            pinType: pin.pinType,
            x: pin.x,
            y: pin.y,
          });
        }
      }
    }

    allSheets.push({
      name: sheetName,
      uuid: sheetUuid,
      file,
      segmentCount: segments.length,
    });
  }

  return {
    project: {
      name: projectName,
      dir: projectDir,
      eprj3File,
      friendlyName: projectMeta.friendlyName || projectName,
      sheets: allSheets,
    },
    components: allComponents,
    nets: Array.from(globalNetsMap.values()).sort((a, b) => a.name.localeCompare(b.name)),
    floatingPins,
  };
}

module.exports = {
  parseEprj3Project,
  parseEsch2Stream,
  resolveProjectPaths,
};
