export class MpvLoadCancelledError extends Error {
  constructor() {
    super('load cancelled')
    this.name = 'MpvLoadCancelledError'
  }
}

export function isLoadCancelledError(error: unknown): boolean {
  return error instanceof MpvLoadCancelledError
}
