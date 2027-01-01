/** A refusal with a message the page can show as it is. */
export class ShipError extends Error {
  constructor(
    readonly code: string,
    message: string,
    /** Names the purchase a person may now confirm a replacement for. */
    readonly approvalId?: string,
  ) {
    super(message);
    this.name = "ShipError";
  }
}

/** What a caught value says, for the log. */
export const errorText = (error: unknown): string => error instanceof Error ? error.message : String(error);
