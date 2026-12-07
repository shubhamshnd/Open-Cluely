const { getAiProviderLabel } = require('../../../config');
const { redactSecretsInText } = require('../../../services/state/secret-masking');

function registerAssistantIpc({
  ipcMain,
  screenshotManager,
  ocrService,
  windowController,
  geminiRuntime,
  assemblyAiService,
  sendToRenderer,
  quitApplication
}) {
  let chatContext = [];

  function getNotConfiguredMessage() {
    const providerName = getAiProviderLabel(geminiRuntime.getActiveAiProvider());
    return `${providerName} is not configured. Add its credentials in Settings.`;
  }

  const TEXT_ONLY_NOTICE = 'This model cannot see images, so I am reading the text extracted from your screenshot instead.\n\n';
  const TEXT_ONLY_NO_TEXT_ERROR = 'This model cannot see images and no text could be extracted from the screenshot. Switch to a vision model in Settings or retake the screenshot.';

  // The fallback provider can be text-only even when the active one sees
  // images. Give it the OCR text (extracted lazily, once) instead of a blind
  // prompt about a screenshot it cannot see; with no readable text, stop.
  async function ensureOcrForService(service, currentOcrText, entries) {
    if (!service || service.supportsImages !== false || String(currentOcrText || '').trim()) {
      return currentOcrText;
    }
    const extracted = await safeExtractOcrText(entries);
    if (!String(extracted || '').trim()) {
      throw new Error(TEXT_ONLY_NO_TEXT_ERROR);
    }
    return extracted;
  }

  // Runs an AI action through the runtime's optional provider fallback. On a
  // switch the chat gets a line naming the provider that took over; for
  // Screen AI and Ask AI, whose text is shown verbatim, the line also leads
  // the final text so it survives a stream-to-final replacement.
  async function runWithFallback(actionId, operation) {
    const prefixResult = actionId === 'screenAi' || actionId === 'askAi';
    const notices = [];
    const result = await geminiRuntime.executeWithKeyFailover(operation, {
      onProviderSwitch: ({ notice }) => {
        notices.push(notice);
        if (actionId) {
          sendToRenderer('ai-stream-chunk', { actionId, text: `${notice}\n\n`, index: 0 });
        }
      }
    });
    if (prefixResult && notices.length > 0 && typeof result === 'string') {
      return `${notices.join('\n')}\n\n${result}`;
    }
    return result;
  }

  // OCR is a best-effort helper: a failure must not abort the AI request.
  async function safeExtractOcrText(entries) {
    try {
      return await ocrService.extractTextFromEntries(entries);
    } catch (error) {
      console.warn('OCR text extraction failed, proceeding without OCR text:', error.message);
      return '';
    }
  }

  function getAllKeysUnavailableMessage() {
    return 'All configured Gemini API keys are currently unavailable (quota exhausted or invalid). Please wait and try again later.';
  }

  function mapGeminiErrorMessage(error, fallbackPrefix = 'Request failed') {
    const causeMessage = error?.cause?.message ? ` (${error.cause.message})` : '';
    const message = `${String(error?.message || '')}${causeMessage}`;
    const normalizedMessage = message.toLowerCase();

    if (message === TEXT_ONLY_NO_TEXT_ERROR) {
      return message;
    }

    if (geminiRuntime.isAllKeysUnavailableError?.(error)) {
      return getAllKeysUnavailableMessage();
    }

    if (normalizedMessage.includes('ollama service not available') || normalizedMessage.includes('econnrefused')) {
      return 'Cannot connect to Ollama. Make sure Ollama is running locally.';
    }

    if (normalizedMessage.includes('no api key configured') || normalizedMessage.includes('no gemini api key') ||
      normalizedMessage.includes('is not configured')) {
      return getNotConfiguredMessage();
    }

    if (
      normalizedMessage.includes('api key not valid') ||
      normalizedMessage.includes('invalid api key') ||
      normalizedMessage.includes('api_key_invalid') ||
      normalizedMessage.includes('authentication fails') ||
      normalizedMessage.includes('permission denied') ||
      normalizedMessage.includes('permission_denied') ||
      normalizedMessage.includes('unauthorized') ||
      normalizedMessage.includes('forbidden') ||
      normalizedMessage.includes('401') ||
      normalizedMessage.includes('403')
    ) {
      const providerName = getAiProviderLabel(geminiRuntime.getActiveAiProvider());
      return `Invalid ${providerName} credentials. Please check them in Settings.`;
    }

    if (
      normalizedMessage.includes('quota') ||
      normalizedMessage.includes('insufficient balance') ||
      normalizedMessage.includes('insufficient_quota') ||
      normalizedMessage.includes('402') ||
      normalizedMessage.includes('429') ||
      normalizedMessage.includes('daily request limit') ||
      normalizedMessage.includes('exceeded your current quota')
    ) {
      return `API quota/balance limit reached (${message}).`;
    }

    if (
      normalizedMessage.includes('404') ||
      normalizedMessage.includes('not found') ||
      normalizedMessage.includes('model not exist') ||
      normalizedMessage.includes('is not found for api version')
    ) {
      return `Selected AI model is unavailable (${message}). Try selecting a different model in Settings.`;
    }

    if (
      normalizedMessage.includes('fetch failed') ||
      normalizedMessage.includes('enotfound') ||
      normalizedMessage.includes('econnreset') ||
      normalizedMessage.includes('etimedout') ||
      normalizedMessage.includes('socket hang up') ||
      normalizedMessage.includes('network error')
    ) {
      return `Network connection error: ${message}`;
    }

    return message ? `${fallbackPrefix}: ${message}` : fallbackPrefix;
  }

  async function analyzeForMeetingWithContext(contextInput = '') {
    const payload = typeof contextInput === 'object' && contextInput !== null
      ? contextInput
      : { contextString: String(contextInput || '') };

    const contextString = typeof payload.contextString === 'string' ? payload.contextString : '';
    const enabledScreenshotIds = Array.isArray(payload.enabledScreenshotIds) ? payload.enabledScreenshotIds : null;

    console.log('Starting context-aware analysis...');
    console.log('Context length:', contextString.length);
    console.log('API Keys configured:', geminiRuntime.getApiKeys().length);
    console.log('Model initialized:', !!(geminiRuntime.getService() && geminiRuntime.getService().ready()));
    console.log('Programming language preference:', geminiRuntime.getActiveProgrammingLanguage());
    console.log('Screenshots count:', screenshotManager.getScreenshotsCount());

    if (!geminiRuntime.isReady()) {
      sendToRenderer('analysis-result', {
        error: getNotConfiguredMessage()
      });
      return;
    }

    if (!screenshotManager.hasScreenshots()) {
      sendToRenderer('analysis-result', {
        error: 'No screenshots to analyze. Take a screenshot first.'
      });
      return;
    }

    try {
      sendToRenderer('analysis-start');

      const { imageParts, entries } = await screenshotManager.buildImagePartsFromScreenshots({
        strict: true,
        includeIds: enabledScreenshotIds
      });

      if (imageParts.length === 0) {
        sendToRenderer('analysis-result', {
          error: 'No enabled screenshots selected for analysis.'
        });
        return;
      }

      const onChunk = ({ text, index }) => {
        sendToRenderer('ai-stream-chunk', { actionId: 'screenAi', text, index });
      };
      sendToRenderer('ai-stream-start', { actionId: 'screenAi' });

      const textOnly = !geminiRuntime.activeSupportsImages();
      let ocrText = geminiRuntime.getActiveAiProvider() === 'gemini' || textOnly
        ? await safeExtractOcrText(entries)
        : '';

      if (textOnly && !String(ocrText || '').trim()) {
        sendToRenderer('ai-stream-end', { actionId: 'screenAi' });
        sendToRenderer('analysis-result', { error: TEXT_ONLY_NO_TEXT_ERROR });
        return;
      }
      if (textOnly) {
        onChunk({ text: TEXT_ONLY_NOTICE, index: 0 });
      }

      const answer = await runWithFallback('screenAi', async (geminiService) => {
        if (!geminiService || !geminiService.ready()) {
          throw new Error('AI model not initialized. Please check your API key.');
        }

        ocrText = await ensureOcrForService(geminiService, ocrText, entries);
        return geminiService.analyzeScreenshots(
          imageParts,
          ocrText,
          { contextStringOverride: contextString, onChunk }
        );
      });
      const text = textOnly ? `${TEXT_ONLY_NOTICE}${answer}` : answer;

      chatContext.push({
        type: 'analysis',
        content: text,
        timestamp: new Date().toISOString(),
        screenshotCount: imageParts.length
      });

      sendToRenderer('ai-stream-end', { actionId: 'screenAi' });
      sendToRenderer('analysis-result', { text });
    } catch (error) {
      console.error('Analysis error details:', redactSecretsInText(error?.message || String(error)));

      sendToRenderer('ai-stream-end', { actionId: 'screenAi' });
      sendToRenderer('analysis-result', {
        error: mapGeminiErrorMessage(error, 'Analysis failed')
      });
    }
  }

  async function analyzeForMeeting() {
    await analyzeForMeetingWithContext();
  }

  ipcMain.handle('get-screenshots-count', () => {
    return screenshotManager.getScreenshotsCount();
  });

  ipcMain.handle('get-window-bounds', () => {
    return windowController.getWindowBounds();
  });

  ipcMain.handle('set-window-bounds', (_event, nextBounds) => {
    return windowController.setWindowBounds(nextBounds);
  });

  ipcMain.handle('set-window-size-preset', (_event, payload = {}) => {
    const preset = typeof payload === 'number' ? payload : payload?.preset;
    return windowController.setWindowSizePreset(preset);
  });

  ipcMain.handle('toggle-stealth', () => {
    return windowController.toggleStealthMode();
  });

  ipcMain.handle('emergency-hide', () => {
    return windowController.emergencyHide();
  });

  ipcMain.handle('take-stealth-screenshot', async () => {
    return screenshotManager.takeStealthScreenshot();
  });

  ipcMain.handle('analyze-stealth', async () => {
    return analyzeForMeeting();
  });

  ipcMain.handle('analyze-stealth-with-context', async (_event, context) => {
    return analyzeForMeetingWithContext(context);
  });

  ipcMain.handle('ask-ai-with-session-context', async (_event, payload = {}) => {
    const mode = payload?.mode === 'best-next-answer' ? 'best-next-answer' : 'best-next-answer';

    try {
      assemblyAiService.flushAllSttHistoryBuffers('pre-ask-ai');

      if (!geminiRuntime.isReady()) {
        throw new Error(getNotConfiguredMessage());
      }

      const transcriptContext = typeof payload?.transcriptContext === 'string'
        ? payload.transcriptContext.trim()
        : '';
      const sessionSummary = typeof payload?.sessionSummary === 'string'
        ? payload.sessionSummary.trim()
        : '';
      const contextString = typeof payload?.contextString === 'string'
        ? payload.contextString.trim()
        : '';
      const enabledScreenshotIds = Array.isArray(payload?.enabledScreenshotIds)
        ? payload.enabledScreenshotIds.filter((id) => typeof id === 'string' && id.trim().length > 0)
        : null;

      if (!transcriptContext && !contextString && !screenshotManager.hasScreenshots()) {
        return {
          success: false,
          error: 'No transcript or screenshots available yet. Start transcription or capture a screenshot first.',
          mode,
          usedScreenshots: false
        };
      }

      const onChunk = ({ text, index }) => {
        sendToRenderer('ai-stream-chunk', { actionId: 'askAi', text, index });
      };
      sendToRenderer('ai-stream-start', { actionId: 'askAi' });

      let usedScreenshots = false;
      let usedScreenshotCount = 0;
      let screenshotNotice = '';
      let text = '';

      if (screenshotManager.hasScreenshots()) {
        const { imageParts, entries } = await screenshotManager.buildImagePartsFromScreenshots({
          strict: false,
          includeIds: enabledScreenshotIds
        });

        if (imageParts.length > 0) {
          usedScreenshots = true;
          usedScreenshotCount = imageParts.length;
          const textOnly = !geminiRuntime.activeSupportsImages();
          let ocrText = geminiRuntime.getActiveAiProvider() === 'gemini' || textOnly
            ? await safeExtractOcrText(entries)
            : '';

          if (textOnly && !String(ocrText || '').trim()) {
            // Nothing readable: do not send a blind prompt about an image the
            // model cannot see. Fall through to the transcript-only path.
            usedScreenshots = false;
            usedScreenshotCount = 0;
            screenshotNotice = `${TEXT_ONLY_NO_TEXT_ERROR}\n\n`;
            onChunk({ text: screenshotNotice, index: 0 });
          } else {
            if (textOnly) {
              screenshotNotice = TEXT_ONLY_NOTICE;
              onChunk({ text: screenshotNotice, index: 0 });
            }
            text = await runWithFallback('askAi', async (geminiService) => {
              if (!geminiService || !geminiService.ready()) {
                throw new Error('AI model not initialized. Please check your API key.');
              }

              ocrText = await ensureOcrForService(geminiService, ocrText, entries);
              return geminiService.askAiWithSessionContextAndScreenshots(imageParts, {
                contextString,
                transcriptContext: [transcriptContext, ocrText].filter(Boolean).join('\n\n'),
                sessionSummary,
                screenshotCount: imageParts.length,
                mode,
                onChunk
              });
            });
          }
        }
      }

      if (!text) {
        text = await runWithFallback('askAi', (geminiService) => {
          if (!geminiService || !geminiService.ready()) {
            throw new Error('AI model not initialized. Please check your API key.');
          }

          return geminiService.askAiWithSessionContext({
            contextString,
            transcriptContext,
            sessionSummary,
            screenshotCount: usedScreenshots ? usedScreenshotCount : 0,
            mode,
            onChunk
          });
        });
      }

      text = `${screenshotNotice}${text}`;

      chatContext.push({
        type: 'ask-ai',
        content: text,
        timestamp: new Date().toISOString(),
        screenshotCount: usedScreenshots ? usedScreenshotCount : 0
      });

      sendToRenderer('ai-stream-end', { actionId: 'askAi' });
      return { success: true, text, mode, usedScreenshots };
    } catch (error) {
      console.error('Error in ask-ai-with-session-context:', redactSecretsInText(error?.message || String(error)));
      sendToRenderer('ai-stream-end', { actionId: 'askAi' });
      return {
        success: false,
        error: mapGeminiErrorMessage(error, 'Ask AI failed'),
        mode,
        usedScreenshots: false
      };
    }
  });

  ipcMain.handle('clear-stealth', () => {
    chatContext = [];
    return screenshotManager.clearStealth();
  });

  ipcMain.handle('close-app', () => {
    setTimeout(() => {
      quitApplication();
    }, 0);

    return { success: true };
  });

  ipcMain.handle('add-voice-transcript', async (_event, transcript) => {
    const geminiService = geminiRuntime.getService();
    if (geminiService) {
      geminiService.addToHistory('user', transcript);
    }

    return { success: true };
  });

  ipcMain.handle('suggest-response', async (_event, context) => {
    try {
      assemblyAiService.flushAllSttHistoryBuffers('pre-suggest');
      if (!geminiRuntime.isReady()) {
        throw new Error(getNotConfiguredMessage());
      }

      const payload = typeof context === 'object' && context !== null
        ? context
        : { context };
      const contextPrompt = typeof payload.context === 'string'
        ? payload.context
        : 'Current meeting conversation';
      const contextStringOverride = typeof payload.contextString === 'string'
        ? payload.contextString
        : '';

      const onChunk = ({ text, index }) => {
        sendToRenderer('ai-stream-chunk', { actionId: 'suggest', text, index });
      };
      sendToRenderer('ai-stream-start', { actionId: 'suggest' });

      const suggestions = await runWithFallback('suggest', (geminiService) => {
        if (!geminiService || !geminiService.ready()) {
          throw new Error('AI service not initialized');
        }

        return geminiService.suggestResponse(contextPrompt, {
          contextString: contextStringOverride,
          onChunk
        });
      });

      sendToRenderer('ai-stream-end', { actionId: 'suggest' });
      return { success: true, suggestions };
    } catch (error) {
      console.error('Error generating suggestions:', redactSecretsInText(error?.message || String(error)));
      sendToRenderer('ai-stream-end', { actionId: 'suggest' });
      return { success: false, error: mapGeminiErrorMessage(error, 'Failed to generate suggestions') };
    }
  });

  ipcMain.handle('generate-meeting-notes', async (_event, payload = {}) => {
    try {
      assemblyAiService.flushAllSttHistoryBuffers('pre-notes');
      if (!geminiRuntime.isReady()) {
        throw new Error(getNotConfiguredMessage());
      }

      const contextStringOverride = typeof payload?.contextString === 'string'
        ? payload.contextString
        : '';

      const onChunk = ({ text, index }) => {
        sendToRenderer('ai-stream-chunk', { actionId: 'notes', text, index });
      };
      sendToRenderer('ai-stream-start', { actionId: 'notes' });

      const notes = await runWithFallback('notes', (geminiService) => {
        if (!geminiService || !geminiService.ready()) {
          throw new Error('AI service not initialized');
        }

        return geminiService.generateMeetingNotes({
          contextString: contextStringOverride,
          onChunk
        });
      });

      sendToRenderer('ai-stream-end', { actionId: 'notes' });
      return { success: true, notes };
    } catch (error) {
      console.error('Error generating meeting notes:', redactSecretsInText(error?.message || String(error)));
      sendToRenderer('ai-stream-end', { actionId: 'notes' });
      return { success: false, error: mapGeminiErrorMessage(error, 'Failed to generate meeting notes') };
    }
  });

  ipcMain.handle('generate-follow-up-email', async () => {
    try {
      assemblyAiService.flushAllSttHistoryBuffers('pre-followup');
      if (!geminiRuntime.isReady()) {
        throw new Error(getNotConfiguredMessage());
      }

      const email = await runWithFallback(null, (geminiService) => {
        if (!geminiService || !geminiService.ready()) {
          throw new Error('AI service not initialized');
        }

        return geminiService.generateFollowUpEmail();
      });

      return { success: true, email };
    } catch (error) {
      console.error('Error generating email:', redactSecretsInText(error?.message || String(error)));
      return { success: false, error: mapGeminiErrorMessage(error, 'Failed to generate follow-up email') };
    }
  });

  ipcMain.handle('answer-question', async (_event, question) => {
    try {
      assemblyAiService.flushAllSttHistoryBuffers('pre-answer');
      if (!geminiRuntime.isReady()) {
        throw new Error(getNotConfiguredMessage());
      }

      const answer = await runWithFallback(null, (geminiService) => {
        if (!geminiService || !geminiService.ready()) {
          throw new Error('AI service not initialized');
        }

        return geminiService.answerQuestion(question);
      });

      return { success: true, answer };
    } catch (error) {
      console.error('Error answering question:', redactSecretsInText(error?.message || String(error)));
      return { success: false, error: mapGeminiErrorMessage(error, 'Failed to answer question') };
    }
  });

  ipcMain.handle('get-conversation-insights', async (_event, payload = {}) => {
    try {
      assemblyAiService.flushAllSttHistoryBuffers('pre-insights');
      if (!geminiRuntime.isReady()) {
        throw new Error(getNotConfiguredMessage());
      }

      const contextStringOverride = typeof payload?.contextString === 'string'
        ? payload.contextString
        : '';

      const onChunk = ({ text, index }) => {
        sendToRenderer('ai-stream-chunk', { actionId: 'insights', text, index });
      };
      sendToRenderer('ai-stream-start', { actionId: 'insights' });

      const insights = await runWithFallback('insights', (geminiService) => {
        if (!geminiService || !geminiService.ready()) {
          throw new Error('AI service not initialized');
        }

        return geminiService.getConversationInsights({
          contextString: contextStringOverride,
          onChunk
        });
      });

      sendToRenderer('ai-stream-end', { actionId: 'insights' });
      return { success: true, insights };
    } catch (error) {
      console.error('Error getting insights:', redactSecretsInText(error?.message || String(error)));
      sendToRenderer('ai-stream-end', { actionId: 'insights' });
      return { success: false, error: mapGeminiErrorMessage(error, 'Failed to get conversation insights') };
    }
  });

  ipcMain.handle('clear-conversation-history', async () => {
    const geminiService = geminiRuntime.getService();

    try {
      assemblyAiService.resetSttHistoryBuffers();
      if (geminiService) {
        geminiService.clearHistory();
      }

      chatContext = [];
      return { success: true };
    } catch (error) {
      console.error('Error clearing history:', error);
      return { success: false, error: error.message };
    }
  });

  ipcMain.handle('get-conversation-history', async () => {
    const geminiService = geminiRuntime.getService();

    try {
      if (!geminiService) {
        return { success: true, history: [] };
      }

      return { success: true, history: geminiService.conversationHistory };
    } catch (error) {
      console.error('Error getting history:', error);
      return { success: false, error: error.message };
    }
  });
}

module.exports = {
  registerAssistantIpc
};
