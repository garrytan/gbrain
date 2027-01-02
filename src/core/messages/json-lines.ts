/**
 * Splits a byte stream of JSON lines on the newline byte (0x0A) only. A message may hold U+2028, U+2029, U+0085 or a
 * carriage return, which `readline` and most line splitters treat as a line end and so cut the message in two.
 */
export class JsonLines {
  private rest: Uint8Array[] = [];

  /** The complete lines `chunk` finishes, without their newline; empty lines are dropped. */
  push(chunk: Uint8Array): string[] {
    const lines: string[] = [];
    let start = 0;
    for (let end = chunk.indexOf(0x0a); end !== -1; end = chunk.indexOf(0x0a, start)) {
      this.rest.push(chunk.subarray(start, end));
      const line = Buffer.concat(this.rest).toString('utf8');
      this.rest = [];
      start = end + 1;
      if (line.trim()) lines.push(line);
    }
    if (start < chunk.length) this.rest.push(chunk.slice(start));
    return lines;
  }

  /** Bytes after the last newline: an unfinished line, which is not a message yet. */
  get pendingBytes(): number {
    return this.rest.reduce((n, part) => n + part.length, 0);
  }
}

/** The lines of a stream as they complete. */
export async function* splitJsonLines(stream: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const lines = new JsonLines();
  for await (const chunk of stream) yield* lines.push(chunk);
}
