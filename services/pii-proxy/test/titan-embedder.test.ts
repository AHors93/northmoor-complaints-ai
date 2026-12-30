import { InvokeModelCommand } from '@aws-sdk/client-bedrock-runtime';
import { describe, expect, it } from 'vitest';
import { TitanEmbedder } from '../src/adapters/titan-embedder';

const MODEL = 'test-embedding-model';

/** The adapter always sends the body as a JSON string. */
const bodyOf = (command: InvokeModelCommand): unknown => {
  const { body } = command.input;
  if (typeof body !== 'string') throw new TypeError('expected a JSON string body');
  return JSON.parse(body);
};

function fakeClient(reply: (body: unknown) => unknown) {
  const calls: InvokeModelCommand[] = [];
  return {
    calls,
    send: (command: InvokeModelCommand) => {
      calls.push(command);
      const body = bodyOf(command);
      const result = reply(body);
      if (result instanceof Error) return Promise.reject(result);
      return Promise.resolve({ body: new TextEncoder().encode(JSON.stringify(result)) });
    },
  };
}

// The fake only needs the one method the adapter calls.
const embedderWith = (client: ReturnType<typeof fakeClient>) =>
  new TitanEmbedder(client as never, { modelId: MODEL, dimensions: 256 });

describe('the Titan embedder', () => {
  it('sends one request per text, with the configured model and size', async () => {
    const client = fakeClient(() => ({ embedding: Array.from({ length: 256 }, () => 0.1) }));
    const vectors = await embedderWith(client).embed(['a', 'b']);
    expect(vectors).toHaveLength(2);
    expect(client.calls.map((c): unknown[] => [c.input.modelId, bodyOf(c)])).toEqual([
      [MODEL, { inputText: 'a', dimensions: 256, normalize: true }],
      [MODEL, { inputText: 'b', dimensions: 256, normalize: true }],
    ]);
  });

  it('refuses a vector of the wrong size', async () => {
    const client = fakeClient(() => ({ embedding: [0.1, 0.2] }));
    await expect(embedderWith(client).embed(['a'])).rejects.toMatchObject({
      code: 'EMBEDDING_INVALID',
      retryable: false,
    });
  });

  it('refuses a response that is not an embedding', async () => {
    const client = fakeClient(() => ({ message: 'something else' }));
    await expect(embedderWith(client).embed(['a'])).rejects.toMatchObject({
      code: 'EMBEDDING_INVALID',
    });
  });

  it('marks a failed call as retryable', async () => {
    const client = fakeClient(() => new Error('throttled'));
    await expect(embedderWith(client).embed(['a'])).rejects.toMatchObject({
      code: 'EMBEDDING_FAILED',
      retryable: true,
    });
  });
});
