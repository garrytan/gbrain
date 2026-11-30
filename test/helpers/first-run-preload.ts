/**
 * GST-4182 A5b/A5c: a fresh `gbrain init` finishes its setup migrations and
 * runs a memory check on a throwaway brain (src/commands/init-first-value.ts),
 * about five seconds on top of every new brain. Hundreds of tests create a
 * brain for something else, so the test run skips that step, as an init
 * before A5b did: the setup migrations stay pending with init's "Finish setup"
 * line, and no check brain is made. Child processes inherit it. The tests of
 * the step itself unset it (test/init-first-value.test.ts,
 * test/setup-migrations.test.ts, test/e2e/init-first-value-postgres.test.ts).
 */
process.env.GBRAIN_INIT_SKIP_FIRST_RUN = '1';
