'use strict';

const { loadEnv } = require('../utils/env');

loadEnv();

const PROVIDERS = {
  deepseek: {
    name: 'DeepSeek',
    type: 'openai-compatible',
    envKey: 'DEEPSEEK_API_KEY',
    baseUrlEnv: 'DEEPSEEK_BASE_URL',
    defaultBaseUrl: 'https://api.deepseek.com',
    modelEnv: 'DEEPSEEK_MODEL',
    defaultModel: 'deepseek-chat',
    path: '/chat/completions',
  },
  deepseek_reasoner: {
    name: 'DeepSeek Reasoner (R1)',
    type: 'openai-compatible',
    envKey: 'DEEPSEEK_API_KEY',
    baseUrlEnv: 'DEEPSEEK_BASE_URL',
    defaultBaseUrl: 'https://api.deepseek.com',
    modelEnv: 'DEEPSEEK_REASONER_MODEL',
    defaultModel: 'deepseek-reasoner',
    defaultTimeoutMs: 90000,
    path: '/chat/completions',
  },
  gemini: {
    name: 'Google Gemini',
    type: 'openai-compatible',
    envKey: 'GEMINI_API_KEY',
    baseUrlEnv: 'GEMINI_BASE_URL',
    defaultBaseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    modelEnv: 'GEMINI_MODEL',
    defaultModel: 'gemini-2.5-flash',
    path: '/chat/completions',
  },
  openai: {
    name: 'OpenAI',
    type: 'openai-compatible',
    envKey: 'OPENAI_API_KEY',
    baseUrlEnv: 'OPENAI_BASE_URL',
    defaultBaseUrl: 'https://api.openai.com/v1',
    modelEnv: 'OPENAI_MODEL',
    defaultModel: 'gpt-4o-mini',
    path: '/chat/completions',
  },
  qwen: {
    name: '阿里云通义千问',
    type: 'openai-compatible',
    envKey: 'DASHSCOPE_API_KEY',
    baseUrlEnv: 'DASHSCOPE_BASE_URL',
    defaultBaseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    modelEnv: 'DASHSCOPE_MODEL',
    defaultModel: 'qwen-plus',
    path: '/chat/completions',
  },
  anthropic: {
    name: 'Anthropic Claude',
    type: 'anthropic',
    envKey: 'ANTHROPIC_API_KEY',
    baseUrlEnv: 'ANTHROPIC_BASE_URL',
    defaultBaseUrl: 'https://api.anthropic.com',
    modelEnv: 'ANTHROPIC_MODEL',
    defaultModel: 'claude-3-5-sonnet-latest',
    path: '/v1/messages',
  },
  siliconflow: {
    name: 'SiliconFlow',
    type: 'openai-compatible',
    envKey: 'SILICONFLOW_API_KEY',
    baseUrlEnv: 'SILICONFLOW_BASE_URL',
    defaultBaseUrl: 'https://api.siliconflow.cn/v1',
    modelEnv: 'SILICONFLOW_MODEL',
    defaultModel: 'deepseek-ai/DeepSeek-V3',
    path: '/chat/completions',
  },
  custom: {
    name: '自定义中转 / 私有端点',
    type: 'openai-compatible',
    envKey: 'CUSTOM_API_KEY',
    baseUrlEnv: 'CUSTOM_BASE_URL',
    defaultBaseUrl: 'https://api.openai.com/v1',
    modelEnv: 'CUSTOM_MODEL',
    defaultModel: 'deepseek-chat',
    path: '/chat/completions',
  },
};

function getConfiguredProviders() {
  return Object.entries(PROVIDERS).map(([id, cfg]) => ({
    id,
    name: cfg.name,
    model: process.env[cfg.modelEnv] || cfg.defaultModel,
    baseUrl: process.env[cfg.baseUrlEnv] || cfg.defaultBaseUrl,
    configured: Boolean(process.env[cfg.envKey] && process.env[cfg.envKey].trim()),
    envKey: cfg.envKey,
    baseUrlEnv: cfg.baseUrlEnv,
    modelEnv: cfg.modelEnv,
  }));
}

/**
 * 统一调用各厂商大模型 API
 * @param {string} providerId
 * @param {{ systemPrompt: string, userPrompt: string, model?: string, temperature?: number, timeoutMs?: number }} req
 */
async function callModel(providerId, req) {
  const cfg = PROVIDERS[providerId];
  if (!cfg) {
    throw new Error(`未知模型厂商: ${providerId}（可选: ${Object.keys(PROVIDERS).join(', ')}）`);
  }
  const apiKey = (process.env[cfg.envKey] || '').trim();
  if (!apiKey) {
    return {
      ok: false,
      skipped: true,
      provider: cfg.name,
      providerId,
      model: req.model || process.env[cfg.modelEnv] || cfg.defaultModel,
      reason: `未配置环境变量 ${cfg.envKey}`,
    };
  }

  const baseUrl = (process.env[cfg.baseUrlEnv] || cfg.defaultBaseUrl).replace(/\/+$/, '');
  const model = req.model || process.env[cfg.modelEnv] || cfg.defaultModel;
  const endpoint = `${baseUrl}${cfg.path}`;
  const start = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), req.timeoutMs || cfg.defaultTimeoutMs || 60000);

  try {
    let response;
    if (cfg.type === 'anthropic') {
      response = await fetch(endpoint, {
        method: 'POST',
        signal: controller.signal,
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify({
          model,
          max_tokens: 1024,
          temperature: req.temperature ?? 0.2,
          system: req.systemPrompt,
          messages: [{ role: 'user', content: req.userPrompt }],
        }),
      });
    } else {
      response = await fetch(endpoint, {
        method: 'POST',
        signal: controller.signal,
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model,
          temperature: req.temperature ?? 0.2,
          messages: [
            { role: 'system', content: req.systemPrompt },
            { role: 'user', content: req.userPrompt },
          ],
        }),
      });
    }

    const data = await response.json();
    const durationMs = Date.now() - start;
    if (!response.ok) {
      return {
        ok: false,
        skipped: false,
        provider: cfg.name,
        providerId,
        model,
        durationMs,
        error: data.error?.message || JSON.stringify(data),
      };
    }

    const content = cfg.type === 'anthropic'
      ? (data.content && data.content[0] && data.content[0].text) || ''
      : (data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content) || '';

    return {
      ok: true,
      skipped: false,
      provider: cfg.name,
      providerId,
      model,
      durationMs,
      usage: data.usage || null,
      content,
    };
  } catch (err) {
    return {
      ok: false,
      skipped: false,
      provider: cfg.name,
      providerId,
      model,
      durationMs: Date.now() - start,
      error: err.message,
    };
  } finally {
    clearTimeout(timer);
  }
}

module.exports = {
  PROVIDERS,
  getConfiguredProviders,
  callModel,
};
