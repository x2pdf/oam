import { useSyncExternalStore } from 'react';
import {
  getUploadManagerSnapshot,
  subscribeUploadManager,
  type UploadManagerSnapshot,
} from '../uploadManager';

export function useUploadManager(): UploadManagerSnapshot {
  return useSyncExternalStore(
    subscribeUploadManager,
    getUploadManagerSnapshot,
    getUploadManagerSnapshot,
  );
}
