import sys
src,dst=sys.argv[1],sys.argv[2]
s=open(src).read()
marker="    scenario('raw JSON with a __proto__ member is compared"
new='''    scenario('PROBE links to a deleted target', undefined, async w => {
      const before = (await w.primary.getLinks('people/alice-example')).map(l => l.to_slug).sort();
      await w.rust.softDeletePage('companies/widget-co', { sourceId: 'default' });
      const plan = await inHome(w, () => planFailback(w.deps));
      const done = await inHome(w, () => runFailback(w.deps, plan.plan_hash));
      const gone = { sourceId: 'default', includeDeleted: true };
      const row = await w.primary.getPage('companies/widget-co', gone);
      const rows = await w.primary.executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM links WHERE to_page_id IN (SELECT id FROM pages WHERE slug='companies/widget-co')`);
      let restored: unknown = null; let after: unknown = null;
      if (row) { restored = await w.primary.restorePage('companies/widget-co', { sourceId: 'default' }); after = (await w.primary.getLinks('people/alice-example')).map(l => l.to_slug).sort(); }
      console.log('PROBE ' + JSON.stringify({ state: done.failback!.state, linksBefore: before, targetRowKept: !!row, linkRowsToTarget: rows[0]?.n, restored, aliceLinksAfterRestore: after, aliceLinksNow: (await w.primary.getLinks('people/alice-example')).map(l => l.to_slug).sort() }));
    }, 180_000);

'''
assert marker in s
open(dst,'w').write(s.replace(marker,new+marker,1))
