import type { Scenario } from '../types.ts';
import { d1 } from './d1-forgotten.ts';
import { d2 } from './d2-corrected.ts';
import { i1 } from './i1-moved-page.ts';
import { i2 } from './i2-names.ts';
import { i3 } from './i3-rebuilt.ts';
import { i4 } from './i4-one-name.ts';
import { w1 } from './w1-read-and-save.ts';
import { w2 } from './w2-small-change.ts';
import { w4 } from './w4-two-writers.ts';

export const SCENARIOS: readonly Scenario[] = [w1, w2, w4, i1, i2, i3, i4, d1, d2];
