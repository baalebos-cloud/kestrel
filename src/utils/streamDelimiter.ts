export const META_MARKER = '<<<META>>>';

/**
 * Incremental parser for single-stream delimited responses:
 * Streams spoken prose immediately before META_MARKER while buffering
 * a minimal lookahead tail so partial markers split across chunks never leak.
 */
export class DelimitedStreamParser {
  private readonly marker: string;
  private pending = '';
  private markerFound = false;
  private metaBuffer = '';

  constructor(marker = META_MARKER) {
    this.marker = marker;
  }

  /**
   * Feeds a new text delta from the LLM stream and returns any safe
   * spoken prose that is guaranteed not to be part of the metadata marker.
   */
  push(chunk: string): string {
    if (!chunk) return '';
    if (this.markerFound) {
      this.metaBuffer += chunk;
      return '';
    }

    this.pending += chunk;
    const idx = this.pending.indexOf(this.marker);
    if (idx !== -1) {
      const spokenPart = this.pending.slice(0, idx).replace(/\s+$/, '');
      this.metaBuffer = this.pending.slice(idx + this.marker.length);
      this.pending = '';
      this.markerFound = true;
      return spokenPart;
    }

    // Hold back just enough trailing characters to avoid splitting the marker across chunks
    const holdBack = this.marker.length - 1;
    if (this.pending.length <= holdBack) {
      return '';
    }

    const safeEnd = this.pending.length - holdBack;
    const safeOut = this.pending.slice(0, safeEnd);
    this.pending = this.pending.slice(safeEnd);
    return safeOut;
  }

  /**
   * Flushes any trailing buffered spoken text (when no marker was emitted)
   * and returns the raw metadata tail for JSON parsing.
   */
  finish(): { remainingSpoken: string; rawMeta: string } {
    if (this.markerFound) {
      return {
        remainingSpoken: '',
        rawMeta: this.metaBuffer.trim(),
      };
    }

    // Check if marker appeared cleanly at the very end
    const trailing = this.pending;
    this.pending = '';
    return {
      remainingSpoken: trailing.trimEnd(),
      rawMeta: '',
    };
  }
}
