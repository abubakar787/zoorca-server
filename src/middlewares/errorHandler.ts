import type { ErrorRequestHandler } from "express";

export const errorHandler: ErrorRequestHandler = (
  error,
  req,
  res,
  next
) => {
  if (res.headersSent) {
    next(error);
    return;
  }

  console.error("Unhandled request error", {
    name: error instanceof Error ? error.name : "UnknownError",
  });

  const status =
    error?.status === 400 || error?.status === 413
      ? error.status
      : 500;

  res.status(status).json({
    success: false,
    message:
      status === 400
        ? "Invalid request"
        : status === 413
          ? "Request too large"
          : "Internal server error",
  });
};