/**
 * Exact clustered Monte Carlo power & FWER simulator for bitter-lesson-memory (Plan v5 Section 5.3).
 *
 * Runs 10,000 replications simulating:
 *   1. Global null (delta = 0 across all 5 confirmatory contrasts: C1, C2a, C2b, C3, C5a)
 *   2. Partial null (mixed true gains + null contrasts under Holm-Bonferroni FWER alpha = 0.05)
 *   3. Margin-boundary worlds (true delta = -Delta_NI checking gate-kept non-inferiority Type-I error)
 *   4. Empirical 80%-power MDD and 95% CI half-width table for BOTH G = 24 (df = 23) and
 *      G = 36 (df = 35) worlds, plus secondary C4 at G = 12 (df = 11).
 *
 * Uses exact Student-t regularized incomplete beta CDF -> exact t-to-z transform
 * (z_eff = Phi^{-1}(1 - p_t / 2)) at exact cluster df = G - 1, nonbinding futility-only
 * half-G interim look (zero interim efficacy alpha spend), and gate-kept one-sided
 * non-inferiority / non-superiority at raw alpha = 0.05 (closed-test fallback invoked only
 * when primary superiority fails; distinct from eval/runner/stats/gates.ts Holm-joint NI).
 *
 * Usage:
 *   bun eval/runner/blm/power-sim.ts [--reps 10000] [--seed 20261202] [--json]
 */
import { holmAdjusted, seededRandom } from '../stats/paired.ts';

// ─── Exact Statistical Primitives (Student-t CDF, Incomplete Beta, Normal Quantile) ───

function logGamma(z: number): number {
  // Lanczos approximation (g = 7, accurate to < 1e-12 for z > 0).
  const p = [
    0.99999999999980993,
    676.5203681218851,
    -1259.1392167224028,
    771.32342877765313,
    -176.61502916214059,
    12.507343278686905,
    -0.13857109526572012,
    9.9843695780195716e-6,
    1.5056327351493116e-7,
  ];
  if (z < 0.5) return Math.log(Math.PI / Math.sin(Math.PI * z)) - logGamma(1 - z);
  const zz = z - 1;
  let x = p[0]!;
  for (let i = 1; i < p.length; i++) x += p[i]! / (zz + i);
  const t = zz + 7.5;
  return 0.5 * Math.log(2 * Math.PI) + (zz + 0.5) * Math.log(t) - t + Math.log(x);
}

function betacf(a: number, b: number, x: number): number {
  const MAXIT = 200;
  const EPS = 3e-12;
  const FPMIN = 1e-30;
  const qab = a + b;
  const qap = a + 1;
  const qam = a - 1;
  let c = 1;
  let d = 1 - (qab * x) / qap;
  if (Math.abs(d) < FPMIN) d = FPMIN;
  d = 1 / d;
  let h = d;
  for (let m = 1; m <= MAXIT; m++) {
    const m2 = 2 * m;
    let aa = (m * (b - m) * x) / ((qam + m2) * (a + m2));
    d = 1 + aa * d;
    if (Math.abs(d) < FPMIN) d = FPMIN;
    c = 1 + aa / c;
    if (Math.abs(c) < FPMIN) c = FPMIN;
    d = 1 / d;
    h *= d * c;
    aa = (-(a + m) * (qab + m) * x) / ((a + m2) * (qap + m2));
    d = 1 + aa * d;
    if (Math.abs(d) < FPMIN) d = FPMIN;
    c = 1 + aa / c;
    if (Math.abs(c) < FPMIN) c = FPMIN;
    d = 1 / d;
    const del = d * c;
    h *= del;
    if (Math.abs(del - 1) < EPS) break;
  }
  return h;
}

/** Regularized incomplete beta function I_x(a, b). */
export function regIncompleteBeta(x: number, a: number, b: number): number {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  const bt = Math.exp(logGamma(a + b) - logGamma(a) - logGamma(b) + a * Math.log(x) + b * Math.log(1 - x));
  if (x < (a + 1) / (a + b + 2)) return (bt * betacf(a, b, x)) / a;
  return 1 - (bt * betacf(b, a, 1 - x)) / b;
}

/** Exact Student-t CDF P(T_df <= t). */
export function studentTCdf(t: number, df: number): number {
  if (!Number.isFinite(t)) return t > 0 ? 1 : 0;
  if (t === 0) return 0.5;
  const x = df / (df + t * t);
  const ib = regIncompleteBeta(x, df / 2, 0.5);
  return t > 0 ? 1 - 0.5 * ib : 0.5 * ib;
}

/** Exact two-sided Student-t p-value for statistic t with df degrees of freedom. */
export function studentTTwoSidedP(t: number, df: number): number {
  const x = df / (df + t * t);
  return Math.min(1, Math.max(0, regIncompleteBeta(x, df / 2, 0.5)));
}

/** Student-t upper-tail quantile t_{1 - alpha, df} via bisection on exact studentTCdf. */
export function studentTQuantile(p: number, df: number): number {
  if (p <= 0 || p >= 1) throw new Error(`studentTQuantile p out of range: ${p}`);
  if (p === 0.5) return 0;
  const sign = p > 0.5 ? 1 : -1;
  const target = p > 0.5 ? p : 1 - p;
  let lo = 0;
  let hi = 20;
  while (studentTCdf(hi, df) < target) hi *= 2;
  for (let i = 0; i < 60; i++) {
    const mid = (lo + hi) / 2;
    if (studentTCdf(mid, df) < target) lo = mid;
    else hi = mid;
  }
  return sign * ((lo + hi) / 2);
}

/** Acklam's rational approximation for standard normal quantile Phi^{-1}(p) (error < 1.15e-9). */
export function normalQuantile(p: number): number {
  const clamped = Math.min(1 - 1e-15, Math.max(1e-15, p));
  const a = [-3.969683028665376e1, 2.209460984245205e2, -2.759285104469687e2, 1.383577518672690e2, -3.066479806614716e1, 2.506628277459239e0];
  const b = [-5.447609879822406e1, 1.615858368580409e2, -1.556989798598866e2, 6.680131188771972e1, -1.328068155288572e1];
  const c = [-7.784894002430293e-3, -3.223964580411365e-1, -2.400758277161838e0, -2.549732539343734e0, 4.374664141464968e0, 2.938163982698783e0];
  const d = [7.784695709041462e-3, 3.224671290700398e-1, 2.445134137142996e0, 3.754408661907416e0];
  const pLow = 0.02425;
  const pHigh = 1 - pLow;
  if (clamped < pLow) {
    const q = Math.sqrt(-2 * Math.log(clamped));
    return (((((c[0]! * q + c[1]!) * q + c[2]!) * q + c[3]!) * q + c[4]!) * q + c[5]!) /
      ((((d[0]! * q + d[1]!) * q + d[2]!) * q + d[3]!) * q + 1);
  }
  if (clamped <= pHigh) {
    const q = clamped - 0.5;
    const r = q * q;
    return ((((((a[0]! * r + a[1]!) * r + a[2]!) * r + a[3]!) * r + a[4]!) * r + a[5]!) * q) /
      (((((b[0]! * r + b[1]!) * r + b[2]!) * r + b[3]!) * r + b[4]!) * r + 1);
  }
  const q = Math.sqrt(-2 * Math.log(1 - clamped));
  return -(((((c[0]! * q + c[1]!) * q + c[2]!) * q + c[3]!) * q + c[4]!) * q + c[5]!) /
    ((((d[0]! * q + d[1]!) * q + d[2]!) * q + d[3]!) * q + 1);
}

/** Standard normal CDF Phi(z) via Abramowitz & Stegun 7.1.26 (max error < 1.5e-7). */
export function normalCdf(z: number): number {
  const sign = z < 0 ? -1 : 1;
  const x = Math.abs(z) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * x);
  const poly = (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t;
  const erf = 1 - poly * Math.exp(-x * x);
  return 0.5 * (1 + sign * erf);
}

/**
 * Interim conditional power at information fraction t = n_1 / N under the design drift parameter theta
 * against the O'Brien-Fleming final critical value zFinalCrit (preregistered 1.98 at half-N look).
 */
export function conditionalPowerHalfLook(
  z1: number,
  infoFrac: number,
  driftTheta: number,
  zFinalCrit = 1.98,
): number {
  const t = Math.min(0.999999, Math.max(0.000001, infoFrac));
  const rem = 1 - t;
  const threshold = (zFinalCrit - Math.sqrt(t) * z1 - rem * driftTheta) / Math.sqrt(rem);
  return 1 - normalCdf(threshold);
}

/** Exact t-to-z CDF transform from Plan v5 Section 5.3: z_eff = sign(t) * Phi^{-1}(1 - p_t / 2). */
export function tToZEffective(t: number, df: number): number {
  if (t === 0) return 0;
  const pTwo = studentTTwoSidedP(t, df);
  return Math.sign(t) * normalQuantile(1 - pTwo / 2);
}

/** Box-Muller standard normal draw using deterministic PRNG. */
function makeGaussian(rng: () => number): () => number {
  let spare: number | null = null;
  return () => {
    if (spare !== null) {
      const v = spare;
      spare = null;
      return v;
    }
    let u = 0;
    let v = 0;
    while (u <= 1e-12) u = rng();
    while (v <= 1e-12) v = rng();
    const mag = Math.sqrt(-2 * Math.log(u));
    spare = mag * Math.sin(2 * Math.PI * v);
    return mag * Math.cos(2 * Math.PI * v);
  };
}

// ─── BLM Contrast Geometry & Simulation Engine ─────────────────────────────

export interface ContrastDesign {
  id: 'C1' | 'C2a' | 'C2b' | 'C3' | 'C5a' | 'C4';
  family: 'primary' | 'secondary_c4';
  /** Per-stratum question counts in this contrast (equal weight per stratum for C5a). */
  stratum_counts: number[];
  /** Exact stratum weights summing to 1. */
  stratum_weights: number[];
  total_q_per_world: number;
}

export const BLM_CONTRAST_DESIGNS: readonly ContrastDesign[] = [
  { id: 'C1', family: 'primary', stratum_counts: [8], stratum_weights: [1], total_q_per_world: 8 },
  { id: 'C2a', family: 'primary', stratum_counts: [4, 4], stratum_weights: [0.5, 0.5], total_q_per_world: 8 },
  { id: 'C2b', family: 'primary', stratum_counts: [6], stratum_weights: [1], total_q_per_world: 6 },
  { id: 'C3', family: 'primary', stratum_counts: [6], stratum_weights: [1], total_q_per_world: 6 },
  {
    id: 'C5a',
    family: 'primary',
    stratum_counts: [6, 8, 4, 4, 4, 6], // S1, S2, S3, S4, S6, S8 = 32 Q/world
    stratum_weights: [1 / 6, 1 / 6, 1 / 6, 1 / 6, 1 / 6, 1 / 6],
    total_q_per_world: 32,
  },
  { id: 'C4', family: 'secondary_c4', stratum_counts: [8, 4, 4, 6], stratum_weights: [0.25, 0.25, 0.25, 0.25], total_q_per_world: 22 },
];

/**
 * Computes exact per-world cluster mean SD for a contrast given item discordant rate
 * and within-world ICC rho (incorporating exact stratum weights such as C5a's 1/6 x 6).
 */
export function worldClusterSd(design: ContrastDesign, delta: number, discordantRate: number, icc: number): number {
  const itemVar = Math.max(0.01, discordantRate - delta * delta);
  // Var(sum_s w_s * mean_s) with common within-world ICC rho across all questions in the world:
  // Var(D_g) = itemVar * ( (1 - rho) * sum_s (w_s^2 / m_s) + rho )
  let sumW2OverM = 0;
  for (let i = 0; i < design.stratum_counts.length; i++) {
    const w = design.stratum_weights[i]!;
    const m = design.stratum_counts[i]!;
    sumW2OverM += (w * w) / m;
  }
  return Math.sqrt(itemVar * ((1 - icc) * sumW2OverM + icc));
}

function summarizeClusters(vals: readonly number[]): { mean: number; se: number; t: number; pTwo: number; pSup: number; zEff: number; ciHalf: number } {
  const g = vals.length;
  const df = g - 1;
  let sum = 0;
  for (let i = 0; i < g; i++) sum += vals[i]!;
  const mean = sum / g;
  let sq = 0;
  for (let i = 0; i < g; i++) {
    const d = vals[i]! - mean;
    sq += d * d;
  }
  const sd = Math.sqrt(sq / df);
  const se = sd / Math.sqrt(g);
  const t = se > 1e-12 ? mean / se : (mean === 0 ? 0 : Math.sign(mean) * 1e6);
  const pTwo = studentTTwoSidedP(t, df);
  const pSup = 1 - studentTCdf(t, df);
  const zEff = tToZEffective(t, df);
  const tCrit = studentTQuantile(0.975, df);
  return { mean, se, t, pTwo, pSup, zEff, ciHalf: tCrit * se };
}

/**
 * Gate-kept one-sided shifted clustered-t non-inferiority p-value (alpha = 0.05) testing
 * H0: delta <= -tolerance (matches eval/runner/stats/gates.ts:193-220 gate semantics).
 */
export function gateKeptNonInferiorityP(mean: number, se: number, df: number, tolerance: number): number {
  if (se <= 1e-12) return mean > -tolerance ? 0 : 1;
  const tShift = (mean + tolerance) / se;
  return 1 - studentTCdf(tShift, df);
}

export interface PowerRow {
  contrast: ContrastDesign['id'];
  worlds: number;
  df: number;
  questions_per_world: number;
  total_questions: number;
  icc: number;
  discordant_rate: number;
  /** Mean 95% CI half-width (percentage points). */
  ci95_half_width_pp: number;
  /** Empirical 80%-power MDD at single-contrast two-sided alpha = 0.05 (percentage points). */
  mdd80_unadjusted_pp: number;
  /** Empirical 80%-power MDD at conservative 5-way Holm worst rank alpha/5 = 0.01 (percentage points). */
  mdd80_holm_worst_pp: number;
  /** Recommended gate-kept non-inferiority margin Delta_NI (percentage points, 80% power at null delta=0). */
  recommended_delta_ni_pp: number;
}

export interface RegimeAudit {
  reps: number;
  worlds: number;
  df: number;
  futility_rule: 'c5a_conditional_power_lt_10pct';
  global_null_fwer_holm05: number;
  global_null_futility_stop_rate_half_g: number;
  partial_null_fwer_on_null_contrasts: number;
  partial_null_power_on_true_contrasts: Record<string, number>;
  margin_boundary_ni_type1_error: number;
  margin_boundary_ni_margin_pp: number;
  null_ni_power_at_delta_zero: number;
}

export interface C4Split66Audit {
  worlds_per_half: 6;
  half_df: 5;
  two_sample_df: 10;
  cross_tier_corr: number;
  half_ci95_half_width_pp: number;
  half_mdd80_pp: number;
  split_diff_null_type1_error: number;
  split_diff_mdd80_pp: number;
}

export interface PowerSimReport {
  schema_version: 'blm-power-sim/v5';
  reps: number;
  seed: number;
  alpha: number;
  discordant_rate: number;
  icc_levels: number[];
  primary_icc: number;
  c4_cross_tier_corr: number;
  rows: PowerRow[];
  regimes: {
    g24: RegimeAudit;
    g36: RegimeAudit;
    c4_g12: {
      worlds: number;
      df: number;
      cross_tier_corr: number;
      futility_rule: 'c4_conditional_power_lt_10pct';
      null_type1_error: number;
      futility_stop_rate_half_g: number;
      ci95_half_width_pp: number;
      mdd80_unadjusted_pp: number;
      split_6_6: C4Split66Audit;
    };
  };
}

function empiricalPower(
  design: ContrastDesign,
  worlds: number,
  delta: number,
  discordantRate: number,
  icc: number,
  alphaThreshold: number,
  reps: number,
  seed: number,
): { power: number; meanCiHalf: number } {
  const rng = seededRandom(seed);
  const gauss = makeGaussian(rng);
  const sigma = worldClusterSd(design, delta, discordantRate, icc);
  const df = worlds - 1;
  const tCritTwo = studentTQuantile(1 - alphaThreshold / 2, df);
  const tCrit95 = studentTQuantile(0.975, df);
  let hits = 0;
  let ciSum = 0;
  const vals = new Float64Array(worlds);
  for (let r = 0; r < reps; r++) {
    let sum = 0;
    for (let g = 0; g < worlds; g++) {
      const v = delta + sigma * gauss();
      vals[g] = v;
      sum += v;
    }
    const mean = sum / worlds;
    let sq = 0;
    for (let g = 0; g < worlds; g++) {
      const d = vals[g]! - mean;
      sq += d * d;
    }
    const se = Math.sqrt(sq / df) / Math.sqrt(worlds);
    ciSum += tCrit95 * se;
    if (se > 1e-12 && Math.abs(mean / se) >= tCritTwo && mean > 0) hits++;
  }
  return { power: hits / reps, meanCiHalf: ciSum / reps };
}

function findEmpiricalMdd80(
  design: ContrastDesign,
  worlds: number,
  discordantRate: number,
  icc: number,
  alphaThreshold: number,
  reps: number,
  seed: number,
): { mdd: number; ciHalf: number } {
  // Fast binary search on true delta in [0.01, 0.35] using fixed common random numbers for smoothness.
  let lo = 0.01;
  let hi = 0.35;
  let lastCi = 0;
  for (let iter = 0; iter < 14; iter++) {
    const mid = (lo + hi) / 2;
    const res = empiricalPower(design, worlds, mid, discordantRate, icc, alphaThreshold, reps, seed);
    lastCi = res.meanCiHalf;
    if (res.power >= 0.8) hi = mid;
    else lo = mid;
  }
  return { mdd: hi, ciHalf: lastCi };
}

/**
 * Simulates the within-world C4 tier-slope interaction across two model tiers on the same worlds:
 *   D_g^{int} = Delta_g(frontier) - Delta_g(lower_tier)
 * where within-world cross-tier correlation rho = crossTierCorr captures shared question difficulty.
 */
function empiricalTierInteractionPower(
  design: ContrastDesign,
  worlds: number,
  deltaInteraction: number,
  discordantRate: number,
  icc: number,
  crossTierCorr: number,
  alphaThreshold: number,
  reps: number,
  seed: number,
): { power: number; meanCiHalf: number } {
  const rng = seededRandom(seed);
  const gauss = makeGaussian(rng);
  const sigmaHigh = worldClusterSd(design, deltaInteraction / 2, discordantRate, icc);
  const sigmaLow = worldClusterSd(design, -deltaInteraction / 2, discordantRate, icc);
  const sqrtRho = Math.sqrt(Math.max(0, Math.min(0.99, crossTierCorr)));
  const sqrtOneMinusRho = Math.sqrt(1 - Math.max(0, Math.min(0.99, crossTierCorr)));
  const df = worlds - 1;
  const tCritTwo = studentTQuantile(1 - alphaThreshold / 2, df);
  const tCrit95 = studentTQuantile(0.975, df);
  let hits = 0;
  let ciSum = 0;
  const vals = new Float64Array(worlds);
  for (let r = 0; r < reps; r++) {
    let sum = 0;
    for (let g = 0; g < worlds; g++) {
      const shared = gauss();
      const zHigh = sqrtRho * shared + sqrtOneMinusRho * gauss();
      const zLow = sqrtRho * shared + sqrtOneMinusRho * gauss();
      const dHigh = deltaInteraction / 2 + sigmaHigh * zHigh;
      const dLow = -deltaInteraction / 2 + sigmaLow * zLow;
      const v = dHigh - dLow;
      vals[g] = v;
      sum += v;
    }
    const mean = sum / worlds;
    let sq = 0;
    for (let g = 0; g < worlds; g++) {
      const d = vals[g]! - mean;
      sq += d * d;
    }
    const se = Math.sqrt(sq / df) / Math.sqrt(worlds);
    ciSum += tCrit95 * se;
    if (se > 1e-12 && Math.abs(mean / se) >= tCritTwo && mean > 0) hits++;
  }
  return { power: hits / reps, meanCiHalf: ciSum / reps };
}

function findEmpiricalTierInteractionMdd80(
  design: ContrastDesign,
  worlds: number,
  discordantRate: number,
  icc: number,
  crossTierCorr: number,
  alphaThreshold: number,
  reps: number,
  seed: number,
): { mdd: number; ciHalf: number } {
  let lo = 0.01;
  let hi = 0.55;
  let lastCi = 0;
  for (let iter = 0; iter < 15; iter++) {
    const mid = (lo + hi) / 2;
    const res = empiricalTierInteractionPower(design, worlds, mid, discordantRate, icc, crossTierCorr, alphaThreshold, reps, seed);
    lastCi = res.meanCiHalf;
    if (res.power >= 0.8) hi = mid;
    else lo = mid;
  }
  return { mdd: hi, ciHalf: lastCi };
}

/**
 * Simulates the two-sample 6+6 writer-split interaction (6 L1-self worlds vs 6 L1-distilled worlds,
 * df = 10 pooled / Welch) where each world carries the within-world cross-tier slope D_g^{int}.
 */
function empiricalSplit66DiffPower(
  design: ContrastDesign,
  deltaDiff: number,
  discordantRate: number,
  icc: number,
  crossTierCorr: number,
  alphaThreshold: number,
  reps: number,
  seed: number,
): { power: number; twoSidedRate: number } {
  const rng = seededRandom(seed);
  const gauss = makeGaussian(rng);
  const nHalf = 6;
  const sigmaTier = worldClusterSd(design, 0, discordantRate, icc);
  const sqrtRho = Math.sqrt(Math.max(0, Math.min(0.99, crossTierCorr)));
  const sqrtOneMinusRho = Math.sqrt(1 - Math.max(0, Math.min(0.99, crossTierCorr)));
  const tCrit = studentTQuantile(1 - alphaThreshold / 2, 2 * nHalf - 2);
  let posHits = 0;
  let twoSidedHits = 0;
  const a = new Float64Array(nHalf);
  const b = new Float64Array(nHalf);
  for (let r = 0; r < reps; r++) {
    let sumA = 0;
    let sumB = 0;
    for (let g = 0; g < nHalf; g++) {
      const shA = gauss();
      const dA = sigmaTier * ((sqrtRho * shA + sqrtOneMinusRho * gauss()) - (sqrtRho * shA + sqrtOneMinusRho * gauss()));
      a[g] = dA;
      sumA += dA;
      const shB = gauss();
      const dB = deltaDiff + sigmaTier * ((sqrtRho * shB + sqrtOneMinusRho * gauss()) - (sqrtRho * shB + sqrtOneMinusRho * gauss()));
      b[g] = dB;
      sumB += dB;
    }
    const meanA = sumA / nHalf;
    const meanB = sumB / nHalf;
    let ssA = 0;
    let ssB = 0;
    for (let g = 0; g < nHalf; g++) {
      ssA += (a[g]! - meanA) ** 2;
      ssB += (b[g]! - meanB) ** 2;
    }
    const sp2 = (ssA + ssB) / (2 * nHalf - 2);
    const se = Math.sqrt(sp2 * (2 / nHalf));
    const diff = meanB - meanA;
    if (se > 1e-12 && Math.abs(diff / se) >= tCrit) {
      twoSidedHits++;
      if (diff > 0) posHits++;
    }
  }
  return { power: posHits / reps, twoSidedRate: twoSidedHits / reps };
}

function findSplit66DiffMdd80(
  design: ContrastDesign,
  discordantRate: number,
  icc: number,
  crossTierCorr: number,
  reps: number,
  seed: number,
): number {
  let lo = 0.02;
  let hi = 0.70;
  for (let iter = 0; iter < 15; iter++) {
    const mid = (lo + hi) / 2;
    const res = empiricalSplit66DiffPower(design, mid, discordantRate, icc, crossTierCorr, 0.05, reps, seed);
    if (res.power >= 0.8) hi = mid;
    else lo = mid;
  }
  return hi;
}

function simulateRegimes(
  worlds: number,
  discordantRate: number,
  icc: number,
  reps: number,
  seed: number,
  niMarginOverride?: number,
  c5aDesignDeltaOverride?: number,
): RegimeAudit {
  const primaries = BLM_CONTRAST_DESIGNS.filter(c => c.family === 'primary');
  const df = worlds - 1;
  const halfG = Math.floor(worlds / 2);
  const dfHalf = halfG - 1;
  const betweenCorr = 0.25; // Realistic shared-world correlation across the 5 primary contrasts.
  const sqrtBetween = Math.sqrt(betweenCorr);
  const sqrtIndep = Math.sqrt(1 - betweenCorr);

  // 1. Global null (all 5 deltas = 0) + nonbinding half-G futility look aligned with preregistered C5a conditional power < 10%.
  const rngNull = seededRandom(seed + 101);
  const gNull = makeGaussian(rngNull);
  const sigmasNull = primaries.map(d => worldClusterSd(d, 0, discordantRate, icc));
  let nullFwerHits = 0;
  let futilityStops = 0;

  // Use C2b (6 Q/w, hardest primary contrast) for margin-boundary NI audit.
  const c2bDesign = primaries.find(c => c.id === 'C2b')!;
  const c5aIdx = primaries.findIndex(c => c.id === 'C5a');
  const c5aDesign = primaries[c5aIdx]!;
  const c5aDesignDelta = c5aDesignDeltaOverride
    ?? findEmpiricalMdd80(c5aDesign, worlds, discordantRate, icc, 0.05, Math.min(2000, reps), seed + 666).mdd;
  const c5aDriftTheta = Math.sqrt(worlds) * c5aDesignDelta / worldClusterSd(c5aDesign, c5aDesignDelta, discordantRate, icc);
  const niMargin = niMarginOverride ?? Number((findEmpiricalMdd80(c2bDesign, worlds, discordantRate, icc, 0.10, Math.min(2000, reps), seed + 777).mdd).toFixed(4));
  let nullNiPass = 0;

  for (let r = 0; r < reps; r++) {
    const mat: number[][] = primaries.map(() => new Array<number>(worlds));
    for (let w = 0; w < worlds; w++) {
      const common = gNull();
      for (let k = 0; k < primaries.length; k++) {
        const z = sqrtBetween * common + sqrtIndep * gNull();
        mat[k]![w] = sigmasNull[k]! * z;
      }
    }
    // Nonbinding futility check at half-G (zero efficacy alpha spent): preregistered C5a conditional power < 10%.
    const halfC5a = summarizeClusters(mat[c5aIdx]!.slice(0, halfG));
    if (conditionalPowerHalfLook(halfC5a.zEff, halfG / worlds, c5aDriftTheta, 1.98) < 0.10) futilityStops++;

    const stats = mat.map(v => summarizeClusters(v));
    const holm = holmAdjusted(stats.map(s => s.pTwo));
    if (holm.some(p => p <= 0.05)) nullFwerHits++;

    // Gate-kept NI check on C2b when superiority fails (delta = 0 -> should clear NI >= 80%).
    const c2bStat = stats[2]!;
    if (holm[2]! > 0.05) {
      const pNi = gateKeptNonInferiorityP(c2bStat.mean, c2bStat.se, df, niMargin);
      if (pNi <= 0.05) nullNiPass++;
    }
  }

  // 2. Partial null: C1=+12pp, C2a=+10pp, C2b=0pp, C3=+15pp, C5a=0pp.
  const partialDeltas = [0.12, 0.10, 0.0, 0.15, 0.0];
  const rngPartial = seededRandom(seed + 202);
  const gPartial = makeGaussian(rngPartial);
  const sigmasPartial = primaries.map((d, i) => worldClusterSd(d, partialDeltas[i]!, discordantRate, icc));
  const trueHits = [0, 0, 0, 0, 0];
  let partialNullFp = 0;
  for (let r = 0; r < reps; r++) {
    const mat: number[][] = primaries.map(() => new Array<number>(worlds));
    for (let w = 0; w < worlds; w++) {
      const common = gPartial();
      for (let k = 0; k < primaries.length; k++) {
        const z = sqrtBetween * common + sqrtIndep * gPartial();
        mat[k]![w] = partialDeltas[k]! + sigmasPartial[k]! * z;
      }
    }
    const stats = mat.map(v => summarizeClusters(v));
    const holm = holmAdjusted(stats.map(s => s.pTwo));
    for (let k = 0; k < primaries.length; k++) {
      if (holm[k]! <= 0.05) trueHits[k]!++;
    }
    if (holm[2]! <= 0.05 || holm[4]! <= 0.05) partialNullFp++;
  }

  // 3. Margin-boundary world: true delta = -niMargin on C2b -> gate-kept NI Type-I error must stay <= 0.05.
  const rngBound = seededRandom(seed + 303);
  const gBound = makeGaussian(rngBound);
  const sigmaBound = worldClusterSd(c2bDesign, -niMargin, discordantRate, icc);
  let boundType1 = 0;
  const buf = new Array<number>(worlds);
  for (let r = 0; r < reps; r++) {
    for (let w = 0; w < worlds; w++) buf[w] = -niMargin + sigmaBound * gBound();
    const st = summarizeClusters(buf);
    const pNi = gateKeptNonInferiorityP(st.mean, st.se, df, niMargin);
    if (pNi <= 0.05) boundType1++;
  }

  void dfHalf;
  return {
    reps,
    worlds,
    df,
    futility_rule: 'c5a_conditional_power_lt_10pct',
    global_null_fwer_holm05: Number((nullFwerHits / reps).toFixed(4)),
    global_null_futility_stop_rate_half_g: Number((futilityStops / reps).toFixed(4)),
    partial_null_fwer_on_null_contrasts: Number((partialNullFp / reps).toFixed(4)),
    partial_null_power_on_true_contrasts: {
      C1_12pp: Number((trueHits[0]! / reps).toFixed(4)),
      C2a_10pp: Number((trueHits[1]! / reps).toFixed(4)),
      C3_15pp: Number((trueHits[3]! / reps).toFixed(4)),
    },
    margin_boundary_ni_type1_error: Number((boundType1 / reps).toFixed(4)),
    margin_boundary_ni_margin_pp: Number((niMargin * 100).toFixed(2)),
    null_ni_power_at_delta_zero: Number((nullNiPass / reps).toFixed(4)),
  };
}

/** Runs the complete Plan v5 empirical power simulation across G = 24, G = 36, and C4 (G = 12). */
export function runPowerSimulation(opts: {
  reps?: number;
  seed?: number;
  discordantRate?: number;
  iccLevels?: number[];
  primaryIcc?: number;
  c4CrossTierCorr?: number;
} = {}): PowerSimReport {
  const reps = opts.reps ?? 10_000;
  const seed = opts.seed ?? 20261202;
  const discordantRate = opts.discordantRate ?? 0.35;
  const iccLevels = opts.iccLevels ?? [0.02, 0.05, 0.10];
  const primaryIcc = opts.primaryIcc ?? 0.05;
  const c4CrossTierCorr = Math.max(0, Math.min(0.95, opts.c4CrossTierCorr ?? 0.35));
  const searchReps = Math.min(reps, 2_500);

  const rows: PowerRow[] = [];
  let runIdx = 0;
  const primaries = BLM_CONTRAST_DESIGNS.filter(c => c.family === 'primary');

  for (const icc of iccLevels) {
    for (const worlds of [24, 36] as const) {
      for (const design of primaries) {
        runIdx++;
        const unadj = findEmpiricalMdd80(design, worlds, discordantRate, icc, 0.05, searchReps, seed + runIdx * 31);
        const holmWorst = findEmpiricalMdd80(design, worlds, discordantRate, icc, 0.01, searchReps, seed + runIdx * 37);
        // One-sided alpha=0.05 non-inferiority power 80% equals two-sided alpha=0.10 MDD.
        const niRec = findEmpiricalMdd80(design, worlds, discordantRate, icc, 0.10, searchReps, seed + runIdx * 43);
        rows.push({
          contrast: design.id,
          worlds,
          df: worlds - 1,
          questions_per_world: design.total_q_per_world,
          total_questions: worlds * design.total_q_per_world,
          icc,
          discordant_rate: discordantRate,
          ci95_half_width_pp: Number((unadj.ciHalf * 100).toFixed(2)),
          mdd80_unadjusted_pp: Number((unadj.mdd * 100).toFixed(2)),
          mdd80_holm_worst_pp: Number((holmWorst.mdd * 100).toFixed(2)),
          recommended_delta_ni_pp: Number((niRec.mdd * 100).toFixed(2)),
        });
      }
    }
    // Secondary C4 tier-slope interaction across model tiers at G = 12 (df = 11, cross-tier correlation c4CrossTierCorr, split 6 + 6).
    const c4 = BLM_CONTRAST_DESIGNS.find(c => c.id === 'C4')!;
    runIdx++;
    const c4Unadj = findEmpiricalTierInteractionMdd80(c4, 12, discordantRate, icc, c4CrossTierCorr, 0.05, searchReps, seed + runIdx * 53);
    const c4Ni = findEmpiricalTierInteractionMdd80(c4, 12, discordantRate, icc, c4CrossTierCorr, 0.10, searchReps, seed + runIdx * 59);
    rows.push({
      contrast: 'C4',
      worlds: 12,
      df: 11,
      questions_per_world: c4.total_q_per_world,
      total_questions: 12 * c4.total_q_per_world,
      icc,
      discordant_rate: discordantRate,
      ci95_half_width_pp: Number((c4Unadj.ciHalf * 100).toFixed(2)),
      mdd80_unadjusted_pp: Number((c4Unadj.mdd * 100).toFixed(2)),
      mdd80_holm_worst_pp: Number((c4Unadj.mdd * 100).toFixed(2)),
      recommended_delta_ni_pp: Number((c4Ni.mdd * 100).toFixed(2)),
    });
  }

  const c2bG24Row = rows.find(r => r.contrast === 'C2b' && r.worlds === 24 && r.icc === primaryIcc)!;
  const c2bG36Row = rows.find(r => r.contrast === 'C2b' && r.worlds === 36 && r.icc === primaryIcc)!;
  const c5aG24Row = rows.find(r => r.contrast === 'C5a' && r.worlds === 24 && r.icc === primaryIcc)!;
  const c5aG36Row = rows.find(r => r.contrast === 'C5a' && r.worlds === 36 && r.icc === primaryIcc)!;
  const g24 = simulateRegimes(24, discordantRate, primaryIcc, reps, seed + 10_000, c2bG24Row.recommended_delta_ni_pp / 100, c5aG24Row.mdd80_unadjusted_pp / 100);
  const g36 = simulateRegimes(36, discordantRate, primaryIcc, reps, seed + 20_000, c2bG36Row.recommended_delta_ni_pp / 100, c5aG36Row.mdd80_unadjusted_pp / 100);

  // C4 tier-slope interaction null, conditional-power futility, and 6+6 split (L1-self vs L1-distilled) audit at G = 12.
  const c4Design = BLM_CONTRAST_DESIGNS.find(c => c.id === 'C4')!;
  const c4RowPrimary = rows.find(r => r.contrast === 'C4' && r.icc === primaryIcc)!;
  const rngC4 = seededRandom(seed + 30_000);
  const gC4 = makeGaussian(rngC4);
  const sigmaTierC4 = worldClusterSd(c4Design, 0, discordantRate, primaryIcc);
  const sqrtRhoC4 = Math.sqrt(c4CrossTierCorr);
  const sqrtIndepC4 = Math.sqrt(1 - c4CrossTierCorr);
  const sigmaIntC4 = Math.sqrt(2 * (1 - c4CrossTierCorr)) * sigmaTierC4;
  const c4DesignDelta = c4RowPrimary.mdd80_unadjusted_pp / 100;
  const c4DriftTheta = Math.sqrt(12) * c4DesignDelta / Math.max(1e-9, sigmaIntC4);
  let c4Type1 = 0;
  let c4Fut = 0;
  const c4Buf = new Array<number>(12);
  for (let r = 0; r < reps; r++) {
    for (let w = 0; w < 12; w++) {
      const sh = gC4();
      const dHigh = sigmaTierC4 * (sqrtRhoC4 * sh + sqrtIndepC4 * gC4());
      const dLow = sigmaTierC4 * (sqrtRhoC4 * sh + sqrtIndepC4 * gC4());
      c4Buf[w] = dHigh - dLow;
    }
    const halfC4 = summarizeClusters(c4Buf.slice(0, 6));
    if (conditionalPowerHalfLook(halfC4.zEff, 0.5, c4DriftTheta, 1.98) < 0.10) c4Fut++;
    if (summarizeClusters(c4Buf).pTwo <= 0.05) c4Type1++;
  }
  const c4Half6 = findEmpiricalTierInteractionMdd80(c4Design, 6, discordantRate, primaryIcc, c4CrossTierCorr, 0.05, searchReps, seed + 31_000);
  const c4SplitNull = empiricalSplit66DiffPower(c4Design, 0, discordantRate, primaryIcc, c4CrossTierCorr, 0.05, reps, seed + 32_000);
  const c4SplitMdd = findSplit66DiffMdd80(c4Design, discordantRate, primaryIcc, c4CrossTierCorr, searchReps, seed + 33_000);

  return {
    schema_version: 'blm-power-sim/v5',
    reps,
    seed,
    alpha: 0.05,
    discordant_rate: discordantRate,
    icc_levels: iccLevels,
    primary_icc: primaryIcc,
    c4_cross_tier_corr: c4CrossTierCorr,
    rows,
    regimes: {
      g24,
      g36,
      c4_g12: {
        worlds: 12,
        df: 11,
        cross_tier_corr: c4CrossTierCorr,
        futility_rule: 'c4_conditional_power_lt_10pct',
        null_type1_error: Number((c4Type1 / reps).toFixed(4)),
        futility_stop_rate_half_g: Number((c4Fut / reps).toFixed(4)),
        ci95_half_width_pp: c4RowPrimary.ci95_half_width_pp,
        mdd80_unadjusted_pp: c4RowPrimary.mdd80_unadjusted_pp,
        split_6_6: {
          worlds_per_half: 6,
          half_df: 5,
          two_sample_df: 10,
          cross_tier_corr: c4CrossTierCorr,
          half_ci95_half_width_pp: Number((c4Half6.ciHalf * 100).toFixed(2)),
          half_mdd80_pp: Number((c4Half6.mdd * 100).toFixed(2)),
          split_diff_null_type1_error: Number(c4SplitNull.twoSidedRate.toFixed(4)),
          split_diff_mdd80_pp: Number((c4SplitMdd * 100).toFixed(2)),
        },
      },
    },
  };
}

export function formatPowerTableMarkdown(report: PowerSimReport): string {
  const lines: string[] = [
    `# Bitter-Lesson Memory Empirical Power Table (${report.reps.toLocaleString('en-US')} reps, seed ${report.seed})`,
    '',
    `Assumptions: discordant rate = ${(report.discordant_rate * 100).toFixed(0)}%, Holm-Bonferroni FWER alpha = ${report.alpha}, exact clustered-t df = G - 1, nonbinding half-G futility look (C5a conditional power < 10%, zero interim efficacy alpha spend), C4 cross-tier correlation rho_tier = ${report.c4_cross_tier_corr.toFixed(2)} (6+6 split).`,
    '',
    '| Contrast | G (df) | Q/world (Total) | ICC | 95% CI Half-Width (pp) | 80% MDD @ alpha=0.05 (pp) | 80% MDD @ Holm worst (pp) | Gate-Kept Delta_NI (pp) |',
    '|---|---:|---:|---:|---:|---:|---:|---:|',
  ];
  for (const r of report.rows) {
    lines.push(
      `| ${r.contrast} | ${r.worlds} (${r.df}) | ${r.questions_per_world} (${r.total_questions}) | ${r.icc.toFixed(2)} | +/-${r.ci95_half_width_pp.toFixed(2)} | ${r.mdd80_unadjusted_pp.toFixed(2)} | ${r.mdd80_holm_worst_pp.toFixed(2)} | ${r.recommended_delta_ni_pp.toFixed(2)} |`,
    );
  }
  lines.push(
    '',
    `## Regime Verification (ICC = ${report.primary_icc.toFixed(2)}, ${report.reps.toLocaleString('en-US')} reps)`,
    `- **G = 24 (df = 23):** global-null Holm FWER = ${report.regimes.g24.global_null_fwer_holm05.toFixed(4)}, half-G C5a CP<10% futility stop rate = ${report.regimes.g24.global_null_futility_stop_rate_half_g.toFixed(4)}, partial-null FP = ${report.regimes.g24.partial_null_fwer_on_null_contrasts.toFixed(4)}, margin-boundary NI Type-I error (@ ${report.regimes.g24.margin_boundary_ni_margin_pp} pp) = ${report.regimes.g24.margin_boundary_ni_type1_error.toFixed(4)}, null NI power = ${report.regimes.g24.null_ni_power_at_delta_zero.toFixed(4)}`,
    `- **G = 36 (df = 35):** global-null Holm FWER = ${report.regimes.g36.global_null_fwer_holm05.toFixed(4)}, half-G C5a CP<10% futility stop rate = ${report.regimes.g36.global_null_futility_stop_rate_half_g.toFixed(4)}, partial-null FP = ${report.regimes.g36.partial_null_fwer_on_null_contrasts.toFixed(4)}, margin-boundary NI Type-I error (@ ${report.regimes.g36.margin_boundary_ni_margin_pp} pp) = ${report.regimes.g36.margin_boundary_ni_type1_error.toFixed(4)}, null NI power = ${report.regimes.g36.null_ni_power_at_delta_zero.toFixed(4)}`,
    `- **C4 tier-slope interaction at G = 12 (df = 11, rho_tier = ${report.regimes.c4_g12.cross_tier_corr.toFixed(2)}):** null Type-I error = ${report.regimes.c4_g12.null_type1_error.toFixed(4)}, half-G CP<10% futility stop rate = ${report.regimes.c4_g12.futility_stop_rate_half_g.toFixed(4)}, 95% CI half-width = +/-${report.regimes.c4_g12.ci95_half_width_pp.toFixed(2)} pp, 80% MDD = ${report.regimes.c4_g12.mdd80_unadjusted_pp.toFixed(2)} pp; 6+6 split (df = 5/10): per-half 95% CI = +/-${report.regimes.c4_g12.split_6_6.half_ci95_half_width_pp.toFixed(2)} pp, per-half 80% MDD = ${report.regimes.c4_g12.split_6_6.half_mdd80_pp.toFixed(2)} pp, split-diff null Type-I = ${report.regimes.c4_g12.split_6_6.split_diff_null_type1_error.toFixed(4)}, split-diff 80% MDD = ${report.regimes.c4_g12.split_6_6.split_diff_mdd80_pp.toFixed(2)} pp`,
  );
  return lines.join('\n');
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const flag = (name: string) => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const reps = Number(flag('--reps') ?? 10_000);
  const seed = Number(flag('--seed') ?? 20261202);
  const report = runPowerSimulation({ reps, seed });
  if (argv.includes('--json')) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(formatPowerTableMarkdown(report));
  }
}
