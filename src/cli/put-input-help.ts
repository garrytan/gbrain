/** The lines `gbrain put --help` prints after the operation's own parameters. */
export const PUT_INPUT_HELP = `  --file                     Read the page from a file instead of stdin.
  --expect-bytes N           Save only if the text read is exactly N bytes.
  --expect-sha256 HEX        Save only if the text read has this SHA-256.

A sender that dies partway closes the pipe like one that finished. Without
--expect-bytes or --expect-sha256, put cannot tell and saves the part it got.
With either, it saves nothing, and the same request ID works for the retry.`;
