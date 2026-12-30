import { InvokeModelCommand, type BedrockRuntimeClient } from '@aws-sdk/client-bedrock-runtime';
import { AppError } from '@northmoor/shared';
import { z } from 'zod';

const responseSchema = z.object({ embedding: z.array(z.number()).min(1) });

export interface TitanEmbedderOptions {
  /** From config, never hard-coded: e.g. the Titan Text Embeddings v2 model id. */
  readonly modelId: string;
  readonly dimensions: 256 | 512 | 1024;
  readonly timeoutMs?: number;
}

/**
 * Titan Text Embeddings v2, one text per call. It has no redaction step yet (that comes with the
 * rest of this proxy), so it is only for policy documents and questions without customer data.
 */
export class TitanEmbedder {
  readonly model: string;
  readonly dimensions: number;
  private readonly timeoutMs: number;
  private readonly client: Pick<BedrockRuntimeClient, 'send'>;

  constructor(client: Pick<BedrockRuntimeClient, 'send'>, options: TitanEmbedderOptions) {
    this.client = client;
    this.model = options.modelId;
    this.dimensions = options.dimensions;
    this.timeoutMs = options.timeoutMs ?? 10_000;
  }

  async embed(texts: readonly string[]): Promise<number[][]> {
    const vectors: number[][] = [];
    for (const text of texts) vectors.push(await this.embedOne(text));
    return vectors;
  }

  private async embedOne(text: string): Promise<number[]> {
    let body: unknown;
    try {
      const response = await this.client.send(
        new InvokeModelCommand({
          modelId: this.model,
          contentType: 'application/json',
          accept: 'application/json',
          body: JSON.stringify({ inputText: text, dimensions: this.dimensions, normalize: true }),
        }),
        { abortSignal: AbortSignal.timeout(this.timeoutMs) },
      );
      body = JSON.parse(new TextDecoder().decode(response.body));
    } catch (cause) {
      // The SDK has already retried throttling and 5xx errors with backoff.
      throw new AppError('The embedding model call failed', {
        code: 'EMBEDDING_FAILED',
        retryable: true,
        cause,
      });
    }
    const parsed = responseSchema.safeParse(body);
    if (!parsed.success || parsed.data.embedding.length !== this.dimensions) {
      throw new AppError('The embedding model returned an unexpected response', {
        code: 'EMBEDDING_INVALID',
        retryable: false,
      });
    }
    return parsed.data.embedding;
  }
}
