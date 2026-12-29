/** Nothing has been done, and repeating the command changes nothing. */
export class AiBatchSetupError extends Error {
  override readonly name = "AiBatchSetupError";
}

/** The run ends early; the same command goes on. */
export class RunStoppedError extends Error {
  override readonly name = "RunStoppedError";
}
