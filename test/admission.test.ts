import { describe, expect, it } from 'vitest'
import { assessUsage, earliestReset, type MemberUsage, type WindowUsage } from '../src/core/windows.js'
import { decideRoute } from '../src/core/decide.js'
import type { Candidate } from '../src/core/score.js'
import { RouterHost, usageFrom } from '../src/host.js'
import type { PluginContext } from '@paperclipai/plugin-sdk'
const now = new Date('2026-11-30T12:00:00Z')
const win = (usedPercent = 20, extra: Partial<WindowUsage> = {}): WindowUsage => ({ id: '5h', label: 'Five-hour', scope: null, windowSeconds: 18000, resetsAt: '2026-11-30T15:00:00Z', usedPercent, remainingPercent: 100-usedPercent, limitReached: false, allowed: true, ...extra })
const usage = (...limits: WindowUsage[]): MemberUsage => ({ status: 'ok', checkedAt: now.toISOString(), limits: limits.length ? limits : [win()] })
const member = (memberId: string, observed: MemberUsage | undefined = usage()) => ({memberId, model:'test',provider:'codex',usage:observed})
const route = (candidates: Candidate[] = [member('a')], pin?: string, threshold = 85) => decideRoute({ request: { candidates, memberOrder:['unauthorized','a','b'], lastMemberId:null, pinnedMemberId:pin }, task:{kind:'feature',tier:2,confidence:1,signals:[]},memory:new Set(),policy:{floorByTier:{1:1,2:2,3:3},modelTier:{test:2},expiryWeight:0,safetyMarginPercent:threshold},now })
describe('strict subscription admission', () => {
  it.each([['five-hour', [win(85),win(10,{id:'weekly',windowSeconds:604800})]], ['weekly',[win(10),win(85,{id:'weekly',windowSeconds:604800})]]])('enforces %s window at threshold', (_, windows) => { expect(route([member('a',usage(...windows)),member('b')])).toMatchObject({kind:'selected',memberId:'b'}) })
  it.each([0,1,20,84.99])('admits fresh usage below 85%%: %s', fill => expect(route([member('a',usage(win(fill)))])).toMatchObject({kind:'selected',memberId:'a'}))
  it.each([85,90,99,100,110])('defers at/above threshold: %s', fill => expect(route([member('a',usage(win(fill)))])).toMatchObject({kind:'exhausted'}))
  it.each([{allowed:false},{limitReached:true},{usedPercent:100,remainingPercent:50},{usedPercent:null,remainingPercent:0},{remaining:0},{usedPercent:null,remainingPercent:null,used:100,limit:100}])('honors provider hard-limit representation %j', extra => expect(route([member('a',usage(win(20,extra)))])).toMatchObject({kind:'exhausted'}))
  it('preserves explicit allowed false through normalization', () => { const u=usageFrom({status:'ok',checkedAt:now.toISOString(),limits:[{...win(20),windowDurationSeconds:18000,allowed:false}]}); expect(u?.limits[0]?.allowed).toBe(false); expect(route([member('a',u)])).toMatchObject({kind:'exhausted'}) })
  it.each(['unsupported','unavailable','error'] as const)('defers %s observations', status => expect(route([member('a',{...usage(),status})])).toMatchObject({kind:'exhausted'}))
  it.each(['2026-11-30T11:58:59Z','2026-11-30T12:00:01Z','invalid'])('defers stale/future/invalid usage timestamp %s', checkedAt => expect(route([member('a',{...usage(),checkedAt})])).toMatchObject({kind:'exhausted'}))
  it('defers absent, empty, partially unknown and gate-only observations', () => {
    for (const u of [undefined,{...usage(),limits:[]},usage(win(),win(20,{usedPercent:null,remainingPercent:null,allowed:null,limitReached:null})),usage(win(20,{usedPercent:null,remainingPercent:null}))]) expect(route([{...member('a'),usage:u}])).toMatchObject({kind:'exhausted'})
  })
  it('waits for fresh observation after reset rather than guessing allowance', () => { expect(route([member('a',usage(win(10,{resetsAt:'2026-11-30T11:59:59Z'})))] )).toMatchObject({kind:'selected'}); expect(route([member('a',{...usage(win(10,{resetsAt:'2026-11-30T11:59:45Z'})),checkedAt:'2026-11-30T11:59:30Z'})])).toMatchObject({kind:'exhausted'}) })
  it('uses latest blocking reset within account and earliest readiness across accounts', () => {
    const a=usage(win(100),win(100,{id:'weekly',resetsAt:'2026-12-05T12:00:00Z',windowSeconds:604800})); const b=usage(win(100,{resetsAt:'2026-12-01T12:00:00Z'}));
    expect(assessUsage(a,now).retryAt).toBe('2026-12-05T12:00:00.000Z'); expect(earliestReset([a,b],now)?.toISOString()).toBe('2026-12-01T12:00:00.000Z')
  })
  it('never selects an account outside candidates or switches a missing/exhausted pin', () => {
    expect(route()).toMatchObject({kind:'selected',memberId:'a'}); expect(route([member('a'),member('b')],'missing')).toMatchObject({kind:'exhausted'}); expect(route([member('a',usage(win(100))),member('b')],'a')).toMatchObject({kind:'exhausted'}); expect(route([])).toMatchObject({kind:'exhausted'})
  })
  it('retains a healthy pin even when fairness points elsewhere', () => expect(route([member('a'),member('b')],'a')).toMatchObject({kind:'selected',memberId:'a'}))
  it('ignores paid overage and code-review windows for ordinary Codex tasks; includes unknown scope limits', () => {
    expect(route([member('a',usage(win(),win(100,{scope:'overage'}),win(100,{scope:'code_review'})))])).toMatchObject({kind:'selected'});
    expect(route([member('a',usage(win(),win(100,{scope:'unrecognized-feature'})))])).toMatchObject({kind:'exhausted'});
    expect(route([member('a',usage(win(100),win(0,{scope:'overage'})))])).toMatchObject({kind:'exhausted'})
  })
  it('uses configured pool threshold including below plugin fallback', () => {expect(route([member('a',usage(win(60)))],undefined,50)).toMatchObject({kind:'exhausted'});expect(route([member('a',usage(win(86)))],undefined,90)).toMatchObject({kind:'selected'})})
  it('fails closed on malformed policy', () => expect(route([member('a')],undefined,NaN)).toMatchObject({kind:'exhausted'}))
})
const fixture = () => {
  const state=new Map<string,unknown>(); let config:Record<string,unknown>={};
  const context = {config:{get:async()=>config},state:{get:async(s:{scopeId:string,stateKey:string})=>state.get(`${s.scopeId}:${s.stateKey}`)??null,set:async(s:{scopeId:string,stateKey:string},v:unknown)=>{state.set(`${s.scopeId}:${s.stateKey}`,v)}},issues:{get:async()=>null}} as unknown as PluginContext
  const input={companyId:'personal-company',agentId:'a',taskKey:'t',now:now.toISOString(),thresholdPercent:85,request:{candidates:[member('a')],memberOrder:['a'],lastMemberId:null}}
  return {state,context,input,setConfig:(c:Record<string,unknown>)=>{config=c}}
}
describe('cooldown and dry-run safety',()=>{
  it('persists quota holds across worker restart, company scoped; no error content stored',async()=>{
    const f=fixture(), h=new RouterHost(f.context); await h.recordRunFailure(f.input.companyId,'a','t','not retained','provider_quota','2026-11-30T11:59:00Z');
    expect(await new RouterHost(f.context).decide(f.input)).toMatchObject({kind:'exhausted'});
    expect(await h.decide({...f.input,companyId:'other-company'})).toMatchObject({kind:'selected'});
    expect([...f.state.values()].some(v=>JSON.stringify(v).includes('not retained'))).toBe(false)
  })
  it('holds on rate-limit errors without guessing an account or reset',async()=>{const f=fixture(),h=new RouterHost(f.context);await h.recordRunFailure(f.input.companyId,'a',undefined,'429 Too Many Requests',undefined,'2026-11-30T11:59:00Z');expect(await h.decide(f.input)).toMatchObject({kind:'exhausted'})})
  it('requires acknowledgement after hold, not future; then fresh eligible usage',async()=>{
    const f=fixture(),h=new RouterHost(f.context);await h.recordRunFailure(f.input.companyId,'a','t',undefined,'provider_quota','2026-11-30T11:59:00Z');
    for(const value of ['2026-11-30T11:58:00Z','2026-12-01T12:00:00Z','invalid']) {f.setConfig({cooldownClearedAt:value});expect(await h.decide(f.input)).toMatchObject({kind:'exhausted'})}
    f.setConfig({cooldownClearedAt:'2026-11-30T11:59:45Z'});expect(await h.decide(f.input)).toMatchObject({kind:'selected'});
    expect(await h.decide({...f.input,request:{...f.input.request,candidates:[member('a',{...usage(),checkedAt:'2026-11-30T11:59:30Z'})]}})).toMatchObject({kind:'exhausted'})
  })
  it('never lets duplicate/older events shorten a persisted hold',async()=>{const f=fixture();for(const at of ['2026-11-30T11:59:30Z','2026-11-30T11:58:00Z','2026-11-30T11:59:30Z'])await new RouterHost(f.context).recordRunFailure(f.input.companyId,'a','t',undefined,'provider_quota',at);expect(f.state.get(`${f.input.companyId}:provider-admission-hold`)).toBe('2026-11-30T11:59:30.000Z')})
  it('serializes concurrent hold writes without losing the later event',async()=>{const f=fixture(),h=new RouterHost(f.context);await Promise.all(['2026-11-30T11:59:30Z','2026-11-30T11:58:00Z'].map(at=>h.recordRunFailure(f.input.companyId,'a','t',undefined,'provider_quota',at)));expect(f.state.get(`${f.input.companyId}:provider-admission-hold`)).toBe('2026-11-30T11:59:30.000Z')})
  it('defers if cooldown state cannot be read',async()=>{const f=fixture();f.context.state.get=async()=>{throw Error('unavailable')};expect(await new RouterHost(f.context).decide(f.input)).toMatchObject({kind:'exhausted'})})
  it('retains an in-memory hold after a persistence failure',async()=>{const f=fixture(),h=new RouterHost(f.context);f.context.state.set=async()=>{throw Error('unavailable')};await expect(h.recordRunFailure(f.input.companyId,'a','t',undefined,'provider_quota','2026-11-30T11:59:00Z')).rejects.toThrow();expect(await h.decide(f.input)).toMatchObject({kind:'exhausted'})})
  it('dry run honors threshold and keeps the pin',async()=>{const f=fixture();f.setConfig({dryRun:true});const h=new RouterHost(f.context);expect(await h.decide({...f.input,request:{...f.input.request,candidates:[member('a',usage(win(100))),member('b')],memberOrder:['a','b']}})).toMatchObject({kind:'selected',memberId:'b'});expect(await h.decide({...f.input,request:{...f.input.request,pinnedMemberId:'a',candidates:[member('a',usage(win(100))),member('b')]}})).toMatchObject({kind:'exhausted'})})
})

describe('admission race and invalid observations',()=>{
  it('defers if a quota failure arrives during an issue lookup',async()=>{
    const f=fixture(),h=new RouterHost(f.context)
    let entered!:()=>void,release!:()=>void
    const started=new Promise<void>(r=>{entered=r}),gate=new Promise<void>(r=>{release=r})
    f.context.issues.get=async()=>{entered();await gate;return null}
    const pending=h.decide(f.input)
    await started
    await h.recordRunFailure(f.input.companyId,'a','t',undefined,'provider_quota','2026-11-30T12:00:00Z')
    release()
    expect(await pending).toMatchObject({kind:'exhausted'})
  })
  it.each([-1,NaN,Infinity])('never admits invalid usage metrics: %s', usedPercent=>{
    expect(route([member('a',usage(win(20,{usedPercent})))])).toMatchObject({kind:'exhausted'})
  })
  it('never silently drops malformed limits during normalization',()=>{
    for(const limits of [[win(),null],[{...win(),usedPercent:'20'}],[{...win(),allowed:'false'}]]){
      const normalized=usageFrom({status:'ok',checkedAt:now.toISOString(),limits})
      expect(route([member('a',normalized)])).toMatchObject({kind:'exhausted'})
    }
  })
})
