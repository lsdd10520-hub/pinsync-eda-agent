'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');

const { parseEprj3Project } = require('../parser/eprj3-parser');
const { auditProject } = require('../analyzer/electrical-rules');
const { detectMcuComponents } = require('../knowledge/mcu-profiles');
const { extractPinBindings, generateFirmwareFiles } = require('../codegen/firmware-generator');
const { applyAutoFixesViaCli, copyDirRecursive } = require('../autofix/sch-patcher');
const { remapPinsViaCli } = require('../eco/pin-remap-sync');
const {
  explainAuditWithAi,
  parseNaturalRemapInstruction,
  runMultiModelBenchmark,
} = require('../agent/pinsync-agent');
const { PROVIDERS, getConfiguredProviders, callModel } = require('../llm/model-client');
const { loadEnv, updateEnvFile } = require('../utils/env');

const ROOT_DIR = path.resolve(__dirname, '../..');
const SANDBOX_ROOT = path.join(ROOT_DIR, 'runs', 'ui-sandbox');
const UI_HTML_PATH = path.join(__dirname, 'ui.html');

const BUILTIN_CASES = [
  {
    id: 'case1-stm32-audit-fix',
    title: 'Case 1 · STM32 跨协议电气审查与 CLI 自动修复',
    subtitle: 'STM32F103C8T6 · 含 I2C 缺上拉 / UART 反接 / 5V 灌入 / BOOT0 悬空',
    sourceDir: path.join(ROOT_DIR, 'examples', 'case1-stm32-audit-fix'),
    defaultPlatform: 'stm32hal',
  },
  {
    id: 'case2-esp32s3-codegen',
    title: 'Case 2 · ESP32-S3 多平台固件代码生成',
    subtitle: 'ESP32-S3-WROOM-1 · I2C / SPI / UART / ADC / LED 多外设引脚提取',
    sourceDir: path.join(ROOT_DIR, 'examples', 'case2-esp32s3-codegen'),
    defaultPlatform: 'espidf',
  },
  {
    id: 'case3-stm32-remap-eco',
    title: 'Case 3 · STM32 引脚改版重映射与软硬同步 ECO',
    subtitle: 'STM32F103C8T6 · 支持 PA5→PA6 正常改版与 PB0 冲突拦截演示',
    sourceDir: path.join(ROOT_DIR, 'examples', 'case3-stm32-remap-eco', 'rev1-before'),
    defaultPlatform: 'stm32hal',
  },
];

function getAvailableProjects() {
  const list = BUILTIN_CASES.map((c) => ({
    id: c.id,
    title: c.title,
    subtitle: c.subtitle,
    defaultPlatform: c.defaultPlatform,
    sandboxed: true,
    sandboxExists: fs.existsSync(path.join(SANDBOX_ROOT, c.id)),
  }));

  const breathDir = 'C:/Users/lsd/Documents/LCEDA-Pro/projects/breath-555';
  if (fs.existsSync(breathDir)) {
    list.push({
      id: 'warmup-breath-555',
      title: '热身板 · BREATH-555 Type-C 锂电呼吸灯',
      subtitle: '纯模拟/充放电硬件工程 · 零 MCU（用于对比展示）',
      sourceDir: breathDir,
      defaultPlatform: 'stm32hal',
      sandboxed: true,
      sandboxExists: fs.existsSync(path.join(SANDBOX_ROOT, 'warmup-breath-555')),
    });
  }
  return list;
}

function resolveWorkProjectDir({ caseId, projectPath }, resetSandbox = false) {
  if (projectPath && String(projectPath).trim()) {
    const abs = path.resolve(String(projectPath).trim());
    if (!fs.existsSync(abs)) {
      throw new Error(`指定的工程路径不存在: ${abs}`);
    }
    return { caseId: null, workDir: abs, sandboxed: false };
  }

  const targetId = caseId || 'case1-stm32-audit-fix';
  const entry = getAvailableProjects().find((p) => p.id === targetId);
  if (!entry) {
    throw new Error(`未知内置工程 ID: ${targetId}`);
  }
  const sourceDir = entry.sourceDir || BUILTIN_CASES.find((b) => b.id === targetId).sourceDir;
  const sandboxDir = path.join(SANDBOX_ROOT, targetId);

  if (resetSandbox && fs.existsSync(sandboxDir)) {
    fs.rmSync(sandboxDir, { recursive: true, force: true });
  }
  if (!fs.existsSync(sandboxDir)) {
    copyDirRecursive(sourceDir, sandboxDir);
  }
  return { caseId: targetId, workDir: sandboxDir, sandboxed: true };
}

function classifyPinRole(pin, profile, gpioName) {
  if (profile.isPowerPin(pin)) return 'POWER';
  if (profile.isGroundPin(pin)) return 'GND';
  if (profile.bootOrStrapPins.some((b) => b.match.test(pin.pinName))) return 'BOOT';
  if (profile.debugPins && profile.debugPins[gpioName]) return 'DEBUG';
  if (profile.i2cPins && profile.i2cPins[gpioName]) return 'I2C';
  if (profile.uartPins && profile.uartPins[gpioName]) return 'UART';
  if (profile.spiPins && profile.spiPins[gpioName]) return 'SPI';
  if (profile.allGpioPattern.test(gpioName)) return 'GPIO';
  return 'OTHER';
}

function formatLocation(loc) {
  if (!loc) return '';
  if (typeof loc === 'string') return loc;
  const parts = [];
  if (loc.designator) {
    const pinPart = loc.pinName ? `.${loc.pinName}` : '';
    const numPart = loc.pinNumber ? ` (Pin ${loc.pinNumber})` : '';
    parts.push(`${loc.designator}${pinPart}${numPart}`);
  }
  if (loc.peer) parts.push(loc.peer);
  if (loc.net) parts.push(loc.net);
  return parts.join(' ');
}

function buildChipLayout(parsed, audit, bindingsModel) {
  const mcus = detectMcuComponents(parsed.components);
  if (mcus.length === 0) {
    return {
      hasMcu: false,
      packageType: 'NO_MCU',
      mcuDesignator: null,
      mcuTitle: '无 MCU（纯硬件/电源工程）',
      pins: [],
    };
  }

  const { component, profile } = mcus[0];
  const bindingMap = new Map(bindingsModel.bindings.map((b) => [b.gpio, b]));

  const rawPins = [...component.pins].sort((a, b) => {
    const na = parseInt(a.pinNumber, 10);
    const nb = parseInt(b.pinNumber, 10);
    if (!Number.isNaN(na) && !Number.isNaN(nb)) return na - nb;
    return String(a.pinNumber).localeCompare(String(b.pinNumber));
  });

  const total = rawPins.length;
  const isLqfp48 = total >= 40 && total <= 48 && profile.id.startsWith('stm32');

  const pins = rawPins.map((pin, idx) => {
    const gpio = profile.normalizePinName(pin);
    const role = classifyPinRole(pin, profile, gpio);
    const net = pin.net || '';
    const binding = bindingMap.get(gpio) || null;

    // 匹配关联审查问题（按网络名、引脚名或 GPIO 名精准关联）
    const pinIssues = audit.issues.filter((iss) => {
      const hay = `${formatLocation(iss.location)} ${iss.title || ''} ${iss.detail || ''}`.toUpperCase();
      if (net && hay.includes(net.toUpperCase())) return true;
      if (gpio && new RegExp(`\\b${gpio.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(hay)) return true;
      if (pin.pinName && pin.pinName.length >= 2 && new RegExp(`\\b${pin.pinName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(hay)) return true;
      return false;
    });

    let severity = 'ok';
    if (pinIssues.some((i) => i.severity === 'CRITICAL')) severity = 'critical';
    else if (pinIssues.some((i) => i.severity === 'ERROR')) severity = 'error';
    else if (pinIssues.some((i) => i.severity === 'WARNING')) severity = 'warning';
    else if (!net && !pin.noConnect) severity = 'unused';

    let side = 'left';
    let sideIndex = idx;
    if (isLqfp48) {
      const perSide = Math.ceil(total / 4);
      if (idx < perSide) { side = 'left'; sideIndex = idx; }
      else if (idx < perSide * 2) { side = 'bottom'; sideIndex = idx - perSide; }
      else if (idx < perSide * 3) { side = 'right'; sideIndex = perSide * 3 - 1 - idx; }
      else { side = 'top'; sideIndex = total - 1 - idx; }
    } else {
      // ESP32-S3-WROOM-1 或通用双列/三边布局
      const leftCount = Math.ceil(total * 0.36);
      const bottomCount = Math.ceil(total * 0.28);
      if (idx < leftCount) { side = 'left'; sideIndex = idx; }
      else if (idx < leftCount + bottomCount) { side = 'bottom'; sideIndex = idx - leftCount; }
      else { side = 'right'; sideIndex = total - 1 - idx; }
    }

    return {
      pinNumber: pin.pinNumber,
      pinName: pin.pinName,
      gpio,
      role,
      net: net || (pin.noConnect ? 'NC' : ''),
      noConnect: Boolean(pin.noConnect),
      peripheral: binding ? binding.peripheral : (profile.debugPins?.[gpio] || null),
      fiveVoltTolerant: profile.isFiveVoltTolerant(gpio),
      severity,
      side,
      sideIndex,
      issues: pinIssues.map((i) => ({ id: i.id, severity: i.severity, title: i.title, suggestion: i.suggestion })),
    };
  });

  return {
    hasMcu: true,
    packageType: isLqfp48 ? 'LQFP-48' : 'ESP32-MODULE',
    mcuDesignator: component.designator,
    mcuTitle: component.value || component.title || profile.id,
    family: profile.family,
    platformDefault: profile.platformDefault,
    spareCandidatePins: profile.spareCandidatePins || [],
    pins,
  };
}

function buildInspectPayload(workDir, caseId) {
  const parsed = parseEprj3Project(workDir);
  const audit = auditProject(parsed);
  const bindingsModel = extractPinBindings(parsed);
  const chipLayout = buildChipLayout(parsed, audit, bindingsModel);

  return {
    ok: true,
    caseId,
    workDir: workDir.replace(/\\/g, '/'),
    project: parsed.project,
    audit,
    bindingsModel,
    chipLayout,
    netsSummary: parsed.nets.map((n) => ({
      name: n.name,
      connectionsCount: n.connections.length,
      refs: n.connections.map((c) => `${c.designator}.${c.pinName || c.pinNumber}`),
    })),
  };
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 2 * 1024 * 1024) {
        reject(new Error('请求体过大 (>2MB)'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (e) {
        reject(new Error(`非法 JSON 请求体: ${e.message}`));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload, null, 2);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

async function handleApiRequest(req, res) {
  const url = new URL(req.url, 'http://127.0.0.1');
  const pathname = url.pathname;

  if (req.method === 'GET' && pathname === '/') {
    const html = fs.readFileSync(UI_HTML_PATH, 'utf8');
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(html);
    return;
  }

  if (req.method === 'GET' && pathname === '/api/health') {
    return sendJson(res, 200, { ok: true, service: 'pinsync-web-studio', version: '0.1.0' });
  }

  if (req.method === 'GET' && pathname === '/api/projects') {
    return sendJson(res, 200, { ok: true, projects: getAvailableProjects() });
  }

  if (req.method === 'GET' && pathname === '/api/models') {
    loadEnv(ROOT_DIR);
    return sendJson(res, 200, { ok: true, providers: getConfiguredProviders() });
  }

  if (req.method !== 'POST') {
    return sendJson(res, 404, { ok: false, error: `未找到路由: ${req.method} ${pathname}` });
  }

  const body = await readJsonBody(req);

  if (pathname === '/api/inspect') {
    const { caseId, workDir } = resolveWorkProjectDir(body, false);
    return sendJson(res, 200, buildInspectPayload(workDir, caseId));
  }

  if (pathname === '/api/reset-sandbox') {
    if (!body.caseId) throw new Error('重置沙箱需要提供 caseId');
    const { caseId, workDir } = resolveWorkProjectDir(body, true);
    const payload = buildInspectPayload(workDir, caseId);
    payload.resetDone = true;
    return sendJson(res, 200, payload);
  }

  if (pathname === '/api/autofix') {
    const { caseId, workDir } = resolveWorkProjectDir(body, false);
    const fixResult = await applyAutoFixesViaCli(workDir);
    const payload = buildInspectPayload(workDir, caseId);
    return sendJson(res, 200, {
      ...payload,
      fixResult,
    });
  }

  if (pathname === '/api/codegen') {
    const { workDir } = resolveWorkProjectDir(body, false);
    const parsed = parseEprj3Project(workDir);
    const model = extractPinBindings(parsed);
    const generated = generateFirmwareFiles(model, {
      platform: body.platform || 'auto',
    });
    return sendJson(res, 200, {
      ok: true,
      platform: generated.platform,
      fingerprint: generated.fingerprint,
      files: generated.files,
      bindingsCount: model.bindings.length,
    });
  }

  if (pathname === '/api/remap') {
    const { caseId, workDir } = resolveWorkProjectDir(body, false);
    const parsed = parseEprj3Project(workDir);
    const model = extractPinBindings(parsed);

    let mappings;
    let instructionSource = 'explicit';
    if (body.instruction && String(body.instruction).trim()) {
      const parsedAsk = await parseNaturalRemapInstruction(
        String(body.instruction).trim(),
        model,
        body.providerId || 'deepseek'
      );
      mappings = parsedAsk.mappings;
      instructionSource = parsedAsk.source;
    } else if (body.fromPin && body.toPin) {
      mappings = [{ fromPin: String(body.fromPin).trim(), toPin: String(body.toPin).trim(), net: body.net }];
    } else {
      throw new Error('请填写自然语言改版指令，或提供 fromPin / toPin');
    }

    const outDir = path.join(ROOT_DIR, 'runs', 'ui-sandbox', `${caseId || 'custom'}-eco-out`);
    try {
      const ecoResult = await remapPinsViaCli(workDir, mappings, {
        platform: body.platform || 'auto',
        outDir,
      });
      const payload = buildInspectPayload(workDir, caseId);
      return sendJson(res, 200, {
        ...payload,
        instructionSource,
        ecoResult,
      });
    } catch (err) {
      return sendJson(res, 409, {
        ok: false,
        conflict: true,
        error: err.message,
      });
    }
  }

  if (pathname === '/api/audit-ai') {
    const { workDir } = resolveWorkProjectDir(body, false);
    const parsed = parseEprj3Project(workDir);
    const audit = auditProject(parsed);
    const aiRes = await explainAuditWithAi(audit, body.providerId || 'deepseek');
    return sendJson(res, 200, { ok: aiRes.ok, result: aiRes });
  }

  if (pathname === '/api/models/save') {
    const providerId = body.providerId || 'deepseek';
    const cfg = PROVIDERS[providerId];
    if (!cfg) throw new Error(`未知模型厂商: ${providerId}`);

    const updates = {};
    if (typeof body.apiKey === 'string') updates[cfg.envKey] = body.apiKey.trim();
    if (typeof body.baseUrl === 'string' && body.baseUrl.trim()) updates[cfg.baseUrlEnv] = body.baseUrl.trim();
    if (typeof body.model === 'string' && body.model.trim()) updates[cfg.modelEnv] = body.model.trim();
    updateEnvFile(updates, ROOT_DIR);

    let testResult = null;
    if (body.testConnection) {
      testResult = await callModel(providerId, {
        systemPrompt: '你是 PinSync 连接检测助手。请只回复 "PINSYNC_OK"。',
        userPrompt: 'Ping',
        timeoutMs: 15000,
      });
    }

    return sendJson(res, 200, {
      ok: true,
      providers: getConfiguredProviders(),
      testResult,
    });
  }

  if (pathname === '/api/models/benchmark') {
    const providers = Array.isArray(body.providers) && body.providers.length ? body.providers : undefined;
    const resBench = await runMultiModelBenchmark({ providers });
    return sendJson(res, 200, {
      ok: true,
      ...resBench,
      providers: getConfiguredProviders(),
    });
  }

  return sendJson(res, 404, { ok: false, error: `未知 API 接口: ${pathname}` });
}

function createWebServer() {
  return http.createServer((req, res) => {
    handleApiRequest(req, res).catch((err) => {
      sendJson(res, 500, { ok: false, error: err.message || '服务器内部错误' });
    });
  });
}

function startWebServer({ port = 3456, host = '127.0.0.1' } = {}) {
  loadEnv(ROOT_DIR);
  const server = createWebServer();
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      const addr = server.address();
      resolve({
        server,
        port: typeof addr === 'object' && addr ? addr.port : port,
        host,
        url: `http://${host}:${typeof addr === 'object' && addr ? addr.port : port}`,
      });
    });
  });
}

module.exports = {
  createWebServer,
  startWebServer,
  getAvailableProjects,
  buildInspectPayload,
};
