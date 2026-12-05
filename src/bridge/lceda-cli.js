'use strict';

const { execFile, execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const CANDIDATE_NAMES = ['lceda-pro', 'easyeda-pro'];

/**
 * 在当前机器上自动探测嘉立创EDA专业版 / EasyEDA Pro 可执行文件
 * @param {string} [explicitPath]
 * @returns {string | null}
 */
function detectCliExecutable(explicitPath) {
  const fromArg = explicitPath || process.env.LCEDA_PRO_PATH;
  if (fromArg && fs.existsSync(fromArg)) {
    return fromArg.replace(/\\/g, '/');
  }

  // 1. 探测 PATH
  const finder = process.platform === 'win32' ? 'where' : 'which';
  for (const name of CANDIDATE_NAMES) {
    try {
      const out = execFileSync(finder, [name], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
      const first = out.split(/\r?\n/).map((s) => s.trim()).find(Boolean);
      if (first && fs.existsSync(first)) return first.replace(/\\/g, '/');
    } catch (_) {
      // ignore
    }
  }

  // 2. 扫描常见安装路径
  const home = os.homedir();
  const candidates = process.platform === 'win32'
    ? [
        'C:/Program Files/lceda-pro/lceda-pro.exe',
        'C:/Program Files/LCEDA-Pro/lceda-pro.exe',
        'C:/Program Files/easyeda-pro/easyeda-pro.exe',
        'D:/lceda-pro/lceda-pro.exe',
        'D:/下东西/lceda-pro/lceda-pro.exe',
        path.join(home, 'AppData/Local/Programs/lceda-pro/lceda-pro.exe'),
        path.join(home, 'AppData/Local/Programs/easyeda-pro/easyeda-pro.exe'),
      ]
    : process.platform === 'darwin'
      ? [
          '/Applications/JLCEDA Pro.app/Contents/MacOS/JLCEDA Pro',
          '/Applications/EasyEDA Pro.app/Contents/MacOS/EasyEDA Pro',
        ]
      : [
          '/opt/lceda-pro/lceda-pro',
          '/opt/easyeda-pro/easyeda-pro',
          '/usr/local/bin/lceda-pro',
        ];

  for (const p of candidates) {
    if (fs.existsSync(p)) return p.replace(/\\/g, '/');
  }
  return null;
}

class LcedaCliBridge {
  /**
   * @param {{ executable?: string }} [options]
   */
  constructor(options = {}) {
    this.executable = detectCliExecutable(options.executable);
  }

  ensureExecutable() {
    if (!this.executable) {
      throw new Error(
        '未检测到嘉立创EDA专业版客户端（v4.1.70+）。请安装客户端或设置环境变量 LCEDA_PRO_PATH 指向 lceda-pro.exe。'
      );
    }
    return this.executable;
  }

  /**
   * 执行底层 CLI 命令并严格校验顶层 ok 字段
   * @param {string[]} args
   * @param {number} [timeoutMs]
   */
  run(args, timeoutMs = 120000) {
    const exe = this.ensureExecutable();
    return new Promise((resolve, reject) => {
      execFile(
        exe,
        args,
        { maxBuffer: 50 * 1024 * 1024, timeout: timeoutMs },
        (err, stdout, stderr) => {
          const raw = (stdout || '').trim();
          if (!raw) {
            const msg = stderr ? stderr.trim() : (err ? err.message : 'CLI stdout 为空');
            return reject(new Error(`CLI 执行无输出 [${args.join(' ')}]: ${msg}`));
          }
          let parsed;
          try {
            parsed = JSON.parse(raw);
          } catch (_) {
            return reject(new Error(`CLI 返回非 JSON [${args.join(' ')}]: ${raw.slice(0, 400)}`));
          }
          if (!parsed.ok) {
            const errMsg = parsed.error ? JSON.stringify(parsed.error) : raw;
            return reject(new Error(`CLI 返回失败 [${args.join(' ')}]: ${errMsg}`));
          }
          resolve(parsed);
        }
      );
    });
  }

  async doctor() {
    return (await this.run(['doctor'], 15000)).value;
  }

  async modeQuery() {
    return (await this.run(['mode', 'query'], 15000)).value;
  }

  async docApi(className, methodName) {
    const args = ['doc', 'api', '--class-name', className];
    if (methodName) args.push('--method-name', methodName);
    return (await this.run(args, 20000)).value;
  }

  async listSessions() {
    return (await this.run(['session', 'list'], 15000)).value;
  }

  /**
   * 打开工程或空白编辑器（建议 headless=true 后台运行）
   * @param {string} [eprj3Path]
   * @param {boolean} [headless]
   */
  async openSession(eprj3Path, headless = true) {
    const args = ['open', '--headless', headless ? 'true' : 'false'];
    if (eprj3Path) {
      args.push('--path', path.resolve(eprj3Path).replace(/\\/g, '/'));
    }
    return (await this.run(args, 60000)).value;
  }

  /**
   * 关闭指定 CLI 创建的会话（安全护栏：仅允许关闭自己创建的会话）
   * @param {string} sessionId
   */
  async closeSession(sessionId) {
    if (!sessionId) return null;
    const sessions = await this.listSessions();
    const target = (sessions || []).find((s) => s.sessionId === sessionId);
    if (target && target.origin === 'user') {
      throw new Error(`拒绝关闭用户手动打开的会话: ${sessionId}`);
    }
    return (await this.run(['session', 'close', '--session', String(sessionId), '--destroy'], 20000)).value;
  }

  /**
   * 在会话中通过临时脚本文件执行编辑器 JS（规避 Windows 32KB 命令行上限）
   * @param {string} sessionId
   * @param {string} jsFilePath
   * @param {object} [argsObj]
   * @param {number} [timeoutMs]
   */
  async invokeFile(sessionId, jsFilePath, argsObj, timeoutMs = 90000) {
    const absPath = path.resolve(jsFilePath).replace(/\\/g, '/');
    const args = [
      'invoke',
      '--session', String(sessionId),
      '--code-file', absPath,
      '--timeout', String(timeoutMs),
    ];
    if (argsObj !== undefined) {
      args.push('--args', JSON.stringify(argsObj));
    }
    return (await this.run(args, timeoutMs + 15000)).value;
  }

  /**
   * 直接在会话内运行字符串代码片段并自动写入临时文件执行
   * @param {string} sessionId
   * @param {string} code
   * @param {object} [argsObj]
   * @param {number} [timeoutMs]
   */
  async invokeScript(sessionId, code, argsObj, timeoutMs = 90000) {
    const tmpDir = path.join(os.tmpdir(), 'pinsync-cli-scripts');
    fs.mkdirSync(tmpDir, { recursive: true });
    const tmpFile = path.join(tmpDir, `op-${Date.now()}-${Math.random().toString(36).slice(2)}.js`);
    fs.writeFileSync(tmpFile, code, 'utf8');
    try {
      return await this.invokeFile(sessionId, tmpFile, argsObj, timeoutMs);
    } finally {
      try { fs.unlinkSync(tmpFile); } catch (_) {}
    }
  }
}

module.exports = {
  detectCliExecutable,
  LcedaCliBridge,
};
