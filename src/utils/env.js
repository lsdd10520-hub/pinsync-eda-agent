'use strict';

const fs = require('fs');
const path = require('path');

/**
 * 轻量 .env 文件加载器：不覆盖进程已有环境变量，零第三方依赖
 * @param {string} [rootDir]
 * @returns {Record<string, string>}
 */
function loadEnv(rootDir = path.resolve(__dirname, '../..')) {
  const envPath = path.join(rootDir, '.env');
  const loaded = {};
  if (!fs.existsSync(envPath)) return loaded;

  const content = fs.readFileSync(envPath, 'utf8');
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIdx = line.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = line.slice(0, eqIdx).trim();
    let val = line.slice(eqIdx + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (key && !(key in process.env)) {
      process.env[key] = val;
    }
    loaded[key] = val;
  }
  return loaded;
}

/**
 * 更新或追加 .env 中的键值，保留原有注释和格式，并同步更新 process.env
 * @param {Record<string, string>} updates
 * @param {string} [rootDir]
 * @returns {string}
 */
function updateEnvFile(updates, rootDir = path.resolve(__dirname, '../..')) {
  const envPath = path.join(rootDir, '.env');
  let lines = [];
  if (fs.existsSync(envPath)) {
    lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
  }

  const remaining = new Map();
  for (const [k, v] of Object.entries(updates || {})) {
    if (!k) continue;
    const strVal = v == null ? '' : String(v).replace(/[\r\n]/g, '');
    remaining.set(k.trim(), strVal);
    process.env[k.trim()] = strVal;
  }

  const nextLines = lines.map((rawLine) => {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) return rawLine;
    const eqIdx = rawLine.indexOf('=');
    if (eqIdx <= 0) return rawLine;
    const key = rawLine.slice(0, eqIdx).trim();
    if (remaining.has(key)) {
      const val = remaining.get(key);
      remaining.delete(key);
      return `${key}=${val}`;
    }
    return rawLine;
  });

  for (const [key, val] of remaining.entries()) {
    nextLines.push(`${key}=${val}`);
  }

  fs.writeFileSync(envPath, nextLines.join('\n').replace(/\n+$/, '\n'), 'utf8');
  return envPath;
}

module.exports = { loadEnv, updateEnvFile };
