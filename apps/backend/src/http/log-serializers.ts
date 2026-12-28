import type { FastifyRequest } from "fastify";

const errorCode = (err: Error) => (err as { readonly code?: unknown }).code;

/**
 * Keeps personal data out of the server log. Fastify's defaults write the client IP and the full
 * URL (workspace IDs, sign-in codes) of every request, and every extra property of an error: a
 * rejected sign-in token brings along the name and email of its owner.
 */
export const LOG_SERIALIZERS = {
  req: (request: FastifyRequest) => ({
    method: request.method,
    route: request.routeOptions.url,
  }),
  err: (err: unknown) =>
    err instanceof Error
      ? {
          type: err.name,
          code: errorCode(err),
          message: err.message,
          stack: err.stack ?? "",
          cause:
            err.cause instanceof Error
              ? { code: errorCode(err.cause), message: String(err.cause) }
              : undefined,
        }
      : { type: typeof err, message: String(err), stack: "" },
};
