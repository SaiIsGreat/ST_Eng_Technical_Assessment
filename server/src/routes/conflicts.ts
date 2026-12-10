import { Router } from 'express';
import type { Choice, ConflictService } from '../services/conflictService.js';
import { parseListQuery } from '../services/recordQuery.js';
import { clientIdFrom } from './clientId.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ID_RE = /^\d{1,18}$/;

function parseChoice(body: unknown): Choice | null {
  const choice = (body as { choice?: unknown } | undefined)?.choice;
  return choice === 'current' || choice === 'incoming' ? choice : null;
}

const BAD_CHOICE = {
  error: 'bad_choice',
  message: 'choice must be "current" (keep what is stored) or "incoming" (take the uploaded values)',
};

export function conflictsRouter(conflicts: ConflictService): Router {
  const router = Router();

  /** GET /api/conflicts?page=&pageSize=&uploadId= — pending conflicts, oldest first. */
  router.get('/', async (req, res) => {
    const parsed = parseListQuery({ page: req.query.page, pageSize: req.query.pageSize });
    if (!parsed.ok) {
      res.status(400).json({ error: 'bad_query', message: parsed.message });
      return;
    }
    const uploadId = req.query.uploadId;
    if (uploadId !== undefined && (typeof uploadId !== 'string' || !UUID_RE.test(uploadId))) {
      res.status(400).json({ error: 'bad_query', message: 'uploadId must be an upload id' });
      return;
    }
    const { page, pageSize } = parsed.value;
    const { items, total } = await conflicts.list({ page, pageSize, uploadId });
    res.json({ items, total, page, pageSize, totalPages: Math.ceil(total / pageSize) });
  });

  /**
   * POST /api/conflicts/:id/resolve {choice, expectedVersion}
   * expectedVersion (the currentVersion the user was shown) is required to
   * take the incoming values.
   *   200 resolved / superseded
   *   409 already_resolved: someone else got there first (their outcome included)
   *   409 stale: the record changed since the diff was shown; the fresh diff
   *       is included and the user decides again
   */
  router.post('/:id/resolve', async (req, res) => {
    if (!ID_RE.test(req.params.id)) {
      res.status(404).json({ error: 'Not found' });
      return;
    }
    const choice = parseChoice(req.body);
    if (!choice) {
      res.status(400).json(BAD_CHOICE);
      return;
    }
    const expectedVersion = (req.body as { expectedVersion?: unknown }).expectedVersion;
    if (
      choice === 'incoming' &&
      !(typeof expectedVersion === 'number' && Number.isInteger(expectedVersion) && expectedVersion >= 1)
    ) {
      res.status(400).json({
        error: 'bad_version',
        message: 'expectedVersion (the currentVersion you were shown) is required to take incoming',
      });
      return;
    }
    const outcome = await conflicts.resolve(
      Number(req.params.id),
      choice,
      clientIdFrom(req),
      choice === 'incoming' ? (expectedVersion as number) : undefined,
    );
    if (!outcome) {
      res.status(404).json({ error: 'Not found' });
      return;
    }
    switch (outcome.result) {
      case 'resolved':
      case 'superseded':
        res.json(outcome);
        return;
      case 'already_resolved':
        res.status(409).json({
          ...outcome,
          error: 'already_resolved',
          message: `Already resolved by ${outcome.conflict.resolvedBy ?? 'another session'}`,
        });
        return;
      case 'stale':
        res.status(409).json({
          ...outcome,
          error: 'stale',
          message: 'This record changed since the diff was shown. Review the updated diff.',
        });
        return;
    }
  });

  return router;
}

/** POST /api/uploads/:id/resolve-all {choice} — mounted next to the uploads routes. */
export function resolveAllRouter(conflicts: ConflictService): Router {
  const router = Router();
  router.post('/:id/resolve-all', async (req, res) => {
    if (!UUID_RE.test(req.params.id)) {
      res.status(404).json({ error: 'Not found' });
      return;
    }
    const choice = parseChoice(req.body);
    if (!choice) {
      res.status(400).json(BAD_CHOICE);
      return;
    }
    res.json(await conflicts.resolveAll(req.params.id, choice, clientIdFrom(req)));
  });
  return router;
}
