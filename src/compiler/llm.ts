import Anthropic from '@anthropic-ai/sdk';

export interface LlmMessage {
  role: 'user' | 'assistant';
  content: string;
}

export interface LlmRequest {
  system: string;
  messages: LlmMessage[];
  maxTokens: number;
}

export interface LlmResponse {
  text: string;
  inputTokens: number;
  outputTokens: number;
}

/** Everything the compiler needs from an AI model. Tests use a scripted fake instead of the real API. */
export interface LlmClient {
  readonly model: string;
  complete(req: LlmRequest): Promise<LlmResponse>;
}

export class AnthropicLlm implements LlmClient {
  private readonly client: Anthropic;

  constructor(apiKey: string, readonly model: string) {
    this.client = new Anthropic({ apiKey, maxRetries: 3 });
  }

  async complete(req: LlmRequest): Promise<LlmResponse> {
    const res = await this.client.messages.create({
      model: this.model,
      max_tokens: req.maxTokens,
      system: req.system,
      messages: req.messages,
    });
    const text = res.content
      .map((b) => (b.type === 'text' ? b.text : ''))
      .join('')
      .trim();
    return { text, inputTokens: res.usage.input_tokens, outputTokens: res.usage.output_tokens };
  }
}

/** Plays back prepared answers in order. Used by tests and demos. */
export class ScriptedLlm implements LlmClient {
  readonly model = 'scripted';
  readonly requests: LlmRequest[] = [];
  private i = 0;

  constructor(private readonly answers: (string | ((req: LlmRequest) => string))[]) {}

  async complete(req: LlmRequest): Promise<LlmResponse> {
    this.requests.push(req);
    const a = this.answers[Math.min(this.i++, this.answers.length - 1)];
    if (a === undefined) throw new Error('ScriptedLlm has no answers.');
    const text = typeof a === 'function' ? a(req) : a;
    return { text, inputTokens: 100, outputTokens: 50 };
  }
}
