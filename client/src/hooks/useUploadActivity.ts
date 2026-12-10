import { useCallback, useReducer } from 'react';
import type {
  UploadCompletedEvent,
  UploadFailedEvent,
  UploadProgressEvent,
  UploadStartedEvent,
} from '../api/types';

export interface UploadActivity {
  uploadId: string;
  filename: string;
  clientId: string;
  total: number;
  processed: number;
  status: 'processing' | 'completed' | 'failed';
  result?: UploadCompletedEvent;
  message?: string;
  at: number;
}

type Action =
  | { type: 'started'; e: UploadStartedEvent }
  | { type: 'progress'; e: UploadProgressEvent }
  | { type: 'completed'; e: UploadCompletedEvent }
  | { type: 'failed'; e: UploadFailedEvent };

export type ActivityMap = Record<string, UploadActivity>;

const KEEP = 20;

export function activityReducer(state: ActivityMap, action: Action): ActivityMap {
  const prev = state[action.e.uploadId];
  let next: UploadActivity;
  switch (action.type) {
    case 'started':
      next = {
        uploadId: action.e.uploadId,
        filename: action.e.filename,
        clientId: action.e.clientId,
        total: action.e.total,
        processed: action.e.invalid,
        status: 'processing',
        at: Date.now(),
      };
      break;
    case 'progress':
      if (!prev) return state; // joined mid-upload; the completed event will still arrive
      next = { ...prev, processed: action.e.processed, total: action.e.total };
      break;
    case 'completed':
      next = {
        uploadId: action.e.uploadId,
        filename: action.e.filename,
        clientId: action.e.clientId,
        total: action.e.total,
        processed: action.e.total,
        status: 'completed',
        result: action.e,
        at: prev?.at ?? Date.now(),
      };
      break;
    case 'failed':
      if (!prev) return state;
      next = { ...prev, status: 'failed', message: action.e.message };
      break;
  }
  const merged = { ...state, [next.uploadId]: next };
  const ids = Object.keys(merged);
  if (ids.length <= KEEP) return merged;
  // Drop the oldest entries.
  const keep = ids.sort((a, b) => merged[b]!.at - merged[a]!.at).slice(0, KEEP);
  return Object.fromEntries(keep.map((id) => [id, merged[id]!]));
}

/** Uploads seen over SSE, from every tab. */
export function useUploadActivity() {
  const [activity, dispatch] = useReducer(activityReducer, {});
  return {
    activity,
    started: useCallback((e: UploadStartedEvent) => dispatch({ type: 'started', e }), []),
    progress: useCallback((e: UploadProgressEvent) => dispatch({ type: 'progress', e }), []),
    completed: useCallback((e: UploadCompletedEvent) => dispatch({ type: 'completed', e }), []),
    failed: useCallback((e: UploadFailedEvent) => dispatch({ type: 'failed', e }), []),
  };
}
