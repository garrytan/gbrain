const root = process.env.C1_FAILURE_REPO!;
const { migrations } = await import(`${root}/src/commands/migrations/index.ts`);
const target = migrations.find((m: any) => m.version === '0.53.0');
if (!target) throw new Error('missing controlled migration');
target.orchestrator = async () => ({ version: '0.53.0', status: 'partial', phases: [{name:'content-checkpoints',status:'failed',detail:'controlled setup failure for exit-code comparison'}] });
