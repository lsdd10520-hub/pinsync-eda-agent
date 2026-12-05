#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const { loadEnv } = require('../src/utils/env');
const { LcedaCliBridge } = require('../src/bridge/lceda-cli');
const { getConfiguredProviders } = require('../src/llm/model-client');
const { startWebServer } = require('../src/server/web-server');
const { startMcpServer } = require('../src/mcp/mcp-server');
const {
  parseEprj3Project,
  auditProject,
  formatAuditReportMarkdown,
  extractPinBindings,
  generateFirmwareFiles,
  writeFirmwareOutput,
  applyAutoFixesViaCli,
  remapPinsViaCli,
  diffProjectsAndGenerateEco,
  explainAuditWithAi,
  parseNaturalRemapInstruction,
  runMultiModelBenchmark,
} = require('../src/agent/pinsync-agent');

loadEnv();

function parseCliArgs(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) {
        flags[key] = true;
      } else {
        flags[key] = next;
        i++;
      }
    } else {
      positionals.push(a);
    }
  }
  return { command: positionals[0] || 'help', positionals: positionals.slice(1), flags };
}

function printHelp() {
  console.log(`
PinSync 嵌入式软硬协同助手 (v0.1.0)
用法:
  pinsync doctor                                  检查嘉立创EDA专业版 CLI 与大模型配置状态
  pinsync audit <eprj3路径> [--ai] [--provider p]  解析 .eprj3 并执行电气语义审查（可选 AI 解读）
  pinsync fix <eprj3路径> [--apply-cli]           基于 lceda-pro CLI 自动修复缺失上拉/串口反接/BOOT0悬空
  pinsync codegen <eprj3路径> [--platform auto|stm32hal|espidf|arduino] [--out 目录]
  pinsync remap <eprj3路径> (--from PA5 --to PA6 | --ask "把状态灯从PA5改到PA6") [--platform ...] [--out 目录]
  pinsync diff <旧eprj3> <新eprj3> [--platform ...] [--out 目录]
  pinsync ui [--port 3456]                        启动交互式芯片引脚可视化 Web Studio
  pinsync mcp                                     启动标准 stdio MCP 服务（供 AI IDE / 客户端挂载）
  pinsync benchmark [--providers deepseek,gemini] 对已配置大模型执行同一组样例横向兼容性实测
`);
}

(async () => {
  const { command, positionals, flags } = parseCliArgs(process.argv.slice(2));

  if (command === 'help' || flags.help || flags.h) {
    printHelp();
    return;
  }

  if (command === 'doctor') {
    const bridge = new LcedaCliBridge();
    const doc = bridge.executable ? await bridge.doctor().catch((e) => ({ error: e.message })) : null;
    const mode = bridge.executable ? await bridge.modeQuery().catch((e) => ({ error: e.message })) : null;
    console.log(JSON.stringify({
      cliExecutable: bridge.executable,
      doctor: doc,
      mode,
      llmProviders: getConfiguredProviders(),
    }, null, 2));
    return;
  }

  if (command === 'audit') {
    const target = positionals[0];
    if (!target) throw new Error('请指定 .eprj3 工程目录或文件路径');
    const parsed = parseEprj3Project(target);
    const audit = auditProject(parsed);
    const md = formatAuditReportMarkdown(audit);
    if (flags.json) {
      console.log(JSON.stringify(audit, null, 2));
    } else {
      console.log(md);
    }
    if (flags.ai) {
      const pid = typeof flags.provider === 'string' ? flags.provider : 'deepseek';
      const ai = await explainAuditWithAi(audit, pid);
      console.log('\n---\n## AI 诊断解读（' + ai.provider + ' / ' + ai.model + '）\n');
      console.log(ai.ok ? ai.content : `已跳过或调用失败：${ai.reason || ai.error}`);
    }
    if (flags.out) {
      fs.mkdirSync(path.dirname(flags.out), { recursive: true });
      fs.writeFileSync(flags.out, md, 'utf8');
    }
    return;
  }

  if (command === 'fix') {
    const target = positionals[0];
    if (!target) throw new Error('请指定 .eprj3 工程目录或文件路径');
    if (!flags['apply-cli']) {
      const parsed = parseEprj3Project(target);
      const audit = auditProject(parsed);
      console.log('预览模式（传入 --apply-cli 将通过 lceda-pro CLI 实际写入修复）：');
      console.log(JSON.stringify(audit.issues.filter((i) => i.autoFixable), null, 2));
      return;
    }
    const res = await applyAutoFixesViaCli(target);
    console.log('=== CLI 自动修复完成 ===');
    console.log('应用补丁:', JSON.stringify(res.applied, null, 2));
    console.log('ERC 复验:', JSON.stringify(res.ercCheck));
    console.log('修复前审查:', JSON.stringify(res.auditBefore.summary));
    console.log('修复后审查:', JSON.stringify(res.auditAfter.summary));
    return;
  }

  if (command === 'codegen') {
    const target = positionals[0];
    if (!target) throw new Error('请指定 .eprj3 工程目录或文件路径');
    const parsed = parseEprj3Project(target);
    const model = extractPinBindings(parsed);
    const generated = generateFirmwareFiles(model, {
      platform: typeof flags.platform === 'string' ? flags.platform : 'auto',
    });
    if (flags.out) {
      const written = writeFirmwareOutput(flags.out, generated);
      console.log(`已生成 ${generated.platform} 固件文件到 ${flags.out}:`);
      for (const f of written) console.log('  -', f);
    } else {
      console.log(generated.files['board_pins.h']);
    }
    return;
  }

  if (command === 'remap') {
    const target = positionals[0];
    if (!target) throw new Error('请指定 .eprj3 工程目录或文件路径');
    const parsed = parseEprj3Project(target);
    const model = extractPinBindings(parsed);

    let mappings;
    if (typeof flags.ask === 'string') {
      const pid = typeof flags.provider === 'string' ? flags.provider : 'deepseek';
      const parsedAsk = await parseNaturalRemapInstruction(flags.ask, model, pid);
      console.log(`指令解析来源 (${parsedAsk.source}):`, JSON.stringify(parsedAsk.mappings));
      mappings = parsedAsk.mappings;
    } else if (typeof flags.from === 'string' && typeof flags.to === 'string') {
      mappings = [{ fromPin: flags.from, toPin: flags.to, net: typeof flags.net === 'string' ? flags.net : undefined }];
    } else {
      throw new Error('请提供 --from <原引脚> --to <新引脚> 或 --ask "<自然语言指令>"');
    }

    const res = await remapPinsViaCli(target, mappings, {
      platform: typeof flags.platform === 'string' ? flags.platform : 'auto',
      outDir: typeof flags.out === 'string' ? flags.out : undefined,
    });
    console.log(res.ecoMarkdown);
    if (res.writtenFiles.length > 0) {
      console.log('已同步输出文件:', res.writtenFiles.join(', '));
    }
    return;
  }

  if (command === 'diff') {
    const [oldDir, newDir] = positionals;
    if (!oldDir || !newDir) throw new Error('请提供两个工程路径: pinsync diff <旧工程> <新工程>');
    const res = diffProjectsAndGenerateEco(oldDir, newDir, {
      platform: typeof flags.platform === 'string' ? flags.platform : 'auto',
      outDir: typeof flags.out === 'string' ? flags.out : undefined,
    });
    console.log(res.ecoMarkdown);
    return;
  }

  if (command === 'benchmark') {
    const providers = typeof flags.providers === 'string'
      ? flags.providers.split(',').map((s) => s.trim()).filter(Boolean)
      : undefined;
    const res = await runMultiModelBenchmark({ providers });
    console.log('多模型实测记录已写入:', res.logPath);
    console.table(res.records.map((r) => ({
      厂商: r.provider,
      模型: r.model,
      状态: r.status,
      耗时ms: r.case1DurationMs || '-',
      备注: r.reason || 'OK',
    })));
    return;
  }

  if (command === 'ui') {
    const port = flags.port ? parseInt(String(flags.port), 10) : 3456;
    const host = typeof flags.host === 'string' ? flags.host : '127.0.0.1';
    const info = await startWebServer({ port, host });
    console.log(`PinSync Web Studio 已启动: ${info.url}`);
    console.log('按 Ctrl+C 停止服务');
    return;
  }

  if (command === 'mcp') {
    startMcpServer();
    return;
  }

  throw new Error(`未知命令: ${command}，请运行 pinsync --help 查看用法`);
})().catch((err) => {
  console.error('执行出错:', err.message);
  process.exit(1);
});
