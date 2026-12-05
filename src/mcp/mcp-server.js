'use strict';

const { parseEprj3Project } = require('../parser/eprj3-parser');
const { auditProject, formatAuditReportMarkdown } = require('../analyzer/electrical-rules');
const { extractPinBindings, generateFirmwareFiles, writeFirmwareOutput } = require('../codegen/firmware-generator');
const { applyAutoFixesViaCli } = require('../autofix/sch-patcher');
const { remapPinsViaCli, diffProjectsAndGenerateEco } = require('../eco/pin-remap-sync');

const MCP_TOOLS = [
  {
    name: 'pinsync_audit_project',
    description: '解析嘉立创EDA .eprj3 工程文件并执行跨协议电气与固件协同审查（I2C上拉、UART反接、5V耐压、BOOT0悬空、去耦电容等）',
    inputSchema: {
      type: 'object',
      properties: {
        projectPath: { type: 'string', description: '.eprj3 文件或工程目录绝对/相对路径' },
      },
      required: ['projectPath'],
    },
  },
  {
    name: 'pinsync_auto_fix_project',
    description: '调用嘉立创EDA专业版无头 CLI (lceda-pro.exe) 自动修复缺失 I2C 上拉、串口 TX/RX 反接与 BOOT0 下拉并执行官方 ERC 校验',
    inputSchema: {
      type: 'object',
      properties: {
        projectPath: { type: 'string', description: '.eprj3 工程目录或文件路径' },
      },
      required: ['projectPath'],
    },
  },
  {
    name: 'pinsync_generate_firmware',
    description: '从 .eprj3 原理图提取 MCU 引脚绑定关系并生成 STM32 HAL / ESP-IDF / Arduino 驱动代码与引脚文档',
    inputSchema: {
      type: 'object',
      properties: {
        projectPath: { type: 'string', description: '.eprj3 工程目录或文件路径' },
        platform: { type: 'string', enum: ['auto', 'stm32hal', 'espidf', 'arduino'], description: '目标嵌入式框架' },
        outDir: { type: 'string', description: '可选：输出代码落盘目录' },
      },
      required: ['projectPath'],
    },
  },
  {
    name: 'pinsync_remap_pins',
    description: '通过 lceda-pro CLI 将某网络从原 GPIO 重映射到目标 GPIO（内置冲突安全拦截），并同步更新固件代码与 ECO 报告',
    inputSchema: {
      type: 'object',
      properties: {
        projectPath: { type: 'string', description: '.eprj3 工程目录或文件路径' },
        fromPin: { type: 'string', description: '原 GPIO 名称，例如 PA5' },
        toPin: { type: 'string', description: '目标 GPIO 名称，例如 PA6' },
        net: { type: 'string', description: '可选：限定重映射的网络名' },
        platform: { type: 'string', enum: ['auto', 'stm32hal', 'espidf', 'arduino'] },
        outDir: { type: 'string', description: '可选：ECO 与新驱动代码输出目录' },
      },
      required: ['projectPath', 'fromPin', 'toPin'],
    },
  },
  {
    name: 'pinsync_diff_eco',
    description: '对比两个版本的 .eprj3 工程引脚差异并生成软硬同步工程变更单 (ECO_CHANGELOG.md)',
    inputSchema: {
      type: 'object',
      properties: {
        oldProjectPath: { type: 'string', description: '改版前 .eprj3 工程目录' },
        newProjectPath: { type: 'string', description: '改版后 .eprj3 工程目录' },
        platform: { type: 'string', enum: ['auto', 'stm32hal', 'espidf', 'arduino'] },
        outDir: { type: 'string', description: '可选：变更输出目录' },
      },
      required: ['oldProjectPath', 'newProjectPath'],
    },
  },
];

async function executeTool(name, args = {}) {
  switch (name) {
    case 'pinsync_audit_project': {
      const parsed = parseEprj3Project(args.projectPath);
      const audit = auditProject(parsed);
      return {
        content: [
          { type: 'text', text: formatAuditReportMarkdown(audit) },
          { type: 'text', text: JSON.stringify(audit.summary) },
        ],
      };
    }

    case 'pinsync_auto_fix_project': {
      const res = await applyAutoFixesViaCli(args.projectPath);
      return {
        content: [{ type: 'text', text: JSON.stringify(res, null, 2) }],
      };
    }

    case 'pinsync_generate_firmware': {
      const parsed = parseEprj3Project(args.projectPath);
      const model = extractPinBindings(parsed);
      const generated = generateFirmwareFiles(model, { platform: args.platform || 'auto' });
      let writtenFiles = [];
      if (args.outDir) {
        writtenFiles = writeFirmwareOutput(args.outDir, generated);
      }
      return {
        content: [{
          type: 'text',
          text: JSON.stringify({
            platform: generated.platform,
            fingerprint: generated.fingerprint,
            writtenFiles,
            files: generated.files,
          }, null, 2),
        }],
      };
    }

    case 'pinsync_remap_pins': {
      const res = await remapPinsViaCli(
        args.projectPath,
        [{ fromPin: args.fromPin, toPin: args.toPin, net: args.net }],
        { platform: args.platform || 'auto', outDir: args.outDir }
      );
      return {
        content: [{ type: 'text', text: res.ecoMarkdown }],
      };
    }

    case 'pinsync_diff_eco': {
      const res = diffProjectsAndGenerateEco(args.oldProjectPath, args.newProjectPath, {
        platform: args.platform || 'auto',
        outDir: args.outDir,
      });
      return {
        content: [{ type: 'text', text: res.ecoMarkdown }],
      };
    }

    default:
      throw new Error(`未知 MCP 工具: ${name}`);
  }
}

function startMcpServer({ input = process.stdin, output = process.stdout } = {}) {
  let framingMode = 'newline';
  let buffer = Buffer.alloc(0);

  function sendResponse(msg) {
    const json = JSON.stringify(msg);
    if (framingMode === 'content-length') {
      const byteLen = Buffer.byteLength(json, 'utf8');
      output.write(`Content-Length: ${byteLen}\r\n\r\n${json}`, 'utf8');
    } else {
      output.write(`${json}\n`, 'utf8');
    }
  }

  async function handleMessage(req) {
    if (!req || typeof req !== 'object') return;
    const { id, method, params } = req;

    // 通知类消息无需响应
    if (id === undefined || id === null) {
      return;
    }

    try {
      if (method === 'initialize') {
        const clientProto = params && params.protocolVersion ? params.protocolVersion : '2024-11-05';
        sendResponse({
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: clientProto,
            capabilities: { tools: {} },
            serverInfo: {
              name: 'pinsync-eda-agent',
              version: '0.1.0',
            },
          },
        });
        return;
      }

      if (method === 'ping') {
        sendResponse({ jsonrpc: '2.0', id, result: {} });
        return;
      }

      if (method === 'tools/list') {
        sendResponse({
          jsonrpc: '2.0',
          id,
          result: { tools: MCP_TOOLS },
        });
        return;
      }

      if (method === 'tools/call') {
        const toolName = params && params.name;
        const toolArgs = (params && params.arguments) || {};
        const result = await executeTool(toolName, toolArgs);
        sendResponse({
          jsonrpc: '2.0',
          id,
          result,
        });
        return;
      }

      sendResponse({
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      });
    } catch (err) {
      sendResponse({
        jsonrpc: '2.0',
        id,
        result: {
          isError: true,
          content: [{ type: 'text', text: `执行失败: ${err.message}` }],
        },
      });
    }
  }

  function processBuffer() {
    while (buffer.length > 0) {
      // 检查是否带 Content-Length 头
      const asAscii = buffer.toString('utf8', 0, Math.min(buffer.length, 64));
      if (/^Content-Length:\s*\d+/i.test(asAscii)) {
        framingMode = 'content-length';
        const headerEnd = buffer.indexOf('\r\n\r\n');
        const altEnd = headerEnd === -1 ? buffer.indexOf('\n\n') : -1;
        const sepIdx = headerEnd !== -1 ? headerEnd : altEnd;
        const sepLen = headerEnd !== -1 ? 4 : 2;
        if (sepIdx === -1) return;

        const headerText = buffer.slice(0, sepIdx).toString('utf8');
        const m = headerText.match(/Content-Length:\s*(\d+)/i);
        if (!m) {
          buffer = buffer.slice(sepIdx + sepLen);
          continue;
        }
        const len = parseInt(m[1], 10);
        if (buffer.length < sepIdx + sepLen + len) return;

        const bodyBuf = buffer.slice(sepIdx + sepLen, sepIdx + sepLen + len);
        buffer = buffer.slice(sepIdx + sepLen + len);
        try {
          const msg = JSON.parse(bodyBuf.toString('utf8'));
          handleMessage(msg);
        } catch {
          // ignore malformed frame
        }
      } else {
        // 按换行 JSON-RPC 分帧
        const nlIdx = buffer.indexOf('\n');
        if (nlIdx === -1) return;
        const line = buffer.slice(0, nlIdx).toString('utf8').trim();
        buffer = buffer.slice(nlIdx + 1);
        if (!line) continue;
        try {
          const msg = JSON.parse(line);
          handleMessage(msg);
        } catch {
          // ignore non-json noise
        }
      }
    }
  }

  input.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8')]);
    processBuffer();
  });

  return { tools: MCP_TOOLS };
}

module.exports = {
  MCP_TOOLS,
  executeTool,
  startMcpServer,
};
