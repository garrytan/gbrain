/**
 * Synthetic Telegram bot tokens for the #13182 secret-scan rule
 * (`<bot id>:A` + 34 base64url characters), assembled at runtime from parts
 * so no committed line carries a token-shaped literal (gitleaks, CEO-10).
 * None was ever issued by Telegram.
 */
import { randomBytes } from 'node:crypto';

export const TELEGRAM_RULE = 'telegram_bot_token';
export const SYNTHETIC_BOT_ID = '1234567890';

/** `n` random base64url characters. */
export const base64url = (n: number): string => randomBytes(n).toString('base64url').slice(0, n);

/** A token body: `AA`, 30 random base64url characters and a fixed tail no word ends with (the rule skips bodies made of words), 35 in all. */
export const telegramBody = (): string => ['A', 'A', base64url(30), 'q7Z'].join('');

export const telegramToken = (id = SYNTHETIC_BOT_ID, body = telegramBody()): string => [id, body].join(':');

/** A readable, visibly fake token for page fixtures: always the same value. */
export const FAKE_TELEGRAM_TOKEN = telegramToken('9876543210', ['AAF', 'SYNTHETIC', 'fake', 'Token', '0nly', 'NotReal', '123'].join('').padEnd(35, 'x').slice(0, 35));
