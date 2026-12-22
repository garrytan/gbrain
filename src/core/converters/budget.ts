import { AsyncLocalStorage } from 'node:async_hooks';
import {
  DocumentConversionError,
  type ConversionBudgetLimits,
} from './types.ts';

/**
 * AsyncLocalStorage-backed conversion resource budget with a sticky failure
 * latch. Once any guard trips a terminal limit or security breach, every
 * subsequent `budget.check()` rethrows that exact error so a catch block around
 * an optional part (footnotes, notesSlide, docProps) can never mask a bomb.
 */
export class ConversionBudget {
  readonly limits: ConversionBudgetLimits;
  private _failure: Error | null = null;
  private _totalDecompressedBytes = 0;
  private _totalCompressedBytes = 0;
  private _xmlNodes = 0;
  private _xmlTextBytes = 0;
  private _outputBytes = 0;

  constructor(limits: ConversionBudgetLimits) {
    this.limits = limits;
  }

  /** Returns a function that puts the budget back to where it is now, for a second attempt at the same work. */
  mark(): () => void {
    const { _failure, _totalDecompressedBytes, _totalCompressedBytes, _xmlNodes, _xmlTextBytes, _outputBytes } = this;
    return () => {
      this._failure = _failure;
      this._totalDecompressedBytes = _totalDecompressedBytes;
      this._totalCompressedBytes = _totalCompressedBytes;
      this._xmlNodes = _xmlNodes;
      this._xmlTextBytes = _xmlTextBytes;
      this._outputBytes = _outputBytes;
    };
  }

  get failure(): Error | null {
    return this._failure;
  }

  get totalDecompressedBytes(): number {
    return this._totalDecompressedBytes;
  }

  get totalCompressedBytes(): number {
    return this._totalCompressedBytes;
  }

  get xmlNodes(): number {
    return this._xmlNodes;
  }

  get xmlTextBytes(): number {
    return this._xmlTextBytes;
  }

  get outputBytes(): number {
    return this._outputBytes;
  }

  check(): void {
    if (this._failure) {
      throw this._failure;
    }
  }

  trip(err: Error): never {
    if (!this._failure) {
      this._failure = err;
    }
    throw this._failure;
  }

  chargeDecompressed(decompressedDelta: number, compressedDelta: number): void {
    this.check();
    this._totalDecompressedBytes += decompressedDelta;
    this._totalCompressedBytes += compressedDelta;

    if (this._totalDecompressedBytes > this.limits.maxTotalDecompressedBytes) {
      this.trip(
        new DocumentConversionError(
          'document_limit_exceeded',
          `Archive cumulative decompressed size (${this._totalDecompressedBytes} bytes) exceeded the ${this.limits.maxTotalDecompressedBytes}-byte budget.`,
          'Split the archive into smaller files or simplify embedded XML parts before importing.',
          'zip_total_decompressed_limit',
        ),
      );
    }

    if (this._totalDecompressedBytes > this.limits.ratioGraceBytes) {
      const ratio =
        this._totalCompressedBytes === 0
          ? Number.POSITIVE_INFINITY
          : this._totalDecompressedBytes / this._totalCompressedBytes;
      if (ratio > this.limits.maxCompressionRatio) {
        this.trip(
          new DocumentConversionError(
            'document_limit_exceeded',
            `Archive aggregate compression ratio (${Number.isFinite(ratio) ? ratio.toFixed(1) : 'infinite'}x) exceeded the ${this.limits.maxCompressionRatio}x limit after the ${this.limits.ratioGraceBytes}-byte grace floor.`,
            'Verify the archive is not a compression bomb; if it is a known-safe repetitive workbook, raise ingestion.zip_max_ratio via gbrain config set ingestion.zip_max_ratio <number>.',
            'zip_aggregate_ratio_limit',
          ),
        );
      }
    }
  }

  remainingXmlNodes(customLimit?: number): number {
    const cap = customLimit ?? this.limits.maxXmlNodes;
    return Math.max(0, cap - this._xmlNodes);
  }

  chargeXmlNodes(delta: number, customLimit?: number): void {
    this.check();
    this._xmlNodes += delta;
    const cap = customLimit ?? this.limits.maxXmlNodes;
    if (this._xmlNodes > cap) {
      this.trip(
        new DocumentConversionError(
          'document_limit_exceeded',
          `XML node count (${this._xmlNodes}) exceeded the ${cap}-node budget.`,
          'Split or simplify the document so its XML structure stays within the node budget.',
          'xml_node_limit',
        ),
      );
    }
  }

  chargeXmlTextBytes(delta: number, customLimit?: number): void {
    this.check();
    this._xmlTextBytes += delta;
    const cap = customLimit ?? this.limits.maxXmlTextBytes;
    if (this._xmlTextBytes > cap) {
      this.trip(
        new DocumentConversionError(
          'document_limit_exceeded',
          `XML text/attribute payload (${this._xmlTextBytes} bytes) exceeded the ${cap}-byte budget.`,
          'Split the document into smaller files before capturing or importing.',
          'xml_text_bytes_limit',
        ),
      );
    }
  }

  chargeOutputBytes(delta: number): void {
    this.check();
    this._outputBytes += delta;
    if (this._outputBytes > this.limits.maxOutputBytes) {
      this.trip(
        new DocumentConversionError(
          'document_limit_exceeded',
          `Rendered Markdown output (${this._outputBytes} bytes) exceeded the ${this.limits.maxOutputBytes}-byte cap.`,
          'Split the source document into smaller sections before capturing or importing.',
          'output_bytes_limit',
        ),
      );
    }
  }
}

const budgetStorage = new AsyncLocalStorage<ConversionBudget>();

export function currentConversionBudget(): ConversionBudget | undefined {
  return budgetStorage.getStore();
}

export async function runWithConversionBudget<T>(
  limits: ConversionBudgetLimits,
  fn: (budget: ConversionBudget) => Promise<T> | T,
): Promise<T> {
  const budget = new ConversionBudget(limits);
  return budgetStorage.run(budget, async () => {
    const result = await fn(budget);
    budget.check();
    return result;
  });
}

/**
 * Runs `fn` under a budget of its own. A part the content can do without is read this way: running over
 * a limit or failing there neither uses up nor trips the budget of the conversion around it.
 */
export function runWithIsolatedBudget<T>(
  limits: ConversionBudgetLimits,
  fn: (budget: ConversionBudget) => T,
): T {
  const budget = new ConversionBudget(limits);
  return budgetStorage.run(budget, () => fn(budget));
}
