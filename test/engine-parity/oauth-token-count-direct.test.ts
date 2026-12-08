/** Contract: token expiry counts return a number, including empty and inverted windows. */
import { expect } from 'bun:test';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
const { parityTest } = parityArms(testBackends());
parityTest('token counts return zero for a fresh store in bounded and open expiry windows', {methods:['countOauthAccessTokens']}, async engine => {
  expect(await engine.countOauthAccessTokens(0,null)).toBe(0);
  expect(await engine.countOauthAccessTokens(0,2000000000)).toBe(0);
  return 0;
});
parityTest('token counts do not invent rows in inverted or empty expiry windows', {methods:['countOauthAccessTokens']}, async engine => {
  expect(await engine.countOauthAccessTokens(2000000000,0)).toBe(0);
  expect(await engine.countOauthAccessTokens(2000000000,2000000000)).toBe(0);
  return 0;
});
