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

module.exports = { loadEnv };
