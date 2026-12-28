/**
 * GST-4711: giant-hub trigger-hoisting false-positive suppression and recall preservation.
 *
 * 1. Protects: per-phrase trigger/routing matching, folded child references/*.md
 *    isolation, hub multiple-testing & query-focus dampening, expansion-group
 *    deduplication, and parseReferenceDoc trigger-section termination across
 *    giant hubbed catalogs (200-256 hoisted triggers per hub) and plain catalogs.
 * 2. Fails when: a giant hub's hoisted triggers collapse back into an additive
 *    bag-of-words soup that fires on casual direct or group-chat turns, when
 *    references/*.md body prose leaks into refTriggers, or when hub-child or
 *    plain-catalog recall regresses.
 * 3. Privacy: strictly generic synthetic hub, skill, and query names only.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildSkillIndex, catalogStatus, openCatalog, resolveSkills, ResolverError } from '../src/core/skills/resolver/index.ts';
import { parseReferenceDoc } from '../src/core/skills/resolver/frontmatter.ts';
import { encodeIndex, IndexReader, RANKER_VERSION, splitRoutingPhrases } from '../src/core/skills/resolver/index-format.ts';
import { catalogFile } from '../src/core/skills/resolver/paths.ts';
import { readDeclaredJobs } from '../src/core/skills/resolver/declared-jobs.ts';

const scratch: string[] = [];
afterAll(() => { for (const d of scratch) rmSync(d, { recursive: true, force: true }); });
function tmp(prefix = 'skres-hubfp-'): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  scratch.push(d);
  return d;
}

interface ChildSpec { slug: string; title: string; desc: string; body: string; triggers: string[] }
interface HubSpec { id: string; desc: string; children: ChildSpec[] }

const HUB_SPECS: HubSpec[] = [
  {
    id: 'hub-comms',
    desc: 'Consolidated communications hub for email triage, team messaging, outreach drafts, and meeting follow-ups',
    children: [
      { slug: 'email-triage', title: 'Email Triage', desc: 'Sort unread inbox messages, label urgent threads, and draft replies', body: 'Fetch unread inbox items, rank by sender priority, and prepare reply drafts.', triggers: ['check email', 'unread inbox', 'triage my email', 'draft email reply', 'email', 'inbox', 'unread mail', 'sort inbox messages', 'clear email backlog', 'priority inbox check'] },
      { slug: 'cold-outreach', title: 'Cold Outreach', desc: 'Draft personalized cold outreach emails and sequence follow-ups', body: 'Research prospect context and compose concise cold outreach emails.', triggers: ['draft cold outreach email', 'write cold email', 'sales outreach sequence', 'follow up', 'follow up email', 'prospect outreach note', 'intro email draft', 'warm intro request'] },
      { slug: 'team-updates', title: 'Team Updates', desc: 'Compile weekly team status updates and standup summaries', body: 'Gather completed work, blockers, and next priorities into a team update.', triggers: ['weekly team update', 'status update', 'write status report', 'standup summary', 'team check in', 'check in', 'daily standup notes', 'share team progress', 'send team message', 'post channel update'] },
      { slug: 'meeting-recap', title: 'Meeting Recap', desc: 'Summarize meeting transcripts into decisions and action items', body: 'Parse transcript speakers, extract decisions, and list owners with deadlines.', triggers: ['summarize meeting transcript', 'meeting notes', 'meeting recap', 'extract action items', 'call summary', 'prep for client call', 'client call brief', 'notes', 'post meeting summary'] },
      { slug: 'social-thread', title: 'Social Thread', desc: 'Write structured multi-post social threads and engagement replies', body: 'Break long-form essays into punchy hooks and numbered thread posts.', triggers: ['write twitter thread', 'draft tweet', 'social thread', 'thread', 'post social update', 'reply to thread', 'schedule social post', 'announcement tweet', 'launch thread copy'] },
      { slug: 'investor-letter', title: 'Investor Update', desc: 'Draft quarterly investor updates with metrics, highlights, and asks', body: 'Compile revenue metrics, product milestones, cash runway, and specific asks.', triggers: ['generate weekly investor update', 'quarterly investor letter', 'board update email', 'shareholder memo draft', 'fundraising progress update'] },
      { slug: 'thank-you-note', title: 'Follow-Up Appreciation', desc: 'Compose tailored thank-you notes after interviews or dinners', body: 'Reference specific discussion points and keep tone warm and brief.', triggers: ['write thank you note', 'post interview email', 'dinner follow up note', 'appreciation message draft'] },
      { slug: 'voice-memo', title: 'Voice Memo Cleanup', desc: 'Transcribe and clean up spoken voice notes into structured prose', body: 'Convert voice recordings into crisp bullet points and clean paragraphs.', triggers: ['transcribe voice memo', 'clean up voice note', 'dictation to notes', 'audio note summary', 'voice recording transcript'] },
      { slug: 'calendar-invite', title: 'Invite Copy', desc: 'Write clear calendar invite agendas with pre-read links', body: 'Format objective, timed agenda items, and required attendees.', triggers: ['write meeting agenda', 'calendar invite description', 'prep call agenda', 'workshop invite outline'] },
      { slug: 'reference-check', title: 'Reference Check Guide', desc: 'Prepare tailored backchannel reference check questions for hires', body: 'Generate role-specific probing questions and synthesize feedback.', triggers: ['reference check questions', 'backchannel call script', 'summarize candidate reference', 'hiring reference report'] },
    ],
  },
  {
    id: 'hub-finance',
    desc: 'Consolidated finance hub for ledger audits, tax estimates, invoicing, budgets, and expense tracking',
    children: [
      { slug: 'ledger-audit', title: 'Ledger Variance Audit', desc: 'Audit quarterly ledger variances across regional accounts', body: 'Reconcile trial balances, highlight variances over 5%, and export audit findings.', triggers: ['audit quarterly ledger variances', 'reconcile trial balance', 'check ledger discrepancies', 'account variance report', 'general ledger audit', 'monthly close checklist'] },
      { slug: 'tax-filing', title: 'Quarterly Tax Estimate', desc: 'Compute estimated quarterly payroll tax withholdings and export vouchers', body: 'Calculate federal and state payroll withholding estimates and voucher totals.', triggers: ['quarterly tax estimate', 'payroll tax withholdings', 'export tax voucher', 'estimated tax payment', 'tax filing checklist', 'w2 reconciliation'] },
      { slug: 'invoice-export', title: 'Invoice Billing', desc: 'Generate client invoices and export monthly invoice CSV ledgers', body: 'Compile billable hours, line items, payment terms, and aging status.', triggers: ['export monthly invoice csv', 'generate client invoice', 'overdue invoice reminder', 'accounts receivable aging', 'invoice', 'billing statement'] },
      { slug: 'cash-runway', title: 'Cash Runway Forecast', desc: 'Project monthly burn rate, cash runway, and hiring scenarios', body: 'Model net burn across base, upside, and conservative revenue forecasts.', triggers: ['calculate cash runway', 'monthly burn rate model', 'treasury cash forecast', 'budget scenario plan', 'runway sensitivity check'] },
      { slug: 'fx-reconcile', title: 'Multi-Currency Reconciliation', desc: 'Reconcile multi-currency bank balances and FX gain/loss entries', body: 'Apply period-end spot rates and compute realized and unrealized FX deltas.', triggers: ['reconcile multi currency balances', 'fx gain loss calculation', 'foreign exchange journal entry', 'currency conversion audit'] },
      { slug: 'saas-spend', title: 'SaaS Renewal Tracker', desc: 'Audit recurring software subscriptions and upcoming annual renewals', body: 'List active SaaS seats, unused licenses, and contract renewal windows.', triggers: ['audit saas subscriptions', 'unused license report', 'software renewal calendar', 'cut recurring vendor spend', 'vendor contract review'] },
      { slug: 'cap-table', title: 'Cap Table Modeling', desc: 'Model dilution, option pool refreshes, and SAFEs across funding rounds', body: 'Compute post-money ownership and liquidation preference waterfalls.', triggers: ['model cap table dilution', 'option pool calculation', 'safe conversion math', 'equity grant schedule', 'waterfall analysis'] },
      { slug: 'personal-budget', title: 'Personal Budget Check', desc: 'Review personal monthly spending categories and savings goals', body: 'Track groceries, dining, housing, and automated savings transfers.', triggers: ['review monthly budget', 'track personal spending', 'savings rate check', 'categorize bank statement', 'money', 'budget'] },
    ],
  },
  {
    id: 'hub-engineering',
    desc: 'Consolidated software engineering hub for deployments, CI triage, queue recovery, migrations, and code reviews',
    children: [
      { slug: 'dead-letter-queue', title: 'Dead Letter Queue Recovery', desc: 'Inspect and safely replay failed jobs from dead letter queues', body: 'Sample failed payloads, verify idempotency keys, and drain dead letters in batches.', triggers: ['replay dead letter queue', 'inspect dlq messages', 'drain failed job queue', 'stuck worker queue', 'retry failed webhook jobs'] },
      { slug: 'pr-review', title: 'Pull Request Review', desc: 'Review GitHub pull request diffs for bugs, edge cases, and security risks', body: 'Analyze changed files, test coverage, API compatibility, and race conditions.', triggers: ['review pull request diff', 'code review pr', 'check pr for bugs', 'audit diff security', 'review', 'pull request check', 'pr feedback'] },
      { slug: 'deploy-prod', title: 'Production Deployment', desc: 'Run pre-flight checks, deploy services to production, and watch error rates', body: 'Verify green CI, run smoke probes, roll canary traffic, and monitor latency.', triggers: ['deploy service to production', 'ship release canary', 'production rollout checklist', 'rollback bad deploy', 'deploy', 'release status'] },
      { slug: 'ci-triage', title: 'CI Flake Triage', desc: 'Diagnose failing CI jobs, extract error logs, and isolate flaky tests', body: 'Download failed workflow logs, cluster stack traces, and check recent commits.', triggers: ['diagnose failing ci', 'why did ci fail', 'isolate flaky test', 'github actions log triage', 'broken build investigation'] },
      { slug: 'db-migration', title: 'Database Migration Safety', desc: 'Audit SQL schema migrations for lock hazards and backfill safety', body: 'Check for ACCESS EXCLUSIVE locks, non-concurrent index builds, and NOT NULL defaults.', triggers: ['check sql migration safety', 'postgres lock audit', 'zero downtime migration', 'backfill large table safely', 'schema migration review'] },
      { slug: 'incident-postmortem', title: 'Incident Postmortem', desc: 'Write blameless incident timelines, root causes, and corrective actions', body: 'Reconstruct detection-to-mitigation timeline and assign durable preventive fixes.', triggers: ['write incident postmortem', 'outage root cause analysis', 'sev1 incident timeline', 'postmortem action items', 'production outage review'] },
      { slug: 'perf-profile', title: 'Latency Profiler', desc: 'Analyze p95 latency regressions, flamegraphs, and slow SQL queries', body: 'Inspect EXPLAIN ANALYZE plans, N+1 loops, and memory allocation hotspots.', triggers: ['profile slow endpoint', 'analyze flamegraph hotspots', 'optimize slow sql query', 'p95 latency spike', 'memory leak investigation'] },
      { slug: 'secret-rotation', title: 'Credential Rotation', desc: 'Plan zero-downtime API key and TLS certificate rotations', body: 'Provision dual keys, roll consumers, verify traffic on new credential, revoke old.', triggers: ['rotate api keys', 'renew tls certificate', 'expiring ssl cert check', 'zero downtime secret rotation'] },
      { slug: 'changelog-gen', title: 'Release Notes Builder', desc: 'Turn merged commits and PRs into plain-English user release notes', body: 'Group user-facing fixes and features and omit internal refactor churn.', triggers: ['write release notes', 'generate changelog summary', 'summarize merged prs', 'whats new in release'] },
    ],
  },
  {
    id: 'hub-media',
    desc: 'Consolidated media and content hub for podcasts, videos, photos, screenshots, articles, and music',
    children: [
      { slug: 'podcast-digest', title: 'Podcast Summary', desc: 'Summarize podcast episodes with timestamped key takeaways and quotes', body: 'Fetch transcript, extract core arguments, guest insights, and timestamps.', triggers: ['summarize podcast transcript', 'find podcast episodes', 'podcast summary', 'podcast', 'episode takeaways', 'extract podcast quotes'] },
      { slug: 'video-summary', title: 'Video Breakdown', desc: 'Summarize talks, demos, and long YouTube videos into structured notes', body: 'Pull captions, identify chapter transitions, and highlight actionable points.', triggers: ['summarize youtube video', 'video summary', 'extract talk takeaways', 'video', 'watch video notes', 'key moments in video'] },
      { slug: 'screenshot-annotate', title: 'Screenshot Analysis', desc: 'Inspect UI screenshots, extract text, and critique visual bugs', body: 'Read visual hierarchy, spot clipped labels, and check contrast and alignment.', triggers: ['analyze screenshot', 'take screenshot', 'inspect ui screenshot', 'ocr text from screenshot', 'screenshot', 'annotate screen capture'] },
      { slug: 'photo-edit', title: 'Photo Processing', desc: 'Resize, crop, compress, and clean up photos and image assets', body: 'Batch convert formats, strip EXIF metadata, and generate responsive widths.', triggers: ['resize this photo', 'compress image assets', 'strip exif metadata', 'analyze photo', 'edit photo background', 'share photo album', 'generate image'] },
      { slug: 'article-reader', title: 'Article Reader', desc: 'Fetch web articles, strip clutter, and summarize core claims', body: 'Extract main prose, verify citations, and archive clean Markdown copy.', triggers: ['read this article', 'summarize web article', 'fetch webpage link', 'save article to notes', 'article', 'read link', 'extract webpage text'] },
      { slug: 'music-playlist', title: 'Playlist Curator', desc: 'Build themed music playlists and analyze tempo or mood progressions', body: 'Sequence tracks by BPM, energy curve, and genre coherence.', triggers: ['build workout playlist', 'curate focus music', 'playlist', 'music', 'find similar tracks', 'dinner party playlist'] },
      { slug: 'book-notes', title: 'Book Synthesis', desc: 'Distill book highlights into structured mental models and checklists', body: 'Group highlights by concept and link to practical examples.', triggers: ['summarize book highlights', 'distill book notes', 'book', 'reading list synthesis', 'chapter takeaways'] },
    ],
  },
  {
    id: 'hub-travel',
    desc: 'Consolidated travel and local life hub for flights, hotels, restaurants, itineraries, and weather',
    children: [
      { slug: 'flight-status', title: 'Flight Tracker', desc: 'Look up airline flight departures, gate changes, delays, and itineraries', body: 'Track real-time departure times, terminal gates, and connection buffers.', triggers: ['check flight status', 'track airline departure', 'flight delay lookup', 'find flight deals', 'book flight', 'flight', 'gate change alert'] },
      { slug: 'dinner-booking', title: 'Restaurant Reservation', desc: 'Find restaurants by cuisine, vibe, and neighborhood and plan reservations', body: 'Filter by dietary needs, group size, noise level, and booking window.', triggers: ['book dinner reservation', 'find restaurant near me', 'dinner', 'restaurant recommendation', 'group dinner spot', 'look up restaurant menu'] },
      { slug: 'weather-forecast', title: 'Weather Forecast', desc: 'Check local hourly weather, rain risk, UV index, and travel packing weather', body: 'Fetch temperature highs/lows, precipitation chance, and wind advisories.', triggers: ['check weather forecast', 'what is the weather', 'weather', 'rain forecast today', 'weekend weather outlook', 'packing weather check'] },
      { slug: 'trip-itinerary', title: 'Trip Itinerary Planner', desc: 'Build day-by-day travel itineraries balancing transit and neighborhood clusters', body: 'Group sights geographically, verify opening days, and schedule buffer time.', triggers: ['plan weekend trip', 'build travel itinerary', 'three day city guide', 'trip', 'vacation schedule', 'optimize sightseeing route'] },
      { slug: 'hotel-compare', title: 'Hotel Comparison', desc: 'Compare hotels by location, transit access, room size, and cancellation terms', body: 'Score candidate hotels on walkability, quietness, and total nightly cost.', triggers: ['compare hotel options', 'book hotel near conference', 'hotel', 'boutique hotel recommendations', 'check hotel cancellation policy'] },
      { slug: 'coffee-finder', title: 'Cafe & Work Spot Finder', desc: 'Locate quiet cafes with reliable Wi-Fi, outlets, and espresso', body: 'Filter cafes by seating availability, laptop friendliness, and opening hours.', triggers: ['find nearby coffee shops', 'quiet cafe with wifi', 'coffee', 'espresso spot near office', 'work friendly coffee shop'] },
      { slug: 'transit-route', title: 'Airport & Transit Directions', desc: 'Compare airport transfer options, train schedules, and rush-hour buffers', body: 'Estimate door-to-gate travel time and public transit fare cards.', triggers: ['airport transit options', 'train schedule lookup', 'best way to airport', 'commute route check'] },
      { slug: 'package-track', title: 'Package Delivery Tracker', desc: 'Check shipment carrier status and delivery windows for tracked orders', body: 'Inspect carrier scan events and flag customs or address exceptions.', triggers: ['track package delivery', 'check shipment status', 'where is my package', 'carrier tracking lookup'] },
    ],
  },
  {
    id: 'hub-personal',
    desc: 'Consolidated personal productivity hub for calendar, reminders, tasks, daily briefings, and habits',
    children: [
      { slug: 'calendar-mgmt', title: 'Calendar Availability', desc: 'Inspect calendar events, find open meeting slots, and resolve conflicts', body: 'Check time zones, protect focus blocks, and propose clean meeting windows.', triggers: ['check calendar availability', 'find free slots on calendar', 'calendar', 'whats on my schedule today', 'schedule', 'resolve meeting conflict', 'block focus time'] },
      { slug: 'reminders-cron', title: 'Reminders & Schedules', desc: 'Create one-off reminders and recurring daily or weekly schedules', body: 'Parse natural language dates, set recurrence rules, and confirm timezone.', triggers: ['create recurring reminder', 'remind me tomorrow', 'set a reminder', 'remind', 'daily cron reminder', 'follow up reminder'] },
      { slug: 'morning-briefing', title: 'Morning Briefing', desc: 'Compile a daily morning briefing with calendar, priorities, and weather', body: 'Combine today events, top overdue tasks, and urgent overnight messages.', triggers: ['good morning briefing', 'daily morning brief', 'start my day summary', 'today priorities overview', 'today'] },
      { slug: 'task-triage', title: 'Task List Triage', desc: 'Prioritize open tasks, break down big goals, and prune stale todos', body: 'Rank tasks by impact and deadline and identify quick wins.', triggers: ['prioritize my tasks', 'triage todo list', 'weekly task review', 'list', 'plan', 'break down project checklist'] },
      { slug: 'weekly-review', title: 'Weekly Reflection', desc: 'Run a structured Friday weekly review across goals, wins, and loose ends', body: 'Review completed milestones, open loops, and top 3 priorities for next week.', triggers: ['run weekly review', 'friday reflection template', 'weekly', 'week in review summary', 'plan next week priorities'] },
      { slug: 'habit-tracker', title: 'Habit & Workout Log', desc: 'Log workouts, sleep streaks, and daily habit completion trends', body: 'Summarize consistency rates and suggest sustainable adjustments.', triggers: ['log daily workout', 'track fitness habits', 'workout', 'weekly exercise summary', 'sleep streak log'] },
    ],
  },
  {
    id: 'hub-research',
    desc: 'Consolidated research hub for web search, company diligence, news monitoring, papers, and competitive analysis',
    children: [
      { slug: 'company-diligence', title: 'Company Financial Diligence', desc: 'Research company financials, funding history, leadership, and market position', body: 'Synthesize public filings, funding rounds, customer reviews, and risks.', triggers: ['search company financials', 'company diligence report', 'research startup background', 'competitor landscape analysis', 'market sizing brief'] },
      { slug: 'news-monitor', title: 'News Briefing', desc: 'Search recent industry news, regulatory announcements, and market shifts', body: 'Verify primary sources, group developments by impact, and cite dates.', triggers: ['check industry news', 'latest tech news briefing', 'news', 'breaking news summary', 'monitor topic headlines'] },
      { slug: 'academic-verify', title: 'Citation & Study Verification', desc: 'Verify academic claims, check retractions, and assess study methodology', body: 'Inspect sample size, control group, and replication status.', triggers: ['verify academic claim', 'check this study', 'validate paper citation', 'retraction check', 'literature review summary'] },
      { slug: 'product-compare', title: 'Product Spec Comparison', desc: 'Compare hardware or software products across specs, pricing, and trade-offs', body: 'Build side-by-side decision matrices grounded in verified benchmarks.', triggers: ['compare product specs', 'buying guide matrix', 'software vendor comparison', 'pros and cons table'] },
      { slug: 'web-deep-dive', title: 'Deep Web Research', desc: 'Run multi-source web research and synthesize conflicting evidence with links', body: 'Cross-check primary docs, official changelogs, and independent evaluations.', triggers: ['deep research on topic', 'search', 'research', 'web lookup synthesis', 'fact check claim with sources'] },
    ],
  },
  {
    id: 'hub-ops',
    desc: 'Consolidated cloud and workspace operations hub for backups, cost audits, DNS, monitoring, and access control',
    children: [
      { slug: 'cloud-cost', title: 'Cloud Cost Audit', desc: 'Find idle compute instances, unattached disks, and oversized clusters', body: 'Inspect billing line items, utilization metrics, and reserved-instance savings.', triggers: ['cloud cost audit', 'find idle compute instances', 'unattached disk cleanup', 'reduce aws bill', 'storage spend breakdown'] },
      { slug: 'backup-verify', title: 'Backup Checksum Verification', desc: 'Verify snapshot checksums and test point-in-time database restore drills', body: 'Compare manifest hashes, test restore in isolated sandbox, record RTO.', triggers: ['verify snapshot checksums', 'test database backup restore', 'backup integrity audit', 'disaster recovery drill'] },
      { slug: 'dns-ssl-check', title: 'DNS & Domain Audit', desc: 'Verify DNS records, SPF/DKIM/DMARC email auth, and HTTPS chains', body: 'Query authoritative nameservers, validate email deliverability records.', triggers: ['check dns records', 'verify dkim spf dmarc', 'domain expiration audit', 'debug email deliverability'] },
      { slug: 'disk-health', title: 'Server Disk & Health Check', desc: 'Check server disk usage, inode pressure, and runaway log growth', body: 'Inspect filesystem mounts, largest directories, and logrotate configs.', triggers: ['check server disk usage', 'diagnose full disk', 'server health report', 'status', 'check', 'runaway log cleanup'] },
      { slug: 'webhook-debug', title: 'Webhook Delivery Debug', desc: 'Inspect webhook signature failures, retry backoffs, and endpoint timeouts', body: 'Validate HMAC headers, replay payloads, and verify 2xx response latency.', triggers: ['debug webhook failures', 'verify hmac signature', 'webhook retry backlog'] },
    ],
  },
];

const LEAF_DOMAINS: Array<[string, string, string[]]> = [
  ['terraform-plan', 'Preview Terraform infrastructure plans and detect configuration drift', ['terraform plan diff', 'infrastructure drift check']],
  ['grafana-dashboard', 'Build Grafana observability panels and PromQL alert rules', ['create grafana dashboard', 'write promql alert']],
  ['stripe-dispute', 'Compile chargeback evidence packets for Stripe payment disputes', ['stripe chargeback evidence', 'respond payment dispute']],
  ['figma-tokens', 'Export Figma design tokens into CSS custom properties and Tailwind config', ['export figma tokens', 'sync design system variables']],
  ['playwright-e2e', 'Author Playwright browser end-to-end tests with trace assertions', ['write playwright e2e test', 'debug browser selector flake']],
  ['postgres-vacuum', 'Diagnose PostgreSQL table bloat, autovacuum lag, and dead tuples', ['check postgres bloat', 'autovacuum tuning']],
  ['redis-memory', 'Analyze Redis keyspace memory distribution and TTL eviction spikes', ['analyze redis memory', 'redis eviction spike']],
  ['graphql-codegen', 'Generate typed GraphQL client hooks from schema SDL files', ['run graphql codegen', 'typed query hooks']],
  ['sentry-triage', 'Cluster Sentry exception fingerprints and assign regressions by release', ['triage sentry errors', 'new exception spike']],
  ['cloudflare-waf', 'Configure Cloudflare WAF rate-limiting rules and bot mitigation', ['cloudflare waf rule', 'block scraping traffic']],
  ['biome-lint', 'Configure Biome formatting and lint rules across TypeScript monorepos', ['biome lint config', 'format typescript monorepo']],
  ['rust-cargo-bench', 'Run Criterion microbenchmarks in Rust and compare allocation profiles', ['rust criterion benchmark', 'cargo bench comparison']],
  ['helm-chart', 'Lint Kubernetes Helm charts and verify rendered manifest diffs', ['lint helm chart', 'helm template diff']],
  ['kafka-lag', 'Inspect Kafka consumer group lag and partition rebalance churn', ['check kafka consumer lag', 'partition rebalance issue']],
  ['dbt-lineage', 'Trace dbt model lineage graphs and debug failing schema tests', ['dbt model lineage', 'fix dbt schema test']],
  ['linear-triage', 'Triage incoming Linear issue queues, deduplicate bugs, and set priorities', ['triage linear backlog', 'deduplicate bug issues']],
];

function populateLeafSkills(root: string, count: number, withTriggers: boolean): void {
  let created = 0;
  for (const [id, desc, trigs] of LEAF_DOMAINS) {
    if (created >= count) break;
    const dir = join(root, id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'SKILL.md'), [
      '---',
      `name: ${id}`,
      `description: ${JSON.stringify(desc)}`,
      ...(withTriggers && trigs.length ? ['triggers:', ...trigs.map(t => `  - ${JSON.stringify(t)}`)] : []),
      '---',
      `# ${id}\n\n${desc}. Follow standard verification steps before applying changes.`,
    ].join('\n'));
    created++;
  }
  const prefixes = ['alpha', 'bravo', 'cobalt', 'delta', 'ember', 'flint', 'granite', 'harbor', 'ivory', 'jasper', 'kestrel', 'linden', 'marble', 'nimbus', 'onyx', 'pebble', 'quartz', 'ridge', 'slate', 'timber', 'umber', 'velvet', 'willow', 'zenith'];
  const actions = ['validate', 'transform', 'catalog', 'compile', 'inspect', 'convert', 'archive', 'mirror', 'reconcile', 'scaffold', 'verify', 'extract', 'benchmark', 'normalize'];
  const nouns = ['manifest', 'artifact', 'ledger', 'bundle', 'schema', 'fixture', 'snapshot', 'archive', 'voucher', 'catalog', 'pipeline', 'envelope', 'registry', 'template'];
  for (let i = created; i < count; i++) {
    const p1 = prefixes[i % prefixes.length]!;
    const p2 = prefixes[(Math.floor(i / prefixes.length) * 7 + 3) % prefixes.length]!;
    const act = actions[i % actions.length]!;
    const noun = nouns[(i * 5 + 1) % nouns.length]!;
    const uniq = `tok${String(i).padStart(3, '0')}`;
    const id = `leaf-${p1}-${String(i).padStart(3, '0')}`;
    const dir = join(root, id);
    mkdirSync(dir, { recursive: true });
    const trigs = withTriggers && i % 3 === 0 ? [`${act} ${p2} ${noun} ${uniq}`, `${uniq} ${noun} workflow`] : [];
    writeFileSync(join(dir, 'SKILL.md'), [
      '---',
      `name: ${id}`,
      `description: ${JSON.stringify(`${act} ${p2} ${noun} records for subsystem ${uniq}`)}`,
      ...(trigs.length ? ['triggers:', ...trigs.map(t => `  - ${JSON.stringify(t)}`)] : []),
      '---',
      `# ${id}\n\nOperational procedure for ${uniq} ${p2} ${noun}. Run dry-run checks before writing state.`,
    ].join('\n'));
  }
}

function buildHubbedCatalog(root: string, opts: { triggersPerHub?: number; includeRefs?: boolean; leafTriggers?: boolean } = {}): void {
  const triggersPerHub = opts.triggersPerHub ?? 220;
  const includeRefs = opts.includeRefs ?? true;
  const leafTriggers = opts.leafTriggers ?? true;
  const extraVerbs = ['check', 'update', 'draft', 'review', 'send', 'find', 'create', 'list', 'share', 'run', 'plan', 'track', 'summarize', 'export', 'compare', 'audit'];
  const extraMods = ['quick', 'weekly', 'daily', 'monthly', 'team', 'client', 'urgent', 'latest', 'open', 'pending', 'new', 'custom'];

  for (const hub of HUB_SPECS) {
    const hdir = join(root, hub.id);
    mkdirSync(hdir, { recursive: true });
    const hoisted: string[] = [];
    for (const ch of hub.children) {
      for (const t of ch.triggers) hoisted.push(t);
    }
    const baseNouns = hub.children.map(c => c.slug.replace(/-/g, ' '));
    let idx = 0;
    while (hoisted.length < triggersPerHub) {
      const v = extraVerbs[(idx * 3 + hub.id.length) % extraVerbs.length]!;
      const m = extraMods[(idx * 5 + 1) % extraMods.length]!;
      const n = baseNouns[idx % baseNouns.length]!;
      const phrase = `${v} ${m} ${n} item ${idx}`;
      if (!hoisted.includes(phrase)) hoisted.push(phrase);
      idx++;
    }
    writeFileSync(join(hdir, 'SKILL.md'), [
      '---',
      `name: ${hub.id}`,
      `description: ${JSON.stringify(hub.desc)}`,
      'triggers:',
      ...hoisted.slice(0, triggersPerHub).map(t => `  - ${JSON.stringify(t)}`),
      '---',
      `# ${hub.id}\n\n${hub.desc}\n\nRoute requests to the matching child runbook under references/.`,
    ].join('\n'));

    if (includeRefs) {
      const refDir = join(hdir, 'references');
      mkdirSync(refDir, { recursive: true });
      for (const ch of hub.children) {
        writeFileSync(
          join(refDir, `${ch.slug}.md`),
          `---\nname: ${ch.slug}\ndescription: ${ch.desc}\n---\n# ${ch.title}\n\n${ch.desc}.\n\n## When to use\n${ch.triggers.slice(0, 3).map(t => '- ' + t).join('\n')}\n\n${ch.body}\n`,
        );
      }
      writeFileSync(
        join(refDir, `${hub.id}-escalation-matrix.md`),
        `---\nname: ${hub.id}-escalation-matrix\ndescription: Escalation routing matrix and oncall handoff thresholds for ${hub.id}\n---\n# ${hub.id} Escalation Matrix\n\nUse when paging secondary oncall or escalating stalled ${hub.id} approvals past SLA.\n`,
      );
    }
  }
  populateLeafSkills(root, 334 - HUB_SPECS.length, leafTriggers);
}

const HUB_CHILD_QUERIES: Array<[string, string]> = [
  // Short direct child queries
  ['audit quarterly ledger variances', 'hub-finance'],
  ['export monthly invoice csv', 'hub-finance'],
  ['calculate cash runway', 'hub-finance'],
  ['model cap table dilution', 'hub-finance'],
  ['quarterly payroll tax withholdings', 'hub-finance'],
  ['reconcile multi currency balances', 'hub-finance'],
  ['audit saas subscriptions', 'hub-finance'],
  ['replay dead letter queue', 'hub-engineering'],
  ['review this pull request diff', 'hub-engineering'],
  ['deploy service to production', 'hub-engineering'],
  ['why did ci fail', 'hub-engineering'],
  ['check sql migration safety', 'hub-engineering'],
  ['write incident postmortem', 'hub-engineering'],
  ['rotate api keys', 'hub-engineering'],
  ['summarize podcast transcript', 'hub-media'],
  ['summarize youtube video', 'hub-media'],
  ['analyze this screenshot', 'hub-media'],
  ['resize this photo', 'hub-media'],
  ['read this article link', 'hub-media'],
  ['build workout playlist', 'hub-media'],
  ['check my flight status', 'hub-travel'],
  ['book a dinner reservation', 'hub-travel'],
  ['check weather forecast for Seattle', 'hub-travel'],
  ['plan weekend trip itinerary', 'hub-travel'],
  ['compare hotel options', 'hub-travel'],
  ['find nearby coffee shops', 'hub-travel'],
  ['track package delivery', 'hub-travel'],
  ['check calendar availability', 'hub-personal'],
  ['remind me tomorrow morning', 'hub-personal'],
  ['good morning briefing', 'hub-personal'],
  ['run weekly review', 'hub-personal'],
  ['draft cold outreach email', 'hub-comms'],
  ['any unread mail?', 'hub-comms'],
  ['summarize meeting transcript', 'hub-comms'],
  ['write twitter thread', 'hub-comms'],
  ['generate weekly investor update', 'hub-comms'],
  ['search company financials', 'hub-research'],
  ['verify this academic claim', 'hub-research'],
  ['cloud cost audit', 'hub-ops'],
  ['verify snapshot checksums', 'hub-ops'],
  ['check server disk usage', 'hub-ops'],
  ['verify dkim spf dmarc', 'hub-ops'],
  // Long multi-sentence prompts targeting one child inside a giant hub
  ['Hey before the board meeting on Thursday, can you audit quarterly ledger variances across our four regional entities and flag anything above 5 percent?', 'hub-finance'],
  ['One of the workers crashed overnight and piled up 400 messages. Help me inspect and replay dead letter queue payloads without double-charging customers.', 'hub-engineering'],
  ['Before we merge the billing refactor, can you check sql migration safety on this ALTER TABLE statement so we avoid blocking production writes?', 'hub-engineering'],
  ['I have a two hour interview recording from yesterday afternoon. Could you summarize podcast transcript takeaways with timestamps and standout quotes?', 'hub-media'],
  ['Hosting six partners visiting from out of town on Friday night near downtown. Help me book dinner reservation somewhere quiet with vegetarian choices.', 'hub-travel'],
  ['Trying to coordinate a 45 minute sync with three engineering leads next week. Please check calendar availability and propose two conflict-free afternoon slots.', 'hub-personal'],
  ['Our AWS spend jumped 30 percent last month with no traffic growth. Let us run a cloud cost audit to find idle compute instances and unattached disks.', 'hub-ops'],
  ['Before we migrate our primary domain next Friday, please check dns records and verify dkim spf dmarc settings so outbound mail does not land in spam.', 'hub-ops'],
];

const LEAF_QUERIES: Array<[string, string]> = [
  ['preview terraform plan diff for infrastructure drift', 'terraform-plan'],
  ['create grafana dashboard with promql alert rules', 'grafana-dashboard'],
  ['compile stripe chargeback evidence packet for payment dispute', 'stripe-dispute'],
  ['export figma tokens to tailwind css variables', 'figma-tokens'],
  ['write playwright e2e test for checkout flow', 'playwright-e2e'],
  ['diagnose postgres table bloat and autovacuum lag', 'postgres-vacuum'],
  ['analyze redis memory eviction spike', 'redis-memory'],
  ['run graphql codegen for typed query hooks', 'graphql-codegen'],
  ['triage sentry errors from latest release', 'sentry-triage'],
  ['configure cloudflare waf rule to block scraping', 'cloudflare-waf'],
  ['configure biome lint config for typescript monorepo', 'biome-lint'],
  ['run rust criterion benchmark comparison', 'rust-cargo-bench'],
  ['lint helm chart and inspect rendered manifest diff', 'helm-chart'],
  ['check kafka consumer group lag and partition rebalance', 'kafka-lag'],
  ['trace dbt model lineage and fix schema test', 'dbt-lineage'],
  ['triage linear backlog and deduplicate bug issues', 'linear-triage'],
];

const NO_SKILL_DIRECT: string[] = [
  'hey how are you doing today?',
  'what is the difference between TCP and UDP?',
  'can you explain how compound interest works?',
  'write a short limerick about rainy days',
  'how does quicksort compare to mergesort?',
  'what temperature should I bake salmon at?',
  'who won the 1998 World Cup?',
  'how many kilometers are in a marathon?',
  'why do leaves change color in autumn?',
  'is Pluto classified as a dwarf planet?',
  'how does a microwave heat food evenly?',
  'why is glass transparent while metal is opaque?',
  'what makes sourdough bread taste tangy?',
  'why do cats purr when they are relaxed?',
  'what is the capital of Portugal?',
  'explain the CAP theorem in plain English',
  'what is the difference between a mutex and a semaphore?',
  'how do noise cancelling headphones work?',
  'why do onions make your eyes water?',
  'how many bones are in the human hand?',
  'just checking if you are still awake',
  'wait did I mention that earlier or was that last week?',
  'lol that is actually hilarious',
  'follow up question on what you just explained about pointers',
  'can you make that explanation a bit shorter and simpler?',
  'what do you think of this phrasing for my bio?',
  'give me five fun trivia questions for game night',
  'what is a good synonym for ubiquitous?',
  'how do you pronounce quinoa properly?',
  'why does coffee make me feel jittery in the afternoon?',
  'tell me a bad dad joke about databases',
  'what is the best way to season a cast iron skillet?',
  'how long does it take light to reach Earth from the Sun?',
  'can you convert 72 fahrenheit to celsius?',
  'what year was the first smartphone released?',
  'why is the sky blue during the day and orange at sunset?',
  'explain how public key encryption works to a ten year old',
  'what is the difference between affect and effect?',
  'how do airplanes stay in the air?',
  'any good stretching tips after sitting at a desk all day?',
];

const NO_SKILL_GROUP: string[] = [
  'hey everyone, anyone free for dinner later this week? saw the weather is supposed to clear up after our team call',
  'haha yeah I listened to that podcast on my flight back, totally agree with the point about keeping teams small',
  'just checking in with folks before the weekend — let me know if anyone wants to grab coffee after the meeting',
  'love that photo from the hike! reminds me I still need to plan our summer trip and book something near the coast',
  'lol what a wild thread, I sent the article link to my brother too and he had the exact same reaction',
  'quick status update from my side: finally caught up on sleep and ready for Monday, hope everyone had a great week!',
  'did anyone watch the video from yesterday talk? the ending was genuinely hilarious',
  'oh nice screenshot! yeah the colors look way cleaner than the old version we had last month',
  'my flight got bumped by twenty minutes so I grabbed a coffee by the gate, see you all at dinner',
  'honestly the weather has been so unpredictable all week, glad we moved the picnic indoors',
  'thanks for sharing that book recommendation, I stayed up way too late reading the first three chapters',
  'wait did everyone get the message about parking? the main garage is closed for repaving until Thursday',
  'haha I totally forgot to bring my charger again, classic Monday morning energy over here',
  'anyone else feel like this whole week flew by? feels like we just had our standup yesterday',
  'that restaurant was amazing last night, definitely putting it on my wishlist for when family visits',
  'just saw the news about the new train line opening next year, that is going to make commuting so much easier',
  'sorry I missed your call earlier, was stuck in traffic on the bridge with zero reception',
  'great job on the demo today team! really loved how smooth the whole presentation felt',
  'is anyone watching the game tonight or are people calling it an early evening?',
  'I am going to grab lunch down the street in ten minutes if anyone wants to tag along',
  'welcome back from vacation! hope the hotel was nice and you got some actual rest away from email',
  'just a heads up I might be five minutes late to the lunch chat, wrapping up an errand',
  'who brought those pastries to the kitchen? seriously made my morning',
  'haha fair point, I guess we will see how the numbers shake out by the end of the quarter',
  'loving this new album, been playing it on repeat all afternoon while cleaning up my desk',
  'did you hear back from the landlord yet about fixing the heater before winter hits?',
  'sounds like a solid plan, let us play it by ear depending on the traffic later',
  'honestly I just need a giant cup of espresso and a quiet afternoon to get my head straight',
  'no worries at all, take your time and we can catch up whenever your calendar opens up next week',
  'that was such a thoughtful note, really appreciate you taking the time to write it out',
  'anyone have a spare cable I can borrow for an hour? left mine in the other bag',
  'cannot believe it is already December, feels like summer ended two weeks ago',
  'yeah my package finally showed up at the front door after sitting at the depot for three days',
  'I tried that new ramen place near the station and the broth was unreal',
  'haha yeah the dog refused to go outside in the rain this morning, stared right at me from the couch',
  'quick check: are we still doing tacos for Friday lunch or did people vote for Thai food?',
  'saw a great article about urban transit design over breakfast, made me appreciate good sidewalks',
  'sorry for the radio silence folks, been heads down all day and barely checked my messages',
  'hope everyone feels better soon, seems like a cold is going around the whole neighborhood',
  'let me know once you land safely! text when you are through baggage claim',
  'that workout completely destroyed my legs yesterday, taking the stairs today was a mistake',
  'wait what time does the movie start? want to make sure we leave enough buffer for parking',
  'just finished watching the season finale and I have so many thoughts, no spoilers for anyone behind',
  'totally agree, keeping things simple almost always beats complicating the first pass',
  'good luck on the marathon this Sunday! weather looks crisp and dry so should be ideal running conditions',
  'my calendar is basically back to back until four, then I am completely free to hang out',
  'oh interesting, I never knew that about how credit card interest gets calculated on balance transfers',
  'huge congrats on the new apartment! the natural light in those photos looks incredible',
  'anyone remember the name of that bakery we went to after the conference last spring?',
  'alright I am signing off for the night, catch everyone tomorrow morning!',
];

describe('giant-hub trigger-hoisting FP suppression (GST-4711)', () => {
  test('parseReferenceDoc terminates trigger sections on blank lines and preserves individual trigger bullets', () => {
    const md = [
      '---',
      'name: weather-forecast',
      'description: Check local hourly weather and rain risk',
      '---',
      '# Weather Forecast',
      '',
      '## When to use',
      '- check weather forecast',
      '- rain forecast today',
      '',
      'Fetch temperature highs and wind advisories from the local station.',
      '',
    ].join('\n');
    const parsed = parseReferenceDoc(md, 'weather-forecast');
    expect(parsed.triggers).toContain('check weather forecast');
    expect(parsed.triggers).toContain('rain forecast today');
    expect(parsed.triggers.join(' ')).not.toContain('temperature');
    expect(parsed.triggers.join(' ')).not.toContain('advisories');
  });

  test('334-skill hubbed catalog (8 giant hubs x 220 hoisted triggers + refs, Variant T & D): >=95% hub/leaf recall and <15% direct/group no-skill FP', async () => {
    for (const leafTriggers of [true, false]) {
      const home = tmp('skres-hub334-home-');
      const root = tmp('skres-hub334-dir-');
      buildHubbedCatalog(root, { triggersPerHub: 220, includeRefs: true, leafTriggers });
      const rec = await buildSkillIndex({ catalog: 'hubbed334', dirs: [root], harness: 'openclaw' }, { home });
      expect(rec.catalog.skill_count).toBe(334);
      expect(rec.ranker.variant).toBe(leafTriggers ? 'T' : 'D');

      const handle = openCatalog(['hubbed334'], { home });
      try {
        // 1. Hub-child recall (short + long work prompts)
        let hubTop1 = 0;
        for (const [msg, want] of HUB_CHILD_QUERIES) {
          const r = await handle.resolve({ message: msg, harness: 'openclaw', top_k: 3, min_match_strength: 'description' });
          if (r.output.suggestions[0]?.id === want && r.output.block_reason === null) hubTop1++;
        }
        expect(hubTop1 / HUB_CHILD_QUERIES.length).toBeGreaterThanOrEqual(0.95);

        // 2. Reference-only child queries (not in parent SKILL.md frontmatter)
        for (const hub of HUB_SPECS.slice(0, 4)) {
          const r = await handle.resolve({
            message: `paging secondary oncall escalating stalled ${hub.id} approvals past SLA`,
            harness: 'openclaw',
            top_k: 3,
            min_match_strength: 'description',
          });
          expect(r.output.suggestions[0]?.id).toBe(hub.id);
          expect(r.output.block_reason).toBeNull();
        }

        // 3. Leaf-skill recall (giant hubs must not crowd out leaf skills)
        let leafTop1 = 0;
        for (const [msg, want] of LEAF_QUERIES) {
          const r = await handle.resolve({ message: msg, harness: 'openclaw', top_k: 3, min_match_strength: 'description' });
          if (r.output.suggestions[0]?.id === want && r.output.block_reason === null) leafTop1++;
        }
        expect(leafTop1 / LEAF_QUERIES.length).toBeGreaterThanOrEqual(0.95);

        // 4. Direct no-skill FP rate (must be <= 10%)
        let directFp = 0;
        for (const msg of NO_SKILL_DIRECT) {
          const r = await handle.resolve({ message: msg, harness: 'openclaw', top_k: 3, min_match_strength: 'description' });
          if (r.output.suggestions.length > 0) directFp++;
        }
        expect(directFp / NO_SKILL_DIRECT.length).toBeLessThanOrEqual(0.1);

        // 5. Group-chat no-skill FP rate (must be <= 15%, far below the 20% bar)
        let groupFp = 0;
        for (const msg of NO_SKILL_GROUP) {
          const r = await handle.resolve({ message: msg, harness: 'openclaw', top_k: 3, min_match_strength: 'description' });
          if (r.output.suggestions.length > 0) groupFp++;
        }
        expect(groupFp / NO_SKILL_GROUP.length).toBeLessThanOrEqual(0.15);
      } finally {
        handle.close();
      }
    }
  }, 60_000);

  test('frontmatter-only giant hubs (256 triggers, no references/*.md) curb cross-trigger soup while preserving exact child triggers', async () => {
    const home = tmp('skres-fm256-home-');
    const root = tmp('skres-fm256-dir-');
    buildHubbedCatalog(root, { triggersPerHub: 256, includeRefs: false, leafTriggers: true });
    await buildSkillIndex({ catalog: 'fm256', dirs: [root], harness: 'openclaw' }, { home });

    const handle = openCatalog(['fm256'], { home });
    try {
      // Exact child trigger queries rank top-1
      let hubTop1 = 0;
      for (const [msg, want] of HUB_CHILD_QUERIES) {
        const r = await handle.resolve({ message: msg, harness: 'openclaw', top_k: 3, min_match_strength: 'description' });
        if (r.output.suggestions[0]?.id === want && r.output.block_reason === null) hubTop1++;
      }
      expect(hubTop1 / HUB_CHILD_QUERIES.length).toBeGreaterThanOrEqual(0.95);

      // Cross-trigger scattering in casual chat must not fire the hub
      const scatter = await handle.resolve({
        message: 'hey everyone, anyone free for dinner later this week? saw the weather is supposed to clear up after our team call',
        harness: 'openclaw',
        top_k: 3,
        min_match_strength: 'description',
      });
      expect(scatter.output.suggestions).toEqual([]);
      expect(scatter.output.block_reason).toBe('weak_top_match');

      let directFp = 0;
      for (const msg of NO_SKILL_DIRECT) {
        const r = await handle.resolve({ message: msg, harness: 'openclaw', top_k: 3, min_match_strength: 'description' });
        if (r.output.suggestions.length > 0) directFp++;
      }
      let groupFp = 0;
      for (const msg of NO_SKILL_GROUP) {
        const r = await handle.resolve({ message: msg, harness: 'openclaw', top_k: 3, min_match_strength: 'description' });
        if (r.output.suggestions.length > 0) groupFp++;
      }
      expect(directFp / NO_SKILL_DIRECT.length).toBeLessThanOrEqual(0.1);
      expect(groupFp / NO_SKILL_GROUP.length).toBeLessThanOrEqual(0.15);
    } finally {
      handle.close();
    }
  }, 60_000);

  test('routing-heavy giant hub (200 routing rows) curbs cross-row soup while keeping routing match_strength', async () => {
    const home = tmp('skres-route200-home-');
    const root = tmp('skres-route200-dir-');
    const hub = HUB_SPECS[0]!;
    mkdirSync(join(root, hub.id), { recursive: true });
    writeFileSync(join(root, hub.id, 'SKILL.md'), `---\nname: ${hub.id}\ndescription: ${JSON.stringify(hub.desc)}\n---\n# ${hub.id}\n`);
    populateLeafSkills(root, 120, false);

    const routingLines: string[] = ['| Trigger | Skill |', '|---|---|'];
    const allTrigs = hub.children.flatMap(c => c.triggers);
    for (let i = 0; i < 200; i++) {
      const trig = i < allTrigs.length ? allTrigs[i]! : `route workflow task ${i} channel ${i % 17}`;
      routingLines.push('| ' + trig + ' | `skills/' + hub.id + '/SKILL.md` |');
    }
    const routingFile = join(tmp('skres-route-'), 'RESOLVER.md');
    writeFileSync(routingFile, routingLines.join('\n'));

    await buildSkillIndex({ catalog: 'route200', dirs: [root], routing: routingFile, harness: 'openclaw' }, { home });
    const exact = await resolveSkills({ message: 'draft cold outreach email', harness: 'openclaw', top_k: 3, min_match_strength: 'description' }, { home, catalogs: ['route200'] });
    expect(exact.output.suggestions[0]?.id).toBe(hub.id);
    expect(exact.output.suggestions[0]?.match_strength).toBe('routing');

    let groupFp = 0;
    for (const msg of NO_SKILL_GROUP) {
      const r = await resolveSkills({ message: msg, harness: 'openclaw', top_k: 3, min_match_strength: 'description' }, { home, catalogs: ['route200'] });
      if (r.output.suggestions.length > 0) groupFp++;
    }
    expect(groupFp / NO_SKILL_GROUP.length).toBeLessThanOrEqual(0.15);
  }, 60_000);

  test('plain 300-skill catalog (0 hubs) preserves 100% leaf recall and <=15% group no-skill FP', async () => {
    const home = tmp('skres-plain300-home-');
    const root = tmp('skres-plain300-dir-');
    populateLeafSkills(root, 300, true);
    await buildSkillIndex({ catalog: 'plain300', dirs: [root], harness: 'openclaw' }, { home });

    const handle = openCatalog(['plain300'], { home });
    try {
      let leafTop1 = 0;
      for (const [msg, want] of LEAF_QUERIES) {
        const r = await handle.resolve({ message: msg, harness: 'openclaw', top_k: 3, min_match_strength: 'description' });
        if (r.output.suggestions[0]?.id === want && r.output.block_reason === null) leafTop1++;
      }
      expect(leafTop1).toBe(LEAF_QUERIES.length);

      let directFp = 0;
      for (const msg of NO_SKILL_DIRECT) {
        const r = await handle.resolve({ message: msg, harness: 'openclaw', top_k: 3, min_match_strength: 'description' });
        if (r.output.suggestions.length > 0) directFp++;
      }
      let groupFp = 0;
      for (const msg of NO_SKILL_GROUP) {
        const r = await handle.resolve({ message: msg, harness: 'openclaw', top_k: 3, min_match_strength: 'description' });
        if (r.output.suggestions.length > 0) groupFp++;
      }
      expect(directFp / NO_SKILL_DIRECT.length).toBeLessThanOrEqual(0.05);
      expect(groupFp / NO_SKILL_GROUP.length).toBeLessThanOrEqual(0.15);
    } finally {
      handle.close();
    }
  }, 60_000);

  test('334-skill giant-hub catalog warm p95 latency stays under 25 ms and v2 indexes report ranker_changed while openMeta still reads them', async () => {
    const home = tmp('skres-v2compat-home-');
    const root = tmp('skres-v2compat-dir-');
    buildHubbedCatalog(root, { triggersPerHub: 256, includeRefs: true, leafTriggers: true });
    const rec = await buildSkillIndex({ catalog: 'compat', dirs: [root], harness: 'openclaw' }, { home });
    expect(rec.ranker.version).toBe(RANKER_VERSION);
    expect(RANKER_VERSION).toBeGreaterThanOrEqual(3);

    const handle = openCatalog(['compat'], { home });
    try {
      for (let w = 0; w < 5; w++) await handle.resolve({ message: HUB_CHILD_QUERIES[w]![0], harness: 'openclaw', top_k: 3, min_match_strength: 'description' });
      const times: number[] = [];
      const mixed = [...HUB_CHILD_QUERIES.map(([m]) => m), ...NO_SKILL_GROUP];
      for (const msg of mixed) {
        const t0 = performance.now();
        await handle.resolve({ message: msg, harness: 'openclaw', top_k: 3, min_match_strength: 'description' });
        times.push(performance.now() - t0);
      }
      times.sort((a, b) => a - b);
      const p95 = times[Math.min(times.length - 1, Math.floor(times.length * 0.95))]!;
      expect(p95).toBeLessThan(25);
    } finally {
      handle.close();
    }

    // Downgrade receipt & header to v2 and confirm stale_reason='ranker_changed', resolveSkills rejects, openMeta still works.
    const rp = catalogFile(home, 'compat', 'receipt.json');
    const origRec = readFileSync(rp, 'utf8');
    const v2Rec = JSON.parse(origRec);
    v2Rec.ranker.version = 2;
    writeFileSync(rp, JSON.stringify(v2Rec));
    expect((await catalogStatus('compat', { home })).stale_reason).toBe('ranker_changed');

    writeFileSync(rp, origRec);
    const ip = catalogFile(home, 'compat', 'index.bin');
    const bytes = Buffer.from(readFileSync(ip));
    const hLen = bytes.readUInt32LE(8);
    const hdr = JSON.parse(bytes.subarray(44, 44 + hLen).toString('utf8')) as { ranker: { version: number } };
    hdr.ranker.version = 2;
    const v2Hdr = Buffer.from(JSON.stringify(hdr), 'utf8');
    expect(v2Hdr.length).toBe(hLen);
    v2Hdr.copy(bytes, 44);
    createHash('sha256').update(v2Hdr).digest().copy(bytes, 12);
    writeFileSync(ip, bytes);

    let err: unknown;
    try { await resolveSkills({ message: 'audit quarterly ledger variances' }, { home, catalogs: ['compat'] }); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(ResolverError);
    expect((err as ResolverError).code).toBe('skill_index_incompatible');

    const metaReader = IndexReader.openMeta(ip);
    try {
      expect(metaReader.n).toBe(334);
      expect(metaReader.hasId('hub-finance')).toBe(true);
    } finally {
      metaReader.close();
    }
    expect(readDeclaredJobs({ home, catalogs: ['compat'] }).errors).toEqual([]);
  }, 60_000);

  test('splitRoutingPhrases, expansion deduplication, non-hub child refs, and corrupt v3 bounds validation', async () => {
    // 1. splitRoutingPhrases splits multi-quoted and delimited routing rows while keeping single-word external context intact
    expect(splitRoutingPhrases('"check forecast", "rain today", "snow storm"')).toEqual(['check forecast', 'rain today', 'snow storm']);
    expect(splitRoutingPhrases('check invoice ; reconcile billing')).toEqual(['check invoice', 'reconcile billing']);
    expect(splitRoutingPhrases('deploy to "staging" or "prod"')).toEqual(['deploy to "staging" or "prod"']);

    // 2. Expansion dedupe: when direct term "photo" matches, its expansions ("imag", "screenshot") do not double-score or appear in matchedFields
    const scratchDir = tmp('skres-v3edge-');
    const pad = Array.from({ length: 20 }, (_, i) => ({
      id: `pad-${i}`, name: `pad-${i}`, description: `Manage module ${i} artifacts`, triggers: [], routing: [], body: '',
    }));
    const { bytes } = encodeIndex([
      { id: 'photo-album', name: 'photo-album', description: 'Organize photo library and image screenshot gallery', triggers: ['find photo image screenshot'], routing: [], body: '' },
      ...pad,
    ], 'T');
    const dedupeHome = join(scratchDir, 'home');
    const dedupeJson = join(scratchDir, 'dedupe.json');
    writeFileSync(dedupeJson, JSON.stringify([
      { id: 'photo-album', name: 'photo-album', description: 'Organize photo library and image screenshot gallery', triggers: ['find photo image screenshot'], body: '' },
      ...pad,
    ]));
    await buildSkillIndex({ catalog: 'dedupe', fromJson: dedupeJson }, { home: dedupeHome });
    const r = await resolveSkills({ message: 'photo', top_gate: 0 }, { home: dedupeHome, catalogs: ['dedupe'], explainTarget: 'photo-album' });
    expect(r.output.suggestions[0]?.id).toBe('photo-album');
    expect(r.explain?.fields.triggers).toEqual(['photo']);
    expect(r.explain?.fields.description).toEqual(['photo']);

    // 3. Corrupt v3 binary with out-of-range phraseDoc throws skill_index_incompatible on open
    const bad = Buffer.from(bytes);
    const hLen = bad.readUInt32LE(8);
    const hdr = JSON.parse(bad.subarray(44, 44 + hLen).toString('utf8')) as { sections: { phraseDoc: [number, number] } };
    bad.writeUInt32LE(9999, hdr.sections.phraseDoc[0]);
    const badPath = join(scratchDir, 'bad-phrase-doc.bin');
    writeFileSync(badPath, bad);
    let badErr: unknown;
    try { IndexReader.open(badPath); } catch (e) { badErr = e; }
    expect(badErr).toBeInstanceOf(ResolverError);
    expect((badErr as ResolverError).code).toBe('skill_index_incompatible');

    // 4. Small non-hub skill (<=4 refs) still combines core SKILL.md description with its child ref doc
    const home = tmp('skres-smallref-home-');
    const root = tmp('skres-smallref-dir-');
    mkdirSync(join(root, 'ledger-helper', 'references'), { recursive: true });
    writeFileSync(join(root, 'ledger-helper', 'SKILL.md'), '---\nname: ledger-helper\ndescription: Reconcile multi-currency accounting journals\n---\n# Ledger Helper\n');
    writeFileSync(join(root, 'ledger-helper', 'references', 'fx-rates.md'), '# FX Triangulation\n\nCompute cross-currency triangulation quotes and drift alerts.\n');
    for (let i = 0; i < 15; i++) {
      mkdirSync(join(root, `other-${i}`), { recursive: true });
      writeFileSync(join(root, `other-${i}`, 'SKILL.md'), `---\nname: other-${i}\ndescription: Inspect pipeline stage ${i}\n---\n`);
    }
    await buildSkillIndex({ catalog: 'smallref', dirs: [root], harness: 'openclaw' }, { home });
    const res = await resolveSkills({ message: 'reconcile cross-currency triangulation quotes', harness: 'openclaw', top_k: 3, min_match_strength: 'description' }, { home, catalogs: ['smallref'] });
    expect(res.output.suggestions[0]?.id).toBe('ledger-helper');
    expect(res.output.suggestions[0]?.reason).toContain('reconcil');
    expect(res.output.suggestions[0]?.reason).toContain('triangul');
  });

  test('review regressions: intro/loose/wrapped markdown triggers, shared-heading ref budget, standalone child expansion recall, mixed routing rows, and 4096-term cap phrase integrity', async () => {
    // 1. parseReferenceDoc keeps bullets after intro ending in ':', loose lists, and indented bullet continuations while stopping on unindented prose
    const intro = [
      '# Rotate Keys',
      '',
      '## When to use',
      '',
      'Use this when:',
      '',
      '- rotate the signing key',
      '- renew the tls certificate',
      '',
      '## Steps',
      '',
      'Do operational steps.',
      '',
    ].join('\n');
    const parsedIntro = parseReferenceDoc(intro, 'rotate-keys');
    expect(parsedIntro.triggers).toEqual(expect.arrayContaining(['rotate the signing key', 'renew the tls certificate']));
    expect(parsedIntro.triggers).not.toContain('Use this when:');

    const loose = '# Rotate Keys\n\n## Triggers\n\n- rotate the signing key\n\n- renew the tls certificate\n\nTrailing prose paragraph.\n';
    const parsedLoose = parseReferenceDoc(loose, 'rotate-keys');
    expect(parsedLoose.triggers).toEqual(expect.arrayContaining(['rotate the signing key', 'renew the tls certificate']));
    expect(parsedLoose.triggers.join(' ')).not.toContain('Trailing prose');

    const wrapped = [
      '# Vendor Recon',
      '',
      '## When to use',
      '- reconcile a vendor statement',
      '  against the ledger entries',
      '- accounts payable drift',
      '- duplicate invoice detection',
      '',
      'Unindented trailing paragraph must not leak.',
      '',
    ].join('\n');
    const parsedWrapped = parseReferenceDoc(wrapped, 'vendor-recon');
    expect(parsedWrapped.triggers).toContain('reconcile a vendor statement against the ledger entries');
    expect(parsedWrapped.triggers).toContain('accounts payable drift');
    expect(parsedWrapped.triggers).toContain('duplicate invoice detection');
    expect(parsedWrapped.triggers.join(' ')).not.toContain('Unindented trailing');

    // 2. Shared headings across 32 reference files do not starve later files of their unique filename triggers
    const home = tmp('skres-sharedhd-home-');
    const root = tmp('skres-sharedhd-dir-');
    mkdirSync(join(root, 'hub-ops', 'references'), { recursive: true });
    writeFileSync(join(root, 'hub-ops', 'SKILL.md'), '---\nname: hub-ops\ndescription: Operations workflows hub\n---\n# Hub Ops\n');
    for (let i = 0; i < 32; i++) {
      const slug = `workflow-${String(i).padStart(2, '0')}`;
      const sharedHeadings = Array.from({ length: 8 }, (_, h) => `## Common Section ${h}`).join('\n\nDetail text.\n\n');
      writeFileSync(join(root, 'hub-ops', 'references', `${slug}.md`), `# Shared Guide\n\n${sharedHeadings}\n`);
    }
    for (let i = 0; i < 15; i++) {
      mkdirSync(join(root, `pad-${i}`), { recursive: true });
      writeFileSync(join(root, `pad-${i}`, 'SKILL.md'), `---\nname: pad-${i}\ndescription: Pad skill ${i}\n---\n`);
    }
    await buildSkillIndex({ catalog: 'sharedhd', dirs: [root], harness: 'openclaw' }, { home });
    const wf31 = await resolveSkills({ message: 'run workflow 31', harness: 'openclaw', top_k: 3, min_match_strength: 'description' }, { home, catalogs: ['sharedhd'] });
    expect(wf31.output.suggestions[0]?.id).toBe('hub-ops');

    // 3. Adding a low-coverage child phrase never lowers a child ref's standalone expansion match below top_gate
    const home2 = tmp('skres-childexp-home-');
    const root2 = tmp('skres-childexp-dir-');
    mkdirSync(join(root2, 'shell-helper', 'references'), { recursive: true });
    writeFileSync(join(root2, 'shell-helper', 'SKILL.md'), '---\nname: shell-helper\ndescription: General workspace utilities\n---\n# Shell Helper\n');
    writeFileSync(
      join(root2, 'shell-helper', 'references', 'cmd-runner.md'),
      '---\ndescription: shell exec command runner\ntriggers:\n  - terminal configuration troubleshooting maintenance diagnostics\n---\n# Cmd Runner\n',
    );
    await buildSkillIndex({ catalog: 'childexp', dirs: [root2], harness: 'openclaw' }, { home: home2 });
    const termRes = await resolveSkills({ message: 'terminal', harness: 'openclaw', top_k: 3, min_match_strength: 'description' }, { home: home2, catalogs: ['childexp'] });
    expect(termRes.output.suggestions[0]?.id).toBe('shell-helper');
    expect(termRes.output.block_reason).toBeNull();

    // 4. splitRoutingPhrases preserves unquoted alternatives on mixed routing rows
    expect(splitRoutingPhrases('inventory reconciliation; "monthly close"; "audit preparation"')).toEqual([
      'inventory reconciliation',
      'monthly close',
      'audit preparation',
    ]);
    expect(splitRoutingPhrases('inventory reconciliation, "monthly close", "audit preparation"')).toEqual([
      'monthly close',
      'audit preparation',
      'inventory reconciliation',
    ]);

    // 5. At MAX_TERMS_PER_SKILL=4096, partial truncated phrases are dropped instead of becoming inflated 1-word full-coverage fragments
    const hugeBodyWords = Array.from({ length: 4200 }, (_, i) => `uword${i}`).join(' ');
    const capDir = tmp('skres-cap4096-');
    const { bytes, truncatedSkills } = encodeIndex([
      {
        id: 'cap-hub', name: 'cap-hub', description: 'Huge body skill',
        triggers: ['uword0 brandnewalpha brandnewbeta'],
        routing: [], body: hugeBodyWords,
      },
      ...Array.from({ length: 15 }, (_, i) => ({
        id: `pad-${i}`, name: `pad-${i}`, description: `Pad ${i}`, triggers: [], routing: [], body: '',
      })),
    ], 'T');
    expect(truncatedSkills).toBe(1);
    const capBin = join(capDir, 'cap.bin');
    writeFileSync(capBin, bytes);
    const capIx = IndexReader.open(capBin);
    try {
      // The partial phrase must NOT have been truncated down to 1 term ("uword0") with full cov=1
      expect(capIx.header.n_phrases).toBe(0);
    } finally {
      capIx.close();
    }
  });

  test('round-2 review regressions: strip ref trigger bullets from refBody, preserve 1-word comma routes, smooth M=17 query-focus ramp, two-pass 40-ref trigger fairness, and IndexReader body integrity', async () => {
    // 1. parseReferenceDoc excludes extracted trigger bullets from body while keeping ordinary prose, stopping cross-bullet FP in refBody
    const bulletLines = [
      '- compass calibration procedure',
      '- hinge lubrication interval',
      '- spindle alignment tolerance',
      ...Array.from({ length: 17 }, (_, i) => `- fixture adjustment case ${i} verification`),
    ];
    const refMd = [
      '# Workshop Checklist',
      '',
      '## When to use',
      ...bulletLines,
      '',
      '## Steps',
      'Verify bench telemetry before closing the inspection ticket.',
      '',
    ].join('\n');
    const parsedRef = parseReferenceDoc(refMd, 'workshop-checklist');
    expect(parsedRef.triggers).toEqual(expect.arrayContaining(['compass calibration procedure', 'hinge lubrication interval', 'spindle alignment tolerance']));
    expect(parsedRef.body).not.toContain('compass calibration procedure');
    expect(parsedRef.body).not.toContain('hinge lubrication interval');
    expect(parsedRef.body).toContain('Verify bench telemetry');

    const home1 = tmp('skres-r2-refbody-home-');
    const root1 = tmp('skres-r2-refbody-dir-');
    mkdirSync(join(root1, 'workshop-hub', 'references'), { recursive: true });
    writeFileSync(join(root1, 'workshop-hub', 'SKILL.md'), '---\nname: workshop-hub\ndescription: General workshop reference hub\n---\n# Workshop Hub\n');
    writeFileSync(join(root1, 'workshop-hub', 'references', 'checklist.md'), refMd);
    for (let r = 0; r < 4; r++) {
      writeFileSync(join(root1, 'workshop-hub', 'references', `station-${r}.md`), `# Station ${r}\n\nRoutine maintenance log for station ${r}.\n`);
    }
    for (let i = 0; i < 24; i++) {
      mkdirSync(join(root1, `leaf-${i}`), { recursive: true });
      writeFileSync(join(root1, `leaf-${i}`, 'SKILL.md'), `---\nname: leaf-${i}\ndescription: Unrelated helper module ${i}\n---\n`);
    }
    await buildSkillIndex({ catalog: 'r2ref', dirs: [root1], harness: 'openclaw' }, { home: home1 });
    const crossBullet = await resolveSkills({ message: 'compass hinge spindle', harness: 'openclaw', top_k: 3, min_match_strength: 'description' }, { home: home1, catalogs: ['r2ref'] });
    expect(crossBullet.output.suggestions.map(s => s.id)).not.toContain('workshop-hub');
    const exactBullet = await resolveSkills({ message: 'compass calibration procedure', harness: 'openclaw', top_k: 3, min_match_strength: 'description' }, { home: home1, catalogs: ['r2ref'] });
    expect(exactBullet.output.suggestions[0]?.id).toBe('workshop-hub');

    // 2. splitRoutingPhrases preserves 1-word unquoted comma routes, skips bare stopwords like "or", and tolerates unbalanced inch quotes
    expect(splitRoutingPhrases('"inspect disk", "repair disk", diagnostics')).toEqual([
      'inspect disk',
      'repair disk',
      'diagnostics',
    ]);
    expect(splitRoutingPhrases('"inspect disk", "repair disk", or "format volume"')).toEqual([
      'inspect disk',
      'repair disk',
      'format volume',
    ]);
    expect(splitRoutingPhrases('10" pipe; check pressure')).toEqual([
      '10" pipe',
      'check pressure',
    ]);

    // 3. Smooth hub query-focus ramp: a 17-trigger leaf skill still clears default top_gate=0.6 on a chatty prompt
    const home3 = tmp('skres-r2-m17-home-');
    const root3 = tmp('skres-r2-m17-dir-');
    mkdirSync(join(root3, 'cert-rotator'), { recursive: true });
    const seventeenTrigs = [
      'rotate certificate',
      ...Array.from({ length: 16 }, (_, i) => `renew credential bundle ${i}`),
    ];
    writeFileSync(
      join(root3, 'cert-rotator', 'SKILL.md'),
      `---\nname: cert-rotator\ndescription: Manage deployment secrets\ntriggers:\n${seventeenTrigs.map(t => `  - "${t}"`).join('\n')}\n---\n# Cert Rotator\n`,
    );
    for (let i = 0; i < 40; i++) {
      mkdirSync(join(root3, `svc-${i}`), { recursive: true });
      writeFileSync(join(root3, `svc-${i}`, 'SKILL.md'), `---\nname: svc-${i}\ndescription: Service helper ${i} for queue diagnostics\n---\n`);
    }
    await buildSkillIndex({ catalog: 'r2m17', dirs: [root3], harness: 'openclaw' }, { home: home3 });
    const chatty = await resolveSkills(
      { message: 'could you rotate certificate on staging before demo tomorrow morning thanks buddy', harness: 'openclaw', top_k: 3, min_match_strength: 'description' },
      { home: home3, catalogs: ['r2m17'] },
    );
    expect(chatty.output.suggestions[0]?.id).toBe('cert-rotator');
    expect(chatty.output.block_reason).toBeNull();

    // 4. Two-pass ref-trigger admission: 40 refs x 8 bullets (320 > 256) never starves late files of their own filename trigger
    const home4 = tmp('skres-r2-40ref-home-');
    const root4 = tmp('skres-r2-40ref-dir-');
    mkdirSync(join(root4, 'mega-refs', 'references'), { recursive: true });
    writeFileSync(join(root4, 'mega-refs', 'SKILL.md'), '---\nname: mega-refs\ndescription: Multi-workflow handbook\n---\n# Mega Refs\n');
    for (let i = 0; i < 40; i++) {
      const slug = `runbook-${String(i).padStart(2, '0')}`;
      const bullets = Array.from({ length: 8 }, (_, b) => `- handle workflow ${i} scenario ${b} alpha`).join('\n');
      writeFileSync(join(root4, 'mega-refs', 'references', `${slug}.md`), `# Topic ${i}\n\n## When to use\n${bullets}\n`);
    }
    for (let i = 0; i < 15; i++) {
      mkdirSync(join(root4, `extra-${i}`), { recursive: true });
      writeFileSync(join(root4, `extra-${i}`, 'SKILL.md'), `---\nname: extra-${i}\ndescription: Extra tool ${i}\n---\n`);
    }
    await buildSkillIndex({ catalog: 'r2refs40', dirs: [root4], harness: 'openclaw' }, { home: home4 });
    const lateRef = await resolveSkills(
      { message: 'open runbook 39', harness: 'openclaw', top_k: 3, min_match_strength: 'description' },
      { home: home4, catalogs: ['r2refs40'] },
    );
    expect(lateRef.output.suggestions[0]?.id).toBe('mega-refs');

    // 5. IndexReader rejects zero/NaN avg/refAvg and cross-skill phraseRef corruption as skill_index_incompatible
    const corruptDir = tmp('skres-r2-corrupt-');
    const { bytes: validBytes } = encodeIndex([
      {
        id: 'sk-a', name: 'sk-a', description: 'Alpha skill', triggers: ['alpha trigger'], routing: [], body: 'alpha body',
        refs: [{ triggers: ['alpha ref'], description: 'alpha child', body: 'alpha child body' }],
      },
      {
        id: 'sk-b', name: 'sk-b', description: 'Beta skill', triggers: ['beta trigger'], routing: [], body: 'beta body',
        refs: [{ triggers: ['beta ref'], description: 'beta child', body: 'beta child body' }],
      },
    ], 'T');
    const headerLen = new DataView(validBytes.buffer, validBytes.byteOffset, validBytes.byteLength).getUint32(8, true);
    const headerJson = JSON.parse(new TextDecoder().decode(validBytes.subarray(44, 44 + headerLen)));
    const sec = headerJson.sections as Record<string, [number, number]>;

    // 5a: zero avg[0] and NaN refAvg[0]
    const badAvg = new Uint8Array(validBytes);
    new DataView(badAvg.buffer).setFloat64(sec.avg![0], 0, true);
    const badAvgPath = join(corruptDir, 'bad-avg.bin');
    writeFileSync(badAvgPath, badAvg);
    expect(() => IndexReader.open(badAvgPath)).toThrow(/skill_index_incompatible|damaged/i);

    const badRefAvg = new Uint8Array(validBytes);
    new DataView(badRefAvg.buffer).setFloat64(sec.refAvg![0], Number.NaN, true);
    const badRefAvgPath = join(corruptDir, 'bad-ref-avg.bin');
    writeFileSync(badRefAvgPath, badRefAvg);
    expect(() => IndexReader.open(badRefAvgPath)).toThrow(/skill_index_incompatible|damaged/i);

    // 5b: phraseRef pointing to another skill's ref
    const badRef = new Uint8Array(validBytes);
    const prView = new DataView(badRef.buffer, sec.phraseRef![0], sec.phraseRef![1]);
    const pdView = new DataView(badRef.buffer, sec.phraseDoc![0], sec.phraseDoc![1]);
    const rdView = new DataView(badRef.buffer, sec.refDoc![0], sec.refDoc![1]);
    let patched = false;
    for (let u = 0; u < headerJson.n_phrases; u++) {
      const rp = prView.getUint32(u * 4, true);
      if (rp > 0) {
        const owner = pdView.getUint32(u * 4, true);
        for (let c = 0; c < headerJson.n_refs; c++) {
          if (rdView.getUint32(c * 4, true) !== owner) {
            prView.setUint32(u * 4, c + 1, true);
            patched = true;
            break;
          }
        }
        if (patched) break;
      }
    }
    expect(patched).toBe(true);
    const badRefPath = join(corruptDir, 'bad-pref.bin');
    writeFileSync(badRefPath, badRef);
    expect(() => IndexReader.open(badRefPath)).toThrow(/skill_index_incompatible|damaged/i);
  });

  test('F1 regressions: ordinary leaf two-word recall and lone-word silence (M<=16), trigger-only ref description isolation, and wrapped unbulleted When-to-use prose', async () => {
    // 1. Ordinary leaf skills (M<=16) match on two trigger words; one trigger word alone suggests nothing
    const home = tmp('skres-f1-leaf-home-');
    const root = tmp('skres-f1-leaf-dir-');
    mkdirSync(join(root, 'weather-check'), { recursive: true });
    writeFileSync(
      join(root, 'weather-check', 'SKILL.md'),
      [
        '---',
        'name: weather-check',
        'description: Local meteorological observations',
        'triggers:',
        '  - "is it going to rain"',
        '  - "umbrella today"',
        '  - "temperature outside"',
        '  - "wind advisory alert"',
        '  - "storm warning check"',
        '---',
        '# Weather Check',
        '',
      ].join('\n'),
    );
    mkdirSync(join(root, 'cluster-ops'), { recursive: true });
    writeFileSync(
      join(root, 'cluster-ops', 'SKILL.md'),
      [
        '---',
        'name: cluster-ops',
        'description: Infrastructure fleet automation',
        'triggers:',
        '  - "drain kubernetes node"',
        '  - "vacuum postgres table"',
        '  - "inspect ingress route"',
        '  - "restart worker daemon"',
        '  - "rotate secret bundle"',
        '  - "check replica lag"',
        '  - "scale compute pool"',
        '  - "prune container images"',
        '  - "audit firewall rules"',
        '  - "backup volume snapshot"',
        '---',
        '# Cluster Ops',
        '',
      ].join('\n'),
    );
    for (let i = 0; i < 60; i++) {
      mkdirSync(join(root, `filler-${i}`), { recursive: true });
      writeFileSync(join(root, `filler-${i}`, 'SKILL.md'), `---\nname: filler-${i}\ndescription: General catalog filler helper ${i}\n---\n`);
    }
    await buildSkillIndex({ catalog: 'f1leaf', dirs: [root], harness: 'openclaw' }, { home });
    for (const [query, expected] of [
      ['going to rain?', 'weather-check'],
      ['need an umbrella today', 'weather-check'],
      ['temperature outside', 'weather-check'],
      ['drain kubernetes', 'cluster-ops'],
    ] as const) {
      const res = await resolveSkills({ message: query, harness: 'openclaw', top_k: 3, min_match_strength: 'description' }, { home, catalogs: ['f1leaf'] });
      expect(res.output.suggestions[0]?.id).toBe(expected);
      expect(res.output.block_reason).toBeNull();
    }

    for (const query of ['rain?', 'need an umbrella', 'temperature', 'kubernetes']) {
      const res = await resolveSkills({ message: query, harness: 'openclaw', top_k: 3, min_match_strength: 'description' }, { home, catalogs: ['f1leaf'] });
      expect(res.output.suggestions).toEqual([]);
    }

    // 2. Trigger-only reference doc has empty description/body (never duplicates bullet #1 into description)
    const trigOnlyBullets = [
      '- maple tree',
      ...Array.from({ length: 15 }, (_, i) => `- lot a${i}`),
      '- orchid bloom',
      ...Array.from({ length: 15 }, (_, i) => `- lot b${i}`),
    ];
    const trigOnlyMd = ['## When to use', ...trigOnlyBullets, ''].join('\n');
    const parsedTrigOnly = parseReferenceDoc(trigOnlyMd, 'index');
    expect(parsedTrigOnly.description).toBe('');
    expect(parsedTrigOnly.body).toBe('');
    expect(parsedTrigOnly.triggers.length).toBe(32);
    expect(parsedTrigOnly.triggers).toContain('maple tree');
    expect(parsedTrigOnly.triggers).toContain('orchid bloom');

    const home2 = tmp('skres-f1-trigonly-home-');
    const root2 = tmp('skres-f1-trigonly-dir-');
    mkdirSync(join(root2, 'botanical-hub', 'references'), { recursive: true });
    writeFileSync(join(root2, 'botanical-hub', 'SKILL.md'), '---\nname: botanical-hub\ndescription: Miscellaneous field archive\n---\n# Botanical Hub\n');
    writeFileSync(join(root2, 'botanical-hub', 'references', 'index.md'), trigOnlyMd);
    for (let i = 0; i < 24; i++) {
      mkdirSync(join(root2, `pad-${i}`), { recursive: true });
      writeFileSync(join(root2, `pad-${i}`, 'SKILL.md'), `---\nname: pad-${i}\ndescription: Pad helper ${i}\n---\n`);
    }
    await buildSkillIndex({ catalog: 'f1trig', dirs: [root2], harness: 'openclaw' }, { home: home2 });
    const crossTwo = await resolveSkills({ message: 'maple orchid', harness: 'openclaw', top_k: 3, min_match_strength: 'description' }, { home: home2, catalogs: ['f1trig'] });
    expect(crossTwo.output.suggestions.map(s => s.id)).not.toContain('botanical-hub');

    // 3. Soft-wrapped unbulleted When-to-use prose joins into one phrase, and cap-skipped bullets do not leak continuations
    const wrappedProse = [
      '# Sky Guide',
      '',
      '## When to use',
      'Check when the user asks about outdoor',
      'skies or local visibility conditions.',
      '',
      'Trailing body paragraph outside triggers.',
      '',
    ].join('\n');
    const parsedWrappedProse = parseReferenceDoc(wrappedProse, 'sky-guide');
    expect(parsedWrappedProse.triggers).toContain('Check when the user asks about outdoor skies or local visibility conditions.');
    expect(parsedWrappedProse.triggers.join(' ')).not.toContain('Trailing body paragraph');
    expect(parsedWrappedProse.body).toContain('Trailing body paragraph outside triggers.');

    const nearCap = [
      '# Cap Guard',
      '',
      '## When to use',
      `- ${'alpha '.repeat(86).trim()}`,
      `- ${'beta '.repeat(10).trim()}`,
      '  leaked continuation words',
      '',
    ].join('\n');
    const parsedNearCap = parseReferenceDoc(nearCap, 'cap-guard');
    expect(parsedNearCap.triggers.join(' ')).not.toContain('leaked continuation words');
  });
});
