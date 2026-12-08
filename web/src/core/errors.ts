class ApplicationError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(code: string, message: string, status = 400) {
    super(message);
    this.name = "AppError";
    this.code = code;
    this.status = status;
  }
}
// Next bundles instrumentation and HTTP routes separately. Errors raised by the
// headless controller must retain the same type when they reach the route boundary.
const root=globalThis as typeof globalThis & {altcliAppError?:typeof ApplicationError};
export const AppError=root.altcliAppError??=ApplicationError;
export type AppError=ApplicationError;

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : "Unknown error";
}
