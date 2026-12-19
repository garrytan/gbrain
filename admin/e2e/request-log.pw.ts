import { test, expect } from './fixtures';

interface MockLogRow {
  id: number;
  token_name: string;
  agent_name: string;
  operation: string;
  latency_ms: number;
  status: string;
  params: Record<string, unknown> | null;
  error_message: string | null;
  created_at: string;
}

function logRow(partial: Partial<MockLogRow> & Pick<MockLogRow, 'id' | 'token_name' | 'agent_name' | 'operation'>): MockLogRow {
  return {
    latency_ms: 15,
    status: 'success',
    params: null,
    error_message: null,
    created_at: new Date().toISOString(),
    ...partial,
  };
}

test.describe('RequestLog error handling and stale-filter race prevention (MOCK)', () => {
  test('failed load displays an actionable error and retry distinct from an empty log, and retry recovers', async ({ page, brain }) => {
    await page.goto(await brain.loginLink());

    let attempt = 0;
    await page.route('**/admin/api/requests**', async route => {
      attempt++;
      if (attempt === 1) {
        await route.fulfill({
          status: 500,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'database timeout' }),
        });
        return;
      }
      if (attempt === 2) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ rows: [], total: 0, page: 1, pages: 1 }),
        });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          rows: [logRow({ id: 101, token_name: 'agent-a', agent_name: 'Agent A', operation: 'query' })],
          total: 1,
          page: 1,
          pages: 1,
        }),
      });
    });

    await page.goto(`${brain.url}/admin/#log`);

    // Must show actionable error + Retry and MUST NOT masquerade as an empty log.
    const alert = page.locator('main [role="alert"]');
    await expect(alert).toBeVisible();
    await expect(alert).toContainText('database timeout');
    await expect(page.getByText('No requests yet.')).toHaveCount(0);

    const retryButton = page.getByRole('button', { name: 'Retry', exact: true });
    await expect(retryButton).toBeVisible();

    // Retry succeeds with genuinely empty log -> error clears and empty state renders.
    await retryButton.click();
    await expect(alert).toHaveCount(0);
    await expect(page.getByText('No requests yet.')).toBeVisible();
    expect(attempt).toBe(2);
  });

  test('failed filter change does not leave stale rows from the previous filter on screen', async ({ page, brain }) => {
    await page.goto(await brain.loginLink());

    await page.route('**/admin/api/requests**', async route => {
      const url = new URL(route.request().url());
      const agent = url.searchParams.get('agent');
      if (!agent) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            rows: [
              logRow({ id: 1, token_name: 'alpha', agent_name: 'Alpha', operation: 'alpha_initial_op' }),
              logRow({ id: 2, token_name: 'beta', agent_name: 'Beta', operation: 'beta_initial_op' }),
            ],
            total: 2,
            page: 1,
            pages: 1,
          }),
        });
        return;
      }
      await route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'filter query failed' }),
      });
    });

    await page.goto(`${brain.url}/admin/#log`);
    await expect(page.getByText('alpha_initial_op')).toBeVisible();

    await page.locator('main select').selectOption('beta');

    const alert = page.locator('main [role="alert"]');
    await expect(alert).toBeVisible();
    await expect(alert).toContainText('filter query failed');
    await expect(page.getByRole('button', { name: 'Retry', exact: true })).toBeVisible();
    await expect(page.getByText('alpha_initial_op')).toHaveCount(0);
    await expect(page.getByText('No requests yet.')).toHaveCount(0);
  });

  test('an older slow response never overwrites a newer filter selection', async ({ page, brain }) => {
    await page.goto(await brain.loginLink());

    let releaseSlowAlpha: (() => void) | undefined;
    const alphaInFlight = new Promise<void>(resolve => {
      page.route('**/admin/api/requests**', async route => {
        const url = new URL(route.request().url());
        const agent = url.searchParams.get('agent');
        if (!agent) {
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              rows: [
                logRow({ id: 1, token_name: 'alpha', agent_name: 'Alpha', operation: 'initial_alpha' }),
                logRow({ id: 2, token_name: 'beta', agent_name: 'Beta', operation: 'initial_beta' }),
              ],
              total: 2,
              page: 1,
              pages: 1,
            }),
          });
          return;
        }
        if (agent === 'alpha') {
          resolve();
          await new Promise<void>(r => { releaseSlowAlpha = r; });
          try {
            await route.fulfill({
              status: 200,
              contentType: 'application/json',
              body: JSON.stringify({
                rows: [logRow({ id: 10, token_name: 'alpha', agent_name: 'Alpha', operation: 'stale_alpha_op', latency_ms: 99 })],
                total: 1,
                page: 1,
                pages: 1,
              }),
            });
          } catch {
            // Request may already be aborted by AbortController on newer filter selection.
          }
          return;
        }
        if (agent === 'beta') {
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              rows: [logRow({ id: 20, token_name: 'beta', agent_name: 'Beta', operation: 'fresh_beta_op', latency_ms: 12 })],
              total: 1,
              page: 1,
              pages: 1,
            }),
          });
          return;
        }
        await route.continue();
      });
    });

    await page.goto(`${brain.url}/admin/#log`);
    await expect(page.getByText('initial_alpha')).toBeVisible();

    const filterSelect = page.locator('main select');
    await filterSelect.selectOption('alpha');
    await alphaInFlight;

    // Immediately switch to beta before alpha resolves.
    await filterSelect.selectOption('beta');
    await expect(page.getByText('fresh_beta_op')).toBeVisible();
    await expect(filterSelect).toHaveValue('beta');

    // Release slow alpha response and ensure it does not overwrite beta.
    releaseSlowAlpha?.();
    await page.waitForTimeout(200);

    await expect(page.getByText('fresh_beta_op')).toBeVisible();
    await expect(page.getByText('stale_alpha_op')).toHaveCount(0);
    await expect(filterSelect).toHaveValue('beta');
    // Known agents remain available in the dropdown so switching back works.
    await expect(filterSelect.locator('option[value="alpha"]')).toHaveCount(1);
    await expect(page.locator('main [role="alert"]')).toHaveCount(0);
  });
});

test.describe('Dashboard stats/health error visibility (MOCK)', () => {
  test('shows actionable error and retry when stats or health fail and clears after retry', async ({ page, brain }) => {
    let statsCalls = 0;
    await page.route('**/admin/api/stats', async route => {
      statsCalls++;
      if (statsCalls === 1) {
        await route.fulfill({
          status: 500,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'stats query unavailable' }),
        });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ connected_agents: 3, requests_today: 42, active_tokens: 5 }),
      });
    });
    await page.route('**/admin/api/health-indicators', async route => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ expiring_soon: 1, error_rate: '2.5%' }),
      });
    });

    await page.goto(await brain.loginLink());

    const alert = page.locator('main [role="alert"]');
    await expect(alert).toBeVisible();
    await expect(alert).toContainText('stats query unavailable');

    await page.getByRole('button', { name: 'Retry', exact: true }).click();
    await expect(alert).toHaveCount(0);
    await expect(page.locator('.metric-value').nth(1)).toHaveText('42');
  });
});
