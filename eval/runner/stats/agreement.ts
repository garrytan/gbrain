/**
 * Agreement statistics for judge checks: Cohen's kappa and linearly weighted kappa, shared by every runner.
 *
 * Rater `a` is the reference (labels, a panel's majority, a deterministic matcher) and `b` the rater under check.
 * A kappa that can't support a gate says why in `refusal` instead of passing quietly:
 *
 *   empty                no pairs.
 *   length_mismatch      the two lists differ in length.
 *   unknown_label        a label outside the declared `classes`.
 *   single_class         both raters used one and the same class, so chance agreement is total and kappa is
 *                        undefined (kappa is null). An always-"correct" judge checked against all-"correct" labels
 *                        lands here; it used to pass two gates with kappa = 1.
 *   class_below_minimum  a declared class has fewer than `minPerClass` reference items. Kappa is still computed for
 *                        the report, but the result can't pass a gate.
 *
 * Gate with `passesKappa`, which is false on any refusal and counts a kappa within 1e-9 of the bar as at it, so
 * floating-point error never fails a kappa that is exactly the bar.
 */

export type KappaRefusal = 'empty' | 'length_mismatch' | 'unknown_label' | 'single_class' | 'class_below_minimum';

export interface KappaOptions<T> {
  /** The classes the reference rater is meant to cover, in order (weightedKappa takes its order as its scale). */
  classes?: readonly T[];
  /** With `classes`: the reference items each class needs before the kappa can gate. */
  minPerClass?: number;
  /** The normal quantile of Cohen's large-sample interval: 1.959964 unless a frozen protocol fixed another. */
  z?: number;
}

export interface KappaResult<T> {
  n: number;
  kappa: number | null;
  /** Observed agreement (for weightedKappa, weighted agreement); null on empty or mismatched input. */
  po: number | null;
  /** Chance agreement, weighted the same way as po. */
  pe: number | null;
  /** Cohen's large-sample 95% interval; null for weightedKappa and wherever kappa is null. */
  ci95: [number, number] | null;
  /** Items per class for each rater, in class order. */
  counts: Array<{ label: T; a: number; b: number }>;
  refusal: KappaRefusal | null;
  reason: string | null;
}

const refused = <T>(n: number, refusal: KappaRefusal, reason: string, counts: KappaResult<T>['counts'] = []): KappaResult<T> =>
  ({ n, kappa: null, po: null, pe: null, ci95: null, counts, refusal, reason });

/** The shared checks: lengths, labels, class counts and the per-class minimum. Returns a refusal or the class counts. */
function tally<T>(a: readonly T[], b: readonly T[], opts: KappaOptions<T>): KappaResult<T> | { classes: T[]; counts: KappaResult<T>['counts'] } {
  if (a.length !== b.length) return refused(a.length, 'length_mismatch', `rater lists differ in length (${a.length} and ${b.length})`);
  const n = a.length;
  if (!n) return refused(0, 'empty', 'no pairs to compare');
  const classes = opts.classes ? [...opts.classes] : [...new Set([...a, ...b])];
  const index = new Map(classes.map((c, i) => [c, i]));
  const unknown = [...a, ...b].find(x => !index.has(x));
  if (unknown !== undefined) return refused(n, 'unknown_label', `unknown label ${JSON.stringify(unknown)}: not one of the declared classes`);
  const counts = classes.map(label => ({ label, a: 0, b: 0 }));
  for (let i = 0; i < n; i++) { counts[index.get(a[i])!].a++; counts[index.get(b[i])!].b++; }
  return { classes, counts };
}

function belowMinimum<T>(counts: KappaResult<T>['counts'], opts: KappaOptions<T>): string | null {
  if (!opts.classes || !opts.minPerClass) return null;
  const short = counts.filter(c => c.a < opts.minPerClass!);
  return short.length ? `reference class ${short.map(c => `${JSON.stringify(c.label)} has ${c.a}`).join(', ')}; each needs ${opts.minPerClass}` : null;
}

const singleClass = <T>(n: number, counts: KappaResult<T>['counts']): KappaResult<T> => ({
  ...refused(n, 'single_class', `both raters used only ${JSON.stringify(counts.find(c => c.a)!.label)}, so kappa is undefined`, counts), po: 1, pe: 1,
});

/** Cohen's kappa of two raters over any labels compared with ===, with its large-sample 95% interval. */
export function cohenKappa<T>(a: readonly T[], b: readonly T[], opts: KappaOptions<T> = {}): KappaResult<T> {
  const t = tally(a, b, opts);
  if ('refusal' in t) return t;
  const n = a.length;
  if (t.counts.filter(c => c.a + c.b > 0).length < 2) return singleClass(n, t.counts);
  const po = a.filter((x, i) => x === b[i]).length / n;
  const pe = t.counts.reduce((s, c) => s + c.a * c.b, 0) / (n * n);
  const kappa = (po - pe) / (1 - pe);
  const se = Math.sqrt((po * (1 - po)) / (n * (1 - pe) ** 2));
  const z = opts.z ?? 1.959964;
  const short = belowMinimum(t.counts, opts);
  return { n, kappa, po, pe, ci95: [kappa - z * se, kappa + z * se], counts: t.counts, refusal: short ? 'class_below_minimum' : null, reason: short };
}

/** Linearly weighted kappa over an ordered scale: a disagreement costs its distance on the scale over the scale's span. */
export function weightedKappa<T>(a: readonly T[], b: readonly T[], scale: readonly T[], opts: Omit<KappaOptions<T>, 'classes' | 'z'> = {}): KappaResult<T> {
  const t = tally(a, b, { ...opts, classes: scale });
  if ('refusal' in t) return t;
  const n = a.length, span = scale.length - 1;
  const index = new Map(scale.map((c, i) => [c, i]));
  let observed = 0;
  for (let i = 0; i < n; i++) observed += Math.abs(index.get(a[i])! - index.get(b[i])!);
  observed /= n;
  let expected = 0;
  for (let i = 0; i <= span; i++) for (let j = 0; j <= span; j++) expected += Math.abs(i - j) * (t.counts[i].a / n) * (t.counts[j].b / n);
  if (expected === 0) return singleClass(n, t.counts);
  const short = belowMinimum(t.counts, { ...opts, classes: scale });
  return { n, kappa: 1 - observed / expected, po: 1 - observed / span, pe: 1 - expected / span, ci95: null, counts: t.counts, refusal: short ? 'class_below_minimum' : null, reason: short };
}

/** True only for a kappa with no refusal at or above `min`. */
export const passesKappa = (r: Pick<KappaResult<unknown>, 'kappa' | 'refusal'>, min: number): boolean => r.refusal === null && r.kappa !== null && r.kappa >= min - 1e-9;
