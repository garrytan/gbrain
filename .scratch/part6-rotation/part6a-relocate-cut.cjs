// Historical scratch tool; read before use. Hard-coded old paths require replacement. Never rerun blindly.
const fs=require('fs'),ts=require('/code/garrytan/part6a-cut/node_modules/typescript');
let wanted=new Set([...JSON.parse(fs.readFileSync('/code/.plans/part6-successor/6a-classification-scope.json')).members,'advanceSourceCommit','recordHeldGenerationRow','readDoctorSources','writeManualLinkTransitions','writeLinkRelationshipState','renameSource']);let p='src/core/postgres-engine.ts',s=fs.readFileSync(p,'utf8'),ast=ts.createSourceFile(p,s,99,true),cls=ast.statements.find(x=>ts.isClassDeclaration(x)&&x.name.text==='PostgresEngine'),methods=cls.members.filter(x=>x.name&&wanted.has(x.name.getText(ast)));if(methods.length!==47)throw Error('count '+methods.length);let body=methods.map(x=>x.getText(ast)).join('\n');for(let m of [...methods].reverse())s=s.slice(0,m.getStart(ast))+s.slice(m.end);s+=`
// Preserve the engine receiver through the established facade descriptor pattern.
class Part6aPostgresMembers {
  declare private readonly engineSql: SqlExecutor;
  declare private readonly autocommitSql: SqlExecutor;
  declare private readonly cliReads: ReturnType<typeof unscopedExecutor>;
  declare private readonly preparationRead: <T>(fn: (exec: SqlExecutor) => Promise<T>, unbounded?: boolean) => Promise<T>;
  declare private readonly engineSqlRead: <T>(fn: (exec: SqlExecutor) => Promise<T>) => Promise<T>;
${body}
}
interface Part6aPostgresMembers extends BrainEngine {}
export interface PostgresEngine extends Pick<Part6aPostgresMembers, keyof Part6aPostgresMembers> {}
Object.defineProperties(PostgresEngine.prototype, Object.fromEntries(Object.entries(Object.getOwnPropertyDescriptors(Part6aPostgresMembers.prototype)).filter(([name]) => name !== 'constructor')));
`;fs.writeFileSync(p,s);console.log('moved',methods.length)
