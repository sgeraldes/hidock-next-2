import { readProcessingTaskSettings } from '../../../src/shared/processing-task-settings'
import { getConfig } from './config'

export const SEARCH_EMBEDDING_DIMENSIONS = 2048

export function searchEmbeddingExecution(): 'local' | 'remote' | undefined {
  return readProcessingTaskSettings(getConfig()?.processingTasks, 'search').execution ?? undefined
}

export class SearchEmbeddingIndexError extends Error {}

export function unavailableSearchEmbedding(execution: 'local' | 'remote'): SearchEmbeddingIndexError {
  return new SearchEmbeddingIndexError(execution === 'local'
    ? 'This computer only requires Local Nemotron embeddings. Enable its installed model in Settings → Embeddings.'
    : 'Remote only requires a bound Model Host embedding space. Select the Model Host in Settings → Embeddings.')
}
