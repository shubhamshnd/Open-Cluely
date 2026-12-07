// ============================================================================
// DEEPSEEK AI SERVICE - Open-Cluely AI Assistant
// ============================================================================
// DeepSeek exposes an OpenAI-compatible Chat Completions API
// (https://api.deepseek.com), so this service drives it through the official
// `openai` SDK with a custom baseURL. It implements the shared provider
// contract via BaseProviderService; every prompt comes from the shared
// builders in ./prompts.js. DeepSeek chat models are text-only, so image
// actions fall back to OCR text like any other text-only model.
// Tests inject a stubbed client via options.client — no network needed.
// ============================================================================

const OpenAI = require('openai');
const BaseProviderService = require('./base-provider-service');
const {
  getDefaultDeepSeekBaseUrl,
  resolveDeepSeekModel,
  resolveProgrammingLanguage
} = require('../../config');

// Bound each request so a hung call surfaces as a timeout (and can trigger
// provider fallback). Retries are handled once by BaseProviderService.
const SDK_CLIENT_OPTIONS = { timeout: 60_000, maxRetries: 0 };

// DeepSeek's API serves its flagship chat model as 'deepseek-chat'.
function mapToDeepSeekApiModelId(modelName) {
  const normalized = String(modelName || '').trim().toLowerCase();
  if (!normalized || normalized === 'deepseek-v4' || normalized === 'deepseek-v3') {
    return 'deepseek-chat';
  }
  return String(modelName).trim();
}

function normalizeBaseUrl(baseUrl) {
  return String(baseUrl || getDefaultDeepSeekBaseUrl()).trim().replace(/\/+$/, '');
}

class DeepSeekService extends BaseProviderService {
  constructor(apiKey, options = {}) {
    super(options);
    this.apiKey = String(apiKey || '').trim();
    this.baseUrl = normalizeBaseUrl(options.baseUrl);
    this.modelName = resolveDeepSeekModel(options.modelName);
    this.client = options.client || this._createClient();

    console.log('DeepSeekService initialized:', this.modelName, 'at', this.baseUrl);
  }

  _createClient() {
    return new OpenAI({ apiKey: this.apiKey, baseURL: this.baseUrl, ...SDK_CLIENT_OPTIONS });
  }

  get supportsImages() {
    return false;
  }

  ready() {
    return this.apiKey.length > 0;
  }

  updateConfiguration(options = {}) {
    const previousProgrammingLanguage = this.programmingLanguage;
    const nextApiKey = String(options.apiKey ?? this.apiKey ?? '').trim();
    const nextBaseUrl = normalizeBaseUrl(options.baseUrl ?? this.baseUrl);
    const nextModelName = resolveDeepSeekModel(options.modelName ?? this.modelName);

    const apiKeyChanged = nextApiKey !== this.apiKey || nextBaseUrl !== this.baseUrl;
    const modelChanged = nextModelName !== this.modelName;

    this.apiKey = nextApiKey;
    this.baseUrl = nextBaseUrl;
    if (apiKeyChanged && !options.client) {
      this.client = this._createClient();
    }
    this.modelName = nextModelName;
    this.programmingLanguage = resolveProgrammingLanguage(
      options.programmingLanguage ?? this.programmingLanguage
    );

    return {
      apiKeyChanged,
      modelChanged,
      programmingLanguageChanged: this.programmingLanguage !== previousProgrammingLanguage
    };
  }

  async _performRequest(request) {
    if (request.images?.length > 0) {
      console.warn(`DeepSeek model ${this.modelName} is text-only; dropping ${request.images.length} image(s)`);
    }

    const messages = [
      { role: 'system', content: 'You are a helpful AI assistant.' },
      { role: 'user', content: request.prompt }
    ];
    const model = mapToDeepSeekApiModelId(this.modelName);

    if (typeof request.onChunk === 'function') {
      console.log(`[DeepSeek API] Streaming ${request.type} request started (model: ${model})`);
      const stream = await this.client.chat.completions.create({ model, messages, stream: true });

      let fullText = '';
      let chunkIndex = 0;
      for await (const chunk of stream) {
        // deepseek-reasoner streams reasoning_content separately; only the
        // final answer (content) is shown to the user.
        const chunkText = chunk.choices?.[0]?.delta?.content || '';
        if (chunkText) {
          fullText += chunkText;
          chunkIndex += 1;
          request._firstChunkSent = true;
          request.onChunk({ text: chunkText, index: chunkIndex });
        }
      }

      console.log(`[DeepSeek API] Streaming ${request.type} request completed (${chunkIndex} chunks, ${fullText.length} chars)`);
      return fullText;
    }

    console.log(`[DeepSeek API] Non-streaming ${request.type} request started (model: ${model})`);
    const response = await this.client.chat.completions.create({ model, messages });
    const responseText = response.choices?.[0]?.message?.content || '';
    console.log(`[DeepSeek API] Non-streaming ${request.type} request completed (${responseText.length} chars)`);
    return responseText;
  }
}

DeepSeekService.mapToDeepSeekApiModelId = mapToDeepSeekApiModelId;

module.exports = DeepSeekService;
