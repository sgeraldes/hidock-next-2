import { readProcessingTaskSettings } from '../../../src/shared/processing-task-settings'
import { getConfig } from './config'

export function isIncrementalSearchRefreshEnabled(): boolean {
  return readProcessingTaskSettings(getConfig().processingTasks, 'search').refresh !== 'manual'
}
