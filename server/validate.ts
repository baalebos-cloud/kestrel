import type { RequestHandler } from 'express';
import type { ZodType } from 'zod';

const MAX_REPORTED_ISSUES = 10;

/**
 * Validate `req.body` against a schema before the handler runs. On failure the
 * client gets a 400 with field paths (never the rejected values); on success the
 * parsed body replaces `req.body`.
 */
export function validateBody(schema: ZodType): RequestHandler {
  return (req, res, next) => {
    const result = schema.safeParse(req.body ?? {});
    if (!result.success) {
      res.status(400).json({
        error: 'Invalid request body.',
        code: 'INVALID_REQUEST',
        issues: result.error.issues.slice(0, MAX_REPORTED_ISSUES).map((issue) => ({
          path: issue.path.join('.'),
          message: issue.message,
        })),
      });
      return;
    }
    req.body = result.data;
    next();
  };
}
