import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

// Exercise the actual embedded workflow runtime without invoking main or using credentials.
const workflow=fs.readFileSync(new URL('../.github/workflows/square_access_check.yml',import.meta.url),'utf8');
const start=workflow.indexOf("          node --input-type=module <<'JS'\n");
assert.ok(start>=0);
const bodyStart=workflow.indexOf('\n',start)+1,end=workflow.indexOf('\n          JS',bodyStart);
assert.ok(end>bodyStart);
const runtime=workflow.slice(bodyStart,end).replace(/^          /gm,'').replace(/^await main\(\)\.catch\(.*$/m,'');
const app=await import('data:text/javascript;base64,'+Buffer.from(runtime).toString('base64'));
const now=Date.now(),destination='a'.repeat(64);
const packet=(id='123')=>({key:'post:'+id,post:{post_id:id,kind:'quiz',status:'reported_open',
  source_kind:'square',discovery_kind:'square',url:'https://www.binance.com/en/square/post/'+id,
  published_at:new Date(now-86400000).toISOString(),expires_at:new Date(now+3600000).toISOString(),
  published_codes:[],question:'Test'}});
const recordKey=candidate=>destination+':'+candidate.key;

test('standalone codes cannot enter discovery results, outbox, public feed or delivery order',()=>{
  assert.match(workflow,/worker: \[posts, authors, live, community\]/);
  for(const status of ['unverified_code','reported_open']) {
    const code={key:'code:ABCD1234',post:{...packet().post,kind:'code',status,published_codes:['ABCD1234']}};
    const snapshot={reported_open:[code.post],other_candidates:[code.post]};
    const entries={[code.key]:{candidate:code,observed_at:now}};
    assert.equal(app.isEligiblePost(code.post,now),false);
    assert.deepEqual(app.publishCandidates(snapshot,now),[]);
    assert.deepEqual(app.compactOutbox(entries,{},now),{});
    assert.deepEqual(app.compactPublicFeed(entries,now),{});
    assert.deepEqual(app.orderDeliveryCandidates([code]),[]);
    assert.throws(()=>app.formatTelegramPost(code.post),/disabled/);
  }
});

test('discovery funnel summary counts unique posts, duplicates and source stages',()=>{
  const funnel={records_seen:5,unique_post_ids:new Set(['1','2','3']),marker_matches:3,
    red_envelope_metadata:2,normalized_packets:2,reported_open:1,
    status_counts:{reported_open:1,unknown:1},
    by_source:{'square:global:ru:type1:page1':{records_seen:3,marker_matches:2,
      red_envelope_metadata:1,normalized_packets:1,reported_open:1,status_counts:{reported_open:1}},
      author_profiles:{records_seen:2,marker_matches:1,red_envelope_metadata:1,
        normalized_packets:1,reported_open:0,status_counts:{unknown:1}}}};
  const result=app.summarizeDiscoveryFunnel(funnel,{eligible_candidates:1,originals_planned:2,
    originals_checked:2,originals_verified:1});
  assert.equal(result.records_seen,5);
  assert.equal(result.unique_post_ids,3);
  assert.equal(result.duplicate_ingest_occurrences,2);
  assert.equal(result.marker_matches,3);
  assert.equal(result.red_envelope_metadata,2);
  assert.equal(result.normalized_packets,2);
  assert.equal(result.reported_open,1);
  assert.equal(result.eligible_candidates,1);
  assert.equal(result.by_source.author_profiles.status_counts.unknown,1);
  assert.equal(result.originals_planned-result.originals_verified,1);
});
test('open packet/quiz remains eligible after 10 minutes; expired packets do not',()=>{
  const candidate=packet();
  assert.equal(app.isFreshPost(candidate.post,now),false);
  assert.equal(app.isEligiblePost(candidate.post,now),true);
  assert.equal(app.isEligiblePost({...candidate.post,expires_at:new Date(now-1).toISOString()},now),false);
  assert.equal(app.isEligiblePost({...candidate.post,status:'run_out'},now),false);
});

test('original diagnostics distinguish absent metadata, status and changed identity',()=>{
  const candidate=packet();
  assert.equal(app.originalRecheckReason(candidate,null,now),'packet_metadata_missing');
  for(const status of ['expired','run_out','unknown'])
    assert.equal(app.originalRecheckReason(candidate,{...candidate.post,status},now),'original_status_'+status);
  candidate.post.packet_id='old';candidate.post.packet_code='ABCD1234';
  assert.equal(app.originalRecheckReason(candidate,{...packet().post,packet_id:'new'},now),'packet_id_changed');
  assert.equal(app.originalRecheckReason(candidate,{...packet().post,packet_code:'WXYZ1234'},now),'packet_code_changed');
  assert.equal(app.originalRecheckReason(candidate,packet().post,now),null,'omitted anonymous identity is not a changed packet');
});

test('stale rejections back off, including legacy records; sent and uncertain stay protected',()=>{
  const key=recordKey(packet()),state={items:{[key]:{state:'skipped_stale',updated_at:now}}};
  assert.equal(app.deliverySkipReason(state,[key],now+2*60000),'original_recheck_cooldown');
  assert.equal(app.deliverySkipReason(state,[key],now+15*60000),'previously_stale');
  state.items[key].retry_at=now+20*60000;
  assert.equal(app.deliverySkipReason(state,[key],now+16*60000),'original_recheck_cooldown');
  state.items[key].state='uncertain';
  assert.equal(app.deliverySkipReason(state,[key],now+86400000),'delivery_uncertain');
  state.items[key].state='sent';
  assert.equal(app.deliverySkipReason(state,[key],now+86400000),'already_sent');
  assert.equal(app.deliverySkipReason(state,[],now),null,'another post can proceed');
});

test('delivery order starts with a packet/quiz and keeps verified live alerts moving',()=>{
  const a=packet('123'),b=packet('456'),live={key:'live:789',post:{kind:'live'}};
  assert.deepEqual(app.orderDeliveryCandidates([live,a,b]).map(c=>c.key),[a.key,live.key,b.key]);
});

const clone=value=>JSON.parse(JSON.stringify(value));
function storageFixture(onWrite) {
  const waits=[],storage=new app.GitHubState({GITHUB_REPOSITORY:'owner/repo',GITHUB_REF_NAME:'test',GH_STATE_TOKEN:'offline'},async ms=>waits.push(ms));
  let remote={version:1,items:{},enabled_destination:null},writes=0,reads=0;
  storage.readLatest=async()=>{reads++;storage.sha='blob-'+reads;return clone(remote);};
  storage.request=async(method,body)=>{
    assert.equal(method,'PUT');writes++;
    const pending=JSON.parse(Buffer.from(body.content,'base64').toString('utf8'));
    return onWrite({writes,pending,commit:()=>{remote=clone(pending);}});
  };
  return {storage,waits,counts:()=>({writes,reads})};
}
const response=(status,body)=>new Response(JSON.stringify(body),{status});

test('GitHub HTTP 500 before commit reconciles history then retries successfully',async()=>{
  const f=storageFixture(({writes,commit})=>{
    if(writes===1)return response(500,{message:'temporary'});
    commit();return response(200,{content:{sha:'confirmed'}});
  });
  const state=await f.storage.load();state.items.receipt={state:'queued'};
  await f.storage.save(state,'offline test');
  assert.deepEqual(f.counts(),{writes:2,reads:2});
  assert.deepEqual(state.items.receipt,{state:'queued',identity_keys:[]});
  assert.deepEqual(f.waits,[1000]);
});

test('lost acknowledgment after committed write does not repeat that write',async()=>{
  const f=storageFixture(({commit})=>{commit();return response(500,{message:'ack lost'});});
  const state=await f.storage.load();state.items.receipt={state:'sending',claim_id:'one'};
  await f.storage.save(state,'claim before send');
  assert.deepEqual(f.counts(),{writes:1,reads:2});
  assert.equal(state.items.receipt.claim_id,'one');
});

test('unconfirmed repeated state failures stop after three writes',async()=>{
  const f=storageFixture(()=>response(503,{message:'unavailable'}));
  const state=await f.storage.load();state.items.receipt={state:'sending'};
  await assert.rejects(f.storage.save(state,'claim before send'),/persistence not confirmed after 3/);
  assert.equal(f.counts().writes,3);
});

test('state conflict merge preserves sent/uncertain receipts and removes legacy codes from active queues',()=>{
  const c=packet(),key=recordKey(c),code={key:'code:ABCD1234',post:{...c.post,kind:'code',status:'unverified_code'}};
  const base={version:1,items:{},enabled_destination:destination};
  const local={...clone(base),items:{[key]:{state:'sending',claim_id:'local'}},
    outbox:{[code.key]:{candidate:code,observed_at:now}},public_feed:{[code.key]:{candidate:code,observed_at:now}}};
  for(const status of ['sent','uncertain']) {
    const remote={...clone(base),items:{[key]:{state:status,claim_id:'other',message_id:'42'}}};
    const merged=app.mergeDeliveryState(base,local,remote);
    assert.equal(merged.items[key].state,status);
    assert.deepEqual(merged.outbox,{});assert.deepEqual(merged.public_feed,{});
  }
});

test('all supported language feeds are scanned every cycle without locale rotation',()=>{
  const languages=['ru','zh-CN','es','pt-BR','tr','fr','vi','id'];
  for(let round=0;round<3;round++) {
    assert.deepEqual(app.rotatingFeedLanguages(round*120000),languages);
    const tasks=app.buildDiscoveryFeeds('posts',round*120000);
    assert.ok(tasks.some(t=>t.tag==='square:global:type1:page1'));
    assert.ok(tasks.some(t=>t.tag==='square:global:type2:page1'));
    assert.ok(tasks.some(t=>t.tag==='square:discover'));
    for(const language of languages) {
      for(const page of [1,2]) {
        assert.ok(tasks.some(t=>t.tag==='square:global:'+language+':type1:page'+page));
        assert.ok(tasks.some(t=>t.tag==='square:global:'+language+':type2:page'+page));
        assert.ok(tasks.some(t=>t.tag==='square:discover:'+language+':page'+page));
      }
    }
    assert.ok(tasks.every(t=>!/(?:redpacketcode|cryptobox)/i.test(t.tag)));
    assert.ok(tasks.length<=80,'two-page all-language feed expansion remains bounded');
  }
});

test('fresh global heads run before archive pagination while every existing packet tag stays enabled',()=>{
  const tasks=app.buildDiscoveryFeeds('posts',0),page=t=>Number(t.tag.match(/:page(\d+)$/)?.[1]||1);
  const firstDeep=tasks.findIndex(t=>page(t)>1);
  assert.ok(firstDeep>0);
  assert.ok(tasks.slice(firstDeep).every(t=>page(t)>1));
  assert.ok(tasks[0].tag.includes(':type2:'));
  for(const tag of ['redpacket','redpacketgiveawaycampaign','binanceredpacket','redpacketmission','redpacketquiz','红包','giveaway']) {
    assert.ok(tasks.some(t=>t.tag===tag));
    assert.ok(!tasks.some(t=>t.tag===tag+':page2' || t.tag===tag+':page3'),tag+' keeps only the fresh first page');
  }
  assert.ok(tasks.some(t=>t.tag==='binance'));
  assert.ok(!tasks.some(t=>t.tag==='binance:page2'));
  assert.ok(tasks.some(t=>t.tag==='binance:page3'),'verified #binance page 3 stays enabled');
  assert.deepEqual(app.buildDiscoveryFeeds('authors',0),[]);
  assert.ok(app.buildDiscoveryFeeds('community',0).some(t=>t.language==='ar'));
});

test('original check slots reach strong packet hints before same-age emoji-only posts',()=>{
  const weak=Array.from({length:110},(_,i)=>({id:String(1000+i),date:now-60000,title:'🎁'}));
  const strong={id:'9999',date:now-60000,isAssociateRedEnvelop:true};
  const chosen=app.chooseMarkerPosts([...weak,strong],{},now);
  assert.equal(chosen.length,96);
  assert.equal(chosen[0].id,strong.id);
  assert.ok(!app.chooseMarkerPosts([strong],{[strong.id]:now-60000},now).length,'recent checks still cool down');
});

test('local packet phrases are discovery hints while code-only text stays ineligible',()=>{
  for(const title of ['Sobre rojo','Pacote vermelho','Kırmızı paket','Enveloppe rouge','Lì xì','Angpao','紅包']) {
    const raw={id:'9999',title};
    assert.ok(app.searchMarkers(raw).includes('regional:packet'),title);
    assert.equal(app.normalize(raw,'test'),null,'words alone never verify a packet');
    assert.equal(app.isEligiblePost({kind:'code',status:'unverified_code',published_codes:['ABCD1234']}),false);
  }
});

test('personal following has no dedicated scan quota; global discoveries and active publishers fill the budget',()=>{
  const authors=[
    ...Array.from({length:150},(_,i)=>({uid:'active_'+String(i).padStart(5,'0'),last_packet_at:now-60000})),
    ...Array.from({length:220},(_,i)=>({uid:'discover_'+String(i).padStart(5,'0'),discovered:true,last_marker_at:now-60000})),
    ...Array.from({length:150},(_,i)=>({uid:'follow_'+String(i).padStart(5,'0'),followed:true}))
  ];
  const selected=app.chooseFastAuthors(authors,now);
  assert.equal(selected.length,320);
  assert.equal(new Set(selected.map(a=>a.uid)).size,320);
  assert.equal(selected.filter(a=>a.scan_reason==='active_packet_publisher').length,128);
  assert.equal(selected.filter(a=>a.scan_reason==='discovery').length,192);
  assert.equal(selected.filter(a=>a.scan_reason==='following').length,0);
});

test('outbox and public feed reserve capacity for fresh candidates with unknown reward valuation',()=>{
  const entries={};
  for(let i=0;i<200;i++) {
    const candidate=packet(String(30000+i));
    candidate.post.currency='USDT';
    candidate.post.available_amount=10;
    candidate.post.available_receivers=10;
    entries[candidate.key]={candidate,observed_at:now-1000-i};
  }
  for(let i=0;i<60;i++) {
    const candidate=packet(String(40000+i));
    candidate.post.currency='DOGE';
    candidate.post.available_amount=100;
    candidate.post.available_receivers=10;
    entries[candidate.key]={candidate,observed_at:now-i};
  }
  const outbox=app.compactOutbox(entries,{},now);
  const feed=app.compactPublicFeed(entries,now);
  assert.equal(Object.keys(outbox).length,200);
  assert.equal(Object.keys(feed).length,Math.min(Object.keys(entries).length,app.PUBLIC_FEED_LIMIT),'feed is bounded by its own, larger limit');
  assert.ok(outbox['post:40000'],'fresh unknown reward is retained in the reserve');
  assert.ok(feed['post:40049'],'the reserve keeps the 50 freshest unknown rewards');
  assert.ok(!outbox['post:40050'],'unknown rewards cannot overflow their reserved share');
});

test('outbox and public feed retain the highest verified stablecoin reward-per-place candidates',()=>{
  const entries={};
  for(let i=0;i<205;i++) {
    const candidate=packet(String(10000+i));
    candidate.post.currency='USDT';
    candidate.post.available_amount=i===0?100:0.1;
    candidate.post.available_receivers=10;
    entries[candidate.key]={candidate,observed_at:now-i};
  }
  const outbox=app.compactOutbox(entries,{},now);
  const feed=app.compactPublicFeed(entries,now);
  assert.equal(Object.keys(outbox).length,200);
  assert.equal(Object.keys(feed).length,Math.min(Object.keys(entries).length,app.PUBLIC_FEED_LIMIT));
  assert.ok(outbox['post:10000'],'best reward-per-place survives outbox compaction');
  assert.ok(feed['post:10000'],'best reward-per-place survives public-feed compaction');
  assert.ok(!outbox['post:10204'],'lowest-priority tail is trimmed first');
});

test('public feed holds more than 200 open posts and trims only above its own limit, keeping the best reward',()=>{
  assert.ok(app.PUBLIC_FEED_LIMIT>200,'the daily summary must not be capped at the old 200');
  const entries={},total=app.PUBLIC_FEED_LIMIT+25;
  for(let i=0;i<total;i++) {
    const candidate=packet(String(50000+i));
    candidate.post.currency='USDT';
    candidate.post.available_amount=i===0?100:0.1;
    candidate.post.available_receivers=10;
    entries[candidate.key]={candidate,observed_at:now-i};
  }
  const feed=app.compactPublicFeed(entries,now);
  assert.equal(Object.keys(feed).length,app.PUBLIC_FEED_LIMIT);
  assert.ok(feed['post:50000'],'best reward-per-place survives public-feed trimming');
  const small=Object.fromEntries(Object.entries(entries).slice(0,250));
  assert.equal(Object.keys(app.compactPublicFeed(small,now)).length,250,'250 open posts are all kept, not cut to 200');
});

// ---- USD-equivalent valuation of non-stable reward coins ----
const tick=(symbol,lastPrice,quoteVolume)=>({symbol,lastPrice:String(lastPrice),quoteVolume:String(quoteVolume)});
const marketTickers=()=>[tick('BTCUSDT',100000,5e9),tick('BNBUSDT',600,1e9),tick('ETHUSDT',4000,2e9),
  tick('DOGEUSDT',0.2,5e8),tick('SOLUSDT',200,9e8),tick('SOLBTC',0.002,100),tick('TINYUSDT',0.5,50),
  tick('ALTBNB',0.01,1000),...Array.from({length:120},(_,i)=>tick('COIN'+i+'USDT',1,1e6))];
const fmt=(post,lang)=>app.formatTelegramPost(post,lang).text;
const market=()=>app.buildUsdMarket(marketTickers(),now);
const coinPacket=(currency,amount,places,id='900')=>{const p=packet(id);
  return {...p,post:{...p.post,currency,available_amount:amount,available_receivers:places}};};

test('non-stable coins convert to USD via direct pairs, bridge pairs and best liquidity',()=>{
  const m=market();
  assert.equal(app.usdPrice('USDT',m).price,1);
  assert.equal(app.usdPrice('DOGE',m).price,0.2);
  assert.equal(app.usdPrice('SOL',m).route,'SOLUSDT','direct pair with the deepest market wins over BTC bridge');
  assert.ok(Math.abs(app.usdPrice('ALT',m).price-6)<1e-9,'ALTBNB * BNBUSDT');
  assert.equal(app.usdPrice('NOPE',m),null);
  assert.equal(app.usdPrice('DOGE',null),null);
});

test('valuation computes average in USD and flags thin markets',()=>{
  const m=market();
  const doge=app.valuation(coinPacket('DOGE',100,10).post,m);
  assert.ok(Math.abs(doge.avg_usd-2)<1e-9);assert.equal(doge.liquid,true);
  const tiny=app.valuation(coinPacket('TINY',100,10).post,m);
  assert.equal(tiny.liquid,false);
  assert.equal(app.valuation(coinPacket('NOPE',100,10).post,m),null);
  assert.equal(app.valuation(packet().post,m),null,'no amount, no valuation');
});

test('valuedPost does not mutate input and skips live alerts',()=>{
  const m=market(),c=coinPacket('DOGE',100,10);
  const v=app.valuedPost(c.post,m);
  assert.equal(c.post.valuation,undefined);assert.ok(v.valuation);
  const live={kind:'live'};assert.equal(app.valuedPost(live,m),live);
  assert.equal(app.valuedPost(c.post,null),c.post);
});

test('message shows coin and USD amounts, marks large only for liquid coins (RU/EN)',()=>{
  const m=market();
  const big=app.valuedPost(coinPacket('DOGE',100,10).post,m);
  const ru=fmt(big,'ru'),en=fmt(big,'en');
  assert.match(ru,/В среднем ≈ 10 DOGE \(≈ 2 \$\) на человека/);assert.match(ru,/Крупный пакет/);
  assert.match(en,/Average ≈ 10 DOGE \(≈ 2 \$\) per person/);assert.match(en,/Large packet/);
  const small=fmt(app.valuedPost(coinPacket('DOGE',10,10).post,m),'ru');
  assert.match(small,/\(≈ 0\.2 \$\)/);assert.doesNotMatch(small,/Крупный/);
  const thin=fmt(app.valuedPost(coinPacket('TINY',100000,10).post,m),'ru');
  assert.doesNotMatch(thin,/Крупный/);assert.doesNotMatch(thin,/\$\)/);assert.match(thin,/мало торгуется/);
  const unpriced=fmt(coinPacket('NOPE',100,10).post,'ru');
  assert.match(unpriced,/В среднем ≈ 10 NOPE на человека/);
  const usdt=fmt(coinPacket('USDT',20,10).post,'ru');
  assert.match(usdt,/≈ 2 \$ на человека/);assert.match(usdt,/Крупный/);
});

test('delivery order ranks liquid USD-equivalent rewards alongside stable coins',()=>{
  const m=market();
  const stable=coinPacket('USDT',30,10,'1'),doge=coinPacket('DOGE',500,10,'2'),thin=coinPacket('TINY',1e6,10,'3'),
    none=coinPacket('NOPE',1e6,10,'4');
  const items=[stable,doge,thin,none].map(c=>({...c,post:app.valuedPost(c.post,m)}));
  // DOGE: 500*0.2/10 = 10 $ > USDT 3 $; thin and unpriced coins fall back behind
  assert.deepEqual(app.orderDeliveryCandidates(items).map(c=>c.key).slice(0,2),[doge.key,stable.key]);
});

test('price loading falls back to second endpoint, validates data, and fails safely',async()=>{
  app.resetUsdMarketCache();
  const calls=[],good=new Response(JSON.stringify(marketTickers()),{status:200});
  const fetchImpl=async url=>{calls.push(url);return url.startsWith('https://api.binance.com')?new Response('x',{status:451}):good;};
  const m=await app.loadUsdMarket({fetchImpl,now:1000});
  assert.equal(m.source,'https://data-api.binance.vision');assert.equal(calls.length,2);
  await app.loadUsdMarket({fetchImpl:async()=>{throw new Error('must be cached');},now:2000});
  app.resetUsdMarketCache();
  await assert.rejects(app.loadUsdMarket({fetchImpl:async()=>new Response('[]',{status:200}),now:5000}),/unavailable/);
  await assert.rejects(app.loadUsdMarket({fetchImpl:async()=>{throw new Error('offline');},now:5000}),/unavailable/);
  app.resetUsdMarketCache();
});

// ---- small public feed file for the website ----
test('public feed file is small, worker-compatible, and skips unchanged writes',async()=>{
  const a=packet('810'),b=packet('811');
  const state={items:{big:{state:'sent'}},authors:Array.from({length:50},(_,i)=>({uid:'u'+i})),
    public_feed:{[a.key]:{candidate:a,observed_at:now},[b.key]:{candidate:b,observed_at:now-1000},
      'code:ZZZZ1234':{candidate:{key:'code:ZZZZ1234',post:{...a.post,kind:'code',published_codes:['ZZZZ1234']}},observed_at:now}}};
  const file=app.buildPublicFeedFile(state,now);
  assert.equal(file.version,1);assert.deepEqual(file.items,{});
  assert.deepEqual(Object.keys(file.public_feed).sort(),[a.key,b.key]);
  assert.equal(file.authors,undefined);assert.equal(file.outbox,undefined);
  const env={GITHUB_REPOSITORY:'o/r',GITHUB_REF_NAME:'main',GH_STATE_TOKEN:'t'};
  const calls=[];let remote=null;
  const fetchImpl=async(url,init={})=>{
    calls.push(init.method||'GET');
    if((init.method||'GET')==='GET')return remote?new Response(JSON.stringify({sha:'s1',content:remote}),{status:200}):new Response('{}',{status:404});
    const sent=JSON.parse(init.body);assert.match(sent.message,/\[skip ci\]/);remote=sent.content;return new Response('{}',{status:200});
  };
  assert.equal((await app.exportPublicFeed(env,state,{fetchImpl,now})).changed,true);
  assert.deepEqual(calls,['GET','PUT']);
  const minute=60000,c=packet('812');
  const withNew={...state,public_feed:{...state.public_feed,[c.key]:{candidate:c,observed_at:now}}};
  // only observed_at moved: no commit
  const moved={...state,public_feed:Object.fromEntries(Object.entries(state.public_feed).map(([k,e])=>[k,{...e,observed_at:now+minute}]))};
  assert.equal((await app.exportPublicFeed(env,moved,{fetchImpl,now:now+minute})).changed,false);
  // a real change is held back until 3 minutes after the previous write
  assert.equal((await app.exportPublicFeed(env,withNew,{fetchImpl,now:now+2*minute})).changed,false);
  assert.equal(calls.filter(m=>m==='PUT').length,1);
  assert.equal((await app.exportPublicFeed(env,withNew,{fetchImpl,now:now+4*minute})).changed,true);
  assert.equal(calls.filter(m=>m==='PUT').length,2);
  // an unchanged feed refreshes only after 30 minutes
  assert.equal((await app.exportPublicFeed(env,withNew,{fetchImpl,now:now+30*minute})).changed,false);
  assert.equal((await app.exportPublicFeed(env,withNew,{fetchImpl,now:now+35*minute})).changed,true);
  await assert.rejects(app.exportPublicFeed(env,state,{fetchImpl:async()=>new Response('x',{status:500}),now}),/HTTP 500/);
});

test('public feed export still throttles when GitHub omits inline content for files over 1 MB',async()=>{
  const state={items:{},public_feed:{[packet('840').key]:{candidate:packet('840'),observed_at:now}}};
  const env={GITHUB_REPOSITORY:'o/r',GITHUB_REF_NAME:'main',GH_STATE_TOKEN:'t'};
  const file=app.buildPublicFeedFile(state,now),calls=[];
  const fetchImpl=async(url,init={})=>{
    const method=init.method||'GET',accept=init.headers?.Accept||'';calls.push(method+(accept.includes('raw')?':raw':''));
    if(method==='GET' && accept.includes('raw'))return new Response(JSON.stringify(file),{status:200});
    if(method==='GET')return new Response(JSON.stringify({sha:'big',encoding:'none',size:1500000,content:''}),{status:200});
    return new Response('{}',{status:200});
  };
  // unchanged and written moments ago: must NOT commit again
  const result=await app.exportPublicFeed(env,state,{fetchImpl,now:now+60000});
  assert.equal(result.changed,false);
  assert.deepEqual(calls,['GET','GET:raw']);
});

// ---- total amount and competition (comments) when Square hides per-person figures ----
const totalPacket=(currency,amount,comments,id)=>{const p=coinPacket(currency,null,null,id);
  return {...p,post:{...p.post,available_amount:null,available_receivers:null,amount:String(amount),comments}};};

test('normalize keeps total amount and comment count',()=>{
  const post=app.normalize({id:'123456',commentCount:20,redEnvelop:{currency:'USDT',amount:'5',availableAmount:null,
    quiz:'q',type:1,isExpired:false,isRunOut:false,expiredTime:Date.now()+3600000}},'t');
  assert.equal(post.comments,20);assert.equal(post.amount,'5');assert.equal(post.available_amount,null);
  assert.equal(app.normalize({id:'123457',redEnvelop:{currency:'USDT',quiz:'q'}},'t').comments,null);
});

test('message shows total amount, competition estimate and honest wording (RU/EN)',()=>{
  const m=market();
  const low=app.valuedPost(totalPacket('USDT',5,5,'950').post,m);
  const ru=fmt(low,'ru'),en=fmt(low,'en');
  assert.match(ru,/Всего в пакете ≈ 5 \$/);assert.match(ru,/Square не показывает/);
  assert.match(ru,/Конкуренция \(грубая оценка\): 5 комментариев · ≈ 1 \$ на комментарий, не выплата/);assert.match(ru,/Сумма заметная относительно числа комментариев/);
  assert.match(en,/Total in the packet ≈ 5 \$/);assert.match(en,/per comment, not a payout/);assert.match(en,/Notable pool relative to comment count/);
  assert.doesNotMatch(ru,/на человека/);
  const crowded=fmt(app.valuedPost(totalPacket('USDT',5,500,'951').post,m),'ru');
  assert.match(crowded,/≈ 0\.01 \$ на комментарий, не выплата/);assert.doesNotMatch(crowded,/мало конкурентов/);
  const noComments=fmt(app.valuedPost(totalPacket('USDT',5,null,'952').post,m),'ru');
  assert.match(noComments,/Всего в пакете ≈ 5 \$/);assert.doesNotMatch(noComments,/Комментариев/);
  const doge=fmt(app.valuedPost(totalPacket('DOGE',100,10,'953').post,m),'ru');
  assert.match(doge,/Всего в пакете ≈ 100 DOGE \(≈ 20 \$\)/);assert.match(doge,/≈ 2 \$ на комментарий, не выплата/);
  const thin=fmt(app.valuedPost(totalPacket('TINY',100000,2,'954').post,m),'ru');
  assert.doesNotMatch(thin,/на комментарий, не выплата/);assert.doesNotMatch(thin,/мало конкурентов/);assert.match(thin,/мало торгуется/);
  const unpriced=fmt(app.valuedPost(totalPacket('NOPE',77,2,'955').post,m),'ru');
  assert.match(unpriced,/Всего в пакете ≈ 77 NOPE/);assert.doesNotMatch(unpriced,/\$\)/);
  assert.match(fmt(coinPacket('USDT',null,null,'956').post,'ru'),/Размер награды неизвестен/);
});

test('delivery ranking separates verified per-place rewards from total pools and ignores comments as payout math',()=>{
  const m=market();
  const exact=coinPacket('USDT',30,10,'960'),     // verified average 3 $ per remaining place
    smallPool=totalPacket('USDT',5,5,'961'),
    largePool=totalPacket('USDT',50,500,'962'),
    samePoolFewComments=totalPacket('USDT',10,5,'963'),
    samePoolManyComments=totalPacket('USDT',10,500,'965'),
    unknownComments=totalPacket('USDT',2,null,'964'),
    nothing=coinPacket('USDT',null,null,'966');
  samePoolFewComments.post.published_at=new Date(now-60000).toISOString();
  samePoolManyComments.post.published_at=new Date(now-1000).toISOString();
  const items=[nothing,smallPool,largePool,samePoolManyComments,unknownComments,samePoolFewComments,exact]
    .map(c=>({...c,post:app.valuedPost(c.post,m)}));
  const ordered=app.orderDeliveryCandidates(items).map(c=>c.key);
  assert.deepEqual(ordered.slice(0,5),[exact.key,largePool.key,samePoolManyComments.key,samePoolFewComments.key,smallPool.key]);
  assert.ok(ordered.indexOf(exact.key)<ordered.indexOf(largePool.key),'known per-place value outranks any total-pool estimate');
  assert.ok(ordered.indexOf(samePoolManyComments.key)<ordered.indexOf(samePoolFewComments.key),
    'equal total pools are ordered by freshness, not comment count');
  assert.ok(ordered.indexOf(unknownComments.key)<ordered.indexOf(nothing.key),'unknown stablecoin totals remain rankable; missing values stay last');
});

// ---- watchdog: private alerts and healthcheck ping ----
test('expiry countdown is localized, rounded up, and never shows expired or invalid deadlines',()=>{
  const base=Date.parse('2026-10-31T08:00:00.000Z');
  assert.equal(app.formatExpiryCountdown(new Date(base+17*60000).toISOString(),base,'ru'),'⏳ Осталось: 17 мин.');
  assert.equal(app.formatExpiryCountdown(new Date(base+65*60000).toISOString(),base,'ru'),'⏳ Осталось: 1 ч 5 мин.');
  assert.equal(app.formatExpiryCountdown(new Date(base+26*3600000).toISOString(),base,'ru'),'⏳ Осталось: 1 дн. 2 ч.');
  assert.equal(app.formatExpiryCountdown(new Date(base+17*60000).toISOString(),base,'en'),'⏳ Time left: 17 min');
  assert.equal(app.formatExpiryCountdown(new Date(base+65*60000).toISOString(),base,'en'),'⏳ Time left: 1 h 5 min');
  assert.equal(app.formatExpiryCountdown(new Date(base-1).toISOString(),base,'ru'),null);
  assert.equal(app.formatExpiryCountdown('not-a-date',base,'ru'),null);
});

test('equal-value opportunities with earlier expiry are delivered first without outranking higher reward tiers',()=>{
  const m=market();
  const perPlace=coinPacket('USDT',5,1,'968'); // $5 per remaining place
  const expiring=totalPacket('USDT',10,100,'967');
  const later=totalPacket('USDT',10,1,'966');
  expiring.post.expires_at=new Date(now+30*60*1000).toISOString();
  expiring.post.published_at=new Date(now-2*3600000).toISOString();
  later.post.expires_at=new Date(now+12*3600000).toISOString();
  later.post.published_at=new Date(now-5*60000).toISOString();
  const urgentHugePool=totalPacket('USDT',10000,1,'969');
  urgentHugePool.post.expires_at=new Date(now+5*60*1000).toISOString();
  const items=[later,urgentHugePool,expiring,perPlace].map(c=>({...c,post:app.valuedPost(c.post,m)}));
  const ordered=app.orderDeliveryCandidates(items).map(c=>c.key);
  assert.deepEqual(ordered,[perPlace.key,urgentHugePool.key,expiring.key,later.key],
    'per-place reward tier and total pool value stay primary; expiry urgency breaks equal-value ties');
});

test('watchdog findings cover errors, failed searches, price outage and silence',()=>{
  const hour=3600000,sentState=(ageH,seenH)=>({items:{a:{state:'sent',updated_at:now-ageH*hour},b:{state:'queued',updated_at:now}},
    public_feed:{x:{observed_at:now-seenH*hour}}});
  assert.deepEqual(app.watchdogFindings({},sentState(1,1),now),{});
  const f=app.watchdogFindings({last_error:'boom',workers:{posts:{status:'done'},live:{status:'failed'}},usd_prices:{ok:false,error:'HTTP 451'}},sentState(5,4),now);
  assert.deepEqual(Object.keys(f).sort(),['no_discovery','no_sends','prices_down','run_error','search_failed']);
  assert.match(f.search_failed,/live/);assert.match(f.no_sends,/5 ч/);
  assert.deepEqual(app.watchdogFindings({usd_prices:{ok:true}},{items:{},public_feed:{}},now),{},'empty history is not an outage');
});

test('watchdog throttles repeats, resends after cooldown and reports recovery once',()=>{
  const hour=3600000;
  let plan=app.planWatchdog({run_error:'e'},{},now);
  assert.equal(plan.messages.length,1);assert.match(plan.messages[0],/^⚠️/);
  const again=app.planWatchdog({run_error:'e'},plan.next,now+10*60000);
  assert.deepEqual(again.messages,[]);assert.equal(again.next.run_error.last_sent,now);
  assert.equal(app.planWatchdog({run_error:'e'},plan.next,now+hour+1).messages.length,1);
  const ok=app.planWatchdog({},plan.next,now+hour);
  assert.equal(ok.messages.length,1);assert.match(ok.messages[0],/^✅/);assert.deepEqual(ok.next,{});
  assert.deepEqual(app.planWatchdog({},ok.next,now+2*hour).messages,[]);
  assert.equal(app.planWatchdog({prices_down:'p'},{prices_down:{last_sent:now,active:true}},now+5*hour).messages.length,0,'price outage waits 6h');
});

test('runWatchdog is a no-op without settings, alerts privately, and persists only on change',async()=>{
  const base={GITHUB_REPOSITORY:'o/r',GITHUB_REF_NAME:'main',GH_STATE_TOKEN:'t'};
  const state={items:{},public_feed:{}},calls=[];
  const fetchImpl=async()=>{calls.push('x');return new Response('{}',{status:200});};
  assert.deepEqual(await app.runWatchdog(base,{},state,{fetchImpl,now}),{alerts:false,ping:false,sent:0});
  assert.equal(calls.length,0);
  // alert path
  let remote=null;const sent=[],puts=[];
  const gh=async(url,init={})=>{
    if(!String(url).includes('api.github.com'))return new Response('',{status:200});
    if((init.method||'GET')==='GET')return remote?new Response(JSON.stringify({sha:'s',content:remote}),{status:200}):new Response('{}',{status:404});
    puts.push(1);remote=JSON.parse(init.body).content;return new Response('{}',{status:200});
  };
  const telegram=async(env,method,payload)=>{sent.push(payload);return {ok:true,status:200};};
  const env={...base,TG_ALERT_CHAT_ID:'42'};
  const first=await app.runWatchdog(env,{last_error:'boom'},state,{fetchImpl:gh,telegram,now});
  assert.equal(first.sent,1);assert.equal(sent[0].chat_id,'42');assert.match(sent[0].text,/boom/);assert.equal(puts.length,1);
  const second=await app.runWatchdog(env,{last_error:'boom'},state,{fetchImpl:gh,telegram,now:now+60000});
  assert.equal(second.sent,0);assert.equal(puts.length,1,'no commit when nothing changed');
  const healthy=await app.runWatchdog(env,{},state,{fetchImpl:gh,telegram,now:now+120000});
  assert.equal(healthy.sent,1);assert.match(sent[1].text,/Восстановилось/);
  // healthcheck: success vs fail ping, strict URL
  const pings=[];const hc=async url=>{pings.push(String(url));return new Response('',{status:200});};
  const withPing={...base,HEALTHCHECK_URL:'https://hc-ping.com/abc-123'};
  await app.runWatchdog(withPing,{},state,{fetchImpl:hc,now});
  await app.runWatchdog(withPing,{last_error:'x'},state,{fetchImpl:hc,now});
  assert.deepEqual(pings,['https://hc-ping.com/abc-123','https://hc-ping.com/abc-123/fail']);
  const bad=await app.runWatchdog({...base,HEALTHCHECK_URL:'https://evil.example/x'},{},state,{fetchImpl:hc,now});
  assert.match(bad.ping_error,/hc-ping/);assert.equal(pings.length,2);
});

// ---- daily digest ----
const feedEntry=(c,observed=now)=>({candidate:c,observed_at:observed});
const dailyState=()=>{
  const q=totalPacket('USDT',5,5,'970'),crowded=totalPacket('USDT',5,500,'971'),doge=totalPacket('DOGE',100,10,'972'),
    none=coinPacket('USDT',null,null,'973'),old=totalPacket('USDT',9,1,'974');
  old.post.published_at=new Date(now-3*86400000).toISOString();
  return {items:{},public_feed:Object.fromEntries([q,crowded,doge,none,old].map(c=>[c.key,feedEntry(c)]))};
};

test('daily report is due once per UTC day after the report hour and respects claims',()=>{
  const at=h=>Date.UTC(2026,9,30,h,0,0),dest='d'.repeat(64),key=dest+':daily:2026-10-30';
  assert.equal(app.dailyReportDue({items:{}},dest,at(6)),null,'too early');
  assert.equal(app.dailyReportDue({items:{}},dest,at(7)),key);
  for(const state of ['sent','uncertain','sending'])assert.equal(app.dailyReportDue({items:{[key]:{state}}},dest,at(9)),null);
  assert.equal(app.dailyReportDue({items:{[key]:{state:'queued',retry_at:at(9)+1000}}},dest,at(9)),null,'cooldown after a definite failure');
  assert.equal(app.dailyReportDue({items:{[key]:{state:'queued',retry_at:at(9)-1}}},dest,at(9)),key);
  assert.equal(app.dailyReportDue({items:{[key]:{state:'sent'}}},dest,Date.UTC(2026,9,31,8)),dest+':daily:2026-10-31','next day is due again');
});

test('daily report ranks real per-place values ahead of total pools and never treats comments as payout',()=>{
  const m=market(),report=app.buildDailyReport(dailyState(),m,now);
  assert.equal(report.active,5);assert.equal(report.fresh,4,'three-day-old post is not new');
  assert.equal(report.known,4);
  // No fixture reports remaining places: rank by total USD pool, never total divided by comments.
  assert.deepEqual(report.top.map(p=>p.post_id),['972','974','970','971']);
  assert.equal(report.notable,0,'comment counts cannot create a per-place reward estimate');
  const ru=app.formatDailyReport(report,'ru').text,en=app.formatDailyReport(report,'en').text;
  assert.match(ru,/итоги суток/);assert.match(ru,/Новых пакетов и викторин за 24 ч: <b>4<\/b>/);
  assert.match(ru,/Весь пакет: 100 DOGE \(≈ 20 \$, не на человека\)/);
  assert.match(ru,/награда на место показывается отдельно/i);
  assert.equal(report.places_known,0);
  assert.match(ru,/Square не сообщает число мест/);assert.doesNotMatch(ru,/≥ 0\.50/,'unknown places must not read as zero qualifying posts');
  assert.match(app.formatDailyReport(report,'en').text,/cannot be estimated/);
  assert.match(en,/daily summary/);assert.match(en,/Total pool: 100 DOGE \(≈ 20 \$, not per person\)/);
  assert.match(en,/<a href="https:\/\/www\.binance\.com\/en\/square\/post\/\d+">post<\/a>/);
  assert.equal(app.buildDailyReport({items:{},public_feed:{}},m,now),null,'nothing to report, nothing is sent');
});

test('dust pools (a few cents in total) are never eligible, queued or kept in the public feed',()=>{
  const dust=totalPacket('USDC',0.00003,60,'7100'),few=totalPacket('USDT',0.05,3,'7101'),edge=totalPacket('USDT',0.1,3,'7102'),real=totalPacket('USDT',1,3,'7103');
  assert.equal(app.MIN_POOL_USD,0.1);
  assert.equal(app.isDustPool(dust.post),true);assert.equal(app.isDustPool(few.post),true);
  assert.equal(app.isDustPool(edge.post),false,'exactly 0.10 is not dust');assert.equal(app.isDustPool(real.post),false);
  assert.equal(app.isEligiblePost(dust.post,now),false);assert.equal(app.isEligiblePost(few.post,now),false);
  assert.equal(app.isEligiblePost(edge.post,now),true);assert.equal(app.isEligiblePost(real.post,now),true);
  // never drop what cannot be judged: unknown total, or a coin that cannot be priced as a dollar stablecoin
  const unknown=totalPacket('USDT',1,3,'7104');unknown.post.amount=null;
  const other=totalPacket('USDT',0.00003,3,'7105');other.post.currency='BNB';
  assert.equal(app.isEligiblePost(unknown.post,now),true);assert.equal(app.isEligiblePost(other.post,now),true);
  assert.deepEqual(app.publishCandidates({reported_open:[dust.post,few.post,real.post]},now).map(c=>c.key),[real.key]);
  const feed=app.compactPublicFeed(Object.fromEntries([dust,few,real].map(c=>[c.key,feedEntry(c)])),now);
  assert.deepEqual(Object.keys(feed),[real.key]);
});

test('affiliate message is due after every interval of counted receipts, relative to the last one sent',()=>{
  const dest='d1',I=app.AFFILIATE_INTERVAL;
  const counted=(from,n)=>Object.fromEntries(Array.from({length:n},(_,i)=>[dest+':p'+(from+i),{state:'sent',affiliate_counted:true,updated_at:from+i}]));
  assert.equal(app.affiliateProgress({items:counted(1000,I-1)},dest).due,null,'below the interval nothing is due');
  assert.deepEqual(app.affiliateProgress({items:counted(1000,I)},dest).due,{key:dest+':affiliate:1',sequence:1});
  // History without the marker and other destinations never count.
  const noise={...counted(1000,I-1),[dest+':old']:{state:'sent',updated_at:5},other:{state:'sent',affiliate_counted:true,updated_at:1500}};
  assert.equal(app.affiliateProgress({items:noise},dest).due,null);
});

test('affiliate messages resume after the interval was raised although many sequence numbers are already used',()=>{
  const dest='d1',items={};
  // 696 messages were sent under the old interval of 10; the old all-time milestone logic then never fired again.
  for(let n=1;n<=696;n++)items[dest+':affiliate:'+n]={kind:'affiliate',sequence:n,state:'sent',updated_at:n*10};
  for(let i=0;i<838;i++)items[dest+':p'+i]={state:'sent',affiliate_counted:true,updated_at:7000+i};
  const first=app.affiliateProgress({items},dest);
  assert.deepEqual(first.due,{key:dest+':affiliate:697',sequence:697});
  // once it is sent, the next one needs a full new interval, not a catch-up burst
  items[dest+':affiliate:697']={kind:'affiliate',sequence:697,state:'sent',updated_at:9000};
  assert.equal(app.affiliateProgress({items},dest).due,null);
  for(let i=0;i<app.AFFILIATE_INTERVAL;i++)items[dest+':q'+i]={state:'sent',affiliate_counted:true,updated_at:9001+i};
  assert.equal(app.affiliateProgress({items},dest).due.key,dest+':affiliate:698');
});

test('affiliate retry keeps its sequence number, and an uncertain send is never repeated',()=>{
  const dest='d1',now=100000,base={};
  for(let i=0;i<app.AFFILIATE_INTERVAL;i++)base[dest+':p'+i]={state:'sent',affiliate_counted:true,updated_at:10+i};
  const waiting={...base,[dest+':affiliate:1']:{kind:'affiliate',sequence:1,state:'queued',retry_at:now+60000,updated_at:5}};
  assert.equal(app.affiliateProgress({items:waiting},dest,now).due,null,'backoff not over yet');
  assert.deepEqual(app.affiliateProgress({items:waiting},dest,now+120000).due,{key:dest+':affiliate:1',sequence:1});
  const uncertain={...base,[dest+':affiliate:1']:{kind:'affiliate',sequence:1,state:'uncertain',updated_at:500}};
  assert.equal(app.affiliateProgress({items:uncertain},dest,now).due,null,'the uncertain send consumed the slot');
});

test('daily report says "at least" when the stored feed hit its cap',()=>{
  const entries={};
  for(let i=0;i<app.PUBLIC_FEED_LIMIT;i++) {const c=totalPacket('USDT',1,5,String(7000+i));entries[c.key]=feedEntry(c);}
  const capped=app.buildDailyReport({items:{},public_feed:entries},market(),now);
  assert.equal(capped.active,app.PUBLIC_FEED_LIMIT);assert.equal(capped.capped,true);
  assert.match(app.formatDailyReport(capped,'ru').text,new RegExp('Сейчас активны: <b>≥ '+app.PUBLIC_FEED_LIMIT+'</b>'));
  assert.match(app.formatDailyReport(capped,'ru').text,/достигла лимита хранения/);
  assert.match(app.formatDailyReport(capped,'en').text,/Active now: <b>≥ /);
  const below=app.buildDailyReport(dailyState(),market(),now);
  assert.equal(below.capped,false);assert.doesNotMatch(app.formatDailyReport(below,'ru').text,/≥ \d+<\/b>|лимита хранения/);
});

test('daily report shows the per-place count once Square reports remaining places',()=>{
  const rich=coinPacket('USDT',20,10,'980'),poor=coinPacket('USDT',1,10,'981'),state={items:{},
    public_feed:Object.fromEntries([rich,poor].map(c=>[c.key,feedEntry(c)]))};
  const report=app.buildDailyReport(state,market(),now);
  assert.equal(report.places_known,2);assert.equal(report.notable,1,'only the 2 $ per place post passes 0.50 $');
  const ru=app.formatDailyReport(report,'ru').text;
  assert.match(ru,/≥ 0\.50 \$: <b>1<\/b> \(число мест известно у 2\)/);
  assert.doesNotMatch(ru,/не сообщает число мест/);
});

test('publishDailyReport claims before sending, sends once and never throws into delivery',async()=>{
  const dest='d'.repeat(64),at=Date.UTC(2026,9,30,8,0,0),saves=[],sends=[];
  const state=dailyState();state.public_feed=Object.fromEntries(Object.entries(state.public_feed).map(([k,e])=>[k,{...e,observed_at:at}]));
  for(const e of Object.values(state.public_feed))e.candidate.post.expires_at=new Date(at+3600000).toISOString(),e.candidate.post.published_at=new Date(at-3600000).toISOString();
  state.enabled_destination='base';state.enabled_topic_signature=null;
  const configuration={base:'base',signature:null},stats={connection_failures:0,uncertain:0};
  const storage={save:async(s,reason)=>{saves.push([reason,s.items[dest+':daily:2026-10-30']?.state]);}};
  const send=async(env,chat,message)=>{sends.push(message);return {ok:true,message_id:'77'};};
  const args=[state,storage,{},'-100',configuration,dest,'ru',async()=>{},null,stats,market(),{send,now:at}];
  await app.publishDailyReport(...args);
  assert.deepEqual(saves.map(x=>x[1]),['sending','sent'],'claim persisted before the message goes out');
  assert.equal(sends.length,1);assert.equal(stats.daily_report_sent,1);
  await app.publishDailyReport(...args);
  assert.equal(sends.length,1,'second pump in the same day does nothing');
  // uncertain delivery is never retried
  const s2={...state,items:{}},stats2={connection_failures:0,uncertain:0};
  await app.publishDailyReport(s2,storage,{},'-100',configuration,dest,'ru',async()=>{},null,stats2,market(),
    {send:async()=>({ok:false,uncertain:true,error:'unclear'}),now:at});
  assert.equal(s2.items[dest+':daily:2026-10-30'].state,'uncertain');assert.equal(stats2.uncertain,1);
  assert.equal(app.dailyReportDue(s2,dest,at+3600000),null);
  // a failing store or send is reported, not thrown
  const s3={...state,items:{}},stats3={connection_failures:0,uncertain:0};
  await app.publishDailyReport(s3,{save:async()=>{throw new Error('github down');}},{},'-100',configuration,dest,'ru',async()=>{},null,stats3,market(),{send,now:at});
  assert.match(stats3.daily_report_error,/github down/);
  // wrong destination configuration sends nothing
  const s4={...state,items:{},enabled_destination:'other'};
  const before=sends.length;
  await app.publishDailyReport(s4,storage,{},'-100',configuration,dest,'ru',async()=>{},null,{connection_failures:0,uncertain:0},market(),{send,now:at});
  assert.equal(sends.length,before);
});

// ---- one commit for all search workers ----
test('enqueueSnapshots writes all workers in a single commit and keeps each worker status',async()=>{
  const proto=app.GitHubState.prototype,saved={readLatest:proto.readLatest,request:proto.request};
  const remote={version:1,items:{},enabled_destination:null};const commits=[];
  proto.readLatest=async function(){this.sha='s'+commits.length;return clone(remote);};
  proto.request=async function(method,body){
    const pending=JSON.parse(Buffer.from(body.content,'base64').toString('utf8'));
    commits.push(body.message);Object.assign(remote,clone(pending));
    return response(200,{content:{sha:'c'+commits.length}});
  };
  try {
    const env={GITHUB_REPOSITORY:'o/r',GITHUB_REF_NAME:'main',GH_STATE_TOKEN:'ghs_testtoken0123456789',GITHUB_RUN_ID:'77',GITHUB_RUN_ATTEMPT:'1'};
    const live={...packet('990').post,kind:'quiz'};
    const entries=[
      {worker:'posts',status:'done',snapshot:{reported_open:[packet('991').post],other_candidates:[]}},
      {worker:'authors',status:'done',snapshot:{reported_open:[packet('992').post],other_candidates:[],packet_authors:[{uid:'author-uid-0001',name:'a'}]}},
      {worker:'live',status:'failed',error:'boom',snapshot:{reported_open:[],other_candidates:[]}},
      {worker:'community',status:'done',snapshot:{reported_open:[live],other_candidates:[]}}];
    const results=await app.enqueueSnapshots(entries,env,async()=>{});
    assert.equal(commits.length,1,'one commit, not one per worker');assert.match(commits[0],/enqueue workers/);
    assert.deepEqual(results.map(r=>r.worker),['posts','authors','live','community']);
    const runs=remote.worker_runs['77:1'];
    assert.deepEqual(Object.fromEntries(Object.entries(runs).map(([w,r])=>[w,r.status])),{posts:'done',authors:'done',live:'failed',community:'done'});
    assert.match(runs.live.error,/boom/);
    const keys=Object.keys(remote.public_feed);
    assert.ok(['post:991','post:992','post:990'].every(k=>keys.includes(k)),'findings from every worker are kept');
    assert.deepEqual(remote.authors.map(a=>a.uid),['author-uid-0001']);
    // single-worker calls keep the old commit message and behaviour
    commits.length=0;
    await app.enqueueSnapshot({reported_open:[],other_candidates:[]},env,'posts','done',null,async()=>{});
    assert.deepEqual(commits,['Red Packet delivery: enqueue posts [skip ci]']);
    await assert.rejects(app.enqueueSnapshots([{worker:'nope',snapshot:{}}],env,async()=>{}),/Unknown search worker/);
  } finally {Object.assign(proto,saved);}
});

test('a worker whose findings cannot be applied is recorded as failed and the others still save',async()=>{
  const proto=app.GitHubState.prototype,saved={readLatest:proto.readLatest,request:proto.request};
  const remote={version:1,items:{},enabled_destination:null};let writes=0;
  proto.readLatest=async function(){this.sha='s';return clone(remote);};
  proto.request=async function(method,body){writes++;Object.assign(remote,clone(JSON.parse(Buffer.from(body.content,'base64').toString('utf8'))));return response(200,{content:{sha:'c'}});};
  try {
    const env={GITHUB_REPOSITORY:'o/r',GITHUB_REF_NAME:'main',GH_STATE_TOKEN:'ghs_testtoken0123456789',GITHUB_RUN_ID:'78',GITHUB_RUN_ATTEMPT:'1'};
    const poison={get reported_open(){throw new Error('corrupt findings');},other_candidates:[]};
    await app.enqueueSnapshots([
      {worker:'posts',status:'done',snapshot:{reported_open:[packet('993').post],other_candidates:[]}},
      {worker:'authors',status:'done',snapshot:poison},
      {worker:'live',status:'done',snapshot:{reported_open:[packet('994').post],other_candidates:[]}}],env,async()=>{});
    assert.equal(writes,1);
    const runs=remote.worker_runs['78:1'];
    assert.equal(runs.authors.status,'failed');assert.match(runs.authors.error,/corrupt findings/);
    assert.equal(runs.posts.status,'done');assert.equal(runs.live.status,'done');
    assert.ok(['post:993','post:994'].every(k=>k in remote.public_feed));
  } finally {Object.assign(proto,saved);}
});

test('importSearchResults saves four result files in one commit and marks a missing file failed',async()=>{
  const proto=app.GitHubState.prototype,saved={readLatest:proto.readLatest,request:proto.request};
  const remote={version:1,items:{},enabled_destination:null},commits=[];
  proto.readLatest=async function(){this.sha='s';return clone(remote);};
  proto.request=async function(method,body){commits.push(body.message);Object.assign(remote,clone(JSON.parse(Buffer.from(body.content,'base64').toString('utf8'))));return response(200,{content:{sha:'c'}});};
  const dir=fs.mkdtempSync(new URL('../',import.meta.url).pathname+'.tmp-results-');
  try {
    const env={GITHUB_REPOSITORY:'o/r',GITHUB_REF_NAME:'main',GH_STATE_TOKEN:'ghs_testtoken0123456789',GITHUB_RUN_ID:'80',
      GITHUB_RUN_ATTEMPT:'1',SQUARE_RESULT_DIR:dir};
    const file=(worker,id)=>fs.writeFileSync(dir+'/'+worker+'.json',JSON.stringify({version:1,worker,run_id:'80',run_attempt:1,status:'done',
      snapshot:{reported_open:[packet(id).post],other_candidates:[]}}));
    file('posts','995');file('authors','996');file('live','997');   // community.json is missing
    const result=await app.importSearchResults(env,async()=>{});
    assert.deepEqual(result.imported,['posts','authors','live']);assert.equal(result.errors.length,1);assert.equal(result.errors[0].worker,'community');
    assert.equal(commits.length,1);assert.match(commits[0],/enqueue workers/);
    const runs=remote.worker_runs['80:1'];
    assert.deepEqual(Object.fromEntries(Object.entries(runs).map(([w,r])=>[w,r.status])),{posts:'done',authors:'done',live:'done',community:'failed'});
    assert.ok(['post:995','post:996','post:997'].every(k=>k in remote.public_feed));
  } finally {Object.assign(proto,saved);fs.rmSync(dir,{recursive:true,force:true});}
});

// ---- delivery history on its own branch ----
const stateEnv=token=>({GITHUB_REPOSITORY:'o/r',GITHUB_REF_NAME:'main',GH_STATE_TOKEN:'ghs_'+token+'0123456789abcdef'});
const noWait=async()=>{};
const STATE_FILE='.redpacket/delivery.json';
function fakeGitHub(initial) {
  const branches=clone(initial),calls=[],objects={blobs:{},trees:{},commits:{}};let counter=0;
  const next=prefix=>prefix+(++counter),reply=(status,body)=>new Response(JSON.stringify(body??{}),{status});
  const fetchImpl=async(url,init={})=>{
    const u=new URL(url),method=init.method||'GET',path=u.pathname.replace('/repos/o/r',''),body=init.body?JSON.parse(init.body):null;
    calls.push(method+' '+path+(u.searchParams.get('ref')?'?ref='+u.searchParams.get('ref'):''));
    let m;
    if(method==='GET' && (m=path.match(/^\/contents\/(.+)$/))) {
      const file=branches[u.searchParams.get('ref')]?.[m[1]];
      if(!file)return reply(404,{message:'Not Found'});
      if(String(new Headers(init.headers).get('accept')).includes('raw'))return new Response(file.text,{status:200});
      return reply(200,{type:'file',sha:file.sha,encoding:'base64',content:Buffer.from(file.text).toString('base64')});
    }
    if(method==='PUT' && (m=path.match(/^\/contents\/(.+)$/))) {
      const branch=branches[body.branch];if(!branch)return reply(422,{message:'Branch not found'});
      const file=branch[m[1]];if(file && file.sha!==body.sha)return reply(409,{message:'sha mismatch'});
      branch[m[1]]={text:Buffer.from(body.content,'base64').toString('utf8'),sha:next('sha-')};
      return reply(200,{content:{sha:branch[m[1]].sha}});
    }
    if(method==='POST' && path==='/git/blobs'){const sha=next('blob-');objects.blobs[sha]=body.content;return reply(201,{sha});}
    if(method==='POST' && path==='/git/trees'){const sha=next('tree-');objects.trees[sha]=body.tree.map(e=>({path:e.path,blob:e.sha}));return reply(201,{sha});}
    if(method==='POST' && path==='/git/commits'){const sha=next('commit-');objects.commits[sha]={tree:body.tree,parents:body.parents};return reply(201,{sha});}
    if(method==='POST' && path==='/git/refs') {
      const name=body.ref.replace('refs/heads/','');if(branches[name])return reply(422,{message:'Reference already exists'});
      const tree=objects.trees[objects.commits[body.sha].tree];
      branches[name]=Object.fromEntries(tree.map(e=>[e.path,{text:objects.blobs[e.blob],sha:next('sha-')}]));
      return reply(201,{ref:body.ref});
    }
    throw new Error('unexpected request '+method+' '+path);
  };
  return {branches,calls,fetchImpl};
}
async function withFetch(fetchImpl,run) {
  const original=globalThis.fetch;globalThis.fetch=fetchImpl;
  try {return await run();} finally {globalThis.fetch=original;}
}
const historyState=()=>({version:1,items:{[destination+':post:1']:{state:'sent',post_id:'1',identity_keys:['post:1'],updated_at:now}},
  enabled_destination:destination});

test('state branch name defaults to "state" and can be overridden',()=>{
  assert.equal(app.stateBranch({}),'state');assert.equal(app.stateBranch({STATE_BRANCH:'history'}),'history');
});

test('history moves to the state branch once, keeps every record, leaves a safe marker and then writes only to the branch',async()=>{
  const original=historyState(),fake=fakeGitHub({main:{[STATE_FILE]:{text:JSON.stringify(original),sha:'old-sha'}}});
  await withFetch(fake.fetchImpl,async()=>{
    const storage=new app.GitHubState(stateEnv('migrate'),noWait),state=await storage.load();
    assert.deepEqual(state.items,original.items,'no delivery record is lost');assert.equal(state.enabled_destination,destination);
    assert.deepEqual(JSON.parse(fake.branches.state[STATE_FILE].text),original);
    const marker=JSON.parse(fake.branches.main[STATE_FILE].text);
    assert.ok(marker.retired);assert.deepEqual(marker.items,{});assert.equal(marker.enabled_destination,null,'old code cannot resume sending from the marker');
    state.items.other={state:'sent',post_id:'2',identity_keys:['post:2'],updated_at:now};
    await storage.save(state,'after move');
    assert.ok(JSON.parse(fake.branches.state[STATE_FILE].text).items.other);
    assert.ok(JSON.parse(fake.branches.main[STATE_FILE].text).retired,'the code branch is never written again');
  });
});

test('no migration when the state branch already has the history, or when there is no history at all',async()=>{
  const existing=fakeGitHub({main:{[STATE_FILE]:{text:'{"retired":"x","version":1,"items":{}}',sha:'m'}},state:{[STATE_FILE]:{text:JSON.stringify(historyState()),sha:'s'}}});
  await withFetch(existing.fetchImpl,async()=>{
    const state=await new app.GitHubState(stateEnv('existing'),noWait).load();
    assert.equal(Object.keys(state.items).length,1);
  });
  assert.ok(existing.calls.every(c=>c.startsWith('GET ')),'read-only: '+existing.calls.join(', '));
  const fresh=fakeGitHub({main:{}});
  await withFetch(fresh.fetchImpl,async()=>{
    const state=await new app.GitHubState(stateEnv('fresh'),noWait).load();
    assert.deepEqual(state.items,{});
  });
  assert.ok(fresh.calls.every(c=>c.startsWith('GET ')),'a fresh install writes nothing before the first save');
});

test('a missing state branch never restarts delivery from an empty history',async()=>{
  const retired=fakeGitHub({main:{[STATE_FILE]:{text:JSON.stringify({version:1,retired:'moved',items:{},enabled_destination:null}),sha:'m'}}});
  await withFetch(retired.fetchImpl,async()=>{
    await assert.rejects(new app.GitHubState(stateEnv('retired'),noWait).load(),/retired|refusing/);
  });
  assert.ok(retired.calls.every(c=>c.startsWith('GET ')));
  const damaged=fakeGitHub({main:{[STATE_FILE]:{text:'{not json',sha:'m'}}});
  await withFetch(damaged.fetchImpl,async()=>{
    await assert.rejects(new app.GitHubState(stateEnv('damaged'),noWait).load(),/not valid JSON/);
  });
  assert.ok(damaged.calls.every(c=>c.startsWith('GET ')));
  const wrong=fakeGitHub({main:{[STATE_FILE]:{text:JSON.stringify({version:2,items:{}}),sha:'m'}}});
  await withFetch(wrong.fetchImpl,async()=>{
    await assert.rejects(new app.GitHubState(stateEnv('wrong'),noWait).load(),/damaged/);
  });
});

test('migration also works when the state branch exists without the file',async()=>{
  const original=historyState(),fake=fakeGitHub({main:{[STATE_FILE]:{text:JSON.stringify(original),sha:'old'}},state:{}});
  await withFetch(fake.fetchImpl,async()=>{
    const state=await new app.GitHubState(stateEnv('emptybranch'),noWait).load();
    assert.deepEqual(state.items,original.items);
  });
  assert.deepEqual(JSON.parse(fake.branches.state[STATE_FILE].text),original);
  assert.ok(JSON.parse(fake.branches.main[STATE_FILE].text).retired);
});

// ---- daily squash of the state branch ----
function fakeBranchApi({message='Red Packet delivery: sent [skip ci]',tree=[{path:'.redpacket',type:'tree'}],moveOnRecheck=false,missing=false,tagMessage=null}={}) {
  const calls=[],commits={'head-old':{message,tree:{sha:'tree-1'},parents:[{sha:'p1'}]}};
  let branchHead='head-old',reads=0,tag=null,created=0;
  if(tagMessage!==null){commits['tag-commit']={message:tagMessage,tree:{sha:'tree-1'},parents:[]};tag='tag-commit';}
  const reply=(status,body)=>new Response(JSON.stringify(body??{}),{status});
  const fetchImpl=async(url,init={})=>{
    const method=init.method||'GET',path=new URL(url).pathname.replace('/repos/o/r',''),body=init.body?JSON.parse(init.body):null;
    calls.push(method+' '+path);
    let m;
    if(method==='GET' && path==='/git/ref/tags/state-snapshot')return tag?reply(200,{object:{sha:tag}}):reply(404);
    if(method==='GET' && path==='/git/ref/heads/state') {
      if(missing)return reply(404);
      reads++;if(moveOnRecheck && reads>1)branchHead='head-moved';
      return reply(200,{object:{sha:branchHead}});
    }
    if(method==='GET' && (m=path.match(/^\/git\/commits\/(.+)$/)))return commits[m[1]]?reply(200,commits[m[1]]):reply(404);
    if(method==='GET' && path==='/git/trees/tree-1')return reply(200,{tree});
    if(method==='POST' && path==='/git/commits'){const sha='snapshot-'+(++created);commits[sha]={message:body.message,tree:{sha:body.tree},parents:[]};calls.push(JSON.stringify(body));return reply(201,{sha});}
    if(method==='PATCH' && path==='/git/refs/heads/state'){branchHead=body.sha;calls.push(JSON.stringify(body));return reply(200,{});}
    if(method==='PATCH' && path==='/git/refs/tags/state-snapshot'){if(!tag)return reply(404);tag=body.sha;calls.push(JSON.stringify(body));return reply(200,{});}
    if(method==='POST' && path==='/git/refs'){tag=body.sha;calls.push(JSON.stringify(body));return reply(201,{});}
    throw new Error('unexpected '+method+' '+path);
  };
  const advance=()=>{branchHead='next-head';commits['next-head']={message:'Red Packet delivery: sent [skip ci]',tree:{sha:'tree-1'},parents:[{sha:'snapshot-1'}]};};
  return {calls,fetchImpl,advance,head:()=>branchHead,tag:()=>tag};
}
test('state branch squash is due once a day after 03:00 UTC',()=>{
  const at=(d,h)=>Date.UTC(2026,9,d,h,0,0);
  assert.equal(app.stateSquashDue('Red Packet delivery: sent',at(30,2)),false);
  assert.equal(app.stateSquashDue('Red Packet delivery: sent',at(30,3)),true);
  assert.equal(app.stateSquashDue('State snapshot 2026-10-30 [skip ci]',at(30,12)),false,'already done today');
  assert.equal(app.stateSquashDue('State snapshot 2026-10-30 [skip ci]',at(31,4)),true,'next day');
});

test('squash replaces the history with one parentless commit that has the same tree and remembers it with a tag',async()=>{
  const api=fakeBranchApi(),now2=Date.UTC(2026,9,30,5,0,0);
  const result=await app.squashStateHistory(stateEnv('squash'),{fetchImpl:api.fetchImpl,now:now2});
  assert.equal(result.squashed,true);
  const bodies=api.calls.filter(c=>c.startsWith('{')).map(c=>JSON.parse(c));
  assert.deepEqual(bodies[0],{message:'State snapshot 2026-10-30 [skip ci]',tree:'tree-1',parents:[]});
  assert.deepEqual(bodies[1],{sha:'snapshot-1',force:true},'branch moved to the snapshot');
  assert.equal(api.head(),'snapshot-1');assert.equal(api.tag(),'snapshot-1','today\'s snapshot is remembered');
});

test('squash happens once a day even though the branch head moves after every run',async()=>{
  const api=fakeBranchApi(),env=stateEnv('squash3'),morning=Date.UTC(2026,9,30,5,0,0);
  assert.equal((await app.squashStateHistory(env,{fetchImpl:api.fetchImpl,now:morning})).squashed,true);
  // the next publisher runs add commits on top of the snapshot; none of them may trigger another squash today
  for(const minutes of [3,6,60,600]) {
    api.advance();const before=api.calls.length;
    const again=await app.squashStateHistory(env,{fetchImpl:api.fetchImpl,now:morning+minutes*60000});
    assert.equal(again.squashed,false);assert.match(again.reason,/already squashed today/);
    assert.ok(api.calls.slice(before).every(c=>c.startsWith('GET ')),'read-only after the first squash of the day');
  }
  assert.equal(api.head(),'next-head','the later commits were left alone');
  // next UTC day: due again
  api.advance();
  assert.equal((await app.squashStateHistory(env,{fetchImpl:api.fetchImpl,now:Date.UTC(2026,9,31,4,0,0)})).squashed,true);
  // too early in the day: nothing is read at all
  const early=fakeBranchApi();
  assert.equal((await app.squashStateHistory(env,{fetchImpl:early.fetchImpl,now:Date.UTC(2026,9,30,2,0,0)})).reason,'too early');
  assert.equal(early.calls.length,0);
  // a snapshot already taken today (tag present) is respected from the very first read
  const done=fakeBranchApi({tagMessage:'State snapshot 2026-10-30 [skip ci]'});
  assert.equal((await app.squashStateHistory(env,{fetchImpl:done.fetchImpl,now:morning})).squashed,false);
  assert.ok(done.calls.every(c=>c.startsWith('GET ')));
});

test('squash never touches a missing branch, a branch without state data, or one that moved',async()=>{
  const at=Date.UTC(2026,9,30,5,0,0),env=stateEnv('squash2');
  const missing=fakeBranchApi({missing:true});
  assert.equal((await app.squashStateHistory(env,{fetchImpl:missing.fetchImpl,now:at})).squashed,false);
  const empty=fakeBranchApi({tree:[{path:'README.md',type:'blob'}]});
  await assert.rejects(app.squashStateHistory(env,{fetchImpl:empty.fetchImpl,now:at}),/state data is missing/);
  assert.ok(!empty.calls.some(c=>c.startsWith('PATCH')));
  const moved=fakeBranchApi({moveOnRecheck:true});
  assert.match((await app.squashStateHistory(env,{fetchImpl:moved.fetchImpl,now:at})).reason,/moved/);
  assert.ok(!moved.calls.some(c=>c.startsWith('PATCH')));
  await assert.rejects(app.squashStateHistory(env,{fetchImpl:async()=>new Response('{}',{status:500}),now:at}),/HTTP 500/);
});

test('public feed and watchdog files are written to the state branch',async()=>{
  const seen=[];
  const fetchImpl=async(url,init={})=>{
    const method=init.method||'GET';
    if(method==='GET'){seen.push('GET '+new URL(url).searchParams.get('ref'));return new Response('{}',{status:404});}
    seen.push('PUT '+JSON.parse(init.body).branch);return new Response('{}',{status:200});
  };
  await app.exportPublicFeed(stateEnv('feedbranch'),{items:{},public_feed:{}},{fetchImpl,now});
  assert.deepEqual(seen,['GET state','PUT state']);
  seen.length=0;
  await app.runWatchdog({...stateEnv('watchbranch'),TG_ALERT_CHAT_ID:'1'},{last_error:'boom'},{items:{},public_feed:{}},
    {fetchImpl,telegram:async()=>({ok:true,status:200}),now});
  assert.deepEqual(seen,['GET state','PUT state']);
});

const bigPost=(id,author,amount,currency='USDT')=>({...packet(id).post,kind:'packet',author_id:author,author:'n'+author,amount:String(amount),currency});

test('only stable pools of at least 5 USD mark an author as big; the record keeps the best and latest value',()=>{
  const candidates=[bigPost('1','bigauthor01',100),bigPost('2','smallauth01',4.99),bigPost('3','coinauthor1',500,'BNB'),
    bigPost('4','dustauthor1',0.00003),{post:{...packet('5').post}}].map(post=>post.post?post:{post});
  const updates=app.authorRewardUpdates(candidates,now);
  assert.deepEqual(updates.map(u=>u.uid),['bigauthor01']);
  const merged=app.mergeAuthors([{uid:'bigauthor01',name:'a',best_usd:100,last_big_at:now-1000}],[{uid:'bigauthor01',name:'a',best_usd:20,last_big_at:now-500}]);
  assert.equal(merged[0].best_usd,100);assert.equal(merged[0].last_big_at,now-500);
  assert.equal(app.mergeAuthors([{uid:'plainauth01',name:'p'}])[0].best_usd,undefined,'no empty reward fields');
});

test('authors with a recent big pool take the fast slots first and are due every minute, for 14 days',()=>{
  const authors=[
    ...Array.from({length:200},(_,i)=>({uid:'active_'+String(i).padStart(5,'0'),last_packet_at:now-60000,last_checked_at:now-3*60000})),
    {uid:'bigold_0001',last_packet_at:now-6*86400000,last_big_at:now-6*86400000,best_usd:50,last_checked_at:now-90000},
    {uid:'bigfresh_01',last_packet_at:now-60000,last_big_at:now-60000,best_usd:5,last_checked_at:now-30000},
    {uid:'bigexpired1',last_packet_at:now-20*86400000,last_big_at:now-20*86400000,best_usd:500,last_checked_at:now-90000}];
  const selected=app.chooseFastAuthors(authors,now);
  assert.equal(selected[0].uid,'bigold_0001','checked >60 s ago, so it is due and goes first');
  assert.ok(!selected.some(a=>a.uid==='bigfresh_01'),'checked 30 s ago is not due yet');
  assert.ok(!selected.slice(0,128).some(a=>a.uid==='bigexpired1'),'a 20-day-old record is no longer big');
  assert.equal(selected.filter(a=>a.scan_reason==='active_packet_publisher').length,128);
});

test('among unknown rewards, packets of authors with big pools are ordered first; known rewards still win',()=>{
  const plain=packet('10'),big=packet('11'),bigger=packet('12'),known=packet('13');
  big.post.author_best_usd=20;bigger.post.author_best_usd=80;
  known.post.currency='USDT';known.post.amount='2';
  const order=app.orderDeliveryCandidates([plain,big,known,bigger]).map(c=>c.key);
  assert.deepEqual(order.slice(0,4),['post:13','post:12','post:11','post:10']);
});

test('enqueueSnapshots stamps the author weight on that author’s other packets',async()=>{
  const proto=app.GitHubState.prototype,saved={readLatest:proto.readLatest,request:proto.request};
  const remote={version:1,items:{},enabled_destination:null};
  proto.readLatest=async function(){this.sha='s';return clone(remote);};
  proto.request=async function(method,body){Object.assign(remote,clone(JSON.parse(Buffer.from(body.content,'base64').toString('utf8'))));return response(200,{content:{sha:'c'}});};
  try {
    const env={GITHUB_REPOSITORY:'o/r',GITHUB_REF_NAME:'main',GH_STATE_TOKEN:'ghs_testtoken0123456789',GITHUB_RUN_ID:'78',GITHUB_RUN_ATTEMPT:'1'};
    const first={...bigPost('21','bigauthor01',50),published_at:new Date(now-60000).toISOString()};
    const hidden={...packet('22').post,kind:'packet',author_id:'bigauthor01',author:'nbigauthor01'};
    await app.enqueueSnapshot({reported_open:[first,hidden],other_candidates:[]},env,'authors','done',null,async()=>{});
    const author=remote.authors.find(a=>a.uid==='bigauthor01');
    assert.equal(author.best_usd,50);assert.ok(author.last_big_at>0);
    assert.equal(remote.public_feed['post:22'].candidate.post.author_best_usd,50);
    assert.equal(remote.outbox['post:22'].candidate.post.author_best_usd,50);
  } finally {Object.assign(proto,saved);}
});

test('discovered authors with no packets for a week, or silent for a month, are only re-checked daily',()=>{
  const D=86400000,found=now-10*D;
  const never={uid:'never_00001',discovered:true,first_discovered_at:found,last_packet_at:0};
  const silent={uid:'silent_0001',discovered:true,first_discovered_at:found,last_packet_at:now-40*D};
  assert.ok(app.isColdAuthor(never,now)&&app.isColdAuthor(silent,now));
  assert.ok(!app.isColdAuthor({...never,first_discovered_at:now-3*D},now),'new authors get a week');
  assert.ok(!app.isColdAuthor({...never,followed:true},now),'followed authors are never cold');
  assert.ok(!app.isColdAuthor({...never,last_marker_at:now-D},now),'a recent marker keeps it warm');
  assert.ok(!app.isColdAuthor({...silent,last_packet_at:now-5*D},now),'a recent packet revives it');
  assert.ok(!app.isColdAuthor({...never,last_big_at:now-D,best_usd:9},now),'big authors are never cold');
  const authors=[{...never,last_checked_at:now-2*3600000},{...silent,uid:'silent_0002',last_checked_at:now-25*3600000},
    {...never,uid:'warm_000001',first_discovered_at:now-2*D,last_checked_at:now-2*3600000}];
  const picked=app.chooseFastAuthors(authors,now).map(a=>a.uid);
  assert.ok(!picked.includes('never_00001'),'cold and checked 2 h ago: skipped');
  assert.ok(picked.includes('silent_0002'),'cold but checked more than a day ago: due');
  assert.ok(picked.includes('warm_000001'));
});

test('a pool in another coin worth under 0.10 USD at a liquid price is dust; illiquid or larger ones are not',()=>{
  const market={source:'test',symbols:new Map([['SOLUSDT',{price:80,volume:5e8}],['THINUSDT',{price:1,volume:10}]])};
  const dust=app.valuedPost(bigPost('41','solauthor01',0.00002,'SOL'),market);
  assert.equal(app.isDustPool(dust),true);
  assert.equal(app.isEligiblePost(dust,now),false);
  assert.equal(app.isDustPool(app.valuedPost(bigPost('42','solauthor01',0.01,'SOL'),market)),false,'0.8 USD is not dust');
  assert.equal(app.isDustPool(app.valuedPost(bigPost('43','thinauthor1',0.01,'THIN'),market)),false,'no liquid price: not judged');
  assert.equal(app.isDustPool(bigPost('44','solauthor01',0.00002,'SOL')),false,'without prices nothing is judged');
});

test('the exported feed carries a rounded USD total for liquid pools only, and does not touch state',()=>{
  const market={source:'test',symbols:new Map([['SOLUSDT',{price:80,volume:5e8}],['THINUSDT',{price:1,volume:10}]])};
  const entries={};
  for(const [id,amount,cur] of [['51','0.1234','SOL'],['52','100000','THIN'],['53','7','USDT']]) {
    const c=bigPost(id,'a'+id+'authorxx',amount,cur);entries['post:'+id]={candidate:{key:'post:'+id,post:c},observed_at:now,first_seen_at:now};
  }
  const state={public_feed:entries};
  const file=app.buildPublicFeedFile(state,now,market);
  assert.equal(file.public_feed['post:51'].candidate.post.usd_total,9.9);
  assert.equal(file.public_feed['post:53'].candidate.post.usd_total,7);
  assert.equal(file.public_feed['post:52'].candidate.post.usd_total,undefined,'illiquid coin is not valued');
  assert.equal(entries['post:51'].candidate.post.usd_total,undefined);
  assert.equal(app.buildPublicFeedFile(state,now).public_feed['post:51'].candidate.post.usd_total,undefined,'no market, no values');
});

test('a liquid non-stable pool worth 5 USD or more also marks its author as big',()=>{
  const market={source:'test',symbols:new Map([['BNBUSDT',{price:600,volume:5e8}],['THINUSDT',{price:1,volume:10}]])};
  const post=(id,author,amount,currency)=>({post:bigPost(id,author,amount,currency)});
  const updates=app.authorRewardUpdates([post('31','bnbauthor01',0.02,'BNB'),post('32','tinybnb0001',0.001,'BNB'),
    post('33','thinauthor1',100000,'THIN'),post('34','stableauth1',6,'USDC')],now,market);
  assert.deepEqual(updates.map(u=>u.uid).sort(),['bnbauthor01','stableauth1']);
  assert.equal(updates.find(u=>u.uid==='bnbauthor01').best_usd,12);
  assert.deepEqual(app.authorRewardUpdates([post('31','bnbauthor01',0.02,'BNB')],now,null),[],'workers have no prices and skip other coins');
});

test('authors whose priced pools are all small get muted, tallies never double count, and a better pool unmutes',()=>{
  const D=60000;
  const posts=(author,amounts,start=0)=>amounts.map((a,i)=>({...bigPost(author+i,author,a),post_id:author+i,published_at:new Date(now-(100-start-i)*D).toISOString()}));
  const authors=[{uid:'cheap_00001',name:'c',last_packet_at:now-D},{uid:'rich_000001',name:'r',last_packet_at:now-D},{uid:'few_0000001',name:'f',last_packet_at:now-D}];
  const batch=[...posts('cheap_00001',[0.5,1,0.2,1,1,0.3,1]),...posts('rich_000001',[0.5,1,0.2,1,1,0.3,2.5]),...posts('few_0000001',[0.1,0.1])];
  assert.equal(app.tallyAuthorPools(authors,batch,'st',null,now),3);
  assert.equal(app.tallyAuthorPools(authors,batch,'st',null,now),0,'the same posts are not counted twice');
  assert.equal(authors[0].st_n,7);
  const [cheap,rich,few]=authors;
  assert.ok(app.isMutedAuthor(cheap,now));
  assert.ok(!app.isMutedAuthor(rich,now),'one pool of 2 USD or more keeps an author');
  assert.ok(!app.isMutedAuthor(few,now),'too few pools to judge');
  const checked=authors.map(a=>({...a,last_checked_at:now-3*3600000}));
  const picked=app.chooseFastAuthors(checked,now).map(a=>a.uid);
  assert.ok(!picked.includes('cheap_00001'),'muted and checked 3 h ago: skipped');
  assert.ok(picked.includes('rich_000001')&&picked.includes('few_0000001'));
  assert.ok(app.chooseFastAuthors(authors.map(a=>({...a,last_checked_at:now-50*3600000})),now).some(a=>a.uid==='cheap_00001'),'still re-checked every 48 h');
  const later=posts('cheap_00001',[6],101).map(p=>({...p,published_at:new Date(now-D/2).toISOString()}));
  app.tallyAuthorPools(authors,later,'st',null,now);
  assert.ok(!app.isMutedAuthor(cheap,now),'a pool of 6 USD unmutes');
  const merged=app.mergeAuthors([{uid:'cheap_00001',name:'c',st_n:3,st_best:1,st_sum:2,st_at:5}],[{uid:'cheap_00001',name:'c',st_n:7,st_best:1,st_sum:5,st_at:9}],[{uid:'cheap_00001',name:'c'}]);
  assert.equal(merged[0].st_n,7,'the newer tally survives merges with stale copies');
});

test('the blocklist parses names, links and ids, and blocked authors fail every eligibility gate',async()=>{
  const list=app.parseBlockedAuthors('# note\n\nMaheshJBG # pennies\n@Some Name\nhttps://www.binance.com/en/square/profile/LinkUser/?x=1\niCx4T0GVhINo30LR5bgXiw\n');
  assert.equal(list.names.size,3);assert.deepEqual(list.ignored,['https://www.binance.com/en/square/profile/LinkUser/?x=1'],'links cannot match and are reported');
  try {
    app.setBlockedAuthors(list);
    const open=(id,name,uid)=>({...packet(id).post,author:name,author_id:uid});
    assert.equal(app.isEligiblePost(open('60','mahesHJBG','x1'),now),false,'name, any case');
    assert.equal(app.isEligiblePost(open('61','Other','iCx4T0GVhINo30LR5bgXiw'),now),false,'author id');
    assert.equal(app.isEligiblePost(open('62','Some name','x2'),now),false,'@name, spaces and case');
    assert.equal(app.isEligiblePost(open('63','Fine Author','x3'),now),true);
    const fast=app.chooseFastAuthors([{uid:'x1',name:'MaheshJBG',last_packet_at:now-1000},{uid:'x3',name:'Fine Author',last_packet_at:now-1000}],now).map(a=>a.uid);
    assert.deepEqual(fast,['x3'],'blocked authors are not searched');
  } finally {app.setBlockedAuthors(null);}
  assert.equal(app.isEligiblePost({...packet('64').post,author:'MaheshJBG'},now),true,'an empty list blocks nothing');
  const nodeFs=await import('node:fs'),nodeOs=await import('node:os'),nodePath=await import('node:path');
  const dir=nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(),'blk-'));
  const file=dir+'/b.txt';nodeFs.writeFileSync(file,'Foo\nBar\n');
  const loaded=await app.loadBlockedAuthors({},{file});
  try {assert.equal(loaded.blocked_authors,2);} finally {app.setBlockedAuthors(null);}
  const viaApi=await app.loadBlockedAuthors({GH_STATE_TOKEN:'t',GITHUB_REPOSITORY:'o/r'},{file:dir+'/missing.txt',fetchImpl:async url=>{assert.match(url,/blocked_authors\.txt\?ref=main/);return new Response('Baz\n',{status:200});}});
  try {assert.equal(viaApi.blocked_authors,1);} finally {app.setBlockedAuthors(null);}
});
