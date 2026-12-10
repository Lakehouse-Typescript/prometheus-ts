export const agentPage = String.raw`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <meta name="theme-color" content="#10151b">
  <meta name="prometheus-route-prefix" content="__PROMETHEUS_ROUTE_PREFIX__">
  <title>Prometheus Agent</title>
  <style>
    :root{color-scheme:dark;--bg:#10151b;--panel:#171f28;--line:#2b3a46;--text:#e8f0f4;--muted:#9aabb6;--green:#55d6a2;--red:#ff777d;--yellow:#ffd479}
    *{box-sizing:border-box}body{margin:0;background:radial-gradient(ellipse at 82% -8%,#1d3e45 0,transparent 34%),var(--bg);color:var(--text);font:14px/1.5 ui-sans-serif,system-ui,sans-serif}.shell{max-width:1320px;margin:0 auto;padding:28px 22px 48px}.top{display:flex;align-items:center;gap:14px;padding:12px 0 22px;border-bottom:1px solid var(--line)}.mark{display:grid;place-items:center;width:40px;height:40px;border:1px solid #39796d;border-radius:12px;background:#132b2a;color:var(--green);font-size:22px}.brand{font-weight:800}.brand small{display:block;color:var(--muted);font-size:10px;letter-spacing:.15em;text-transform:uppercase}.state{margin-left:auto;color:var(--muted);font-size:12px}.state strong{color:var(--green)}h1{margin:28px 0 4px;font-size:28px;letter-spacing:-.03em}p{margin:0;color:var(--muted)}.cards{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:12px;margin:22px 0}.card,.tablebox{border:1px solid var(--line);border-radius:12px;background:linear-gradient(145deg,#1a232c,#151d25)}.card{padding:15px}.label{color:var(--muted);font-size:10px;font-weight:750;letter-spacing:.1em;text-transform:uppercase}.value{margin-top:5px;font-size:24px;font-weight:760}.detail{color:var(--muted);font-size:11px}.tablebox{overflow:auto}table{width:100%;border-collapse:collapse;font-size:12px}th,td{padding:11px 13px;border-bottom:1px solid #26343e;text-align:left;vertical-align:top}th{background:#1d2832;color:#aebdc5;font-size:10px;letter-spacing:.08em;text-transform:uppercase}tr:last-child td{border-bottom:0}.mono{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;overflow-wrap:anywhere}.up{color:var(--green);font-weight:750}.down{color:var(--red);font-weight:750}.empty{padding:30px;text-align:center;color:var(--muted)}.error{color:var(--red)}.footer{display:flex;justify-content:space-between;gap:16px;margin-top:22px;color:#768893;font-size:10px}@media(max-width:900px){.cards{grid-template-columns:repeat(2,minmax(0,1fr))}}@media(max-width:680px){.shell{padding:16px 12px 30px}.cards{grid-template-columns:1fr}.state{display:none}th,td{padding:9px}}
  </style>
</head>
<body>
  <div class="shell">
    <header class="top"><div class="mark" aria-hidden="true">◉</div><div class="brand">Prometheus<small>Agent mode</small></div><div class="state" id="state">Connecting…</div></header>
    <main>
      <h1>Scraping and forwarding</h1>
      <p>Monitor configured scrape targets and remote write delivery from this Prometheus Agent.</p>
      <section class="cards" aria-label="Agent summary">
        <div class="card"><div class="label">Active targets</div><div class="value" id="target-count">—</div><div class="detail">Across configured scrape pools</div></div>
        <div class="card"><div class="label">Healthy targets</div><div class="value" id="healthy-count">—</div><div class="detail">Last completed scrape state</div></div>
        <div class="card"><div class="label">Remote write backlog</div><div class="value" id="pending-samples">—</div><div class="detail">Samples waiting for delivery</div></div>
        <div class="card"><div class="label">Build</div><div class="value" id="version">—</div><div class="detail" id="uptime">Runtime information loading</div></div>
      </section>
      <h2>Scrape targets</h2>
      <section class="tablebox"><table><thead><tr><th>State</th><th>Job</th><th>Instance</th><th>Last scrape</th><th>Duration</th><th>Details</th></tr></thead><tbody id="targets"><tr><td colspan="6" class="empty">Loading targets…</td></tr></tbody></table></section>
      <div class="footer"><span>prometheus-ts · Agent mode</span><span>Refreshes every 15 seconds</span></div>
    </main>
  </div>
  <script>
    const routePrefix=document.querySelector('meta[name="prometheus-route-prefix"]').content;
    const routePath=path=>routePrefix+path;
    const byId=id=>document.getElementById(id);
    const formatDuration=value=>Number.isFinite(value)?value.toFixed(3)+' s':'—';
    async function refresh(){
      try{
        const [targetsResponse,buildResponse,runtimeResponse,metrics]=await Promise.all([
          fetch(routePath('/api/v1/targets')).then(response=>response.json()),
          fetch(routePath('/api/v1/status/buildinfo')).then(response=>response.json()),
          fetch(routePath('/api/v1/status/runtimeinfo')).then(response=>response.json()),
          fetch(routePath('/metrics')).then(response=>response.text())
        ]);
        const targets=targetsResponse.data?.activeTargets||[];
        const healthy=targets.filter(target=>target.health==='up').length;
        byId('target-count').textContent=String(targets.length);
        byId('healthy-count').textContent=String(healthy);
        const pending=metrics.match(/^prometheus_remote_storage_samples_pending\s+([\d.eE+-]+)$/m);
        byId('pending-samples').textContent=pending?Number(pending[1]).toLocaleString():'0';
        byId('version').textContent=buildResponse.data?.version||'—';
        const uptime=Number(runtimeResponse.data?.uptime||0);
        byId('uptime').textContent='Running for '+Math.floor(uptime/3600)+' h '+Math.floor(uptime%3600/60)+' m';
        byId('state').innerHTML='<strong>● Online</strong> · Updated '+new Date().toLocaleTimeString();
        const body=byId('targets');body.replaceChildren();
        if(targets.length===0){const row=document.createElement('tr');const cell=document.createElement('td');cell.colSpan=6;cell.className='empty';cell.textContent='No active scrape targets are configured yet.';row.append(cell);body.append(row);return}
        for(const target of targets){
          const row=document.createElement('tr');
          const state=document.createElement('td');state.textContent=target.health||'unknown';state.className=target.health==='up'?'up':'down';
          const job=document.createElement('td');job.textContent=target.scrapePool||'—';
          const instance=document.createElement('td');instance.textContent=target.labels?.instance||target.scrapeUrl||'—';instance.className='mono';
          const time=document.createElement('td');time.textContent=target.lastScrape?new Date(target.lastScrape).toLocaleString():'Not scraped yet';
          const duration=document.createElement('td');duration.textContent=formatDuration(target.lastScrapeDuration);
          const details=document.createElement('td');details.textContent=target.lastError||target.scrapeUrl||'';if(target.lastError)details.className='error';
          row.append(state,job,instance,time,duration,details);body.append(row);
        }
      }catch(error){byId('state').textContent='Status unavailable';const body=byId('targets');body.replaceChildren();const row=document.createElement('tr');const cell=document.createElement('td');cell.colSpan=6;cell.className='empty error';cell.textContent=error instanceof Error?error.message:String(error);row.append(cell);body.append(row)}
    }
    refresh();setInterval(refresh,15000);
  </script>
</body>
</html>`;

export const queryPage = String.raw`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <meta name="theme-color" content="#10151b">
  <meta name="prometheus-route-prefix" content="__PROMETHEUS_ROUTE_PREFIX__">
  <title>Prometheus TS</title>
  <style>
    :root{color-scheme:dark;--bg:#10151b;--panel:#171f28;--panel2:#1d2832;--line:#2b3a46;--text:#e8f0f4;--muted:#9aabb6;--green:#55d6a2;--blue:#78b6ff;--red:#ff777d;--yellow:#ffd479;--shadow:0 16px 48px #0003}
    *{box-sizing:border-box}body{margin:0;background:radial-gradient(ellipse at 82% -8%,#1d3e45 0,transparent 34%),var(--bg);color:var(--text);font:14px/1.5 ui-sans-serif,system-ui,sans-serif}button,input,select,textarea{font:inherit}a{color:inherit;text-decoration:none}button{cursor:pointer}
    .shell{max-width:1480px;margin:0 auto;padding:0 28px 48px}.topbar{display:flex;align-items:center;gap:36px;min-height:76px;border-bottom:1px solid var(--line)}.brand{display:flex;align-items:center;gap:12px;font-weight:750;letter-spacing:.01em;white-space:nowrap}.brand-mark{display:grid;place-items:center;width:34px;height:34px;border:1px solid #39796d;border-radius:11px;color:var(--green);background:#132b2a;font-size:20px}.brand small{display:block;color:var(--muted);font-size:10px;font-weight:600;letter-spacing:.14em;text-transform:uppercase}.nav{display:flex;align-items:center;gap:5px;overflow:auto}.nav a{padding:9px 12px;border-radius:8px;color:var(--muted);font-weight:600;white-space:nowrap}.nav a:hover,.nav a[aria-current=page]{background:#23323a;color:var(--text)}.nav a[aria-current=page]{box-shadow:inset 0 -2px var(--green)}.server-state{margin-left:auto;display:flex;align-items:center;gap:8px;color:var(--muted);font-size:12px;white-space:nowrap}.state-dot{width:8px;height:8px;border-radius:100%;background:var(--green);box-shadow:0 0 12px #55d6a255}
    main{padding-top:32px}.page-heading{display:flex;align-items:flex-end;justify-content:space-between;gap:20px;margin-bottom:22px}.eyebrow{color:var(--green);font-size:10px;font-weight:800;letter-spacing:.16em;text-transform:uppercase}.page-heading h1{margin:4px 0 0;font-size:27px;line-height:1.2;letter-spacing:-.025em}.page-heading p{margin:7px 0 0;color:var(--muted)}.heading-meta{color:var(--muted);font-size:12px;text-align:right}
    .panel{border:1px solid var(--line);border-radius:14px;background:linear-gradient(145deg,#1a232c,#151d25);box-shadow:var(--shadow);padding:16px}.query-panel{padding:20px}.query-toolbar{display:flex;align-items:center;justify-content:space-between;gap:16px;margin-bottom:12px}.view-tabs{display:flex;gap:4px;padding:4px;border:1px solid var(--line);border-radius:9px;background:#11181e}.view-tabs a{padding:6px 13px;border-radius:6px;color:var(--muted);font-weight:650}.view-tabs a[aria-current=page]{background:#2b3b43;color:var(--text)}.query-tools{display:flex;align-items:center;gap:8px}.control-label{color:var(--muted);font-size:11px;font-weight:650}.control,select,textarea{border:1px solid #364652;border-radius:8px;background:#111920;color:var(--text)}.control,select{padding:8px 10px}.query-editor{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:12px}.query-input{width:100%;min-height:88px;resize:vertical;padding:13px 14px;font:14px/1.55 ui-monospace,SFMono-Regular,Consolas,monospace}.query-input:focus,.control:focus,select:focus{outline:2px solid #55d6a244;border-color:var(--green)}.primary{align-self:stretch;min-width:118px;border:0;border-radius:9px;background:var(--green);color:#10251f;font-weight:800}.primary:hover{filter:brightness(1.08)}.secondary{border:1px solid var(--line);border-radius:8px;background:#202c35;color:var(--text);padding:8px 11px;font-weight:650}.secondary:hover{border-color:#58707d}.hint{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:12px;margin-top:11px;color:var(--muted);font-size:11px}.hint code{color:#d3e2e9;font-family:ui-monospace,SFMono-Regular,Consolas,monospace}.range-controls{display:none;grid-template-columns:repeat(4,minmax(130px,1fr)) auto;gap:10px;align-items:end;margin-top:16px;padding-top:15px;border-top:1px solid #27343e}.range-controls.visible{display:grid}.field{display:grid;gap:5px}.field label{color:var(--muted);font-size:10px;font-weight:750;letter-spacing:.08em;text-transform:uppercase}.field input,.field select{width:100%;min-width:0}.range-presets{display:flex;gap:5px;align-items:center}.range-presets button{padding:7px 9px;font-size:11px}
    .result-head{display:flex;align-items:center;justify-content:space-between;gap:14px;margin:20px 0 10px;color:var(--muted);font-size:12px}.result-message{display:flex;align-items:center;gap:8px}.result-message.error{color:var(--red)}.result-message.success{color:var(--green)}.spinner{display:none;width:13px;height:13px;border:2px solid #42535e;border-top-color:var(--green);border-radius:50%;animation:spin .8s linear infinite}.busy .spinner{display:inline-block}@keyframes spin{to{transform:rotate(360deg)}}.result-actions{display:flex;gap:7px}.output{overflow:hidden;min-height:110px}.empty{display:grid;place-items:center;min-height:150px;padding:22px;color:var(--muted);text-align:center}.empty strong{display:block;color:var(--text);font-size:14px}.chart-wrap{position:relative;display:none;padding:12px 16px 6px}.chart-wrap.visible{display:block}.chart{display:block;width:100%;height:390px;overflow:visible}.chart .grid{stroke:#2a3944;stroke-width:1}.chart .axis{fill:#9aabb6;font:11px ui-sans-serif,system-ui,sans-serif}.chart .series-line{fill:none;stroke-width:2;vector-effect:non-scaling-stroke}.chart-tooltip{position:absolute;display:none;z-index:3;max-width:340px;padding:9px 11px;border:1px solid #526570;border-radius:8px;background:#10171ddd;color:var(--text);font:11px/1.5 ui-monospace,monospace;pointer-events:none;box-shadow:var(--shadow)}.legend{display:flex;flex-wrap:wrap;gap:6px 14px;padding:8px 14px 15px}.legend-item{display:flex;align-items:center;gap:7px;max-width:360px;color:#c6d4db;font-size:11px;cursor:pointer}.legend-item span:last-child{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.swatch{width:12px;height:3px;flex:0 0 auto;border-radius:3px}.table-wrap{display:none;overflow:auto}.table-wrap.visible{display:block}.data-table{width:100%;border-collapse:collapse;font-size:12px}.data-table th,.data-table td{padding:10px 12px;border-bottom:1px solid #26343e;text-align:left;vertical-align:top}.data-table th{position:sticky;top:0;background:#1d2832;color:#aebdc5;font-size:10px;letter-spacing:.08em;text-transform:uppercase}.data-table tr:last-child td{border-bottom:0}.data-table code,.mono{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:11px;overflow-wrap:anywhere}.pill{display:inline-flex;align-items:center;gap:6px;padding:3px 8px;border:1px solid #38594f;border-radius:99px;background:#183129;color:#83e2b8;font-size:10px;font-weight:750;text-transform:uppercase}.pill.down,.pill.firing{border-color:#694047;background:#351f27;color:#ff9294}.pill.pending{border-color:#705d32;background:#332b1b;color:var(--yellow)}.pill.inactive{border-color:#46545d;background:#222b31;color:#bdc8cd}.cards{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:12px;margin-bottom:16px}.stat-card{padding:16px}.stat-label{color:var(--muted);font-size:10px;font-weight:750;letter-spacing:.1em;text-transform:uppercase}.stat-value{margin-top:7px;font-size:25px;font-weight:760;letter-spacing:-.03em}.stat-detail{margin-top:4px;color:var(--muted);font-size:11px}.section-title{margin:22px 0 10px;font-size:14px}.notice{padding:12px 14px;border:1px solid #3b4c55;border-radius:8px;background:#1a252d;color:var(--muted);font-size:12px}.footer{display:flex;justify-content:space-between;gap:16px;margin-top:26px;color:#768893;font-size:10px}
    @media(max-width:900px){.shell{padding:0 18px 32px}.topbar{gap:18px;flex-wrap:wrap;padding:12px 0}.server-state{display:none}.range-controls{grid-template-columns:repeat(2,minmax(140px,1fr))}.range-presets{grid-column:1/-1}.cards{grid-template-columns:repeat(2,minmax(0,1fr))}.chart{height:330px}}
    @media(max-width:580px){.shell{padding:0 12px 24px}.brand{width:100%}.nav{width:100%;order:2}.nav a{padding:8px 10px}.page-heading{align-items:flex-start;flex-direction:column}.heading-meta{text-align:left}.query-panel{padding:13px}.query-toolbar{align-items:flex-start;flex-direction:column}.query-editor{grid-template-columns:1fr}.primary{min-height:44px}.range-controls{grid-template-columns:1fr 1fr}.range-presets{flex-wrap:wrap}.chart{height:270px}.cards{gap:8px}.stat-card{padding:12px}.stat-value{font-size:20px}.data-table th,.data-table td{padding:8px}.footer{flex-direction:column}}
  </style>
</head>
<body>
  <div class="shell">
    <header class="topbar">
      <a class="brand" href="__PROMETHEUS_ROUTE_PREFIX__/graph"><span class="brand-mark" aria-hidden="true">◉</span><span>Prometheus TS<small>Metrics platform</small></span></a>
      <nav class="nav" aria-label="Primary navigation">
        <a href="__PROMETHEUS_ROUTE_PREFIX__/graph" data-nav="graph">Graph</a><a href="__PROMETHEUS_ROUTE_PREFIX__/query" data-nav="query">Table</a><a href="__PROMETHEUS_ROUTE_PREFIX__/targets" data-nav="targets">Targets</a><a href="__PROMETHEUS_ROUTE_PREFIX__/alerts" data-nav="alerts">Alerts</a><a href="__PROMETHEUS_ROUTE_PREFIX__/rules" data-nav="rules">Rules</a><a href="__PROMETHEUS_ROUTE_PREFIX__/status" data-nav="status">Status</a><a href="__PROMETHEUS_ROUTE_PREFIX__/consoles/">Consoles</a>
      </nav>
      <div class="server-state"><span class="state-dot"></span><span>Server ready</span></div>
    </header>
    <main id="app" aria-live="polite"><div class="empty">Loading metrics workspace…</div></main>
    <footer class="footer"><span>Prometheus TypeScript</span><span>PromQL · TSDB · OpenTelemetry</span></footer>
  </div>
  <script>
  (()=>{
    const app=document.querySelector('#app');
    const routePrefix=document.querySelector('meta[name="prometheus-route-prefix"]').content;
    const routePath=path=>routePrefix+path;
    const fullPath=window.location.pathname;
    const path=routePrefix&&(fullPath===routePrefix||fullPath.startsWith(routePrefix+'/'))?fullPath.slice(routePrefix.length)||'/':fullPath;
    const page=path==='/targets'?'targets':path==='/alerts'?'alerts':path==='/rules'?'rules':path==='/status'?'status':path==='/query'?'query':'graph';
    document.querySelectorAll('[data-nav]').forEach(link=>{if(link.dataset.nav===page)link.setAttribute('aria-current','page')});
    const el=(tag,cls,text)=>{const node=document.createElement(tag);if(cls)node.className=cls;if(text!==undefined)node.textContent=String(text);return node};
    const heading=(eyebrow,title,description,meta)=>{const row=el('div','page-heading');const copy=el('div');copy.append(el('div','eyebrow',eyebrow),el('h1','',title),el('p','',description));row.append(copy);if(meta)row.append(el('div','heading-meta',meta));return row};
    const panel=cls=>el('section','panel'+(cls?' '+cls:''));
    const fmtNumber=value=>{const number=Number(value);if(!Number.isFinite(number))return String(value);return new Intl.NumberFormat(undefined,{maximumSignificantDigits:6}).format(number)};
    const fmtTime=value=>{if(value===undefined||value===null||value==='')return '—';const date=new Date(Number(value)*1000);return Number.isNaN(date.getTime())?String(value):date.toLocaleString()};
    const fmtTimeMs=value=>{if(value===undefined||value===null||value==='')return '—';const date=new Date(Number(value));return Number.isNaN(date.getTime())?String(value):date.toLocaleString()};
    const labelText=labels=>Object.entries(labels||{}).sort((a,b)=>a[0].localeCompare(b[0])).map(([key,value])=>key+'='+JSON.stringify(value)).join(', ');
    const fetchData=async(url,options)=>{const response=await fetch(url,options);let payload;try{payload=await response.json()}catch{throw new Error('The server returned an unreadable response')}if(!response.ok||payload.status!=='success')throw new Error(payload.error||('Request failed with HTTP '+response.status));return payload.data};
    const table=(headers,rows)=>{if(rows.length===0)return el('div','empty','No records are available yet.');const wrap=el('div','table-wrap visible');const tbl=el('table','data-table');const thead=el('thead');const header=el('tr');headers.forEach(value=>header.append(el('th','',value)));thead.append(header);tbl.append(thead);const body=el('tbody');rows.forEach(row=>{const tr=el('tr');row.forEach(value=>{const td=el('td');if(value instanceof Node)td.append(value);else td.textContent=value===undefined||value===null?'—':String(value);tr.append(td)});body.append(tr)});tbl.append(body);wrap.append(tbl);return wrap};
    const badge=(value)=>{const text=String(value||'unknown');const variant=text==='up'||text==='ok'||text==='inactive'?'':text==='pending'?' pending':text==='firing'||text==='down'||text==='err'?' down':'';return el('span','pill'+variant,text)};
    const pageData=async()=>{
      if(page==='targets'){
        app.replaceChildren(heading('Collection','Targets','Live scrape health and the labels attached to each target.'));
        const box=panel();box.append(el('div','result-head','Active scrape targets'));app.append(box);
        const data=await fetchData(routePath('/api/v1/targets'));const targets=data.activeTargets||[];
        box.append(table(['Health','Job','Instance','Last scrape','Duration','Scrape URL'],targets.map(target=>[badge(target.health),target.labels?.job||'—',target.labels?.instance||'—',target.lastScrape||'—',fmtNumber(target.lastScrapeDuration??0)+' s',target.scrapeUrl])));
        return;
      }
      if(page==='alerts'){
        app.replaceChildren(heading('Alerting','Alerts','Current alert state from loaded rule groups.'));
        const box=panel();box.append(el('div','result-head','Alert instances'));app.append(box);
        const data=await fetchData(routePath('/api/v1/alerts'));const alerts=data.alerts||[];
        box.append(table(['State','Alert','Active since','Value','Labels','Annotations'],alerts.map(alert=>[badge(alert.state),alert.labels?.alertname||'—',alert.activeAt||'—',alert.value,labelText(alert.labels),labelText(alert.annotations)])));
        return;
      }
      if(page==='rules'){
        app.replaceChildren(heading('Alerting','Rules','Recording and alerting rules grouped by their evaluation schedule.'));
        const data=await fetchData(routePath('/api/v1/rules'));const groups=data.groups||[];
        const summary=el('div','cards');summary.append(stat('Rule groups',groups.length,'Loaded groups'),stat('Rules',groups.reduce((n,g)=>n+(g.rules||[]).length,0),'Recording and alerting'));
        app.append(summary);
        for(const group of groups){const box=panel();box.style.marginBottom='12px';const title=el('div','result-head');const name=el('strong','',group.name);const detail=el('span','',group.file+' · every '+group.interval+' · last '+(group.lastEvaluation||'not evaluated'));title.append(name,detail);box.append(title,table(['Type','Rule','Health'],(group.rules||[]).map(rule=>[rule.type,rule.name,badge(rule.health)])));app.append(box)}
        if(groups.length===0)app.append(panelWithNotice('No rule groups are loaded. Add rule files to prometheus.yml to see evaluations here.'));
        return;
      }
      if(page==='status'){
        app.replaceChildren(heading('System','Server status','Build identity, runtime health, and local TSDB storage.'));
        const limitText=new URLSearchParams(location.search).get('limit');const requestedLimit=Number(limitText);const limit=limitText!==null&&Number.isInteger(requestedLimit)&&requestedLimit>=0&&requestedLimit<=10000?requestedLimit:10;
        const [build,runtime,tsdb]=await Promise.all([fetchData(routePath('/api/v1/status/buildinfo')),fetchData(routePath('/api/v1/status/runtimeinfo')),fetchData(routePath('/api/v1/status/tsdb?limit='+limit))]);
        const head=tsdb.headStats||{};const blocks=tsdb.blockStats||{};const stats=el('div','cards');
        stats.append(stat('Head series',fmtNumber(head.numSeries),'Currently indexed'),stat('Head label pairs',fmtNumber(head.numLabelPairs),'Distinct name and value pairs'),stat('Head chunks',fmtNumber(head.chunkCount),'Current head chunks'),stat('Head samples',fmtNumber(head.numSamples),'In-memory head and WAL'),stat('Persisted blocks',fmtNumber(blocks.numBlocks),'TSDB block directories'),stat('Block samples',fmtNumber(blocks.numSamples),'Persisted samples'));
        app.append(stats);
        const rankPanel=panel();const rankHeader=el('div','result-head');rankHeader.append(el('strong','','Head cardinality rankings'));const rankLabel=el('label','control-label','Rows per ranking');rankLabel.htmlFor='tsdb-limit';const rankLimit=el('select','control');rankLimit.id='tsdb-limit';rankLimit.setAttribute('aria-label','Rows per TSDB cardinality ranking');const rankLimits=[10,25,50,100,250,500,1000,10000];if(!rankLimits.includes(limit))rankLimits.unshift(limit);rankLimits.forEach(value=>rankLimit.append(new Option('Top '+fmtNumber(value),String(value))));rankLimit.value=String(limit);rankLimit.addEventListener('change',()=>{const params=new URLSearchParams(location.search);params.set('limit',rankLimit.value);location.search=params.toString()});rankLabel.append(rankLimit);rankHeader.append(rankLabel);rankPanel.append(rankHeader);app.append(rankPanel);
        const rankings=[
          ['Series by metric name','Metric name','Series',tsdb.seriesCountByMetricName],
          ['Distinct values by label name','Label name','Values',tsdb.labelValueCountByLabelName],
          ['Label value memory','Label name','Bytes',tsdb.memoryInBytesByLabelName],
          ['Series by label value pair','Label pair','Series',tsdb.seriesCountByLabelValuePair],
        ];
        for(const [title,nameHeader,valueHeader,values] of rankings){const box=panel();box.style.marginTop='12px';box.append(el('h2','section-title',title),table([nameHeader,valueHeader],(values||[]).map(item=>[item.name,fmtNumber(item.value)])));app.append(box)}
        const details=panel();details.append(el('div','result-head','Runtime details'));
        const runtimeInfo=runtime;details.append(table(['Property','Value'],[['Version',build.version],['Revision',build.revision],['Node.js',runtime.nodeVersion],['Started',runtime.startTime],['Server time',runtimeInfo.serverTime],['Uptime',fmtNumber(runtime.uptime)+' s'],['Host',runtime.hostname],['Configuration reload',runtimeInfo.reloadConfigSuccess?'Successful':'Needs attention'],['Last configuration load',runtimeInfo.lastConfigTime],['Loaded series',fmtNumber(runtimeInfo.timeSeriesCount)],['Storage retention',runtimeInfo.storageRetention],['TSDB range',head.numSamples?fmtTimeMs(head.minTime)+' – '+fmtTimeMs(head.maxTime):'—'],['WAL path',tsdb.walPath]]));app.append(details);
        return;
      }
      await queryPage();
    };
    function stat(label,value,detail){const card=el('div','panel stat-card');card.append(el('div','stat-label',label),el('div','stat-value',value),el('div','stat-detail',detail));return card}
    function panelWithNotice(message){const box=panel();box.append(el('div','empty',message));return box}
    function localInputDate(date){return new Date(date.getTime()-date.getTimezoneOffset()*60000).toISOString().slice(0,16)}
    function durationStep(milliseconds){const seconds=Math.max(1,Math.ceil(milliseconds/1000/240));if(seconds<60)return seconds+'s';const minutes=Math.ceil(seconds/60);if(minutes<60)return minutes+'m';return Math.ceil(minutes/60)+'h'}
    async function queryPage(){
      const graph=page==='graph';
      const params=new URLSearchParams(location.search);const initialQuery=params.get('query')||params.get('g0.expr')||'up';
      const now=new Date();const initialEnd=params.has('end')?new Date(Number(params.get('end'))*1000):now;const initialStart=params.has('start')?new Date(Number(params.get('start'))*1000):new Date(initialEnd.getTime()-60*60*1000);
      app.replaceChildren(heading('Explore','PromQL expression browser','Run an instant query or graph a range of time.',graph?'Range query':'Instant query'));
      const box=panel('query-panel');
      const toolbar=el('div','query-toolbar');const tabs=el('div','view-tabs');const tableLink=el('a', '', 'Table');tableLink.href=routePath('/query?query='+encodeURIComponent(initialQuery));const graphLink=el('a','','Graph');graphLink.href=routePath('/graph?query='+encodeURIComponent(initialQuery));(graph?graphLink:tableLink).setAttribute('aria-current','page');tabs.append(tableLink,graphLink);toolbar.append(tabs);
      const tools=el('div','query-tools');const historyLabel=el('label','control-label','History');historyLabel.htmlFor='query-history';const history=el('select','');history.id='query-history';history.setAttribute('aria-label','Query history');history.append(new Option('Recent queries',''));tools.append(historyLabel,history);toolbar.append(tools);box.append(toolbar);
      const form=el('form','');const editor=el('div','query-editor');const input=el('textarea','control query-input');input.id='query-input';input.value=initialQuery;input.setAttribute('aria-label','PromQL expression');input.spellcheck=false;const run=el('button','primary','Execute');run.type='submit';editor.append(input,run);form.append(editor);
      const range=el('div','range-controls'+(graph?' visible':''));range.id='range-controls';
      const startField=field('Start', 'datetime-local','range-start',localInputDate(initialStart));const endField=field('End','datetime-local','range-end',localInputDate(initialEnd));const stepField=field('Step','text','range-step',params.get('step')||durationStep(initialEnd.getTime()-initialStart.getTime()));const refreshField=el('div','field');refreshField.append(el('label','','Auto refresh'));const refresh=el('select','control');refresh.id='refresh';[['off','Off'],['5s','5 seconds'],['15s','15 seconds'],['30s','30 seconds'],['1m','1 minute']].forEach(([value,label])=>refresh.append(new Option(label,value)));refreshField.append(refresh);
      const presets=el('div','range-presets');[['1h',3600000],['6h',21600000],['24h',86400000],['7d',604800000]].forEach(([label,ms])=>{const button=el('button','secondary',label);button.type='button';button.addEventListener('click',()=>{const end=new Date();endField.value=localInputDate(end);startField.value=localInputDate(new Date(end.getTime()-Number(ms)));stepField.value=durationStep(Number(ms))});presets.append(button)});
      range.append(startField.parentElement,endField.parentElement,stepField.parentElement,refreshField,presets);form.append(range);
      const hint=el('div','hint');hint.append(el('span','','Use Ctrl+Enter to execute. Range graphs evaluate the expression at evenly spaced timestamps.'),el('span','','PromQL · selectors · functions · histograms'));
      const resultHead=el('div','result-head');const message=el('span','result-message','Ready');const spinner=el('span','spinner');message.prepend(spinner);const actions=el('div','result-actions');const copy=el('button','secondary','Copy link');copy.type='button';actions.append(copy);resultHead.append(message,actions);
      const output=el('section','panel output');const empty=el('div','empty');empty.append(el('div','','Enter a PromQL expression to inspect your metrics.'));output.append(empty);
      const chartWrap=el('div','panel chart-wrap');const svg=el('svg','chart');svg.setAttribute('role','img');svg.setAttribute('aria-label','PromQL time series graph');const tooltip=el('div','chart-tooltip');chartWrap.append(svg,tooltip);const legend=el('div','legend');chartWrap.append(legend);
      form.addEventListener('submit',execute);input.addEventListener('keydown',event=>{if((event.ctrlKey||event.metaKey)&&event.key==='Enter'){event.preventDefault();form.requestSubmit()}});
      history.addEventListener('change',()=>{if(history.value){input.value=history.value;form.requestSubmit()}});
      copy.addEventListener('click',async()=>{const params=new URLSearchParams({query:input.value});if(graph){params.set('start',String(new Date(startField.value).getTime()/1000));params.set('end',String(new Date(endField.value).getTime()/1000));params.set('step',stepField.value)}const share=location.origin+routePath(graph?'/graph':'/query')+'?'+params;try{await navigator.clipboard?.writeText(share);message.lastChild.textContent=navigator.clipboard?'Link copied':'Share link: '+share}catch{message.lastChild.textContent='Share link: '+share}});
      app.append(box,hint,resultHead,output);if(graph)app.append(chartWrap);
      loadHistory();
      let refreshTimer;
      refresh.addEventListener('change',()=>{clearInterval(refreshTimer);const seconds=parseInt(refresh.value,10);if(Number.isFinite(seconds)&&seconds>0)refreshTimer=setInterval(()=>{if(input.value.trim())form.requestSubmit()},seconds*1000)});
      if(params.has('query')||params.has('g0.expr'))form.requestSubmit();
      async function execute(event){
        event.preventDefault();const expression=input.value.trim();if(!expression){setMessage('Enter a PromQL expression to run a query.','error');return}
        setBusy(true);setMessage(graph?'Evaluating range query…':'Evaluating instant query…','');
        try{
          remember(expression);let endpoint=routePath('/api/v1/query');const values=new URLSearchParams({query:expression});
          if(graph){const startDate=new Date(startField.value);const endDate=new Date(endField.value);if(!Number.isFinite(startDate.getTime())||!Number.isFinite(endDate.getTime())||startDate>endDate)throw new Error('Choose a valid graph time range.');if(!stepField.value.trim())throw new Error('Enter a range query step.');endpoint=routePath('/api/v1/query_range');values.set('start',String(startDate.getTime()/1000));values.set('end',String(endDate.getTime()/1000));values.set('step',stepField.value.trim())}
          const data=await fetchData(endpoint,{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded'},body:values});
          if(graph){drawGraph(data.result||[]);output.replaceChildren();output.append(el('div','empty','Range query returned '+(data.result||[]).length+' series. Use the legend to focus on individual lines.'));chartWrap.classList.add('visible')}
          else{chartWrap.classList.remove('visible');renderInstant(output,data.resultType,data.result);}
          setMessage('Query completed · '+(graph?(data.result||[]).length+' series':countInstant(data.resultType,data.result)+' result(s)'),'success');
          const urlParams=new URLSearchParams({query:expression});if(graph){urlParams.set('start',String(new Date(startField.value).getTime()/1000));urlParams.set('end',String(new Date(endField.value).getTime()/1000));urlParams.set('step',stepField.value.trim())}window.history.replaceState(null,'',routePath(graph?'/graph':'/query')+'?'+urlParams.toString());
        }catch(error){chartWrap.classList.remove('visible');output.replaceChildren();const errorBox=el('div','empty');errorBox.append(el('strong','','Query could not be completed'),el('span','',error instanceof Error?error.message:String(error)));output.append(errorBox);setMessage(error instanceof Error?error.message:String(error),'error')}
        finally{setBusy(false)}
      }
      function setBusy(busy){resultHead.classList.toggle('busy',busy);run.disabled=busy;run.textContent=busy?'Running…':'Execute'}
      function setMessage(text,kind){message.className='result-message'+(kind?' '+kind:'');message.lastChild.textContent=text}
      function renderInstant(container,resultType,result){
        if(resultType==='vector'){
          const rows=(result||[]).map(item=>[labelText(item.metric)||'(no labels)',item.value?String(item.value[1]):item.histogram?('Native histogram · count '+item.histogram[1].count):'—',item.value?fmtTime(item.value[0]):item.histogram?fmtTime(item.histogram[1][0]):'—']);
          container.replaceChildren(table(['Series','Value','Timestamp'],rows));return;
        }
        if(resultType==='scalar'||resultType==='string'){container.replaceChildren(table(['Type','Value','Timestamp'],[[resultType,result?.[1]??'—',fmtTime(result?.[0])]]));return}
        if(resultType==='matrix'){
          const rows=(result||[]).map(item=>[labelText(item.metric)||'(no labels)',String((item.values||[]).length+(item.histograms||[]).length),JSON.stringify(item.values?.at(-1)||item.histograms?.at(-1)||[])]);
          container.replaceChildren(table(['Series','Samples','Latest sample'],rows));return;
        }
        container.replaceChildren(panelWithNotice('The query returned no data.'));
      }
      function countInstant(type,result){return type==='vector'||type==='matrix'?(result||[]).length:1}
      function drawGraph(series){
        const width=1000,height=390,left=62,right=18,top=18,bottom=48,plotWidth=width-left-right,plotHeight=height-top-bottom;svg.setAttribute('viewBox','0 0 '+width+' '+height);svg.replaceChildren();legend.replaceChildren();chartWrap.replaceChildren(svg,tooltip,legend);
        const colors=['#55d6a2','#78b6ff','#ffbf69','#f27ba5','#b89cff','#75d3da','#e9e776','#ff896f','#83c77c','#ca9bd9','#69a8e8','#e7a45e'];
        const lines=(series||[]).map((item,index)=>{const points=[];(item.values||[]).forEach(pair=>points.push({time:Number(pair[0]),value:Number(pair[1])}));(item.histograms||[]).forEach(pair=>points.push({time:Number(pair[0]),value:Number(pair[1]?.count)}));points.sort((a,b)=>a.time-b.time);return{item,points:points.filter(p=>Number.isFinite(p.time)&&Number.isFinite(p.value)),color:colors[index%colors.length]}}).filter(line=>line.points.length>0);
        if(lines.length===0){svg.replaceChildren();chartWrap.classList.add('visible');chartWrap.prepend(panelWithNotice('This range has no numeric samples to plot. Histogram series are shown by observation count.'));return}
        let minTime=Infinity,maxTime=-Infinity,minValue=Infinity,maxValue=-Infinity;for(const line of lines)for(const point of line.points){if(point.time<minTime)minTime=point.time;if(point.time>maxTime)maxTime=point.time;if(point.value<minValue)minValue=point.value;if(point.value>maxValue)maxValue=point.value}if(minTime===maxTime){minTime-=1;maxTime+=1}if(minValue===maxValue){const pad=Math.abs(minValue||1)*.1;minValue-=pad;maxValue+=pad}const yPad=(maxValue-minValue)*.08;minValue-=yPad;maxValue+=yPad;
        const x=time=>left+(time-minTime)/(maxTime-minTime)*plotWidth;const y=value=>top+(maxValue-value)/(maxValue-minValue)*plotHeight;
        for(let tick=0;tick<=4;tick++){const yy=top+plotHeight*tick/4;const value=maxValue-(maxValue-minValue)*tick/4;const grid=el('line','grid');grid.setAttribute('x1',left);grid.setAttribute('x2',width-right);grid.setAttribute('y1',yy);grid.setAttribute('y2',yy);svg.append(grid);const label=el('text','axis',fmtNumber(value));label.setAttribute('x',left-9);label.setAttribute('y',yy+4);label.setAttribute('text-anchor','end');svg.append(label)}
        for(let tick=0;tick<=4;tick++){const xx=left+plotWidth*tick/4;const time=minTime+(maxTime-minTime)*tick/4;const grid=el('line','grid');grid.setAttribute('x1',xx);grid.setAttribute('x2',xx);grid.setAttribute('y1',top);grid.setAttribute('y2',top+plotHeight);grid.setAttribute('stroke-dasharray','2 5');svg.append(grid);const label=el('text','axis',new Date(time*1000).toLocaleTimeString());label.setAttribute('x',xx);label.setAttribute('y',height-13);label.setAttribute('text-anchor','middle');svg.append(label)}
        lines.forEach((line,index)=>{const path=el('path','series-line');const d=line.points.map((point,i)=>(i===0?'M':'L')+x(point.time).toFixed(2)+' '+y(point.value).toFixed(2)).join(' ');path.setAttribute('d',d);path.setAttribute('stroke',line.color);const title=el('title','',labelText(line.item.metric)+' · '+line.points.length+' points');path.append(title);svg.append(path);const item=el('div','legend-item');const swatch=el('span','swatch');swatch.style.background=line.color;const name=labelText(line.item.metric)||'scalar';item.append(swatch,el('span','',name));item.title=name;item.addEventListener('click',()=>{const hidden=path.style.display==='none';path.style.display=hidden?'':'none';item.style.opacity=hidden?'1':'.38'});legend.append(item)});
        const overlay=el('rect','');overlay.setAttribute('x',left);overlay.setAttribute('y',top);overlay.setAttribute('width',plotWidth);overlay.setAttribute('height',plotHeight);overlay.setAttribute('fill','transparent');svg.append(overlay);overlay.addEventListener('pointermove',event=>{const rect=svg.getBoundingClientRect();const viewX=(event.clientX-rect.left)*width/rect.width;const ratio=Math.max(0,Math.min(1,(viewX-left)/plotWidth));const time=minTime+ratio*(maxTime-minTime);const nearest=lines.map(line=>({line,point:line.points.reduce((best,p)=>Math.abs(p.time-time)<Math.abs(best.time-time)?p:best,line.points[0])})).sort((a,b)=>Math.abs(a.point.time-time)-Math.abs(b.point.time-time)).slice(0,8);tooltip.replaceChildren(el('strong','',new Date(time*1000).toLocaleString()),...nearest.map(item=>el('div','',labelText(item.line.item.metric)+'  '+fmtNumber(item.point.value))));tooltip.style.display='block';const wrapper=chartWrap.getBoundingClientRect();tooltip.style.left=Math.min(event.clientX-wrapper.left+12,wrapper.width-350)+'px';tooltip.style.top=Math.max(12,event.clientY-wrapper.top-30)+'px'});overlay.addEventListener('pointerleave',()=>{tooltip.style.display='none'});
      }
      function field(label,type,id,value){const wrapper=el('div','field');const labelNode=el('label','',label);labelNode.htmlFor=id;const inputNode=el('input','control');inputNode.type=type;inputNode.id=id;inputNode.value=value;wrapper.append(labelNode,inputNode);return inputNode}
      function loadHistory(){let entries=[];try{entries=JSON.parse(localStorage.getItem('prometheus-ts-query-history')||'[]')}catch{}entries.slice(0,15).forEach(query=>history.append(new Option(query,query)))}
      function remember(expression){let entries=[];try{entries=JSON.parse(localStorage.getItem('prometheus-ts-query-history')||'[]')}catch{}entries=[expression,...entries.filter(value=>value!==expression)].slice(0,15);try{localStorage.setItem('prometheus-ts-query-history',JSON.stringify(entries))}catch{}const selected=history.value;history.replaceChildren(new Option('Recent queries',''));entries.forEach(query=>history.append(new Option(query,query)));history.value=selected}
    }
    pageData().catch(error=>{app.replaceChildren(heading('Server','Page unavailable','The requested Prometheus view could not load.'));app.append(panelWithNotice(error instanceof Error?error.message:String(error)))});
  })();
  </script>
</body>
</html>`;

export function renderPrometheusPage(agentMode: boolean, routePrefix: string): string {
  const page = agentMode ? agentPage : queryPage;
  const prefix = routePrefix === '/' ? '' : routePrefix;
  const escapedPrefix = prefix
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
  return page.replaceAll('__PROMETHEUS_ROUTE_PREFIX__', escapedPrefix);
}
