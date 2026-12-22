// Guard self-test fixture (known-GOOD): generated static release-notice prose table
// produced by scripts/build-behavior-changes.ts may mention db.connect() / db.getConnection().
export const RELEASED_BEHAVIOR_CHANGES = [
  {
    since: '0.60.876.0',
    id: 'fixture_notice',
    text: 'module-singleton db.connect() and db.getConnection() prose in generated data',
  },
] as const;
