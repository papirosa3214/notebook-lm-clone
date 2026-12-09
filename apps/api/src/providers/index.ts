import type { LLMProvider, ProviderId } from '@notebook/shared/providers';
import { OllamaProvider } from './ollama.js';
import { AnthropicProvider } from './anthropic.js';
import { OpenAIProvider } from './openai.js';
import { MiniMaxProvider } from './minimax.js';

import { OpenCodeGoProvider } from './opencodeGo.js';
import { ChatGptPlanProvider } from './chatgpt.js';
import { config } from '../config.js';

const registry: Record<ProviderId, LLMProvider> = {
  ollama: new OllamaProvider(),
  anthropic: new AnthropicProvider(),
  openai: new OpenAIProvider(),
  minimax: new MiniMaxProvider(),
  'opencode-go': new OpenCodeGoProvider(),
  chatgpt: new ChatGptPlanProvider(),
};

export function getProvider(id: ProviderId): LLMProvider {
  const p = registry[id];
  if (!p) throw new Error(`unknown provider: ${id}`);
  return p;
}

export function listProviders(): ProviderId[] {
  return (Object.keys(registry) as ProviderId[]).filter((id) =>
    id === 'opencode-go' ? !!config.OPENCODE_GO_PI_AUTH_FILE :
    id === 'chatgpt' ? !!config.CHATGPT_STATE_DIR : true);

}
