"use strict";
const crypto = require("node:crypto"),
  { parse } = require("pgsql-ast-parser");

const MAX_BYTES = 2 * 1024 * 1024;
const RULES = Object.freeze({
  PG001: ["error", "Destructive DROP", "Confirm dependencies, backups and rollback before dropping this object."],
  PG002: ["error", "TRUNCATE removes all rows", "Confirm the target and recovery plan; TRUNCATE can also lock related tables."],
  PG003: ["error", "Unbounded data change", "Add and verify an intentional WHERE clause, or document why every row must change."],
  PG004: ["error", "Column removal", "Check application reads, views, functions and rollback before dropping the column."],
  PG005: ["warning", "Rename dependency risk", "Coordinate application, view and function references before renaming."],
  PG006: ["warning", "Column type change may rewrite data", "Test on production-like data for your PostgreSQL version and inspect lock/rewrite behavior."],
  PG101: ["warning", "Index build may block writes", "For a live large table, evaluate CREATE INDEX CONCURRENTLY and its operational tradeoffs."],
  PG102: ["error", "Concurrent index inside transaction", "PostgreSQL does not allow CREATE INDEX CONCURRENTLY inside a transaction block."],
  PG103: ["warning", "Required column added without staged backfill", "Consider add nullable, backfill in bounded batches, then enforce NOT NULL."],
  PG900: ["information", "Review coverage incomplete", "Review this statement manually; the parser did not support or fully classify it."],
});
const SEVERITIES = new Set(["error", "warning", "information", "off"]);

function maskSql(source) {
  let out = source.split(""), i = 0, state = "code", tag = "", blockDepth=0;
  const blank = (n) => { if (out[n] !== "\n" && out[n] !== "\r") out[n] = " "; };
  while (i < source.length) {
    if (state === "code") {
      if (source.startsWith("--", i)) { blank(i); blank(i + 1); i += 2; state = "line"; continue; }
      if (source.startsWith("/*", i)) { blank(i); blank(i + 1); i += 2; blockDepth=1; state = "block"; continue; }
      if (source[i] === "'") { blank(i++); state = "single"; continue; }
      if (source[i] === '"') { blank(i++); state = "double"; continue; }
      if (source[i] === "$" ) {
        const m = source.slice(i).match(/^\$[A-Za-z_][A-Za-z0-9_]*\$|^\$\$/);
        if (m) { tag = m[0]; for (let x=0;x<tag.length;x++) blank(i+x); i += tag.length; state="dollar"; continue; }
      }
      i++; continue;
    }
    if (state === "line") { if (source[i] === "\n") state="code"; else blank(i); i++; continue; }
    if (state === "block") { if(source.startsWith("/*",i)){blank(i);blank(i+1);i+=2;blockDepth++;}else if (source.startsWith("*/",i)) { blank(i);blank(i+1);i+=2;if(--blockDepth===0)state="code"; } else { blank(i);i++; } continue; }
    if (state === "single") { blank(i); if(source[i]==="\\"&&i+1<source.length){blank(i+1);i+=2;}else if (source[i] === "'" && source[i+1] === "'") { blank(i+1);i+=2; } else if (source[i] === "'") { i++;state="code"; } else i++; continue; }
    if (state === "double") { blank(i); if (source[i] === '"' && source[i+1] === '"') { blank(i+1);i+=2; } else if (source[i] === '"') { i++;state="code"; } else i++; continue; }
    if (state === "dollar") { if (source.startsWith(tag,i)) { for(let x=0;x<tag.length;x++)blank(i+x);i+=tag.length;state="code"; } else { blank(i);i++; } }
  }
  return { masked: out.join(""), unterminated: state !== "code" && state !== "line", state };
}

function statementRanges(masked) {
  const ranges=[]; let start=0;
  // Keep the original right boundary: a quoted/dollar-quoted value is masked to
  // spaces and may legitimately be the final token before the semicolon.
  const add=end=>{let a=start;while(a<end&&/\s/.test(masked[a]))a++;if(masked.slice(a,end).trim())ranges.push({start:a,end});};
  for(let i=0;i<masked.length;i++)if(masked[i]===";"){add(i);start=i+1;} add(masked.length); return ranges;
}
function unwrap(node) { while(node?.type === "with") node=node.in; return node; }
function entity(node) {
  const n=node?.table||node?.from||node?.name||node?.names?.[0];
  if(!n)return "statement"; if(typeof n === "string")return n;
  return [n.schema,n.name].filter(Boolean).join(".")||"statement";
}
function fingerprint(ruleId, file, index, target, signature) {
  return crypto.createHash("sha256").update([ruleId,file||"",index,String(target||"").toLowerCase(),signature].join("\0")).digest("hex").slice(0,24);
}
function finding(ruleId, node, base, file, index, target, signature, overrides, baseline) {
  let severity = RULES[ruleId][0]; const override=overrides?.[ruleId]; if(SEVERITIES.has(override))severity=override;
  if(severity === "off")return null;
  const fp=fingerprint(ruleId,file,index,target,signature), suppression=baseline.find(x=>x?.fingerprint===fp&&typeof x.reason==="string"&&x.reason.trim());
  return { ruleId,severity,title:RULES[ruleId][1],message:RULES[ruleId][1],manualCheck:RULES[ruleId][2],start:base+(node?._location?.start||0),end:base+Math.max((node?._location?.end||1),(node?._location?.start||0)+1),target:String(target||"statement"),fingerprint:fp,suppressed:Boolean(suppression),suppressionReason:suppression?.reason?.trim()||null };
}
function hasConstraint(column,type){return (column?.constraints||[]).some(c=>c.type===type);}
function nestedStatements(node){if(node?.type!=="with")return [node];return [...(node.bind||[]).flatMap(x=>nestedStatements(x.statement)),...nestedStatements(node.in)];}
function reviewSql(source, options={}) {
  if(typeof source!=="string")throw Error("SQL source must be text.");
  if(Buffer.byteLength(source,"utf8")>MAX_BYTES)throw Error("Migration exceeds the 2 MB review limit.");
  const {masked,unterminated,state}=maskSql(source), ranges=statementRanges(masked), results=[], coverage=[];
  const overrides=Object.fromEntries(Object.entries(options.severityOverrides||{}).filter(([k,v])=>RULES[k]&&SEVERITIES.has(v))), baseline=Array.isArray(options.baseline)?options.baseline.slice(0,500):[];
  let inTransaction=false;
  if(unterminated)coverage.push({start:source.length-1,end:source.length,message:`Unterminated SQL ${state} region; review coverage is incomplete.`});
  ranges.forEach((range,index)=>{
    const raw=source.slice(range.start,range.end), clean=masked.slice(range.start,range.end),control=clean.replace(/\s+/g," ").trim().toUpperCase(); let statements;
    // Small lexical fallback for standard transaction delimiters the AST parser
    // does not uniformly support (notably END). The masked exact match prevents
    // strings/comments from changing transaction state.
    if(/^(BEGIN|BEGIN WORK|BEGIN TRANSACTION|START TRANSACTION)(\s+.*)?$/.test(control)){inTransaction=true;return;}
    if(/^(COMMIT|COMMIT WORK|COMMIT TRANSACTION|END|END WORK|END TRANSACTION|ROLLBACK|ROLLBACK WORK|ROLLBACK TRANSACTION)$/.test(control)){inTransaction=false;return;}
    try { statements=parse(raw,{locationTracking:true}); }
    catch(e) { coverage.push({start:range.start,end:range.end,message:"Unsupported or invalid PostgreSQL statement; manual review required.",detail:String(e.message).split("\n")[0].slice(0,180)}); const signature=crypto.createHash("sha256").update(clean.replace(/\s+/g," ").trim().toUpperCase()).digest("hex");const f=finding("PG900",null,range.start,options.file,index,"unsupported",signature,overrides,baseline);if(f)results.push(f); return; }
    for(const original of statements){
      const signature=crypto.createHash("sha256").update(clean.replace(/\s+/g," ").trim().toUpperCase()).digest("hex");
      const top=unwrap(original);
      if(original.type==="begin"||top.type==="begin"){inTransaction=true;continue;}
      if(["commit","rollback"].includes(original.type)||["commit","rollback"].includes(top.type)){inTransaction=false;continue;}
      for(const node of nestedStatements(original)){
      const base=range.start, target=entity(node), add=(id,n=node,t=target)=>{const f=finding(id,n,base,options.file,index,t,signature,overrides,baseline);if(f)results.push(f);};
      if(String(node.type).startsWith("drop "))add("PG001");
      if(node.type==="truncate table")add("PG002");
      if((node.type==="update"||node.type==="delete")&&!node.where)add("PG003");
      if(node.type==="alter table")for(const change of node.changes||[]){
        if(change.type==="drop column")add("PG004",change,entity(node)+"."+(change.column?.name||"column"));
        if(change.type==="rename column"||change.type==="rename table")add("PG005",change,entity(node));
        if(change.type==="alter column"&&change.alter?.type==="set type")add("PG006",change,entity(node)+"."+(change.column?.name||"column"));
        if(options.pro&&change.type==="add column"&&hasConstraint(change.column,"not null")&&!hasConstraint(change.column,"default"))add("PG103",change,entity(node)+"."+(change.column?.name?.name||"column"));
      }
      if(options.pro&&node.type==="create index"){
        if(node.concurrently&&inTransaction)add("PG102"); else if(!node.concurrently)add("PG101");
      }
      }
    }
  });
  return {tool:"Migration Guardrail",dialect:"PostgreSQL",file:options.file||null,statementCount:ranges.length,findings:results.filter(x=>!x.suppressed),suppressed:results.filter(x=>x.suppressed),coverage,complete:coverage.length===0,notice:"Static review cannot prove a migration safe. Results depend on PostgreSQL version, schema, data and deployment conditions."};
}
function toMarkdown(report){
  const lines=["# Migration Guardrail report","",`- Files reviewed: ${report.files?.length||1}`,`- Findings: ${report.findings.length}`,`- Suppressed with reason: ${report.suppressed.length}`,`- Coverage warnings: ${report.coverage.length}`,"","> Static review cannot prove a migration safe for your PostgreSQL version, schema, data or workload.",""];
  if(report.findings.length){lines.push("## Findings","");for(const f of report.findings)lines.push(`- **${f.severity.toUpperCase()} ${f.ruleId} — ${f.title}** (${f.sourceUri?`[open source](${f.sourceUri}#L${f.line||1})`:`${f.file||report.file||"active file"}:${f.line||"?"}`})`,`  - Target: \`${f.target}\``,`  - Manual check: ${f.manualCheck}`,`  - Baseline fingerprint: \`${f.fingerprint}\``);}
  if(report.coverage.length){lines.push("","## Coverage warnings","");for(const c of report.coverage)lines.push(`- ${c.file?c.file+": ":""}${c.message}`);}
  return lines.join("\n")+"\n";
}
module.exports={reviewSql,toMarkdown,maskSql,statementRanges,RULES,MAX_BYTES};
