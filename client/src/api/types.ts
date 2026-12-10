/** Shapes returned by the server API (see server/src/routes). */

export interface RecordFields {
  postId: number;
  name: string;
  email: string;
  body: string;
}

export type DiffField = keyof RecordFields;
export const DIFF_FIELDS: DiffField[] = ['postId', 'name', 'email', 'body'];

export interface RecordView extends RecordFields {
  id: number;
  version: number;
  updatedAt: string;
  updatedBy: string | null;
  hasPendingConflict: boolean;
}

export interface Page<T> {
  items: T[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
}

export type ConflictStatus = 'pending' | 'kept_current' | 'took_incoming' | 'superseded';

export interface ConflictView {
  id: number;
  recordId: number;
  uploadId: string;
  filename: string;
  uploadedBy: string;
  status: ConflictStatus;
  current: RecordFields;
  currentVersion: number;
  incoming: RecordFields;
  baseVersion: number;
  changedFields: DiffField[];
  resolvedBy: string | null;
  resolvedAt: string | null;
  createdAt: string;
}

export interface FieldError {
  field?: DiffField | 'id';
  code: string;
  message: string;
}

export interface RowError extends FieldError {
  line: number;
}

export interface UploadAccepted {
  uploadId: string;
  total: number;
  invalid: number;
  warnings: string[];
}

export interface UploadDetail {
  id: string;
  filename: string;
  clientId: string;
  status: 'processing' | 'completed' | 'failed';
  total: number;
  inserted: number;
  unchanged: number;
  conflicted: number;
  alreadyPending: number;
  invalid: number;
  /** Conflicts from this upload still waiting for a decision (live). */
  pendingConflicts: number;
  errors: {
    invalidRows?: number;
    countsByCode?: Record<string, number>;
    details?: RowError[];
    truncated?: boolean;
    warnings?: string[];
  };
  failureMessage: string | null;
  createdAt: string;
}

/** Error bodies the server sends with 4xx responses. */
export interface ApiErrorBody {
  error: string;
  message?: string;
  line?: number | null;
  errors?: FieldError[];
  current?: RecordView;
  conflict?: ConflictView;
}

// ---------------------------------------------------------------- SSE events

export interface UploadStartedEvent {
  uploadId: string;
  filename: string;
  clientId: string;
  total: number;
  invalid: number;
}

export interface UploadProgressEvent {
  uploadId: string;
  clientId: string;
  processed: number;
  total: number;
}

export interface UploadCompletedEvent {
  uploadId: string;
  filename: string;
  clientId: string;
  total: number;
  invalid: number;
  inserted: number;
  unchanged: number;
  conflicted: number;
  alreadyPending: number;
  warnings: string[];
}

export interface UploadFailedEvent {
  uploadId: string;
  clientId: string;
  message: string;
}

export interface ConflictDetectedEvent {
  uploadId: string;
  filename: string;
  by: string;
  count: number;
}

export interface ConflictResolvedEvent {
  id: number;
  recordId: number;
  uploadId: string;
  status: ConflictStatus;
  by: string;
}

export interface ConflictBulkResolvedEvent {
  uploadId: string;
  choice: 'current' | 'incoming';
  by: string;
  resolved: number;
  superseded: number;
  stale: number;
  alreadyResolved: number;
}

export interface RecordsChangedEvent {
  source: 'upload' | 'edit' | 'resolve';
  by: string;
  uploadId?: string;
  ids?: number[];
}

export interface ServerEvents {
  hello: { clientId: string; connected: number };
  'upload:started': UploadStartedEvent;
  'upload:progress': UploadProgressEvent;
  'upload:completed': UploadCompletedEvent;
  'upload:failed': UploadFailedEvent;
  'conflict:detected': ConflictDetectedEvent;
  'conflict:updated': ConflictView;
  'conflict:resolved': ConflictResolvedEvent;
  'conflict:bulk-resolved': ConflictBulkResolvedEvent;
  'records:changed': RecordsChangedEvent;
}

export type ServerEventName = keyof ServerEvents;
export const SERVER_EVENTS = [
  'hello',
  'upload:started',
  'upload:progress',
  'upload:completed',
  'upload:failed',
  'conflict:detected',
  'conflict:updated',
  'conflict:resolved',
  'conflict:bulk-resolved',
  'records:changed',
] as const satisfies readonly ServerEventName[];
