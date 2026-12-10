import { Router, type ErrorRequestHandler } from 'express';
import multer from 'multer';
import type { Pool } from '../db/pool.js';
import { readCsv } from '../services/csvParser.js';
import { toCsvLine } from '../services/csvWriter.js';
import type { UploadService } from '../services/uploadService.js';
import { CsvFileError } from '../services/validator.js';
import { clientIdFrom } from './clientId.js';

export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function uploadsRouter(pool: Pool, uploads: UploadService): Router {
  const router = Router();
  const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: MAX_UPLOAD_BYTES, files: 1 },
  });

  /**
   * File-level problems (wrong type, too big, broken header or quoting) are
   * answered synchronously with 4xx and nothing is stored. A usable file gets
   * 202 straight away; rows are written in the background and progress
   * arrives over SSE.
   */
  router.post('/', upload.single('file'), async (req, res) => {
    const file = req.file;
    if (!file) {
      res.status(400).json({ error: 'no_file', message: 'Attach a CSV file in the "file" field' });
      return;
    }
    // Check the extension, not the MIME type: browsers report CSV as
    // text/csv, application/vnd.ms-excel or text/plain depending on the OS.
    const filename = file.originalname.slice(0, 255);
    if (!filename.toLowerCase().endsWith('.csv')) {
      res.status(415).json({ error: 'not_csv', message: 'Only .csv files are accepted' });
      return;
    }

    let parsed;
    try {
      parsed = await readCsv(file.buffer);
    } catch (err) {
      if (err instanceof CsvFileError) {
        res.status(400).json({ error: err.code, message: err.message, line: err.line ?? null });
        return;
      }
      throw err;
    }

    const { uploadId } = await uploads.start(filename, clientIdFrom(req), parsed);
    res.status(202).json({
      uploadId,
      total: parsed.totalRows,
      invalid: parsed.rejected.length,
      warnings: parsed.warnings,
    });
  });

  router.get('/:id', async (req, res) => {
    if (!UUID_RE.test(req.params.id)) {
      res.status(404).json({ error: 'Not found' });
      return;
    }
    const { rows } = await pool.query(
      `SELECT id, filename, client_id AS "clientId", status, total_rows AS "total",
              inserted, unchanged, conflicted, already_pending AS "alreadyPending",
              invalid, errors, failure_message AS "failureMessage",
              created_at AS "createdAt",
              -- Live count: "conflicted" is what the import found, this is
              -- what is still waiting, so the UI can count down as people resolve.
              (SELECT count(*)::int FROM conflicts c
                WHERE c.upload_id = u.id AND c.status = 'pending') AS "pendingConflicts"
       FROM uploads u WHERE id = $1`,
      [req.params.id],
    );
    if (rows.length === 0) {
      res.status(404).json({ error: 'Not found' });
      return;
    }
    res.json(rows[0]);
  });

  /** Rejected rows exactly as uploaded, plus line and error columns. */
  router.get('/:id/errors.csv', async (req, res) => {
    if (!UUID_RE.test(req.params.id)) {
      res.status(404).json({ error: 'Not found' });
      return;
    }
    const upload = await pool.query<{ filename: string; header: string[] | null }>(
      `SELECT filename, errors->'header' AS header FROM uploads WHERE id = $1`,
      [req.params.id],
    );
    if (upload.rows.length === 0) {
      res.status(404).json({ error: 'Not found' });
      return;
    }
    const { filename, header } = upload.rows[0]!;
    const rejected = await pool.query<{ row_number: number; raw: string[]; error: string }>(
      `SELECT row_number, raw, error FROM upload_rejected_rows
       WHERE upload_id = $1 ORDER BY row_number`,
      [req.params.id],
    );

    const base = filename.replace(/\.csv$/i, '').replace(/[^\w.-]+/g, '_');
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${base}-errors.csv"`);
    res.write(toCsvLine([...(header ?? []), 'line', 'error']));
    for (const r of rejected.rows) res.write(toCsvLine([...r.raw, r.row_number, r.error]));
    res.end();
  });

  const multerErrors: ErrorRequestHandler = (err, _req, res, next) => {
    if (err instanceof multer.MulterError) {
      if (err.code === 'LIMIT_FILE_SIZE') {
        res.status(413).json({ error: 'file_too_large', message: 'Files must be 10 MB or smaller' });
      } else {
        res.status(400).json({ error: 'bad_upload', message: err.message });
      }
      return;
    }
    next(err);
  };
  router.use(multerErrors);

  return router;
}
