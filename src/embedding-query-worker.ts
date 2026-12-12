import { parentPort, workerData } from 'node:worker_threads';
import { createEmbedder, embeddingErrorCode, type EmbeddingConfig } from './embeddings.js';

// One request per foreground cache miss. The parent retains responsibility
// for scoping, source revalidation, token accounting and lexical fallback.
const { config, text }: { config: EmbeddingConfig; text: string } = workerData;
const client = createEmbedder(config);
const started = performance.now();
try {
  const result = await client.embed([text], config.queryTimeoutMs, undefined, 'query');
  parentPort!.postMessage({ result, requestMs: performance.now() - started, finishedAt: performance.now() });
} catch (error) {
  parentPort!.postMessage({ error: embeddingErrorCode(error), requestMs: performance.now() - started, finishedAt: performance.now() });
} finally {
  await client.close();
}
